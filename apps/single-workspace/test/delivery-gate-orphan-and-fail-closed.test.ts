import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionId,
  MessageId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  startVerification,
  type Verification,
  VerificationId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  type ConversationResponseJob,
  type CpuIrqRecord,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeWorkspaceChangesetDigest,
  DEFAULT_DELIVERY_GATE_MAX_START_RETRIES,
  type DeliveryGateDeps,
  evaluateDeliveryGateForProject,
} from "../src/production/delivery-gate.js";
import { makeOrphanVerificationRecovery } from "../src/production/orphan-verification-recovery.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-000000003440");
const ROOT_WS = parse(WorkspaceId)("ws_01960000-0000-7000-8000-000000003440");
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-000000003440");
const MSG_ID = parse(MessageId)("msg_01960000-0000-7000-8000-000000003440");
const EXEC_ID = parse(ExecutionId)("exe_01960000-0000-7000-8000-000000003440");
const VER1_ID = parse(VerificationId)(
  "ver_01960000-0000-7000-8000-000000003441",
);
const VER1_EXEC_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000003441",
);
const VER2_ID = parse(VerificationId)(
  "ver_01960000-0000-7000-8000-000000003442",
);
const VER2_EXEC_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000003442",
);
const PRINCIPAL = parse(Principal)("system:daemon");

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const makeTx = () =>
  ({
    transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
      Effect.provideService(eff, TransactionScope, {
        session: { id: "tx-344" },
      } as never),
  }) as never;

const makeRootWorkspace = (treePath: string): Workspace =>
  ({
    workspaceId: ROOT_WS,
    projectId: PROJECT_ID,
    parentWorkspaceId: null,
    role: "Root",
    name: "root",
    primarySessionId: SESSION_ID,
    currentWorkId: null,
    lifecycle: "Active",
    revision: 0,
    isolationRoot: { _tag: "ProjectRootDirect", hostRealPath: treePath },
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
  }) as never;

const makeRunningJob = (
  overrides: Partial<ConversationResponseJob> = {},
): ConversationResponseJob => ({
  messageId: MSG_ID,
  projectId: PROJECT_ID,
  rootWorkspaceId: ROOT_WS,
  nextAttemptNo: 2,
  policyVersion: "conversation-retry-v1",
  providerReasoning: null,
  lastFailureClass: null,
  state: { _tag: "Running", attemptNo: 1, executionId: EXEC_ID },
  revision: 1,
  createdAt: "2026-12-18T00:00:00.000Z",
  updatedAt: "2026-12-18T00:00:00.000Z",
  ...overrides,
});

const makeIntegratedFixture = (input: {
  readonly treePath: string;
  readonly initialJob: ConversationResponseJob;
  readonly initialVerifications?: ReadonlyArray<Verification>;
  readonly onStartVerification?: (
    envelope: {
      readonly commandId: string;
      readonly commandType: string;
      readonly payload: Record<string, unknown>;
    },
    callIndex: number,
  ) => Effect.Effect<unknown, unknown> | null;
}) => {
  let job: ConversationResponseJob = input.initialJob;
  const verifications: Verification[] = [...(input.initialVerifications ?? [])];
  const submittedCommandIds: string[] = [];
  const appendedObservations: unknown[] = [];
  const enqueuedIrqs: CpuIrqRecord[] = [];
  const rootWs = makeRootWorkspace(input.treePath);
  const tx = makeTx();
  let startCallIndex = 0;

  const jobsStore = {
    listRunning: () =>
      Effect.succeed(job.state._tag === "Running" ? [job] : []),
    transition: (req: {
      readonly expectedRevision: number;
      readonly next: ConversationResponseJob;
    }) =>
      Effect.sync(() => {
        if (job.revision !== req.expectedRevision) {
          throw new Error(
            `Revision conflict: expected ${req.expectedRevision}, actual ${job.revision}`,
          );
        }
        job = req.next;
        return job;
      }),
  };

  const verificationsRepo = {
    findById: (id: VerificationId) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          verifications.find((v) => v.verificationId === id),
        ),
      ),
    findOpenByWorkspace: (wsId: WorkspaceId) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          verifications.find(
            (v) => v.ownerWorkspaceId === wsId && v.state.status === "Open",
          ),
        ),
      ),
    listByWorkspace: (wsId: WorkspaceId) =>
      Effect.sync(() =>
        [...verifications].filter((v) => v.ownerWorkspaceId === wsId).reverse(),
      ),
    findLatestPassedByWorkspaceAndDigest: (wsId: WorkspaceId, digest: string) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          verifications.find(
            (v) =>
              v.ownerWorkspaceId === wsId &&
              v.changesetDigest === digest &&
              v.state.status === "Concluded" &&
              v.state.verdict === "Pass",
          ),
        ),
      ),
  };

  const gateway = {
    execute: (envelope: {
      readonly commandId: string;
      readonly commandType: string;
      readonly payload: Record<string, unknown>;
    }) => {
      submittedCommandIds.push(envelope.commandId);
      if (envelope.commandType === "ConcludeVerification") {
        return Effect.sync(() => {
          const targetId = envelope.payload.verificationId as VerificationId;
          const idx = verifications.findIndex(
            (v) => v.verificationId === targetId,
          );
          if (idx >= 0) {
            const existing = verifications[idx];
            if (existing !== undefined) {
              verifications[idx] = {
                ...existing,
                state: {
                  status: "Concluded",
                  verdict: envelope.payload.verdict as
                    | "Pass"
                    | "Fail"
                    | "Unknown",
                  ...(typeof envelope.payload.conclusionReason === "string"
                    ? {
                        conclusionReason: envelope.payload
                          .conclusionReason as "Orphaned",
                      }
                    : {}),
                },
              };
            }
          }
          return { resolution: { _tag: "Committed" as const, result: {} } };
        });
      }
      if (envelope.commandType === "StartWorkspaceVerification") {
        const callIdx = startCallIndex++;
        const custom = input.onStartVerification?.(envelope, callIdx);
        if (custom !== null && custom !== undefined) {
          return custom;
        }
        return Effect.sync(() => {
          const p = envelope.payload;
          const started = startVerification({
            verificationId: p.verificationId as VerificationId,
            workId: null,
            ownerWorkspaceId: p.workspaceId as WorkspaceId,
            targetWorkRevision: parse(WorkRevision)(0),
            missionSnapshot:
              p.missionSnapshot as Verification["missionSnapshot"],
            verificationExecutionIds: [p.verifierExecutionId as ExecutionId],
            triggerKind: p.triggerKind as "DeliveryGate" | "HumanManual",
            verificationTier: p.tier as "Fast" | "Standard",
            sourceExecutionId:
              (p.sourceExecutionId as ExecutionId | null | undefined) ?? null,
            changesetDigest:
              (p.changesetDigest as string | null | undefined) ?? null,
          });
          verifications.push(started);
          return {
            resolution: {
              _tag: "Committed" as const,
              result: {
                verificationId: started.verificationId,
                ownerWorkspaceId: started.ownerWorkspaceId,
                triggerKind: started.triggerKind,
                verificationTier: started.verificationTier,
                state: "Open" as const,
                verifierExecutionId: p.verifierExecutionId,
              },
            },
          };
        });
      }
      return Effect.succeed({
        resolution: { _tag: "Committed" as const, result: {} },
      });
    },
  };

  const deps: DeliveryGateDeps = {
    config: {
      principal: PRINCIPAL,
      deliveryGateEnabled: true,
      deliveryGateMaxAutoReworkRounds: 2,
    } as never,
    sql: {
      unsafe: () => Effect.succeed([{ body_ref: "Fix bug and add tests" }]),
    } as never,
    tx,
    projects: {
      findById: () =>
        Effect.succeed(
          Option.some({
            projectId: PROJECT_ID,
            rootWorkspaceId: ROOT_WS,
          }),
        ),
    } as never,
    workspaces: {
      findById: (id: WorkspaceId) =>
        Effect.succeed(id === ROOT_WS ? Option.some(rootWs) : Option.none()),
    } as never,
    jobs: jobsStore as never,
    attempts: {
      settle: () => Effect.void,
    } as never,
    executions: {
      findById: (id: ExecutionId) =>
        Effect.succeed(
          id === EXEC_ID
            ? Option.some({
                executionId: EXEC_ID,
                workspaceId: ROOT_WS,
                sessionId: SESSION_ID,
                state: {
                  status: "Settled" as const,
                  settlement: {
                    _tag: "Completed" as const,
                    result: { _tag: "ConversationResponseProduced" as const },
                  },
                },
              })
            : Option.some({
                executionId: id,
                workspaceId: ROOT_WS,
                sessionId: SESSION_ID,
                state: {
                  status: "Settled" as const,
                  settlement: {
                    _tag: "Interrupted" as const,
                    result: {
                      _tag: "ControlledInterruption" as const,
                      reason: "ProcessTimeout",
                    },
                  },
                },
              }),
        ),
    } as never,
    verifications: verificationsRepo as never,
    gateway: gateway as never,
    clock: { now: () => Effect.succeed("2026-12-18T01:00:00.000Z") } as never,
    blobs: {
      get: () => Effect.succeed(new TextEncoder().encode("test failed")),
    },
    sessions: {
      appendEntry: (_sid, entry) =>
        Effect.sync(() => {
          appendedObservations.push(entry);
          return {} as never;
        }),
    },
    cpuRuns: {
      findActiveByWorkspace: () =>
        Effect.succeed([
          {
            executionId: EXEC_ID,
            workspaceId: ROOT_WS,
            frontierEpoch: 3,
            status: "ACTIVE",
          },
        ] as never),
    },
    cpuIrqs: {
      enqueueIdempotent: (irq) =>
        Effect.sync(() => {
          enqueuedIrqs.push(irq);
          return { inserted: true, record: irq };
        }),
      listPending: () => Effect.succeed([]),
    },
  };

  return {
    deps,
    tx,
    jobsStore,
    verificationsRepo,
    gateway,
    verifications,
    submittedCommandIds,
    appendedObservations,
    enqueuedIrqs,
    getJob: () => job,
    setJob: (next: ConversationResponseJob) => {
      job = next;
    },
  };
};

describe("Issue #344: Delivery Gate orphan retry rebinding & Fail-Closed StartWorkspaceVerification", () => {
  it("rebinds Running job from orphaned V1 to successor V2, keeps held, auto-reworks on V2 Fail, and settles on Pass", async () => {
    const dir = makeTempDir("arbor-dg-344-orphan-");
    const runtimeDir = makeTempDir("arbor-dg-344-runtime-");
    writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
    const baseline = computeWorkspaceChangesetDigest(dir);
    writeFileSync(join(dir, "app.ts"), "export const v = 2;\n");

    const fixture = makeIntegratedFixture({
      treePath: dir,
      initialJob: makeRunningJob({ baselineChangesetDigest: baseline }),
    });

    // Step 1: Delivery Gate starts V1 and holds the job
    const held1 = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held1.has(String(MSG_ID))).toBe(true);
    const v1 = fixture.verifications[0];
    if (v1 === undefined) throw new Error("expected v1");
    expect(fixture.getJob().verificationId).toBe(v1.verificationId);

    // Step 2: V1 verifier execution settled without concluding -> orphan recovery
    // concludes V1 Unknown(Orphaned), starts V2, and atomically rebinds job -> V2!
    const recoveryResult = await Effect.runPromise(
      makeOrphanVerificationRecovery({
        sql: {
          unsafe: () =>
            Effect.succeed([
              { verification_id: v1.verificationId, project_id: PROJECT_ID },
            ]),
        } as never,
        tx: fixture.tx,
        verifications: fixture.verificationsRepo as never,
        executions: fixture.deps.executions,
        conversationJobs: fixture.jobsStore as never,
        gateway: fixture.gateway as never,
        clock: fixture.deps.clock,
        ids: { generate: () => Effect.succeed("id_1" as never) } as never,
        principal: PRINCIPAL,
        runtimeDirectory: runtimeDir,
      }),
    );

    expect(recoveryResult.retriedVerificationIds).toEqual([v1.verificationId]);
    const v2 = fixture.verifications[1];
    if (v2 === undefined) throw new Error("expected v2");
    expect(v2.state.status).toBe("Open");
    expect(fixture.getJob().verificationId).toBe(v2.verificationId);
    expect(fixture.getJob().verificationVerdict).toBeNull();

    // Step 3: Next Delivery Gate tick holds job while V2 is Open (never bypasses as Unknown!)
    const held2 = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held2.has(String(MSG_ID))).toBe(true);
    expect(fixture.getJob().state._tag).toBe("Running");
    expect(fixture.getJob().verificationId).toBe(v2.verificationId);

    // Step 4: V2 concludes Fail -> triggers Auto-Rework properly!
    fixture.verifications[1] = {
      ...v2,
      state: { status: "Concluded", verdict: "Fail" },
      summaryRef: "blob:sha256:v2-fail",
    };
    const heldRework = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(heldRework.has(String(MSG_ID))).toBe(true);
    expect(fixture.getJob().state._tag).toBe("Queued");
    expect(fixture.getJob().verificationReworkCount).toBe(1);
    expect(fixture.appendedObservations).toHaveLength(1);
    expect(fixture.enqueuedIrqs[0]?.sourceKind).toBe("VERIFIER_FAIL");

    // Step 5: After rework, a fresh Pass verification settles cleanly with Pass
    fixture.setJob({
      ...fixture.getJob(),
      state: { _tag: "Running", attemptNo: 2, executionId: EXEC_ID },
      verificationId: VER2_ID,
      revision: fixture.getJob().revision + 1,
    });
    fixture.verifications.push({
      ...startVerification({
        verificationId: VER2_ID,
        workId: null,
        ownerWorkspaceId: ROOT_WS,
        targetWorkRevision: parse(WorkRevision)(0),
        missionSnapshot: v2.missionSnapshot,
        verificationExecutionIds: [VER2_EXEC_ID],
        triggerKind: "DeliveryGate",
        verificationTier: "Standard",
        changesetDigest: v2.changesetDigest ?? null,
      }),
      state: { status: "Concluded", verdict: "Pass" },
    });
    const heldPass = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(heldPass.size).toBe(0);
    expect(fixture.getJob().verificationVerdict).toBe("Pass");
  });

  it("defensively adopts an Open matching successor V2 in delivery-gate even if job.verificationId still points at Orphaned V1", async () => {
    const dir = makeTempDir("arbor-dg-344-defensive-");
    writeFileSync(join(dir, "a.ts"), "export const x = 2;\n");
    const digest = computeWorkspaceChangesetDigest(dir);

    const orphanedV1: Verification = {
      ...startVerification({
        verificationId: VER1_ID,
        workId: null,
        ownerWorkspaceId: ROOT_WS,
        targetWorkRevision: parse(WorkRevision)(0),
        missionSnapshot: {
          goal: "Verify",
          criteria: [
            { criterionId: "c1", requirement: "pass", required: true },
          ],
          riskRequirements: [],
        },
        verificationExecutionIds: [VER1_EXEC_ID],
        triggerKind: "DeliveryGate",
        verificationTier: "Standard",
        sourceExecutionId: EXEC_ID,
        changesetDigest: digest,
      }),
      state: {
        status: "Concluded",
        verdict: "Unknown",
        conclusionReason: "Orphaned",
      },
    };
    const openV2 = startVerification({
      verificationId: VER2_ID,
      workId: null,
      ownerWorkspaceId: ROOT_WS,
      targetWorkRevision: parse(WorkRevision)(0),
      missionSnapshot: orphanedV1.missionSnapshot,
      verificationExecutionIds: [VER2_EXEC_ID],
      triggerKind: "DeliveryGate",
      verificationTier: "Standard",
      sourceExecutionId: EXEC_ID,
      changesetDigest: digest,
    });

    const fixture = makeIntegratedFixture({
      treePath: dir,
      initialVerifications: [orphanedV1, openV2],
      initialJob: makeRunningJob({
        verificationId: VER1_ID,
        baselineChangesetDigest: "sha256:old",
      }),
    });

    const held = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held.has(String(MSG_ID))).toBe(true);
    expect(fixture.getJob().verificationId).toBe(VER2_ID);
    expect(fixture.getJob().verificationVerdict).toBeNull();
  });

  it("settles transparently as Unknown without wedging when orphan retry cap is exhausted or restart fails", async () => {
    const dir = makeTempDir("arbor-dg-344-cap-");
    const runtimeDir = makeTempDir("arbor-dg-344-cap-rt-");
    writeFileSync(join(dir, "a.ts"), "export const x = 2;\n");
    const digest = computeWorkspaceChangesetDigest(dir);

    const openV1 = startVerification({
      verificationId: VER1_ID,
      workId: null,
      ownerWorkspaceId: ROOT_WS,
      targetWorkRevision: parse(WorkRevision)(0),
      missionSnapshot: {
        goal: "Verify",
        criteria: [{ criterionId: "c1", requirement: "pass", required: true }],
        riskRequirements: [],
      },
      verificationExecutionIds: [VER1_EXEC_ID],
      triggerKind: "DeliveryGate",
      verificationTier: "Standard",
      sourceExecutionId: EXEC_ID,
      changesetDigest: digest,
    });

    // Restart fails -> must NOT create V2 or rebind job; Delivery Gate settles Unknown cleanly
    const fixture = makeIntegratedFixture({
      treePath: dir,
      initialVerifications: [openV1],
      initialJob: makeRunningJob({
        verificationId: VER1_ID,
        baselineChangesetDigest: "sha256:old",
      }),
      onStartVerification: () =>
        Effect.fail(new Error("SQLITE_BUSY during restart")),
    });

    const rec = await Effect.runPromise(
      makeOrphanVerificationRecovery({
        sql: {
          unsafe: () =>
            Effect.succeed([
              { verification_id: VER1_ID, project_id: PROJECT_ID },
            ]),
        } as never,
        tx: fixture.tx,
        verifications: fixture.verificationsRepo as never,
        executions: fixture.deps.executions,
        conversationJobs: fixture.jobsStore as never,
        gateway: fixture.gateway as never,
        clock: fixture.deps.clock,
        ids: { generate: () => Effect.succeed("id_1" as never) } as never,
        principal: PRINCIPAL,
        runtimeDirectory: runtimeDir,
      }),
    );

    expect(rec.retriedVerificationIds).toEqual([]);
    expect(rec.escalatedVerificationIds).toEqual([VER1_ID]);
    expect(fixture.getJob().verificationId).toBe(VER1_ID);

    const held = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held.size).toBe(0);
    expect(fixture.getJob().verificationVerdict).toBe("Unknown");
  });

  it("holds job Fail-Closed on transient StartWorkspaceVerification failure or WorkspaceVerificationAlreadyOpen race and recovers on next tick with a fresh commandId", async () => {
    const dir = makeTempDir("arbor-dg-344-failclosed-");
    writeFileSync(join(dir, "index.ts"), "export const a = 1;\n");
    const baseline = computeWorkspaceChangesetDigest(dir);
    writeFileSync(join(dir, "index.ts"), "export const a = 2;\n");

    const fixture = makeIntegratedFixture({
      treePath: dir,
      initialJob: makeRunningJob({ baselineChangesetDigest: baseline }),
      onStartVerification: (_env, callIdx) => {
        if (callIdx === 0) {
          return Effect.fail(new Error("SQLITE_BUSY: database is locked"));
        }
        if (callIdx === 1) {
          return Effect.succeed({
            resolution: {
              _tag: "TerminalRejected" as const,
              error: {
                _tag: "AuthorityDenied",
                reason: `WorkspaceVerificationAlreadyOpen:${VER2_ID}`,
              },
            },
          });
        }
        return null; // callIdx === 2 succeeds via default handler
      },
    });

    // Tick 1: transient SQLite failure -> MUST hold (not silently release!)
    const held1 = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held1.has(String(MSG_ID))).toBe(true);
    expect(fixture.getJob().verificationId).toBeUndefined();
    expect(fixture.getJob().verificationVerdict).toBeUndefined();

    // Tick 2: WorkspaceVerificationAlreadyOpen race -> MUST hold and bump retry commandId
    const held2 = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held2.has(String(MSG_ID))).toBe(true);
    expect(fixture.getJob().verificationId).toBeUndefined();

    // Tick 3: succeeds with a fresh commandId (not reusing rejected commandId) and binds verification
    const held3 = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held3.has(String(MSG_ID))).toBe(true);
    expect(fixture.getJob().verificationId).toBe(
      fixture.verifications[0]?.verificationId,
    );
    expect(new Set(fixture.submittedCommandIds).size).toBe(3);
  });

  it("stamps explicit Unknown on deterministic rejection or after exhausting bounded transient start retries", async () => {
    const dir = makeTempDir("arbor-dg-344-det-");
    writeFileSync(join(dir, "index.ts"), "export const a = 1;\n");
    const baseline = computeWorkspaceChangesetDigest(dir);
    writeFileSync(join(dir, "index.ts"), "export const a = 2;\n");

    // 1. Deterministic rejection -> stamps explicit Unknown immediately (does not wedge)
    const detFixture = makeIntegratedFixture({
      treePath: dir,
      initialJob: makeRunningJob({ baselineChangesetDigest: baseline }),
      onStartVerification: () =>
        Effect.succeed({
          resolution: {
            _tag: "TerminalRejected" as const,
            error: {
              _tag: "WorkspaceNotActive",
              workspaceId: ROOT_WS,
              lifecycle: "Retired",
            },
          },
        }),
    });
    const heldDet = await Effect.runPromise(
      evaluateDeliveryGateForProject(detFixture.deps, PROJECT_ID),
    );
    expect(heldDet.size).toBe(0);
    expect(detFixture.getJob().verificationVerdict).toBe("Unknown");

    // 2. Repeated transient failures -> holds up to cap - 1, then stamps explicit Unknown
    const capFixture = makeIntegratedFixture({
      treePath: dir,
      initialJob: makeRunningJob({ baselineChangesetDigest: baseline }),
      onStartVerification: () =>
        Effect.fail(new Error("persistent transient store error")),
    });
    for (let i = 0; i < DEFAULT_DELIVERY_GATE_MAX_START_RETRIES - 1; i += 1) {
      const held = await Effect.runPromise(
        evaluateDeliveryGateForProject(capFixture.deps, PROJECT_ID),
      );
      expect(held.has(String(MSG_ID))).toBe(true);
      expect(capFixture.getJob().verificationVerdict).toBeUndefined();
    }
    const finalHeld = await Effect.runPromise(
      evaluateDeliveryGateForProject(capFixture.deps, PROJECT_ID),
    );
    expect(finalHeld.size).toBe(0);
    expect(capFixture.getJob().verificationVerdict).toBe("Unknown");
  });
});

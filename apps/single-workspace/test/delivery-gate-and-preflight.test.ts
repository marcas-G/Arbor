import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionId,
  MessageId,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  startVerification,
  type Verification,
  VerificationId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  type BlobRef,
  type ConversationAttempt,
  type ConversationResponseJob,
  type CpuIrqRecord,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeWorkspaceChangesetDigest,
  type DeliveryGateDeps,
  detectSafePreflightCommands,
  evaluateDeliveryGateForProject,
  makeWaitExternalPredicate,
} from "../src/production/delivery-gate.js";
import { runProductionVerificationPreflight } from "../src/production/verification-preflight-runner.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000b001");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000b002");
const SESSION_ID = parse(SessionId)("ses_01950000-0000-7000-8000-00000000b003");
const MSG_ID = parse(MessageId)("msg_01950000-0000-7000-8000-00000000b004");
const EXEC_ID = parse(ExecutionId)("exe_01950000-0000-7000-8000-00000000b005");
const VER_EXEC_ID = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-00000000b006",
);
const VER_ID = parse(VerificationId)(
  "ver_01950000-0000-7000-8000-00000000b007",
);
const PRINCIPAL = parse(Principal)("system:daemon");

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const makeRootWorkspace = (treePath: string): Workspace => ({
  workspaceId: ROOT_WS,
  projectId: PROJECT_ID,
  parentWorkspaceId: null,
  name: "root",
  responsibilityDefinition: {
    purpose: "Root delivery workspace",
    ownedResponsibilities: ["all"],
    obligations: [],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(ResponsibilityRevision)(0),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
    addresses: [{ _tag: "FileTree", path: treePath }],
  },
  isolationRoot: { _tag: "ProjectRootDirect", hostRealPath: treePath },
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(ROOT_WS),
  primarySessionId: SESSION_ID,
  currentWorkId: null,
  lifecycle: "Active",
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
});

const makeTx = () =>
  ({
    transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
      Effect.provideService(eff, TransactionScope, {
        session: { id: "tx-dg" },
      } as never),
  }) as never;

const makeJob = (
  overrides: Partial<ConversationResponseJob> & {
    readonly state: ConversationResponseJob["state"];
  },
): ConversationResponseJob => ({
  messageId: MSG_ID,
  projectId: PROJECT_ID,
  rootWorkspaceId: ROOT_WS,
  nextAttemptNo: 2,
  policyVersion: "conversation-retry-v1",
  providerReasoning: null,
  lastFailureClass: null,
  revision: 1,
  createdAt: "2026-12-17T00:00:00.000Z",
  updatedAt: "2026-12-17T00:00:00.000Z",
  ...overrides,
});

const makeDeliveryGateFixture = (input: {
  readonly treePath: string;
  readonly initialJob: ConversationResponseJob;
  readonly initialVerifications?: ReadonlyArray<Verification>;
  readonly initialAttempts?: ReadonlyArray<ConversationAttempt>;
  readonly maxAutoReworkRounds?: number;
  readonly summaryBlobText?: string;
  readonly frontierEpoch?: number;
  readonly hasActiveCpuRun?: boolean;
}) => {
  let job: ConversationResponseJob = input.initialJob;
  const verifications: Verification[] = [...(input.initialVerifications ?? [])];
  const attemptRows: ConversationAttempt[] = [...(input.initialAttempts ?? [])];
  const enqueuedIrqs: CpuIrqRecord[] = [];
  const settledAttempts: unknown[] = [];
  const gatewayCommands: string[] = [];
  const rootWs = makeRootWorkspace(input.treePath);

  const deps: DeliveryGateDeps = {
    config: {
      principal: PRINCIPAL,
      deliveryGateEnabled: true,
      deliveryGateMaxAutoReworkRounds: input.maxAutoReworkRounds ?? 2,
    } as never,
    sql: {
      unsafe: () =>
        Effect.succeed([
          { body_ref: "Implement feature X and ensure tests pass" },
        ]),
    } as never,
    tx: makeTx(),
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
    jobs: {
      listRunning: () =>
        Effect.succeed(job.state._tag === "Running" ? [job] : []),
      transition: (req: { readonly next: ConversationResponseJob }) =>
        Effect.sync(() => {
          job = req.next;
          return true;
        }),
    } as never,
    attempts: {
      list: () => Effect.succeed([...attemptRows]),
      settle: (attempt: {
        readonly messageId: MessageId;
        readonly attemptNo: number;
        readonly settledAt: string;
        readonly settlementKind: string;
        readonly failureClass: null;
        readonly failureFingerprint: string | null;
        readonly retryDecision: ConversationAttempt["retryDecision"];
      }) =>
        Effect.sync(() => {
          settledAttempts.push(attempt);
          attemptRows.push({
            messageId: attempt.messageId,
            attemptNo: attempt.attemptNo,
            executionId: EXEC_ID,
            admittedAt: "2026-12-17T00:00:00.000Z",
            settledAt: attempt.settledAt,
            settlementKind: attempt.settlementKind,
            failureClass: attempt.failureClass,
            failureFingerprint: attempt.failureFingerprint,
            retryDecision: attempt.retryDecision,
            policyVersion: "conversation-retry-v1",
          });
        }),
    } as never,
    executions: {
      findById: () =>
        Effect.succeed(
          Option.some({
            executionId: EXEC_ID,
            workspaceId: ROOT_WS,
            sessionId: SESSION_ID,
            state: {
              status: "Settled",
              settlement: {
                _tag: "Completed",
                result: { _tag: "ConversationResponseProduced" },
              },
            },
          }),
        ),
    } as never,
    verifications: {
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
      findLatestPassedByWorkspaceAndDigest: (
        wsId: WorkspaceId,
        digest: string,
      ) =>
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
    } as never,
    gateway: {
      execute: (envelope: {
        readonly commandType: string;
        readonly payload: {
          readonly verificationId: VerificationId;
          readonly workspaceId: WorkspaceId;
          readonly triggerKind: "DeliveryGate" | "HumanManual";
          readonly tier: "Fast" | "Standard";
          readonly missionSnapshot: Verification["missionSnapshot"];
          readonly verifierExecutionId: ExecutionId;
          readonly changesetDigest?: string | null;
        };
      }) =>
        Effect.sync(() => {
          gatewayCommands.push(envelope.commandType);
          const p = envelope.payload;
          const started = startVerification({
            verificationId: p.verificationId,
            workId: null,
            ownerWorkspaceId: p.workspaceId,
            targetWorkRevision: parse(WorkRevision)(0),
            missionSnapshot: p.missionSnapshot,
            verificationExecutionIds: [p.verifierExecutionId],
            triggerKind: p.triggerKind,
            verificationTier: p.tier,
            changesetDigest: p.changesetDigest ?? null,
          });
          verifications.push(started);
          return {
            resolution: {
              _tag: "Committed" as const,
              result: {
                verificationId: p.verificationId,
                ownerWorkspaceId: p.workspaceId,
                triggerKind: p.triggerKind,
                verificationTier: p.tier,
                state: "Open" as const,
                verifierExecutionId: p.verifierExecutionId,
              },
            },
          };
        }),
    } as never,
    clock: { now: () => Effect.succeed("2026-12-17T01:00:00.000Z") } as never,
    blobs: {
      get: () =>
        Effect.succeed(
          new TextEncoder().encode(
            input.summaryBlobText ?? "AssertionError: expected 2 to be 3",
          ),
        ),
    },
    cpuRuns: {
      getWorkspaceFrontierEpoch: () => Effect.succeed(input.frontierEpoch ?? 4),
      findActiveByWorkspace: () =>
        Effect.succeed(
          input.hasActiveCpuRun === false
            ? []
            : ([
                {
                  executionId: EXEC_ID,
                  workspaceId: ROOT_WS,
                  frontierEpoch: input.frontierEpoch ?? 4,
                  status: "ACTIVE",
                },
              ] as never),
        ),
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
    getJob: () => job,
    setJob: (next: ConversationResponseJob) => {
      job = next;
    },
    verifications,
    attemptRows,
    enqueuedIrqs,
    settledAttempts,
    gatewayCommands,
  };
};

describe("OS Delivery Gate (Scheme B), Preflight BlobStore & wait_external wakeup", () => {
  it("settles pure Q&A (0 file mutations) immediately with 0 verification overhead", async () => {
    const dir = makeTempDir("arbor-dg-qa-");
    writeFileSync(join(dir, "index.ts"), "export const a = 1;\n");
    const baseline = computeWorkspaceChangesetDigest(dir);

    const fixture = makeDeliveryGateFixture({
      treePath: dir,
      initialJob: makeJob({
        state: { _tag: "Running", attemptNo: 1, executionId: EXEC_ID },
        baselineChangesetDigest: baseline,
      }),
    });

    const held = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held.size).toBe(0);
    expect(fixture.gatewayCommands).toEqual([]);
    expect(fixture.getJob().verificationId).toBeUndefined();
  });

  it("intercepts mutated Root delivery, holds while Open, and stamps Pass on conclusion", async () => {
    const dir = makeTempDir("arbor-dg-pass-");
    writeFileSync(join(dir, "index.ts"), "export const a = 1;\n");
    const baseline = computeWorkspaceChangesetDigest(dir);
    writeFileSync(join(dir, "index.ts"), "export const a = 2;\n");

    const fixture = makeDeliveryGateFixture({
      treePath: dir,
      initialJob: makeJob({
        state: { _tag: "Running", attemptNo: 1, executionId: EXEC_ID },
        baselineChangesetDigest: baseline,
      }),
    });

    // Tick 1: starts canonical DeliveryGate verification and holds job
    const held1 = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held1.has(String(MSG_ID))).toBe(true);
    expect(fixture.gatewayCommands).toEqual(["StartWorkspaceVerification"]);
    expect(fixture.getJob().verificationId).toBe(
      fixture.verifications[0]?.verificationId,
    );

    // Tick 2: still Open -> remains held
    const held2 = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held2.has(String(MSG_ID))).toBe(true);

    // Tick 3: Verification concludes Pass -> released with verificationVerdict="Pass"
    const ver = fixture.verifications[0];
    if (ver === undefined) throw new Error("expected verification");
    fixture.verifications[0] = {
      ...ver,
      state: { status: "Concluded", verdict: "Pass" },
      summaryRef: "blob:sha256:pass",
    };
    const held3 = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held3.size).toBe(0);
    expect(fixture.getJob().verificationVerdict).toBe("Pass");
  });

  it("auto-reworks Fail under rework cap (Observation + P1 VERIFIER_FAIL IRQ + re-queue) and settles transparently at cap or Unknown", async () => {
    const dir = makeTempDir("arbor-dg-fail-");
    writeFileSync(join(dir, "index.ts"), "export const broken = true;\n");
    const digest = computeWorkspaceChangesetDigest(dir);

    const failedVerification: Verification = {
      ...startVerification({
        verificationId: VER_ID,
        workId: null,
        ownerWorkspaceId: ROOT_WS,
        targetWorkRevision: parse(WorkRevision)(0),
        missionSnapshot: {
          goal: "Verify delivery",
          criteria: [
            {
              criterionId: "unit-tests",
              requirement: "All tests pass",
              required: true,
            },
          ],
          riskRequirements: [],
        },
        verificationExecutionIds: [VER_EXEC_ID],
        triggerKind: "DeliveryGate",
        verificationTier: "Standard",
        changesetDigest: digest,
      }),
      state: { status: "Concluded", verdict: "Fail" },
      summaryRef: "blob:sha256:fail-evidence",
      criteriaResults: [
        {
          criterionId: "unit-tests",
          requirement: "All tests pass",
          required: true,
          verdict: "Fail",
          evidenceRefs: [],
        },
      ],
    };

    // Under cap (0 < 2): auto-reworks!
    const reworkFixture = makeDeliveryGateFixture({
      treePath: dir,
      initialVerifications: [failedVerification],
      maxAutoReworkRounds: 2,
      initialJob: makeJob({
        state: { _tag: "Running", attemptNo: 1, executionId: EXEC_ID },
        verificationId: VER_ID,
        verificationReworkCount: 0,
        baselineChangesetDigest: "sha256:older",
        revision: 2,
      }),
    });
    const heldRework = await Effect.runPromise(
      evaluateDeliveryGateForProject(reworkFixture.deps, PROJECT_ID),
    );
    expect(heldRework.has(String(MSG_ID))).toBe(true);
    expect(reworkFixture.enqueuedIrqs).toHaveLength(1);
    expect(reworkFixture.enqueuedIrqs[0]?.sourceKind).toBe("VERIFIER_FAIL");
    expect(reworkFixture.enqueuedIrqs[0]?.executionId).toBeNull();
    expect(reworkFixture.enqueuedIrqs[0]?.originFrontierEpoch).toBe(4);
    expect(reworkFixture.enqueuedIrqs[0]?.payloadMode).toBe("BLOB_REF");
    expect(reworkFixture.enqueuedIrqs[0]?.blobId).toBe(
      "blob:sha256:fail-evidence",
    );
    expect(reworkFixture.enqueuedIrqs[0]?.previewText).toContain("unit-tests");
    expect(reworkFixture.enqueuedIrqs[0]?.previewText).toContain(
      "expected 2 to be 3",
    );
    const parsedIrqJson = JSON.parse(
      reworkFixture.enqueuedIrqs[0]?.inlineJson ?? "{}",
    ) as {
      readonly failedCriteria?: ReadonlyArray<{
        readonly criterionId?: string;
      }>;
      readonly summaryText?: string;
    };
    expect(parsedIrqJson.failedCriteria?.[0]?.criterionId).toBe("unit-tests");
    expect(parsedIrqJson.summaryText).toContain("expected 2 to be 3");
    expect(reworkFixture.settledAttempts).toHaveLength(1);
    expect(reworkFixture.getJob().state._tag).toBe("Queued");
    expect(reworkFixture.getJob().verificationReworkCount).toBe(1);
    expect(reworkFixture.getJob().verificationId).toBeNull();

    // At cap (2 === 2): delivers transparently with Fail verdict, never impersonates Pass
    const cappedFixture = makeDeliveryGateFixture({
      treePath: dir,
      initialVerifications: [failedVerification],
      maxAutoReworkRounds: 2,
      initialJob: makeJob({
        state: { _tag: "Running", attemptNo: 3, executionId: EXEC_ID },
        verificationId: VER_ID,
        verificationReworkCount: 2,
        baselineChangesetDigest: "sha256:older",
        revision: 6,
      }),
    });
    const heldCapped = await Effect.runPromise(
      evaluateDeliveryGateForProject(cappedFixture.deps, PROJECT_ID),
    );
    expect(heldCapped.size).toBe(0);
    expect(cappedFixture.getJob().verificationVerdict).toBe("Fail");
    expect(cappedFixture.enqueuedIrqs).toHaveLength(0);

    // Unknown verdict: delivers transparently with Unknown verdict (0 rework loop)
    const unknownFixture = makeDeliveryGateFixture({
      treePath: dir,
      initialVerifications: [
        {
          ...failedVerification,
          state: {
            status: "Concluded",
            verdict: "Unknown",
            conclusionReason: "Orphaned",
          },
        },
      ],
      initialJob: makeJob({
        state: { _tag: "Running", attemptNo: 1, executionId: EXEC_ID },
        verificationId: VER_ID,
        verificationReworkCount: 0,
        baselineChangesetDigest: "sha256:older",
        revision: 2,
      }),
    });
    const heldUnknown = await Effect.runPromise(
      evaluateDeliveryGateForProject(unknownFixture.deps, PROJECT_ID),
    );
    expect(heldUnknown.size).toBe(0);
    expect(unknownFixture.getJob().verificationVerdict).toBe("Unknown");
    expect(unknownFixture.enqueuedIrqs).toHaveLength(0);
  });

  it("reuses canonical Pass digest cache with 0 duplicate verification and skips root-wide monorepo preflight", async () => {
    const dir = makeTempDir("arbor-dg-cache-");
    writeFileSync(
      join(dir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n",
    );
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { test: "vitest" } }),
    );
    expect(detectSafePreflightCommands(dir)).toEqual([]);

    const digest = computeWorkspaceChangesetDigest(dir);
    const cachedPass: Verification = {
      ...startVerification({
        verificationId: VER_ID,
        workId: null,
        ownerWorkspaceId: ROOT_WS,
        targetWorkRevision: parse(WorkRevision)(0),
        missionSnapshot: {
          goal: "Cached pass",
          criteria: [{ criterionId: "c1", requirement: "ok", required: true }],
          riskRequirements: [],
        },
        verificationExecutionIds: [VER_EXEC_ID],
        triggerKind: "HumanManual",
        verificationTier: "Standard",
        changesetDigest: digest,
      }),
      state: { status: "Concluded", verdict: "Pass" },
      summaryRef: "blob:sha256:cached-pass",
    };

    const fixture = makeDeliveryGateFixture({
      treePath: dir,
      initialVerifications: [cachedPass],
      initialJob: makeJob({
        state: { _tag: "Running", attemptNo: 1, executionId: EXEC_ID },
        baselineChangesetDigest: "sha256:before",
      }),
    });

    const held = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held.size).toBe(0);
    expect(fixture.gatewayCommands).toEqual([]);
    expect(fixture.getJob().verificationId).toBe(VER_ID);
    expect(fixture.getJob().verificationVerdict).toBe("Pass");
  });

  it("runs Phase 0 preflight with real BlobStore summaryRef: early Pass on Fast tier, early Fail on red preflight, leaves Open on green Standard tier", async () => {
    const runCase = async (tier: "Fast" | "Standard", allPassed: boolean) => {
      const storedBlobs: string[] = [];
      const submittedCommands: Array<{
        readonly commandType: string;
        readonly payload: Record<string, unknown>;
      }> = [];
      const verification = startVerification({
        verificationId: VER_ID,
        workId: null,
        ownerWorkspaceId: ROOT_WS,
        targetWorkRevision: parse(WorkRevision)(0),
        missionSnapshot: {
          goal: "Preflight test",
          criteria: [
            { criterionId: "test", requirement: "npm test", required: true },
          ],
          riskRequirements: [],
          preflightCommands: ["npm test"],
        },
        verificationExecutionIds: [VER_EXEC_ID],
        triggerKind: "DeliveryGate",
        verificationTier: tier,
      });

      const outcome = await Effect.runPromise(
        runProductionVerificationPreflight(
          {
            verification,
            projectId: PROJECT_ID,
            ownerWorkspaceId: ROOT_WS,
            verifierExecutionId: VER_EXEC_ID,
          },
          {
            executePreflight: () =>
              Effect.succeed({
                allPassed,
                results: [],
                formattedEvidence: allPassed
                  ? "$ npm test -> exitCode=0"
                  : "$ npm test -> exitCode=1\nFAIL",
              }),
            blobs: {
              put: (bytes) =>
                Effect.sync(() => {
                  const text = new TextDecoder().decode(bytes);
                  storedBlobs.push(text);
                  return `blob:sha256:${"e".repeat(64)}` as BlobRef;
                }),
            },
            verifications: {
              findById: () => Effect.succeed(Option.some(verification)),
              bindExecution: () => Effect.void,
            } as never,
            executions: {
              findById: () => Effect.succeed(Option.none()),
              tryAcquireLease: () =>
                Effect.succeed(Option.some({ generation: 1 })),
              settle: () => Effect.void,
            } as never,
            gateway: {
              execute: (envelope: {
                readonly commandType: string;
                readonly payload: Record<string, unknown>;
              }) =>
                Effect.sync(() => {
                  submittedCommands.push(envelope);
                  return { resolution: { _tag: "Committed" } };
                }),
            } as never,
            tx: makeTx(),
            clock: {
              now: () => Effect.succeed("2026-12-17T02:00:00.000Z"),
            } as never,
            principal: PRINCIPAL,
          },
        ),
      );
      return { outcome, storedBlobs, submittedCommands };
    };

    const fastPass = await runCase("Fast", true);
    expect(fastPass.outcome._tag).toBe("PassedAndConcluded");
    expect(fastPass.storedBlobs).toHaveLength(1);
    const fastConclude = fastPass.submittedCommands.find(
      (c) => c.commandType === "ConcludeVerification",
    );
    expect(fastConclude?.payload).toMatchObject({
      verdict: "Pass",
      summaryRef: `blob:sha256:${"e".repeat(64)}`,
    });

    const stdFail = await runCase("Standard", false);
    expect(stdFail.outcome._tag).toBe("FailedAndConcluded");
    expect(stdFail.storedBlobs).toHaveLength(1);
    const failConclude = stdFail.submittedCommands.find(
      (c) => c.commandType === "ConcludeVerification",
    );
    expect(failConclude?.payload).toMatchObject({
      verdict: "Fail",
      summaryRef: `blob:sha256:${"e".repeat(64)}`,
    });

    const stdPass = await runCase("Standard", true);
    expect(stdPass.outcome._tag).toBe("Passed");
    expect(stdPass.submittedCommands).toEqual([]);
  });

  it("makeWaitExternalPredicate stays suspended while SUSPENDED_WAIT_EXTERNAL with 0 IRQs and wakes when an IRQ arrives", async () => {
    let pendingIrqs: unknown[] = [];
    const predicate = makeWaitExternalPredicate({
      tx: makeTx(),
      cpuRuns: {
        findActiveByWorkspace: () =>
          Effect.succeed([
            {
              executionId: EXEC_ID,
              workspaceId: ROOT_WS,
              status: "SUSPENDED_WAIT_EXTERNAL",
              frontierEpoch: 2,
            },
          ] as never),
      },
      cpuIrqs: {
        listPending: () => Effect.succeed(pendingIrqs as never),
      },
      inbox: {
        listUnconsumed: () => Effect.succeed([]),
      },
    });

    const job = makeJob({
      state: { _tag: "Queued" },
      revision: 2,
      updatedAt: "2026-12-17T00:01:00.000Z",
    });

    expect(await Effect.runPromise(predicate(job))).toBe(true);
    pendingIrqs = [{ irqId: "irq_1" }];
    expect(await Effect.runPromise(predicate(job))).toBe(false);
  });
});

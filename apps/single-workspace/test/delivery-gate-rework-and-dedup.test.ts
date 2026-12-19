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
  type ConversationAttempt,
  type ConversationResponseJob,
  type CpuIrqRecord,
  CpuIrqStore,
  CpuRunStore,
  TransactionPort,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeWorkspaceChangesetDigest,
  type DeliveryGateDeps,
  evaluateDeliveryGateForProject,
} from "../src/production/delivery-gate.js";
import { makeSemanticCpuPromptContextLoader } from "../src/runtime/semantic-cpu-role-routing.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000c001");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000c002");
const SESSION_ID = parse(SessionId)("ses_01950000-0000-7000-8000-00000000c003");
const MSG_ID = parse(MessageId)("msg_01950000-0000-7000-8000-00000000c004");
const EXEC_ID = parse(ExecutionId)("exe_01950000-0000-7000-8000-00000000c005");
const VER_EXEC_ID = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-00000000c006",
);
const VER_ID = parse(VerificationId)(
  "ver_01950000-0000-7000-8000-00000000c007",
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
        session: { id: "tx-dg-rework" },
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
  createdAt: "2026-12-19T00:00:00.000Z",
  updatedAt: "2026-12-19T00:00:00.000Z",
  ...overrides,
});

const makeReworkFixture = (input: {
  readonly treePath: string;
  readonly initialJob: ConversationResponseJob;
  readonly initialVerifications?: ReadonlyArray<Verification>;
  readonly initialAttempts?: ReadonlyArray<ConversationAttempt>;
  readonly summaryBlobText?: string;
  readonly frontierEpoch?: number;
}) => {
  let job: ConversationResponseJob = input.initialJob;
  const verifications: Verification[] = [...(input.initialVerifications ?? [])];
  const attemptRows: ConversationAttempt[] = [...(input.initialAttempts ?? [])];
  const enqueuedIrqs: CpuIrqRecord[] = [];
  const gatewayCommands: string[] = [];
  const rootWs = makeRootWorkspace(input.treePath);

  const deps: DeliveryGateDeps = {
    config: {
      principal: PRINCIPAL,
      deliveryGateEnabled: true,
      deliveryGateMaxAutoReworkRounds: 2,
    } as never,
    sql: {
      unsafe: () =>
        Effect.succeed([{ body_ref: "Fix bug and ensure tests pass" }]),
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
          attemptRows.push({
            messageId: attempt.messageId,
            attemptNo: attempt.attemptNo,
            executionId: EXEC_ID,
            admittedAt: "2026-12-19T00:00:00.000Z",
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
      findOpenByWorkspace: () => Effect.succeed(Option.none()),
      findLatestPassedByWorkspaceAndDigest: () => Effect.succeed(Option.none()),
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
              _tag: "Committed",
              result: {
                verificationId: started.verificationId,
                verifierExecutionId: p.verifierExecutionId,
                state: "Started",
              },
            },
          };
        }),
    } as never,
    clock: { now: () => Effect.succeed("2026-12-19T00:05:00.000Z") } as never,
    blobs: {
      get: () =>
        Effect.succeed(
          new TextEncoder().encode(input.summaryBlobText ?? "test failed"),
        ),
    },
    cpuRuns: {
      getWorkspaceFrontierEpoch: () => Effect.succeed(input.frontierEpoch ?? 7),
      findActiveByWorkspace: () => Effect.succeed([]),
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
    enqueuedIrqs,
    gatewayCommands,
  };
};

describe("Delivery Gate frontier VERIFIER_FAIL IRQ & unchanged-digest Fail dedup", () => {
  it("enqueues frontier-scoped VERIFIER_FAIL IRQ even with no active cpu_runs and normalizes blob: payloadRegRef", async () => {
    const dir = makeTempDir("arbor-dg-no-cpurun-");
    writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
    const failedVerification: Verification = {
      ...startVerification({
        verificationId: VER_ID,
        workId: null,
        ownerWorkspaceId: ROOT_WS,
        targetWorkRevision: parse(WorkRevision)(0),
        missionSnapshot: {
          goal: "Verify app.ts",
          criteria: [
            {
              criterionId: "build-and-tests",
              requirement: "Tests pass",
              required: true,
            },
          ],
          riskRequirements: [],
        },
        verificationExecutionIds: [VER_EXEC_ID],
        triggerKind: "DeliveryGate",
        verificationTier: "Standard",
        changesetDigest: computeWorkspaceChangesetDigest(dir),
      }),
      state: { status: "Concluded", verdict: "Fail" },
      summaryRef: `blob:sha256:${"b".repeat(64)}`,
      criteriaResults: [
        {
          criterionId: "build-and-tests",
          requirement: "Tests pass",
          required: true,
          verdict: "Fail",
          evidenceRefs: [],
        },
      ],
    };

    const fixture = makeReworkFixture({
      treePath: dir,
      initialVerifications: [failedVerification],
      summaryBlobText: "FAIL src/app.test.ts: expected 2 to equal 1",
      frontierEpoch: 7,
      initialJob: makeJob({
        state: { _tag: "Running", attemptNo: 1, executionId: EXEC_ID },
        verificationId: VER_ID,
        verificationReworkCount: 0,
        baselineChangesetDigest: "sha256:before",
        revision: 2,
      }),
    });

    const held = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(held.has(String(MSG_ID))).toBe(true);
    expect(fixture.enqueuedIrqs).toHaveLength(1);
    const irq = fixture.enqueuedIrqs[0];
    expect(irq?.executionId).toBeNull();
    expect(irq?.originFrontierEpoch).toBe(7);
    expect(irq?.payloadMode).toBe("BLOB_REF");
    expect(irq?.blobId).toBe(`blob:sha256:${"b".repeat(64)}`);
    expect(irq?.previewText).toContain("build-and-tests");
    expect(irq?.previewText).toContain(
      "FAIL src/app.test.ts: expected 2 to equal 1",
    );

    const loader = await Effect.runPromise(
      Effect.provide(
        makeSemanticCpuPromptContextLoader(),
        Layer.mergeAll(
          Layer.succeed(TransactionPort, makeTx()),
          Layer.succeed(CpuRunStore, {
            getWorkspaceFrontierEpoch: () => Effect.succeed(7),
          } as never),
          Layer.succeed(CpuIrqStore, {
            listPending: () => Effect.succeed(fixture.enqueuedIrqs),
          } as never),
        ),
      ),
    );
    expect(loader).toBeDefined();
    if (loader === undefined) return;
    const ctx = await Effect.runPromise(
      loader({ workspaceId: ROOT_WS, sessionId: SESSION_ID }),
    );
    expect(ctx?.pendingIrqs).toHaveLength(1);
    expect(ctx?.pendingIrqs[0]?.summary).toContain("build-and-tests");
    expect(ctx?.pendingIrqs[0]?.summary).toContain(
      "FAIL src/app.test.ts: expected 2 to equal 1",
    );
    expect(ctx?.pendingIrqs[0]?.payloadRegRef).toBe(
      `blob:sha256:${"b".repeat(64)}`,
    );
  });

  it("short-circuits unchanged changesetDigest after DeliveryGateRework Fail without re-running verification, but re-verifies when workspace files change", async () => {
    const dir = makeTempDir("arbor-dg-dedup-fail-");
    writeFileSync(join(dir, "index.ts"), "export const bug = true;\n");
    const failedDigest = computeWorkspaceChangesetDigest(dir);

    const failedVerification: Verification = {
      ...startVerification({
        verificationId: VER_ID,
        workId: null,
        ownerWorkspaceId: ROOT_WS,
        targetWorkRevision: parse(WorkRevision)(0),
        missionSnapshot: {
          goal: "Fix bug",
          criteria: [
            {
              criterionId: "build-and-tests",
              requirement: "Tests pass",
              required: true,
            },
          ],
          riskRequirements: [],
        },
        verificationExecutionIds: [VER_EXEC_ID],
        triggerKind: "DeliveryGate",
        verificationTier: "Standard",
        changesetDigest: failedDigest,
      }),
      state: { status: "Concluded", verdict: "Fail" },
      summaryRef: `blob:sha256:${"c".repeat(64)}`,
    };

    const fixture = makeReworkFixture({
      treePath: dir,
      initialVerifications: [failedVerification],
      initialAttempts: [
        {
          messageId: MSG_ID,
          attemptNo: 1,
          executionId: EXEC_ID,
          admittedAt: "2026-12-19T00:00:00.000Z",
          settledAt: "2026-12-19T00:01:00.000Z",
          settlementKind: "DeliveryGateRework",
          failureClass: null,
          failureFingerprint: `delivery-gate-fail:${VER_ID}`,
          retryDecision: {
            _tag: "RetryAt",
            nextEligibleAt: "2026-12-19T00:01:00.000Z",
          },
          policyVersion: "conversation-retry-v1",
        },
      ],
      initialJob: makeJob({
        state: { _tag: "Running", attemptNo: 2, executionId: EXEC_ID },
        verificationId: null,
        verificationVerdict: null,
        verificationReworkCount: 1,
        baselineChangesetDigest: "sha256:baseline-before-edits",
        revision: 3,
      }),
    });

    const heldUnchanged = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(heldUnchanged.size).toBe(0);
    expect(fixture.gatewayCommands).toEqual([]);
    expect(fixture.getJob().verificationId).toBe(VER_ID);
    expect(fixture.getJob().verificationVerdict).toBe("Fail");

    writeFileSync(join(dir, "index.ts"), "export const bug = false;\n");
    fixture.setJob(
      makeJob({
        state: { _tag: "Running", attemptNo: 2, executionId: EXEC_ID },
        verificationId: null,
        verificationVerdict: null,
        verificationReworkCount: 1,
        baselineChangesetDigest: "sha256:baseline-before-edits",
        revision: 4,
      }),
    );
    const heldModified = await Effect.runPromise(
      evaluateDeliveryGateForProject(fixture.deps, PROJECT_ID),
    );
    expect(heldModified.has(String(MSG_ID))).toBe(true);
    expect(fixture.gatewayCommands).toEqual(["StartWorkspaceVerification"]);
    expect(fixture.getJob().verificationId).not.toBe(VER_ID);
    expect(fixture.getJob().verificationId).not.toBeNull();
  });
});

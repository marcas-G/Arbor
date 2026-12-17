import {
  type Actor,
  CommandId,
  EvidenceId,
  ExecutionId,
  LeaseGeneration,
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
  turnBudgetHandoffSettlement,
  type Verification,
  VerificationId,
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  type ConversationResponseJob,
  type CpuIrqRecord,
  TransactionScope,
  type VerificationRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { makeConcludeVerificationHandler } from "../src/commands/conclude-verification.js";
import { makeStartWorkspaceVerificationHandler } from "../src/commands/start-workspace-verification.js";
import {
  CONVERSATION_RETRY_POLICY_V1,
  decideConversationRecovery,
  MAX_CONVERSATION_TURN_BUDGET_HANDOFFS,
  TURN_BUDGET_HANDOFF_FINGERPRINT,
  WAIT_EXTERNAL_YIELDED_FINGERPRINT,
} from "../src/conversation-recovery.js";
import { makeWorkflowSignalConsumer } from "../src/workflow-signal-consumer.js";
import { classifyWorkspaceRun } from "../src/workspace-run-policy.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000a001");
const WORKSPACE_ID = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-00000000a002",
);
const WORK_ID = parse(WorkId)("wrk_01950000-0000-7000-8000-00000000a003");
const EXEC_1 = parse(ExecutionId)("exe_01950000-0000-7000-8000-00000000a004");
const EXEC_2 = parse(ExecutionId)("exe_01950000-0000-7000-8000-00000000a005");
const VER_1 = parse(VerificationId)("ver_01950000-0000-7000-8000-00000000a006");
const VER_2 = parse(VerificationId)("ver_01950000-0000-7000-8000-00000000a007");
const EVD_1 = parse(EvidenceId)("evd_01950000-0000-7000-8000-00000000a008");
const CMD_1 = parse(CommandId)("cmd_01950000-0000-7000-8000-00000000a009");
const PRINCIPAL = parse(Principal)("system:daemon");
const ACTOR = "system:daemon" as Actor;
const SYS_CONTEXT = {
  _tag: "System" as const,
  principal: PRINCIPAL,
  causationRef: "test",
};
const EXEC_CONTEXT = {
  _tag: "ExecutionOrigin" as const,
  principal: PRINCIPAL,
  executionId: EXEC_1,
  fencingGeneration: parse(LeaseGeneration)(1),
  workerId: "worker-1",
  workerIncarnationId: "inc-1",
};

const ACTIVE_WORKSPACE: Workspace = {
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  parentWorkspaceId: null,
  name: "root",
  responsibilityDefinition: {
    purpose: "Root workspace",
    ownedResponsibilities: ["all"],
    obligations: [],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(ResponsibilityRevision)(0),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
    addresses: [{ _tag: "FileTree", path: "/tmp/root" }],
  },
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(WORKSPACE_ID),
  primarySessionId: parse(SessionId)(
    "ses_01950000-0000-7000-8000-00000000a010",
  ),
  currentWorkId: null,
  lifecycle: "Active",
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
};

const MISSION = {
  goal: "Verify Root delivery",
  criteria: [
    {
      criterionId: "tests",
      requirement: "Unit tests pass",
      required: true,
    },
  ],
  riskRequirements: ["Fail only for objective defects"],
  preflightCommands: ["pnpm test"],
} as const;

const runTx = <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
  Effect.runPromise(
    Effect.provideService(eff, TransactionScope, {
      session: { id: "tx-unit" },
    } as never),
  );

describe("StartWorkspaceVerification, nullable workId ConcludeVerification, WorkflowSignalConsumer IRQ & Root endurance", () => {
  it("starts Open workspace verification, reuses canonical Pass for same (workspaceId, changesetDigest), and honors force: true", async () => {
    const stored: Verification[] = [];
    const repo: Pick<
      VerificationRepositoryService,
      "insert" | "findOpenByWorkspace" | "findLatestPassedByWorkspaceAndDigest"
    > = {
      insert: (v) =>
        Effect.sync(() => {
          stored.push(v);
        }),
      findOpenByWorkspace: (wsId) =>
        Effect.sync(() =>
          Option.fromNullishOr(
            stored.find(
              (v) => v.ownerWorkspaceId === wsId && v.state.status === "Open",
            ),
          ),
        ),
      findLatestPassedByWorkspaceAndDigest: (wsId, digest) =>
        Effect.sync(() =>
          Option.fromNullishOr(
            stored.find(
              (v) =>
                v.ownerWorkspaceId === wsId &&
                v.changesetDigest === digest &&
                v.state.status === "Concluded" &&
                v.state.verdict === "Pass",
            ),
          ),
        ),
    };

    const handler = makeStartWorkspaceVerificationHandler({
      workspaces: {
        findById: (id) =>
          Effect.succeed(
            id === WORKSPACE_ID ? Option.some(ACTIVE_WORKSPACE) : Option.none(),
          ),
      },
      verifications: repo,
    });

    // 1. Start Open DeliveryGate verification
    const first = await runTx(
      handler.execute(
        {
          commandType: "StartWorkspaceVerification",
          commandId: CMD_1,
          projectId: PROJECT_ID,
          actor: ACTOR,
          issuedAt: "2026-12-17T00:00:00.000Z",
          payload: {
            verificationId: VER_1,
            workspaceId: WORKSPACE_ID,
            triggerKind: "DeliveryGate",
            tier: "Standard",
            missionSnapshot: MISSION,
            verifierExecutionId: EXEC_1,
            changesetDigest: "sha256:digest-a",
          },
        },
        SYS_CONTEXT,
      ),
    );
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value.result).toMatchObject({
        verificationId: VER_1,
        ownerWorkspaceId: WORKSPACE_ID,
        triggerKind: "DeliveryGate",
        verificationTier: "Standard",
        state: "Open",
        verifierExecutionId: EXEC_1,
      });
    }
    expect(stored).toHaveLength(1);
    expect(stored[0]?.workId).toBeNull();

    // Mark first verification Concluded(Pass)
    const firstRow = stored[0];
    if (firstRow === undefined) throw new Error("expected stored verification");
    stored[0] = {
      ...firstRow,
      state: { status: "Concluded", verdict: "Pass" },
      summaryRef: "blob:sha256:pass",
    };

    // 2. Same digest + force !== true -> ReusedPass with 0 new rows inserted
    const reused = await runTx(
      handler.execute(
        {
          commandType: "StartWorkspaceVerification",
          commandId: CMD_1,
          projectId: PROJECT_ID,
          actor: ACTOR,
          issuedAt: "2026-12-17T00:01:00.000Z",
          payload: {
            verificationId: VER_2,
            workspaceId: WORKSPACE_ID,
            triggerKind: "HumanManual",
            tier: "Standard",
            missionSnapshot: MISSION,
            verifierExecutionId: EXEC_2,
            changesetDigest: "sha256:digest-a",
          },
        },
        SYS_CONTEXT,
      ),
    );
    expect(reused.ok).toBe(true);
    if (reused.ok) {
      expect(reused.value.result).toMatchObject({
        verificationId: VER_1,
        reusedVerificationId: VER_1,
        state: "ReusedPass",
      });
    }
    expect(stored).toHaveLength(1);

    // 3. Same digest + force: true -> inserts fresh Open verification
    const forced = await runTx(
      handler.execute(
        {
          commandType: "StartWorkspaceVerification",
          commandId: CMD_1,
          projectId: PROJECT_ID,
          actor: ACTOR,
          issuedAt: "2026-12-17T00:02:00.000Z",
          payload: {
            verificationId: VER_2,
            workspaceId: WORKSPACE_ID,
            triggerKind: "HumanManual",
            tier: "Standard",
            missionSnapshot: MISSION,
            verifierExecutionId: EXEC_2,
            changesetDigest: "sha256:digest-a",
            force: true,
          },
        },
        SYS_CONTEXT,
      ),
    );
    expect(forced.ok).toBe(true);
    if (forced.ok) {
      expect(forced.value.result).toMatchObject({
        verificationId: VER_2,
        state: "Open",
      });
    }
    expect(stored).toHaveLength(2);
  });

  it("concludes workId === null verification with channel1Release: null and wakeSignals: []", async () => {
    const openWsVerification = startVerification({
      verificationId: VER_1,
      workId: null,
      ownerWorkspaceId: WORKSPACE_ID,
      targetWorkRevision: parse(WorkRevision)(0),
      missionSnapshot: MISSION,
      verificationExecutionIds: [EXEC_1],
      triggerKind: "DeliveryGate",
      verificationTier: "Standard",
      changesetDigest: "sha256:digest-b",
    });
    const handler = makeConcludeVerificationHandler({
      verifications: {
        findById: (id) =>
          Effect.succeed(
            id === VER_1 ? Option.some(openWsVerification) : Option.none(),
          ),
        concludeIfOpen: (_id, verdict, summaryRef, _reason, criteriaResults) =>
          Effect.succeed(
            Option.some({
              ...openWsVerification,
              state: { status: "Concluded", verdict },
              summaryRef,
              ...(criteriaResults === undefined ? {} : { criteriaResults }),
            }),
          ),
      },
      evidence: {
        listByVerification: () =>
          Effect.succeed([
            {
              evidenceId: EVD_1,
              verificationId: VER_1,
              criterionId: "tests",
              kind: "ReproductionLog",
              artifactRef: null,
              observedEnvironmentRevision: null,
              recordedByExecutionId: EXEC_1,
              recordedAt: "2026-12-17T00:00:00.000Z",
            },
          ]),
      },
      works: {
        findById: () => Effect.succeed(Option.none()),
      },
    });

    const outcome = await runTx(
      handler.execute(
        {
          commandType: "ConcludeVerification",
          commandId: CMD_1,
          projectId: PROJECT_ID,
          actor: ACTOR,
          issuedAt: "2026-12-17T00:05:00.000Z",
          payload: {
            verificationId: VER_1,
            verdict: "Pass",
            summaryRef: "blob:sha256:summary",
            criteriaResults: [
              {
                criterionId: "tests",
                requirement: "Unit tests pass",
                required: true,
                verdict: "Pass",
                evidenceRefs: [EVD_1],
              },
            ],
          },
        },
        EXEC_CONTEXT,
      ),
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.result.state).toBe("Concluded");
      expect(outcome.value.result.verdict).toBe("Pass");
      expect(outcome.value.result.channel1Release).toBeNull();
      expect(outcome.value.result.wakeSignals).toEqual([]);
      expect(outcome.value.events[0]?.payload).toMatchObject({
        verificationId: VER_1,
        workId: null,
        verdict: "Pass",
      });
    }
  });

  it("WorkflowSignalConsumer ignores workId === null VerificationConcluded and enqueues P1 VERIFIER_FAIL IRQ on Work-bound Fail", async () => {
    const enqueuedIrqs: CpuIrqRecord[] = [];
    const wakeDeliveries: unknown[] = [];
    const consumer = makeWorkflowSignalConsumer({
      tx: {
        transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
          Effect.provideService(eff, TransactionScope, {
            session: { id: "tx-wf" },
          } as never),
      } as never,
      dependencies: {} as never,
      works: {
        findById: () =>
          Effect.succeed(
            Option.some({
              workId: WORK_ID,
              workspaceId: WORKSPACE_ID,
              revision: parse(WorkRevision)(1),
              lifecycle: "Open",
            }),
          ),
      } as never,
      workspaces: {
        findById: () => Effect.succeed(Option.some(ACTIVE_WORKSPACE)),
      } as never,
      executions: {} as never,
      messages: {} as never,
      inbox: {
        admitUpsert: () => Effect.void,
        listUnconsumed: () => Effect.succeed([]),
        currentSequence: () => Effect.succeed(1),
      } as never,
      waits: {
        findByWork: () => Effect.succeed(Option.none()),
        listActive: () => Effect.succeed([]),
        clear: () => Effect.void,
      } as never,
      scheduler: {
        reevaluate: (workspaceId: WorkspaceId, reason: unknown) =>
          Effect.sync(() => {
            wakeDeliveries.push({ workspaceId, reason });
            return { _tag: "Admitted" } as never;
          }),
      } as never,
      blockers: {} as never,
      cpuRuns: {
        findActiveByWorkspace: () =>
          Effect.succeed([
            {
              executionId: EXEC_1,
              workspaceId: WORKSPACE_ID,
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
      },
    });

    // 1. workId === null -> Ignored (handled by DeliveryGate, never crashes)
    const wsRes = await Effect.runPromise(
      consumer.consume([
        {
          eventId: "evt_1" as never,
          eventType: "VerificationConcluded",
          occurredAt: "2026-12-17T00:00:00.000Z",
          payload: {
            verificationId: VER_1,
            workId: null,
            targetWorkRevision: 0,
            verdict: "Fail",
            summaryRef: "blob:sha256:fail",
            criteriaResults: [],
            missionSnapshot: MISSION,
            snapshotStatus: "Available",
            conclusionReason: null,
          },
        },
      ]),
    );
    expect(wsRes[0]?._tag).toBe("Ignored");
    expect(enqueuedIrqs).toHaveLength(0);

    // 2. Work-bound Fail -> delivers wake AND enqueues P1 VERIFIER_FAIL IRQ
    const workRes = await Effect.runPromise(
      consumer.consume([
        {
          eventId: "evt_2" as never,
          eventType: "VerificationConcluded",
          occurredAt: "2026-12-17T00:01:00.000Z",
          payload: {
            verificationId: VER_2,
            workId: WORK_ID,
            targetWorkRevision: 1,
            verdict: "Fail",
            summaryRef: "blob:sha256:fail2",
            criteriaResults: [],
            missionSnapshot: MISSION,
            snapshotStatus: "Available",
            conclusionReason: null,
          },
        },
      ]),
    );
    expect(workRes[0]?._tag).toBe("Delivered");
    expect(wakeDeliveries.length).toBeGreaterThanOrEqual(1);
    expect(enqueuedIrqs).toHaveLength(1);
    expect(enqueuedIrqs[0]).toMatchObject({
      priority: 1,
      sourceKind: "VERIFIER_FAIL",
      workspaceId: WORKSPACE_ID,
      executionId: EXEC_1,
      originFrontierEpoch: 3,
      trust: { trustLevel: "CONTROL", externalTainted: false },
    });
  });

  it("enables TurnBudgetHandoff and wait_external recovery for tool-using RootConversation runs while keeping plain Q&A unchanged", () => {
    const msgId = parse(MessageId)("msg_01950000-0000-7000-8000-00000000a099");
    const convEpisode = {
      _tag: "ConversationResponseEpisode" as const,
      messageId: msgId,
      responseJobRevision: 1,
    };

    const plainChat = classifyWorkspaceRun({
      episode: convEpisode,
      hasToolProgress: false,
    });
    expect(plainChat.handoffOnTurnBudgetExhausted).toBe(false);
    expect(plainChat.allowAutoContinuation).toBe(false);

    const toolUsingChat = classifyWorkspaceRun({
      episode: convEpisode,
      hasToolProgress: true,
    });
    expect(toolUsingChat.handoffOnTurnBudgetExhausted).toBe(true);
    expect(toolUsingChat.allowAutoContinuation).toBe(true);

    const job: ConversationResponseJob = {
      messageId: msgId,
      projectId: PROJECT_ID,
      rootWorkspaceId: WORKSPACE_ID,
      state: {
        _tag: "Running" as const,
        attemptNo: 1,
        executionId: EXEC_1,
      },
      nextAttemptNo: 2,
      policyVersion: "conversation-retry-v1",
      providerReasoning: null,
      lastFailureClass: null,
      revision: 1,
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:01:00.000Z",
    };

    // Bounded TurnBudgetHandoff continuation under cap (10)
    const handoffDecision = decideConversationRecovery({
      job,
      attempts: [],
      settlement: turnBudgetHandoffSettlement(),
      responseBody: null,
      now: "2026-12-17T00:02:00.000Z",
      policy: CONVERSATION_RETRY_POLICY_V1,
    });
    expect(handoffDecision.nextState._tag).toBe("RetryScheduled");
    expect(handoffDecision.failureFingerprint).toBe(
      TURN_BUDGET_HANDOFF_FINGERPRINT,
    );

    // Exhausted cap -> NeedsAttention
    const cappedDecision = decideConversationRecovery({
      job,
      attempts: Array.from(
        { length: MAX_CONVERSATION_TURN_BUDGET_HANDOFFS },
        (_, i) => ({
          messageId: job.messageId,
          attemptNo: i + 1,
          executionId: EXEC_1,
          admittedAt: "2026-12-17T00:00:00.000Z",
          settledAt: "2026-12-17T00:01:00.000Z",
          settlementKind: "Interrupted",
          policyVersion: "conversation-retry-v1",
          failureClass: null,
          failureFingerprint: TURN_BUDGET_HANDOFF_FINGERPRINT,
          retryDecision: {
            _tag: "RetryAt" as const,
            nextEligibleAt: job.updatedAt,
          },
        }),
      ),
      settlement: turnBudgetHandoffSettlement(),
      responseBody: null,
      now: "2026-12-17T00:02:00.000Z",
      policy: CONVERSATION_RETRY_POLICY_V1,
    });
    expect(cappedDecision.nextState._tag).toBe("NeedsAttention");

    // wait_external lease-releasing Yielded settlement
    const waitExternalDecision = decideConversationRecovery({
      job,
      attempts: [],
      settlement: {
        _tag: "Completed",
        result: {
          _tag: "Yielded",
          reason: "wait_external",
          waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
        },
      },
      responseBody: null,
      now: "2026-12-17T00:02:00.000Z",
      policy: CONVERSATION_RETRY_POLICY_V1,
    });
    expect(waitExternalDecision.nextState._tag).toBe("RetryScheduled");
    expect(waitExternalDecision.failureFingerprint).toBe(
      WAIT_EXTERNAL_YIELDED_FINGERPRINT,
    );
  });
});

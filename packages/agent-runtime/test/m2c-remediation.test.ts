import {
  type Actor,
  type AgentExecutionState,
  type CommandSubmissionContext,
  ContextEpochNumber,
  type DomainEvent,
  type EventSequence,
  type Execution,
  ExecutionId,
  type LeaseGeneration,
  MessageId,
  makeWorkspacePolicy,
  type Principal,
  ProjectId,
  type ProviderTurnId,
  parse,
  providerTurnInferenceId,
  providerTurnOverflowReplacementId,
  providerTurnSummaryCompactionId,
  type ResourceBoundaryRevision,
  type ResponsibilityRevision,
  type Revision,
  type Session,
  SessionId,
  type Work,
  WorkId,
  type WorkRevision,
  type Workspace,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import {
  type ControlBasis,
  ModelContext,
  type ModelContextManifest,
  type PrepareTurnInput,
  type ResolvedTurnProfile,
  TurnProfileResolver,
} from "@arbor/model-context";
import {
  type AgentLoopStepActionRecord,
  type AgentLoopStepFence,
  type AgentLoopStepProviderTurnLink,
  type AgentLoopStepRecord,
  type AgentLoopStepStoreService,
  ConversationAttemptStore,
  type ConversationCheckpointStoreService,
  ConversationResponseJobStore,
  DecisionRequestStore,
  DomainEventJournal,
  type DomainEventJournalService,
  ExecutionRepository,
  FinOpsBudgetReadPort,
  type FinOpsBudgetReadPortService,
  HumanMessageStore,
  LocalPlanStore,
  type ModelCapability,
  type PortableInputItem,
  type PortableModelRequestV2,
  type ProviderRunResult,
  type ProviderRuntimeService,
  type ProviderTurnStoreService,
  RecoveryAttentionFactStore,
  type SessionEntryRecord,
  type SessionRepositoryService,
  type SettledProviderTurnResult,
  sha256Hex,
  type TransactionOperationalFailure,
  type TransactionPortService,
  TransactionScope,
  type WorkRepositoryService,
  WorkspaceKnowledgePort,
  WorkspacePlacementPort,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { executeAgentLoopActions } from "../src/agent-loop-actions.js";
import { recoverAgentLoopFrontier } from "../src/agent-loop-driver/recovery.js";
import { fnv1aHash } from "../src/agent-loop-step-recovery.js";
import {
  belongsToConversationExecution,
  belongsToDecisionExecution,
} from "../src/checkpoint/conversation/evidence.js";
import {
  boundCompactionInputItems,
  runSummaryCompaction,
} from "../src/compaction-coordinator.js";
import { makeControlToolRegistry } from "../src/control.js";
import { processSuccessfulProviderResult } from "../src/decision/provider/result.js";
import { resolveExecutionReasoningEffort } from "../src/decision/reasoning-effort.js";
import { recoverWorkOverflow } from "../src/decision/recovery/work-overflow.js";
import { runModelDecision } from "../src/model-decision.js";

const NOW = "2026-12-06T18:00:00.000Z";
const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-000000000001");
const WORKSPACE_ID = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000002",
);
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-000000000003");
const USER_ID = "usr_01960000-0000-7000-8000-000000000004" as Principal;
const WORK_ID = parse(WorkId)("wrk_01960000-0000-7000-8000-000000000005");
const MESSAGE_ID = parse(MessageId)("msg_01960000-0000-7000-8000-000000000006");
const EXECUTION_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000007",
);

const CAPABILITY: ModelCapability = {
  modelRef: "gpt-5.4",
  family: "openai",
  contextWindow: 128_000,
  outputCeiling: 8_192,
  toolProtocol: "openai-responses",
  portableRequestCompatibility: {
    operationKinds: ["Inference"],
    inputItemKinds: [
      "Message",
      "ToolCall",
      "ToolResult",
      "ControlResult",
      "ContextUpdate",
    ],
  },
};

const CONTROL_BASIS: ControlBasis = {
  projectPolicyRevision: 1,
  workspacePolicyRevision: 1,
  responsibilityRevision: 1,
  resourceBoundaryRevision: 1,
  authorizationDigest: "auth-m2c",
  environmentRevision: "env-m2c",
};

const FENCE: AgentLoopStepFence = {
  executionId: EXECUTION_ID,
  workerId: "worker-m2c",
  workerIncarnationId: "wic-m2c",
  fencingGeneration: 1 as LeaseGeneration,
};

const TX: TransactionPortService = {
  transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
    Effect.provideService(body, TransactionScope, {
      session: { id: "test-tx" },
    }) as Effect.Effect<
      A,
      E | TransactionOperationalFailure,
      Exclude<R, TransactionScope>
    >,
};

const makeWorkExecution = (executionId = EXECUTION_ID): Execution => ({
  executionId,
  projectId: PROJECT_ID,
  workspaceId: WORKSPACE_ID,
  binding: workspaceEpisodeExecution(WORKSPACE_ID, {
    _tag: "WorkEpisode",
    workId: WORK_ID,
    targetWorkRevision: 1 as WorkRevision,
  }),
  sessionId: SESSION_ID,
  admittedAt: NOW,
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
});

const makeConversationExecution = (executionId = EXECUTION_ID): Execution => ({
  executionId,
  projectId: PROJECT_ID,
  workspaceId: WORKSPACE_ID,
  binding: workspaceEpisodeExecution(WORKSPACE_ID, {
    _tag: "ConversationResponseEpisode",
    messageId: MESSAGE_ID,
    responseJobRevision: 1,
  }),
  sessionId: SESSION_ID,
  admittedAt: NOW,
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
});

const makeWorkspace = (): Workspace => ({
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  parentWorkspaceId: null,
  name: "root",
  responsibilityDefinition: {
    purpose: "Implement M2C",
    scope: "packages/agent-runtime",
    doneCriteria: ["Tests pass"],
  } as unknown as Workspace["responsibilityDefinition"],
  responsibilityRevision: 1 as ResponsibilityRevision,
  resourceBoundary: {
    basisResponsibilityRevision: 1 as ResponsibilityRevision,
    addresses: [{ _tag: "FileTree", rootPath: "/tmp/arbor-m2c" }],
  } as unknown as Workspace["resourceBoundary"],
  resourceBoundaryRevision: 1 as ResourceBoundaryRevision,
  agentBinding: {
    _tag: "ResponsibilityBound",
    workspaceId: WORKSPACE_ID,
    responsibilityRevision: 1 as ResponsibilityRevision,
  } as unknown as Workspace["agentBinding"],
  primarySessionId: SESSION_ID,
  currentWorkId: WORK_ID,
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: 1 as Revision,
  revision: 1 as Revision,
  lifecycle: "Active",
  isolationRoot: {
    _tag: "ProjectRootDirect",
    projectPath: "/tmp/arbor-m2c",
  } as unknown as Workspace["isolationRoot"],
});

const makeWork = (): Work => ({
  workId: WORK_ID,
  projectId: PROJECT_ID,
  workspaceId: WORKSPACE_ID,
  objective: "Test M2C remediation",
  why: "Verify M2C",
  constraints: [],
  completionExpectation: "All M2C tests pass",
  verificationMission: {
    goal: "Verify M2C",
    criteria: [
      { criterionId: "c1", requirement: "Tests pass", required: true },
    ],
    riskRequirements: [],
  },
  provenance: {
    predecessorWorkId: null,
    reason: "Initial M2C work",
  },
  lifecycle: "Open",
  revision: 1 as WorkRevision,
});

const makeAgentExecutionState = (
  executionId = EXECUTION_ID,
): AgentExecutionState => ({
  executionId,
  wakeReason: {
    _tag: "Initial",
  } as unknown as AgentExecutionState["wakeReason"],
  currentMode: null,
  activeSkillRefs: [],
  turnNo: 0,
  recentDirectiveRefs: [],
  recentActionFingerprints: [],
  episode: {
    _tag: "WorkEpisode",
    workId: WORK_ID,
    targetWorkRevision: 1 as WorkRevision,
  },
  updatedAt: NOW,
});

const makeSession = (): Session => ({
  sessionId: SESSION_ID,
  binding: { _tag: "WorkspacePrimary", workspaceId: WORKSPACE_ID },
  contextEpoch: parse(ContextEpochNumber)(1),
  entries: [],
  checkpoints: [],
  providerContinuation: { state: null },
  modelContinuation: null,
});

const makeModelContextManifest = (
  providerTurnId: ProviderTurnId,
  overrides?: Partial<ModelContextManifest>,
): ModelContextManifest => ({
  providerTurnId,
  executionId: EXECUTION_ID,
  sessionId: SESSION_ID,
  contextEpoch: parse(ContextEpochNumber)(1),
  modelRef: "gpt-5.4",
  instructionFragments: [],
  contextRefs: [],
  skillRefs: [],
  toolRefs: [],
  toolRoutes: [],
  outputContractRef: "agent-step-decision-v1",
  budgetDecision: { maxOutputTokens: 512 },
  compiledRequestHash: "req-hash-1",
  controlBasis: CONTROL_BASIS,
  operationKind: "Inference",
  resolvedModelBindingFingerprint: "fp-m2c",
  ...overrides,
});

const makePortableRequest = (
  operationKind: PortableModelRequestV2["operationKind"] = "Inference",
): PortableModelRequestV2 => ({
  requestVersion: 2,
  operationKind,
  modelRef: "gpt-5.4",
  instructions: [
    {
      slotId: "system",
      authorityRole: "A0",
      text: "Follow contract",
      trust: "CanonicalInstruction",
    },
  ],
  inputItems: [
    {
      _tag: "Message",
      role: "user",
      text: "hello",
    },
  ],
  toolDefinitions: [],
  outputContractRef: "agent-step-decision-v1",
  budget: { maxOutputTokens: 512 },
  cacheHints: [],
});

const makeInMemoryLoopSteps = () => {
  const steps = new Map<string, AgentLoopStepRecord>();
  const actions = new Map<string, AgentLoopStepActionRecord>();
  const key = (id: {
    executionId: string;
    logicalStepNo: number;
    repairAttempt: number;
  }) => `${id.executionId}:${id.logicalStepNo}:${id.repairAttempt}`;
  const actionKey = (id: {
    executionId: string;
    logicalStepNo: number;
    repairAttempt: number;
    actionIndex: number;
  }) =>
    `${id.executionId}:${id.logicalStepNo}:${id.repairAttempt}:${id.actionIndex}`;

  const store: AgentLoopStepStoreService = {
    isAvailable: () => Effect.succeed(true),
    findCurrent: () => Effect.succeed(Option.none()),
    findProviderTurnLinkByProviderTurnId: () => Effect.succeed(Option.none()),
    createPrepared: (record) =>
      Effect.sync(() => {
        steps.set(key(record.identity), record);
        return record;
      }),
    find: (identity) =>
      Effect.sync(() => {
        const hit = steps.get(key(identity));
        return hit === undefined ? Option.none() : Option.some(hit);
      }),
    listByExecution: (executionId) =>
      Effect.sync(() =>
        [...steps.values()].filter(
          (step) => step.identity.executionId === executionId,
        ),
      ),
    transition: (input) =>
      Effect.sync(() => {
        steps.set(key(input.identity), input.next);
        return input.next;
      }),
    createAction: (record) =>
      Effect.sync(() => {
        actions.set(
          actionKey({
            ...record.identity,
            actionIndex: record.actionIndex,
          }),
          record,
        );
        return record;
      }),
    transitionAction: (input) =>
      Effect.sync(() => {
        actions.set(
          actionKey({
            ...input.identity,
            actionIndex: input.actionIndex,
          }),
          input.next,
        );
        return input.next;
      }),
    listActions: (identity) =>
      Effect.sync(() =>
        [...actions.values()]
          .filter(
            (action) =>
              action.identity.executionId === identity.executionId &&
              action.identity.logicalStepNo === identity.logicalStepNo &&
              action.identity.repairAttempt === identity.repairAttempt,
          )
          .sort((a, b) => a.actionIndex - b.actionIndex),
      ),
    ensureSuccessor: (_predecessorIdentity, nextRecord) =>
      Effect.sync(() => {
        steps.set(key(nextRecord.identity), nextRecord as AgentLoopStepRecord);
        return nextRecord as AgentLoopStepRecord;
      }),
    ensureProviderTurnLink: (record) => Effect.succeed(record),
    listProviderTurnLinks: () => Effect.succeed([]),
  };
  return { store, steps, actions };
};

const makeDecisionContextLayers = (options?: {
  readonly onPrepareTurn?: (input: PrepareTurnInput) => void;
  readonly finOpsBudget?: FinOpsBudgetReadPortService;
  readonly journal?: DomainEventJournalService;
}) => {
  const baseLayer = Layer.mergeAll(
    Layer.succeed(ModelContext, {
      prepareTurn: (input: PrepareTurnInput) =>
        Effect.sync(() => {
          options?.onPrepareTurn?.(input);
          return {
            _tag: "Ready" as const,
            turn: {
              request: makePortableRequest(),
              compiledRequestHash: "req-hash-1",
              toolRoutes: [],
              manifest: makeModelContextManifest(
                providerTurnInferenceId(EXECUTION_ID, 0),
              ),
            },
          };
        }),
    }),
    Layer.succeed(TurnProfileResolver, {
      resolve: () =>
        Effect.succeed({
          purpose: "WorkspaceWork",
          profileVersion: "turn-profile-v1",
          outputContractRef: "agent-step-decision-v1",
          executableTools: [],
          controlTools: [],
          contextPolicyRef: "default",
          fingerprint: "tp-fp",
        } satisfies ResolvedTurnProfile),
    }),
    Layer.succeed(DecisionRequestStore, {
      findCurrentByExecution: () => Effect.succeed(Option.none()),
      findByExecutionAndTurn: () => Effect.succeed(Option.none()),
      persistPrepared: () => Effect.void,
      markSubmitted: () => Effect.void,
      markSettled: () => Effect.void,
      listByExecution: () => Effect.succeed([]),
    } as never),
    Layer.succeed(LocalPlanStore, {
      findByWork: () => Effect.succeed(Option.none()),
    } as never),
    Layer.succeed(WorkspaceKnowledgePort, {
      load: () => Effect.succeed({ entries: [], fingerprint: "fp-k" }),
    } as never),
    Layer.succeed(WorkspacePlacementPort, {
      list: () =>
        Effect.succeed({
          current: null,
          directChildren: [],
          inFlightFormations: [],
          nextCursor: null,
          fingerprint: "fp-p",
        }),
    } as never),
    Layer.succeed(RecoveryAttentionFactStore, {
      listOpenByWork: () => Effect.succeed([]),
      listOpenByExecution: () => Effect.succeed([]),
    } as never),
    Layer.succeed(HumanMessageStore, {
      findById: () => Effect.succeed(Option.none()),
      listRecentByWorkspace: () => Effect.succeed([]),
    } as never),
    Layer.succeed(ConversationResponseJobStore, {
      findByMessageId: () => Effect.succeed(Option.none()),
      findCurrentByExecution: () => Effect.succeed(Option.none()),
    } as never),
    Layer.succeed(ConversationAttemptStore, {
      listByMessage: () => Effect.succeed([]),
    } as never),
    Layer.succeed(ExecutionRepository, {
      findById: () => Effect.succeed(Option.none()),
    } as never),
  );

  if (options?.finOpsBudget !== undefined && options.journal !== undefined) {
    return Layer.mergeAll(
      baseLayer,
      Layer.succeed(FinOpsBudgetReadPort, options.finOpsBudget),
      Layer.succeed(DomainEventJournal, options.journal),
    );
  }
  if (options?.finOpsBudget !== undefined) {
    return Layer.merge(
      baseLayer,
      Layer.succeed(FinOpsBudgetReadPort, options.finOpsBudget),
    );
  }
  if (options?.journal !== undefined) {
    return Layer.merge(
      baseLayer,
      Layer.succeed(DomainEventJournal, options.journal),
    );
  }
  return baseLayer;
};

describe("M2C Agent Runtime Remediation", () => {
  it("R2.4c: halts pre-turn admission when FinOpsBudgetReadPort reports an exceeded budget", async () => {
    const execution = makeWorkExecution();
    const { store: loopStepsStore, steps } = makeInMemoryLoopSteps();
    let providerCalled = 0;

    const providerRuntime: ProviderRuntimeService = {
      runTurn: () =>
        Effect.sync(() => {
          providerCalled += 1;
          return {
            attemptNo: 1,
            events: [],
            retryDecisions: [],
          };
        }),
    };

    const sessions: SessionRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeSession())),
      listRecentEntries: () => Effect.succeed([]),
      listWorkActiveFrontier: () => Effect.succeed([]),
      supportsTypedTimeline: () => Effect.succeed(true),
      appendEntryIdempotent: () => Effect.succeed({ inserted: true } as never),
    } as never;

    const works: WorkRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeWork())),
    } as never;

    const workspaces: WorkspaceRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeWorkspace())),
    } as never;

    const finOpsBudget: FinOpsBudgetReadPortService = {
      readBudgetCapSettings: () =>
        Effect.succeed({
          maxWorkCostUsd: 1,
          maxDailyCostUsd: 10,
          maxWorkTokens: 1_000,
          warningRatio: 0.8,
        }),
      readUsageTotals: () =>
        Effect.succeed({
          workTokens: 1_500,
          workCostUsd: 0.5,
          dailyCostUsd: 0.5,
          projectTokens: 1_500,
          projectCostUsd: 0.5,
          workspaceTokens: 1_500,
          workspaceCostUsd: 0.5,
        }),
      readBudgetSnapshot: () =>
        Effect.succeed({
          settings: {
            maxWorkCostUsd: 1,
            maxDailyCostUsd: 10,
            maxWorkTokens: 1_000,
            warningRatio: 0.8,
          },
          usage: {
            workTokens: 1_500,
            workCostUsd: 0.5,
            dailyCostUsd: 0.5,
            projectTokens: 1_500,
            projectCostUsd: 0.5,
            workspaceTokens: 1_500,
            workspaceCostUsd: 0.5,
          },
        }),
    };

    const outcome = await Effect.runPromise(
      runModelDecision(
        {
          input: {
            execution,
            agentExecutionState: makeAgentExecutionState(),
          },
          capability: CAPABILITY,
          currentControlBasis: () => Effect.succeed(CONTROL_BASIS),
          providerRuntime,
          tx: TX,
          loopSteps: loopStepsStore,
          loopStepFence: FENCE,
          sessions,
          works,
          workspaces,
          options: {},
          admitProviderTurn: () =>
            Effect.succeed({
              activity: {} as never,
              decision: "Continue" as const,
            }),
          completeProviderTurn: () => Effect.succeed("Continue" as const),
          failure: (cause) => cause as never,
          now: () => Effect.succeed(NOW),
        },
        0,
      ).pipe(Effect.provide(makeDecisionContextLayers({ finOpsBudget }))),
    );

    expect(providerCalled).toBe(0);
    expect(outcome._tag).toBe("Settle");
    if (outcome._tag === "Settle") {
      expect(outcome.settlement).toEqual({
        _tag: "Interrupted",
        result: {
          _tag: "ControlledInterruption",
          reason: "RuntimeSafetyStop",
        },
      });
    }
    const persisted = [...steps.values()][0];
    expect(persisted?.state).toBe("SettlementProposed");
  });

  it("R2.4c: proceeds normally when FinOpsBudgetReadPort is not provided", async () => {
    const execution = makeWorkExecution();
    let providerCalled = 0;

    const providerRuntime: ProviderRuntimeService = {
      runTurn: () =>
        Effect.sync(() => {
          providerCalled += 1;
          return {
            attemptNo: 1,
            events: [
              {
                _tag: "TextDelta" as const,
                text: '{"assistantText":"done","toolInvocations":[]}',
              },
            ],
            retryDecisions: [],
          };
        }),
    };

    const sessions: SessionRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeSession())),
      listRecentEntries: () => Effect.succeed([]),
      listWorkActiveFrontier: () => Effect.succeed([]),
      supportsTypedTimeline: () => Effect.succeed(true),
      appendEntryIdempotent: () => Effect.succeed({ inserted: true } as never),
    } as never;

    const works: WorkRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeWork())),
    } as never;

    const workspaces: WorkspaceRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeWorkspace())),
    } as never;

    const outcome = await Effect.runPromise(
      runModelDecision(
        {
          input: {
            execution,
            agentExecutionState: makeAgentExecutionState(),
          },
          capability: CAPABILITY,
          currentControlBasis: () => Effect.succeed(CONTROL_BASIS),
          providerRuntime,
          tx: TX,
          sessions,
          works,
          workspaces,
          options: {},
          admitProviderTurn: () =>
            Effect.succeed({
              activity: {} as never,
              decision: "Continue" as const,
            }),
          completeProviderTurn: () => Effect.succeed("Continue" as const),
          failure: (cause) => cause as never,
          now: () => Effect.succeed(NOW),
        },
        0,
      ).pipe(Effect.provide(makeDecisionContextLayers())),
    );

    expect(providerCalled).toBe(1);
    expect(outcome._tag).toBe("Ready");
  });

  it("R3.4: resolves reasoningEffort from HumanMessageSubmitted and latest WorkSteered/WorkAmended and forwards into PrepareTurnInput", async () => {
    const makeJournal = (
      events: ReadonlyArray<DomainEvent<unknown>>,
    ): DomainEventJournalService => ({
      append: () => Effect.succeed(events[0] as DomainEvent<unknown>),
      appendReturningIds: () => Effect.succeed([]),
      readAfter: (_projectId, afterSequence) =>
        Effect.succeed(
          events.filter((event) => event.sequence > afterSequence),
        ),
      readAfterRaw: () => Effect.succeed([]),
      decodeRaw: () => Effect.die("unused"),
      lastSequence: () =>
        Effect.succeed(events.at(-1)?.sequence ?? (0 as EventSequence)),
    });

    const workEvents: DomainEvent<unknown>[] = [
      {
        eventId: "evt_01960000-0000-7000-8000-000000000101" as never,
        projectId: PROJECT_ID,
        sequence: 1 as EventSequence,
        eventType: "WorkSteered",
        eventVersion: 1,
        aggregateRef: WORK_ID,
        payload: {
          workId: WORK_ID,
          instruction: "be concise",
          reasoningEffort: "low",
        },
        actor: USER_ID as unknown as Actor,
        occurredAt: NOW,
      },
      {
        eventId: "evt_01960000-0000-7000-8000-000000000102" as never,
        projectId: PROJECT_ID,
        sequence: 2 as EventSequence,
        eventType: "WorkAmended",
        eventVersion: 1,
        aggregateRef: WORK_ID,
        payload: {
          workId: WORK_ID,
          goal: "think deeply",
          reasoningEffort: "xhigh",
        },
        actor: USER_ID as unknown as Actor,
        occurredAt: NOW,
      },
    ];

    const convEvents: DomainEvent<unknown>[] = [
      {
        eventId: "evt_01960000-0000-7000-8000-000000000103" as never,
        projectId: PROJECT_ID,
        sequence: 1 as EventSequence,
        eventType: "HumanMessageSubmitted",
        eventVersion: 1,
        aggregateRef: MESSAGE_ID,
        payload: {
          messageId: MESSAGE_ID,
          content: "explain",
          reasoningEffort: "high",
        },
        actor: USER_ID as unknown as Actor,
        occurredAt: NOW,
      },
    ];

    const resolvedWork = await Effect.runPromise(
      resolveExecutionReasoningEffort({
        execution: makeWorkExecution(),
        tx: TX,
        journal: makeJournal(workEvents),
      }),
    );
    expect(resolvedWork).toBe("xhigh");

    const resolvedConv = await Effect.runPromise(
      resolveExecutionReasoningEffort({
        execution: makeConversationExecution(),
        tx: TX,
        journal: makeJournal(convEvents),
      }),
    );
    expect(resolvedConv).toBe("high");

    let capturedReasoningEffort: unknown;
    const providerRuntime: ProviderRuntimeService = {
      runTurn: () =>
        Effect.succeed({
          attemptNo: 1,
          events: [
            {
              _tag: "TextDelta" as const,
              text: '{"assistantText":"ok","toolInvocations":[]}',
            },
          ],
          retryDecisions: [],
        }),
    };

    const sessions: SessionRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeSession())),
      listRecentEntries: () => Effect.succeed([]),
      listWorkActiveFrontier: () => Effect.succeed([]),
      supportsTypedTimeline: () => Effect.succeed(true),
      appendEntryIdempotent: () => Effect.succeed({ inserted: true } as never),
    } as never;

    await Effect.runPromise(
      runModelDecision(
        {
          input: {
            execution: makeWorkExecution(),
            agentExecutionState: makeAgentExecutionState(),
          },
          capability: CAPABILITY,
          currentControlBasis: () => Effect.succeed(CONTROL_BASIS),
          providerRuntime,
          tx: TX,
          sessions,
          works: {
            findById: () => Effect.succeed(Option.some(makeWork())),
          } as never,
          workspaces: {
            findById: () => Effect.succeed(Option.some(makeWorkspace())),
          } as never,
          options: {},
          admitProviderTurn: () =>
            Effect.succeed({
              activity: {} as never,
              decision: "Continue" as const,
            }),
          completeProviderTurn: () => Effect.succeed("Continue" as const),
          failure: (cause) => cause as never,
          now: () => Effect.succeed(NOW),
        },
        0,
      ).pipe(
        Effect.provide(
          makeDecisionContextLayers({
            journal: makeJournal(workEvents),
            onPrepareTurn: (prepareInput) => {
              capturedReasoningEffort = prepareInput.reasoningEffort;
            },
          }),
        ),
      ),
    );

    expect(capturedReasoningEffort).toBe("xhigh");
  });

  it("R5.5: boundCompactionInputItems preserves checkpoints, keeps valid JSON in ToolCalls, and fits budget", () => {
    const oversizedItems: PortableInputItem[] = [
      {
        _tag: "CompactionCheckpoint",
        implementation: "Summary",
        fromEpoch: parse(ContextEpochNumber)(1),
        toEpoch: parse(ContextEpochNumber)(2),
        retainedFrontierRef: "frontier-1",
        summaryText: "prior summary",
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        _tag: "Message" as const,
        role: "user" as const,
        text: `item-${idx} ${"x".repeat(800)}`,
      })),
      {
        _tag: "ToolCall",
        callRef: "call_big",
        toolName: "read_file",
        argumentsJson: JSON.stringify({
          path: "/tmp/file",
          payload: "y".repeat(4000),
        }),
      },
    ];

    const bounded = boundCompactionInputItems(oversizedItems, 1200);
    expect(bounded[0]).toEqual({
      _tag: "CompactionCheckpoint",
      implementation: "Summary",
      fromEpoch: parse(ContextEpochNumber)(1),
      toEpoch: parse(ContextEpochNumber)(2),
      retainedFrontierRef: "frontier-1",
      summaryText: "prior summary",
    });
    const toolCall = bounded.find((item) => item._tag === "ToolCall");
    if (toolCall !== undefined && toolCall._tag === "ToolCall") {
      expect(() => JSON.parse(toolCall.argumentsJson)).not.toThrow();
    }
    const totalChars = bounded.reduce(
      (acc, item) => acc + JSON.stringify(item).length,
      0,
    );
    expect(totalChars).toBeLessThanOrEqual(1200 * 4 + 256);
  });

  it("R5.5: runSummaryCompaction propagates cancellationSignal and returns SafetyStop on SettledFailure", async () => {
    let seenSignal: unknown;
    const signal = { isCancelled: false, cancel: () => undefined } as never;
    const summaryTurnId = providerTurnSummaryCompactionId(
      EXECUTION_ID,
      1,
      parse(ContextEpochNumber)(1),
    );

    const providerTurns: ProviderTurnStoreService = {
      findSettledResult: () =>
        Effect.succeed({
          _tag: "SettledFailure" as const,
          turn: {
            providerTurnId: summaryTurnId,
            executionId: EXECUTION_ID,
            sessionId: SESSION_ID,
            contextEpoch: parse(ContextEpochNumber)(1),
            attemptNo: 1,
            modelRef: "gpt-5.4",
            outputContractRef: "compaction-result-v1",
            compiledRequestHash: "h",
            bindingFingerprint: "fp",
          },
          failureKind: "ProviderUnavailable" as const,
        } as unknown as SettledProviderTurnResult),
    } as never;

    const result = await Effect.runPromise(
      runSummaryCompaction(
        {
          execution: makeWorkExecution(),
          logicalStepNo: 1,
          currentEpoch: parse(ContextEpochNumber)(1),
          modelRef: "gpt-5.4",
          bindingFingerprint: "fp",
          inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
          cancellationSignal: signal,
          fence: FENCE,
        },
        {
          providerRuntime: {
            runTurn: (turnInput) =>
              Effect.sync(() => {
                seenSignal = turnInput.cancellationSignal;
                return {
                  attemptNo: 1,
                  events: [],
                  retryDecisions: [],
                };
              }),
          },
          providerTurns,
          sessions: {} as never,
          tx: TX,
        },
      ),
    );

    expect(result._tag).toBe("SafetyStop");
    expect(seenSignal).toBeUndefined(); // settled failure short-circuits before runTurn

    // Also verify live runTurn path forwards cancellationSignal
    let liveSignal: unknown;
    await Effect.runPromise(
      Effect.flip(
        runSummaryCompaction(
          {
            execution: makeWorkExecution(),
            logicalStepNo: 2,
            currentEpoch: parse(ContextEpochNumber)(1),
            modelRef: "gpt-5.4",
            bindingFingerprint: "fp",
            inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
            cancellationSignal: signal,
            fence: FENCE,
          },
          {
            providerRuntime: {
              runTurn: (turnInput) =>
                Effect.suspend(() => {
                  liveSignal = turnInput.cancellationSignal;
                  return Effect.fail({
                    _tag: "ProviderExecutionCancelled",
                  } as never);
                }),
            },
            sessions: {} as never,
            tx: TX,
          },
        ),
      ),
    );
    expect(liveSignal).toBe(signal);
  });

  it("R5.5: recoverWorkOverflow handles SettledFailure compaction receipt cleanly", async () => {
    const { store: loopSteps, steps } = makeInMemoryLoopSteps();
    const epoch = parse(ContextEpochNumber)(1);
    const inferenceTurnId = providerTurnInferenceId(EXECUTION_ID, 1);
    const compactionTurnId = providerTurnSummaryCompactionId(
      EXECUTION_ID,
      1,
      epoch,
    );

    const step: AgentLoopStepRecord = {
      identity: {
        executionId: EXECUTION_ID,
        logicalStepNo: 1,
        repairAttempt: 0,
      },
      providerTurnId: inferenceTurnId,
      state: "Prepared",
      nextActionIndex: 0,
      revision: 1,
      updatedAt: NOW,
    };
    steps.set(`${EXECUTION_ID}:1:0`, step);

    const providerTurns: ProviderTurnStoreService = {
      findSettledResult: (turnId: ProviderTurnId) =>
        Effect.succeed(
          turnId === inferenceTurnId
            ? ({
                _tag: "SettledFailure",
                turn: {
                  providerTurnId: inferenceTurnId,
                  executionId: EXECUTION_ID,
                  sessionId: SESSION_ID,
                  contextEpoch: epoch,
                  attemptNo: 1,
                  modelRef: "gpt-5.4",
                  outputContractRef: "agent-step-decision-v1",
                  compiledRequestHash: "h1",
                  bindingFingerprint: "fp",
                },
                failureKind: "ContextLimitExceeded",
              } as unknown as SettledProviderTurnResult)
            : ({
                _tag: "SettledFailure",
                turn: {
                  providerTurnId: compactionTurnId,
                  executionId: EXECUTION_ID,
                  sessionId: SESSION_ID,
                  contextEpoch: epoch,
                  attemptNo: 1,
                  modelRef: "gpt-5.4",
                  outputContractRef: "compaction-result-v1",
                  compiledRequestHash: "h2",
                  bindingFingerprint: "fp",
                },
                failureKind: "ProviderUnavailable",
              } as unknown as SettledProviderTurnResult),
        ),
      findManifestByTurn: () => Effect.succeed(null),
    } as never;

    const outcome = await Effect.runPromise(
      recoverWorkOverflow(
        {
          input: {
            execution: makeWorkExecution(),
            agentExecutionState: makeAgentExecutionState(),
          },
          capability: CAPABILITY,
          tx: TX,
          loopSteps,
          loopStepFence: FENCE,
          providerTurns,
          sessions: {} as never,
          options: {},
          now: () => Effect.succeed(NOW),
        },
        {
          turn: 1,
          loopStepIdentity: step.identity,
          loopStep: step,
          originalInference: {
            _tag: "SettledFailure",
            turn: {
              providerTurnId: inferenceTurnId,
              executionId: EXECUTION_ID,
              sessionId: SESSION_ID,
              contextEpoch: epoch,
              attemptNo: 1,
              modelRef: "gpt-5.4",
              outputContractRef: "agent-step-decision-v1",
              compiledRequestHash: "h1",
              bindingFingerprint: "fp",
            },
            failureKind: "ContextLimitExceeded",
          } as unknown as Extract<
            SettledProviderTurnResult,
            { _tag: "SettledFailure" }
          >,
          providerTurnLinks: [
            {
              identity: step.identity,
              overflowOrdinal: 0,
              role: "Inference",
              providerTurnId: inferenceTurnId,
              contextEpoch: epoch,
              state: "SettledFailure",
              createdAt: NOW,
            },
            {
              identity: step.identity,
              overflowOrdinal: 0,
              role: "OverflowCompaction",
              providerTurnId: compactionTurnId,
              predecessorProviderTurnId: inferenceTurnId,
              contextEpoch: epoch,
              state: "Prepared",
              createdAt: NOW,
            },
          ],
          inferenceLinks: [
            {
              identity: step.identity,
              overflowOrdinal: 0,
              role: "Inference",
              providerTurnId: inferenceTurnId,
              contextEpoch: epoch,
              state: "SettledFailure",
              createdAt: NOW,
            },
          ],
          compactionLinks: [
            {
              identity: step.identity,
              overflowOrdinal: 0,
              role: "OverflowCompaction",
              providerTurnId: compactionTurnId,
              predecessorProviderTurnId: inferenceTurnId,
              contextEpoch: epoch,
              state: "Prepared",
              createdAt: NOW,
            },
          ],
          replacementLinks: [],
          overflow: {
            overflowRecoveryAttempt: 0,
            replayPersistedContextLimit: false,
            resumeOverflowCompactionProviderTurnId: undefined,
            resumeOverflowNativeCompaction: false,
            resumeOverflowNativeCompactionInput: undefined,
            overflowReplacementProviderTurnId: undefined,
          },
          currentBindingFingerprint: "fp",
          providerNativeSupported: false,
          compactionDependencies: {
            providerRuntime: { runTurn: () => Effect.die("unused") },
            sessions: {} as never,
            tx: TX,
          },
          readExecutionTimeline: () => Effect.succeed([]),
          loadWorkCompactionPinning: () =>
            Effect.succeed({
              pinnedInstructions: [],
              pinnedInstructionFragments: [],
            }),
        },
      ),
    );

    expect(outcome._tag).toBe("Complete");
    if (outcome._tag === "Complete") {
      expect(outcome.outcome._tag).toBe("Settle");
    }
    expect(steps.get(`${EXECUTION_ID}:1:0`)?.state).toBe("SettlementProposed");
  });

  it("R5.5: recoverAgentLoopFrontier supports CompactionSummary (compaction-result-v1) overflow chains", async () => {
    const epoch = parse(ContextEpochNumber)(1);
    const compactionEpoch = parse(ContextEpochNumber)(2);
    const inferenceTurnId = providerTurnInferenceId(EXECUTION_ID, 0);
    const compactionTurnId = providerTurnSummaryCompactionId(
      EXECUTION_ID,
      0,
      epoch,
    );
    const replacementTurnId = providerTurnOverflowReplacementId(
      EXECUTION_ID,
      0,
    );
    const summaryText = "concise summary";
    const summaryRef = `summary:${sha256Hex(summaryText)}`;

    const step: AgentLoopStepRecord = {
      identity: {
        executionId: EXECUTION_ID,
        logicalStepNo: 0,
        repairAttempt: 0,
      },
      providerTurnId: inferenceTurnId,
      manifestId: "man_ovf_1",
      state: "ProviderResultAvailable",
      nextActionIndex: 0,
      revision: 2,
      updatedAt: NOW,
    };

    const compactionPortableRequestJson = JSON.stringify({
      requestVersion: 2,
      operationKind: "CompactionSummary",
      modelRef: "gpt-5.4",
      outputContractRef: "compaction-result-v1",
      instructions: [],
      inputItems: [],
      toolDefinitions: [],
      budget: { maxOutputTokens: 512 },
      cacheHints: [],
    });
    const compactionManifestJson = JSON.stringify({
      providerTurnId: compactionTurnId,
      executionId: EXECUTION_ID,
      sessionId: SESSION_ID,
      logicalStepNo: 0,
      contextEpoch: epoch,
      operationKind: "CompactionSummary",
      modelRef: "gpt-5.4",
      outputContractRef: "compaction-result-v1",
      resolvedModelBindingFingerprint: "fp",
      compiledRequestHash: sha256Hex(compactionPortableRequestJson),
      sourceAgentLoopStep: {
        executionId: EXECUTION_ID,
        logicalStepNo: 0,
        repairAttempt: 0,
        providerTurnId: inferenceTurnId,
      },
    });
    const compactionManifest = {
      manifestId: "man_cmp_1",
      providerTurnId: compactionTurnId,
      manifestJson: compactionManifestJson,
      portableRequestJson: compactionPortableRequestJson,
    };

    const replacementPortableRequest = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gpt-5.4",
      outputContractRef: "agent-step-decision-v1",
      instructions: [],
      inputItems: [],
      toolDefinitions: [],
      budget: { maxOutputTokens: 512 },
      cacheHints: [],
    };
    const replacementPortableRequestJson = JSON.stringify(
      replacementPortableRequest,
    );
    const replacementManifestJson = JSON.stringify({
      providerTurnId: replacementTurnId,
      executionId: EXECUTION_ID,
      sessionId: SESSION_ID,
      logicalStepNo: 0,
      repairAttempt: 0,
      contextEpoch: compactionEpoch,
      operationKind: "Inference",
      modelRef: "gpt-5.4",
      outputContractRef: "agent-step-decision-v1",
      resolvedModelBindingFingerprint: "fp",
      toolRoutes: [],
      compiledRequestHash: fnv1aHash(
        JSON.stringify({
          request: replacementPortableRequest,
          toolRoutes: [],
        }),
      ),
      sourceAgentLoopStep: {
        executionId: EXECUTION_ID,
        logicalStepNo: 0,
        repairAttempt: 0,
        providerTurnId: inferenceTurnId,
      },
    });
    const replacementManifest = {
      manifestId: "man_ovf_1",
      providerTurnId: replacementTurnId,
      manifestJson: replacementManifestJson,
      portableRequestJson: replacementPortableRequestJson,
    };

    const loopSteps: AgentLoopStepStoreService = {
      isAvailable: () => Effect.succeed(true),
      findCurrent: () => Effect.succeed(Option.none()),
      findProviderTurnLinkByProviderTurnId: () => Effect.succeed(Option.none()),
      createPrepared: () => Effect.die("unused"),
      find: () => Effect.succeed(Option.some(step)),
      listByExecution: () => Effect.succeed([step]),
      transition: () => Effect.die("unused"),
      createAction: () => Effect.die("unused"),
      transitionAction: () => Effect.die("unused"),
      listActions: () => Effect.succeed([]),
      ensureSuccessor: () => Effect.die("unused"),
      ensureProviderTurnLink: (record: AgentLoopStepProviderTurnLink) =>
        Effect.succeed(record),
      listProviderTurnLinks: () =>
        Effect.succeed([
          {
            identity: step.identity,
            overflowOrdinal: 0,
            role: "Inference",
            providerTurnId: inferenceTurnId,
            contextEpoch: epoch,
            state: "SettledFailure",
            createdAt: NOW,
          },
          {
            identity: step.identity,
            overflowOrdinal: 0,
            role: "OverflowCompaction",
            providerTurnId: compactionTurnId,
            predecessorProviderTurnId: inferenceTurnId,
            contextEpoch: epoch,
            state: "SettledSuccess",
            createdAt: NOW,
          },
          {
            identity: step.identity,
            overflowOrdinal: 0,
            role: "OverflowReplacement",
            providerTurnId: replacementTurnId,
            predecessorProviderTurnId: compactionTurnId,
            contextEpoch: compactionEpoch,
            state: "SettledSuccess",
            createdAt: NOW,
          },
        ]),
    };

    const providerTurns: ProviderTurnStoreService = {
      findSettledResult: (turnId: ProviderTurnId) => {
        if (turnId === inferenceTurnId) {
          return Effect.succeed({
            _tag: "SettledFailure",
            turn: {
              providerTurnId: inferenceTurnId,
              executionId: EXECUTION_ID,
              sessionId: SESSION_ID,
              contextEpoch: epoch,
              attemptNo: 1,
              modelRef: "gpt-5.4",
              outputContractRef: "agent-step-decision-v1",
              compiledRequestHash: "hi",
              bindingFingerprint: "fp",
            },
            failureKind: "ContextLimitExceeded",
          } as unknown as SettledProviderTurnResult);
        }
        if (turnId === compactionTurnId) {
          return Effect.succeed({
            _tag: "SettledSuccess",
            evidenceVersion: "provider-success-v1",
            finishReason: "Stop",
            manifestId: "man_cmp_1",
            manifestJson: compactionManifestJson,
            turn: {
              providerTurnId: compactionTurnId,
              executionId: EXECUTION_ID,
              sessionId: SESSION_ID,
              contextEpoch: epoch,
              attemptNo: 1,
              modelRef: "gpt-5.4",
              outputContractRef: "compaction-result-v1",
              compiledRequestHash: sha256Hex(compactionPortableRequestJson),
              bindingFingerprint: "fp",
              manifestId: "man_cmp_1",
            },
            canonicalEvents: [{ _tag: "TextDelta", text: summaryText }],
          } as unknown as SettledProviderTurnResult);
        }
        return Effect.succeed({
          _tag: "SettledSuccess",
          evidenceVersion: "provider-success-v1",
          finishReason: "Stop",
          manifestId: "man_ovf_1",
          manifestJson: replacementManifestJson,
          turn: {
            providerTurnId: replacementTurnId,
            executionId: EXECUTION_ID,
            sessionId: SESSION_ID,
            contextEpoch: compactionEpoch,
            attemptNo: 1,
            modelRef: "gpt-5.4",
            outputContractRef: "agent-step-decision-v1",
            compiledRequestHash: sha256Hex(replacementPortableRequestJson),
            bindingFingerprint: "fp",
            manifestId: "man_ovf_1",
          },
          canonicalEvents: [
            {
              _tag: "TextDelta",
              text: '{"assistantText":"ok","toolInvocations":[]}',
            },
          ],
        } as unknown as SettledProviderTurnResult);
      },
      findManifestByTurn: (turnId: ProviderTurnId) =>
        Effect.succeed(
          turnId === compactionTurnId
            ? compactionManifest
            : turnId === replacementTurnId
              ? replacementManifest
              : null,
        ),
    } as never;

    const frontier = await Effect.runPromise(
      recoverAgentLoopFrontier(
        { execution: makeWorkExecution() },
        loopSteps,
        providerTurns,
        { findUnsettled: () => Effect.succeed([]) } as never,
        { findBinding: () => Effect.succeed(Option.none()) } as never,
        {
          findCurrentByOwner: () => Effect.succeed(Option.none()),
        } as unknown as ConversationCheckpointStoreService,
        {
          findByExecutionAndTurn: () => Effect.succeed(Option.none()),
        } as never,
        {
          findById: () =>
            Effect.succeed(
              Option.some({
                ...makeSession(),
                contextEpoch: compactionEpoch,
              }),
            ),
          listRecentEntries: () =>
            Effect.succeed([
              {
                entryId: "e1",
                sessionId: SESSION_ID,
                sequence: 1,
                contextEpoch: compactionEpoch,
                entryKind: "CompactionCheckpoint",
                payload: {
                  _tag: "CompactionCheckpoint",
                  implementation: "Summary",
                  fromEpoch: epoch,
                  toEpoch: compactionEpoch,
                  summaryRef,
                  summaryText,
                },
                causalBinding: { workId: WORK_ID, executionId: EXECUTION_ID },
                source: {
                  kind: "CompactionTurn",
                  ref: String(compactionTurnId),
                },
                createdAt: NOW,
              },
            ]),
        } as never,
        TX,
        (cause) => cause as never,
        {},
      ),
    );

    expect(frontier.firstLogicalStepNo).toBe(0);
    expect(frontier.firstRepairAttempt).toBe(0);
  });

  it("R5.5: evidence timeline allows SessionFrontierRepair for matching execution only", () => {
    const matchingEntry = {
      entryId: "ent_1",
      sessionId: SESSION_ID,
      sequence: 1,
      contextEpoch: parse(ContextEpochNumber)(1),
      entryKind: "ControlResult",
      payload: {},
      source: {
        kind: "SessionFrontierRepair",
        ref: `session-frontier-repair:v1:${EXECUTION_ID}:call_1`,
      },
      createdAt: NOW,
    } as unknown as SessionEntryRecord;

    const foreignEntry = {
      ...matchingEntry,
      source: {
        kind: "SessionFrontierRepair",
        ref: "session-frontier-repair:v1:exe_other:call_1",
      },
    } as unknown as SessionEntryRecord;

    expect(belongsToConversationExecution(matchingEntry, EXECUTION_ID)).toBe(
      true,
    );
    expect(belongsToDecisionExecution(matchingEntry, EXECUTION_ID)).toBe(true);
    expect(belongsToConversationExecution(foreignEntry, EXECUTION_ID)).toBe(
      false,
    );
    expect(belongsToDecisionExecution(foreignEntry, EXECUTION_ID)).toBe(false);
  });

  it("R5.5 & R6.5: executeAgentLoopActions honors maxTurns on DecisionStale, records ControlResult for skipped UnknownTool, and blocks claim_completion after persisted executable failure", async () => {
    const { store: loopSteps, steps, actions } = makeInMemoryLoopSteps();
    const appendedItems: Array<Record<string, unknown>> = [];
    const controlRegistry = makeControlToolRegistry([
      {
        action: "ClaimCompletion",
        handle: () =>
          Effect.succeed({
            _tag: "Settle" as const,
            settlement: {
              _tag: "Completed" as const,
              result: {
                _tag: "CompletionClaimed" as const,
                workRevision: 1 as WorkRevision,
                claimRef: "done",
              },
            },
          }),
      },
    ]);
    const claimDef = controlRegistry
      .definitions()
      .find((def) => def.name === "claim_completion");
    if (claimDef === undefined) {
      throw new Error("claim_completion definition missing");
    }

    const sessions: SessionRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeSession())),
      supportsTypedTimeline: () => Effect.succeed(true),
      appendItemIdempotent: (_sessionId: unknown, input: unknown) =>
        Effect.sync(() => {
          appendedItems.push(input as Record<string, unknown>);
          return { inserted: true } as never;
        }),
      appendEntryIdempotent: (
        _sessionId: unknown,
        source: unknown,
        entry: unknown,
      ) =>
        Effect.sync(() => {
          appendedItems.push({ source, entry } as Record<string, unknown>);
          return { inserted: true } as never;
        }),
    } as never;

    const makePreparedStep = (
      logicalStepNo: number,
      state: AgentLoopStepRecord["state"] = "ActionsInProgress",
      nextActionIndex = 0,
    ): AgentLoopStepRecord => ({
      identity: { executionId: EXECUTION_ID, logicalStepNo, repairAttempt: 0 },
      providerTurnId: providerTurnInferenceId(EXECUTION_ID, logicalStepNo),
      state,
      nextActionIndex,
      revision: 1,
      updatedAt: NOW,
    });

    // Part A: Persisted earlier Executable action failed -> resume + claim_completion must block (R6.5)
    const resumeStep = makePreparedStep(1, "ActionsInProgress", 1);
    steps.set(`${EXECUTION_ID}:1:0`, resumeStep);
    actions.set(`${EXECUTION_ID}:1:0:0`, {
      identity: {
        executionId: EXECUTION_ID,
        logicalStepNo: 1,
        repairAttempt: 0,
      },
      actionIndex: 0,
      logicalActionId: "act_0",
      callRef: "call_failed",
      routeKind: "Executable",
      actionKind: "shell",
      inputHash: sha256Hex("{}"),
      state: "Applied",
      disposition: { status: "Failed", disposition: "ToolReturnedFailure" },
      revision: 2,
      updatedAt: NOW,
    } as AgentLoopStepActionRecord);

    const claimOutcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: makeWorkExecution(),
          context: {
            _tag: "External",
            principal: USER_ID,
          } satisfies CommandSubmissionContext,
        },
        preparedTurn: {
          request: makePortableRequest(),
          toolRoutes: [
            {
              name: "shell",
              route: "Executable",
              version: "1",
              hash: "s1",
            },
            {
              name: "claim_completion",
              route: "Control",
              stableId: claimDef.stableId,
              version: claimDef.version,
              hash: claimDef.hash,
            },
          ],
          manifest: makeModelContextManifest(resumeStep.providerTurnId, {
            compiledRequestHash: "h",
            resolvedModelBindingFingerprint: "fp",
          }),
        },
        decodedOutput: {
          text: "claiming",
          finishReason: "Stop",
          toolInvocations: [
            {
              providerTurnId: resumeStep.providerTurnId,
              outputPosition: 0,
              callRef: "call_failed",
              toolName: "shell",
              argumentsJson: "{}",
            },
            {
              providerTurnId: resumeStep.providerTurnId,
              outputPosition: 1,
              callRef: "call_claim",
              toolName: "claim_completion",
              argumentsJson: JSON.stringify({ claim: "done" }),
            },
          ],
        },
        turn: 1,
        maxTurns: 4,
        loopSteps,
        currentLoopStep: resumeStep,
        loopStepFence: FENCE,
        tx: TX,
        sessions,
        controlRegistry,
        currentControlBasis: () => Effect.succeed(CONTROL_BASIS),
        admit: () => Effect.succeed("Continue" as const),
        failure: (cause) => cause as never,
        now: () => Effect.succeed(NOW),
      }),
    );

    expect(claimOutcome._tag).toBe("Completed");
    expect(
      appendedItems.some((entry) =>
        JSON.stringify(entry).includes("prior_action_failed_in_turn"),
      ),
    ).toBe(true);

    // Part B1: DecisionStale at turn + 1 < maxTurns marks successor and records terminal ControlResult for skipped UnknownTool
    appendedItems.length = 0;
    const staleWithUnknownStep = makePreparedStep(2, "ActionsInProgress", 0);
    steps.set(`${EXECUTION_ID}:2:0`, staleWithUnknownStep);
    let basisCalls = 0;
    const staleWithUnknownOutcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: makeWorkExecution(),
          context: {
            _tag: "External",
            principal: USER_ID,
          } satisfies CommandSubmissionContext,
        },
        preparedTurn: {
          request: makePortableRequest(),
          toolRoutes: [
            {
              name: "claim_completion",
              route: "Control",
              stableId: claimDef.stableId,
              version: claimDef.version,
              hash: claimDef.hash,
            },
          ],
          manifest: makeModelContextManifest(
            staleWithUnknownStep.providerTurnId,
            {
              compiledRequestHash: "h",
              resolvedModelBindingFingerprint: "fp",
            },
          ),
        },
        decodedOutput: {
          text: "stale with unknown",
          finishReason: "Stop",
          toolInvocations: [
            {
              providerTurnId: staleWithUnknownStep.providerTurnId,
              outputPosition: 0,
              callRef: "call_claim_stale_b1",
              toolName: "claim_completion",
              argumentsJson: JSON.stringify({ claim: "done" }),
            },
            {
              providerTurnId: staleWithUnknownStep.providerTurnId,
              outputPosition: 1,
              callRef: "call_unknown_after_stale",
              toolName: "no_such_tool",
              argumentsJson: "{}",
            },
          ],
        },
        turn: 2,
        maxTurns: 4,
        loopSteps,
        currentLoopStep: staleWithUnknownStep,
        loopStepFence: FENCE,
        tx: TX,
        sessions,
        controlRegistry,
        currentControlBasis: () =>
          Effect.sync(() => {
            basisCalls += 1;
            return {
              ...CONTROL_BASIS,
              workRevision: basisCalls + 1,
            };
          }),
        admit: () => Effect.succeed("Continue" as const),
        failure: (cause) => cause as never,
        now: () => Effect.succeed(NOW),
      }),
    );

    expect(staleWithUnknownOutcome._tag).toBe("DecisionStale");
    // Successor step 3 prepared when turn + 1 < maxTurns
    expect(steps.has(`${EXECUTION_ID}:3:0`)).toBe(true);
    // Skipped UnknownTool recorded terminal ControlResult in session entries
    expect(
      appendedItems.some((entry) => {
        const serialized = JSON.stringify(entry);
        return (
          serialized.includes("ControlResult") &&
          serialized.includes("call_unknown_after_stale")
        );
      }),
    ).toBe(true);

    // Part B2: DecisionStale at turn + 1 >= maxTurns honors maxTurns and does NOT prepare successor step 4
    const staleCapStep = makePreparedStep(3, "ActionsInProgress", 0);
    steps.set(`${EXECUTION_ID}:3:0`, staleCapStep);
    const staleCapOutcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: makeWorkExecution(),
          context: {
            _tag: "External",
            principal: USER_ID,
          } satisfies CommandSubmissionContext,
        },
        preparedTurn: {
          request: makePortableRequest(),
          toolRoutes: [
            {
              name: "claim_completion",
              route: "Control",
              stableId: claimDef.stableId,
              version: claimDef.version,
              hash: claimDef.hash,
            },
          ],
          manifest: makeModelContextManifest(staleCapStep.providerTurnId, {
            compiledRequestHash: "h",
            resolvedModelBindingFingerprint: "fp",
          }),
        },
        decodedOutput: {
          text: "stale at maxTurns",
          finishReason: "Stop",
          toolInvocations: [
            {
              providerTurnId: staleCapStep.providerTurnId,
              outputPosition: 0,
              callRef: "call_claim_stale_b2",
              toolName: "claim_completion",
              argumentsJson: JSON.stringify({ claim: "done" }),
            },
          ],
        },
        turn: 3,
        maxTurns: 4,
        loopSteps,
        currentLoopStep: staleCapStep,
        loopStepFence: FENCE,
        tx: TX,
        sessions,
        controlRegistry,
        currentControlBasis: () =>
          Effect.sync(() => {
            basisCalls += 1;
            return {
              ...CONTROL_BASIS,
              workRevision: basisCalls + 1,
            };
          }),
        admit: () => Effect.succeed("Continue" as const),
        failure: (cause) => cause as never,
        now: () => Effect.succeed(NOW),
      }),
    );

    expect(staleCapOutcome._tag).toBe("DecisionStale");
    // No successor step (logicalStepNo 4) created when turn + 1 >= maxTurns
    expect(steps.has(`${EXECUTION_ID}:4:0`)).toBe(false);
  });

  it("R6.5: processSuccessfulProviderResult transitions loopStep to SettlementProposed when completeProviderTurn returns Stop", async () => {
    const { store: loopSteps, steps } = makeInMemoryLoopSteps();
    const turnId = providerTurnInferenceId(EXECUTION_ID, 0);
    const step: AgentLoopStepRecord = {
      identity: {
        executionId: EXECUTION_ID,
        logicalStepNo: 0,
        repairAttempt: 0,
      },
      providerTurnId: turnId,
      state: "Prepared",
      nextActionIndex: 0,
      revision: 1,
      updatedAt: NOW,
    };
    steps.set(`${EXECUTION_ID}:0:0`, step);

    const outcome = await Effect.runPromise(
      processSuccessfulProviderResult(
        {
          input: {
            execution: makeWorkExecution(),
            agentExecutionState: makeAgentExecutionState(),
          },
          tx: TX,
          loopSteps,
          loopStepFence: FENCE,
          options: {},
          completeProviderTurn: () => Effect.succeed("Stop" as const),
          now: () => Effect.succeed(NOW),
        },
        {
          turn: 0,
          repairAttempt: 0,
          providerTurnId: turnId,
          loopStep: step,
          preparation: {
            _tag: "Ready",
            turn: {
              request: makePortableRequest(),
              toolRoutes: [],
              manifest: makeModelContextManifest(turnId, {
                compiledRequestHash: "h",
                resolvedModelBindingFingerprint: "fp",
              }),
            },
          },
          providerRun: {
            attemptNo: 1,
            events: [
              {
                _tag: "TextDelta",
                text: '{"assistantText":"ok","toolInvocations":[]}',
              },
            ],
            retryDecisions: [],
          } satisfies ProviderRunResult,
          providerAdmission: { activity: {} as never },
          conversationExecution: false,
          overflow: {
            overflowRecoveryAttempt: 0,
            replayPersistedContextLimit: false,
            resumeOverflowNativeCompaction: false,
            resumeOverflowCompactionProviderTurnId: undefined,
            resumeOverflowNativeCompactionInput: undefined,
            overflowReplacementProviderTurnId: undefined,
          },
        },
      ),
    );

    expect(outcome._tag).toBe("Settle");
    if (outcome._tag === "Settle") {
      expect(outcome.settlement).toEqual({
        _tag: "Interrupted",
        result: {
          _tag: "ControlledInterruption",
          reason: "RuntimeSafetyStop",
        },
      });
    }
    expect(steps.get(`${EXECUTION_ID}:0:0`)?.state).toBe("SettlementProposed");
  });
});

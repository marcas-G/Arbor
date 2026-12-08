import {
  type AgentExecutionState,
  ContextEpochNumber,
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
  type AgentLoopStepRecord,
  type AgentLoopStepStoreService,
  ConversationAttemptStore,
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
  type PortableModelRequestV2,
  RecoveryAttentionFactStore,
  type TransactionOperationalFailure,
  type TransactionPortService,
  TransactionScope,
  WorkspaceKnowledgePort,
  WorkspacePlacementPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";

export const NOW = "2026-12-06T18:00:00.000Z";
export const PROJECT_ID = parse(ProjectId)(
  "prj_01960000-0000-7000-8000-000000000001",
);
export const WORKSPACE_ID = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000002",
);
export const SESSION_ID = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000000003",
);
export const USER_ID = "usr_01960000-0000-7000-8000-000000000004" as Principal;
export const WORK_ID = parse(WorkId)(
  "wrk_01960000-0000-7000-8000-000000000005",
);
export const MESSAGE_ID = parse(MessageId)(
  "msg_01960000-0000-7000-8000-000000000006",
);
export const EXECUTION_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000007",
);

export const CAPABILITY: ModelCapability = {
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

export const CONTROL_BASIS: ControlBasis = {
  projectPolicyRevision: 1,
  workspacePolicyRevision: 1,
  responsibilityRevision: 1,
  resourceBoundaryRevision: 1,
  authorizationDigest: "auth-m2c",
  environmentRevision: "env-m2c",
};

export const FENCE: AgentLoopStepFence = {
  executionId: EXECUTION_ID,
  workerId: "worker-m2c",
  workerIncarnationId: "wic-m2c",
  fencingGeneration: 1 as LeaseGeneration,
};

export const TX: TransactionPortService = {
  transact: <A, E, R>(body: Effect.Effect<A, E, R | TransactionScope>) =>
    Effect.provideService(body, TransactionScope, {
      session: { id: "test-tx" },
    }) as Effect.Effect<
      A,
      E | TransactionOperationalFailure,
      Exclude<R, TransactionScope>
    >,
};

export const makeWorkExecution = (executionId = EXECUTION_ID): Execution => ({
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

export const makeConversationExecution = (
  executionId = EXECUTION_ID,
): Execution => ({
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

export const makeWorkspace = (): Workspace => ({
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

export const makeWork = (): Work => ({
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

export const makeAgentExecutionState = (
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

export const makeSession = (): Session => ({
  sessionId: SESSION_ID,
  binding: { _tag: "WorkspacePrimary", workspaceId: WORKSPACE_ID },
  contextEpoch: parse(ContextEpochNumber)(1),
  entries: [],
  checkpoints: [],
  providerContinuation: { state: null },
  modelContinuation: null,
});

export const makeModelContextManifest = (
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

export const makePortableRequest = (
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

export const makeInMemoryLoopSteps = () => {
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

export const makeDecisionContextLayers = (options?: {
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

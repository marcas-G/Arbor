import type { AgentExecutionState, Execution } from "@arbor/domain";
import type {
  ControlBasis,
  PlannerIrqTailItem,
  PlannerWorkingNoteSnapshotEntry,
} from "@arbor/model-context";
import type {
  AgentLoopStepFence,
  AgentLoopStepStoreService,
  BlobStorePortService,
  ConversationCheckpointStoreService,
  DomainEventJournalService,
  ExecutionActivity,
  ExecutionDriverError,
  FinOpsBudgetReadPortService,
  ModelCapability,
  ProjectInstructionDocument,
  ProviderCancellationSignal,
  ProviderExecutionPolicyOverrides,
  ProviderRuntimeProgress,
  ProviderRuntimeService,
  ProviderTurnStoreService,
  SecretRef,
  SessionRepositoryService,
  TransactionPortService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import type { Effect } from "effect";
import type { ResolvedAgentPreferences } from "../agent-preferences.js";
import type { AgentLoopQualificationProbe } from "../qualification-probe.js";

export interface WorkspaceSessionActionDirective {
  readonly epoch: number;
  readonly action: "clear" | "compact";
  readonly checkpointRef: string;
  readonly focusHint?: string;
  readonly cutoffMessageId?: string;
  readonly cutoffCreatedAt?: string;
}

export interface SemanticCpuPromptContext {
  readonly frontierEpoch: number;
  readonly memoryIndexMarkdown: string;
  readonly workingNotesSnapshot: ReadonlyArray<PlannerWorkingNoteSnapshotEntry>;
  readonly pendingIrqs: ReadonlyArray<PlannerIrqTailItem>;
}

export interface ResolvedRoleModelTarget {
  readonly modelRef: string;
  readonly capability?: ModelCapability | undefined;
  readonly providerRef?: string | undefined;
  readonly protocolFamily?: string | undefined;
  readonly secretRef?: SecretRef | undefined;
  readonly overrideSecretRef?: boolean | undefined;
  readonly executionPolicyOverrides?:
    | ProviderExecutionPolicyOverrides
    | undefined;
  readonly overrideExecutionPolicyOverrides?: boolean | undefined;
  readonly admissionDeploymentKey?: string | undefined;
  readonly admissionIsLocalEndpoint?: boolean | undefined;
  readonly routingError?: string | undefined;
}

export interface ModelDecisionOptions {
  readonly cancellationSignal?: ProviderCancellationSignal;
  readonly secretRef?: SecretRef;
  readonly executionPolicyOverrides?: ProviderExecutionPolicyOverrides;
  readonly providerRef?: string;
  readonly protocolFamily?: string;
  readonly onProviderProgress?:
    | ((executionId: string, event: ProviderRuntimeProgress) => void)
    | undefined;
  readonly qualificationProbe?: AgentLoopQualificationProbe;
  /** Optional loader for target-workspace instruction files (`AGENTS.md`,
   * `CLAUDE.md`, `MEMORY.md`, `.arbor/rules/*.md`) compiled at A5 (`Soft`). */
  readonly loadProjectInstructions?: (
    workspaceId: Execution["workspaceId"],
  ) => Effect.Effect<ReadonlyArray<ProjectInstructionDocument>>;
  /** Optional loader for concise workspace tree / git branch snapshot pinned
   * once per execution at A4 (`SemiStable`) to preserve prefix caches. */
  readonly loadWorkspaceEnvironmentContext?: (
    workspaceId: Execution["workspaceId"],
  ) => Effect.Effect<string | undefined>;
  /** Optional resolver indicating whether Workspace outbound network is
   * enabled (unlocks `fetch`/`websearch` in RootConversation). */
  readonly resolveWorkspaceNetworkEnabled?: (
    projectId: Execution["projectId"],
    workspaceId: Execution["workspaceId"],
  ) => Effect.Effect<boolean>;
  /** Optional role-based model routing resolver (`Planning`, `Execution`,
   * `Subagent`, `Compaction`, `IndependentVerifier`). */
  readonly resolveModelForRole?: (
    role:
      | "Planning"
      | "Execution"
      | "Subagent"
      | "Compaction"
      | "IndependentVerifier",
    fallbackModelRef: string,
  ) => string;
  /** Optional full multi-deployment role target resolver returning target
   * capability, credentials, protocol, policy overrides, and admission bucket
   * (or a fail-closed `routingError`). Takes precedence over `resolveModelForRole`. */
  readonly resolveTargetForRole?: (
    role:
      | "Planning"
      | "Execution"
      | "Subagent"
      | "Compaction"
      | "IndependentVerifier",
    fallbackModelRef: string,
  ) => ResolvedRoleModelTarget | undefined;
  readonly loadWorkspaceSessionAction?: (
    workspaceId: Execution["workspaceId"],
  ) => WorkspaceSessionActionDirective | undefined;
  /** Optional live loader for global Agent response language and user
   * global instructions. Returns `undefined` when unconfigured on disk. */
  readonly loadAgentPreferences?: () => ResolvedAgentPreferences | undefined;
  readonly loadAttachmentBlob?: (sha256: string) => Uint8Array | undefined;
  readonly loadWorkspaceMediaBlob?: (
    workspaceId: Execution["workspaceId"],
    relativePath: string,
    expectedSha256: string,
  ) => Effect.Effect<Uint8Array | undefined>;
  /** Optional loader for Arbor v3.0 Planner 4-segment KV cache compilation
   * (Seg 2 MEMORY.md index + WorkingNotes base snapshot + Seg 4 pending IRQs).
   * Strictly invoked ONLY for RootConversation and WorkspaceWork — NEVER Verifier. */
  readonly loadSemanticCpuPromptContext?: (input: {
    readonly workspaceId: Execution["workspaceId"];
    readonly sessionId: Execution["sessionId"];
  }) => Effect.Effect<SemanticCpuPromptContext | undefined>;
  /** Marks delivered Seg 4 IRQs as CONSUMED after Planner turn compilation. */
  readonly markSemanticCpuIrqsConsumed?: (input: {
    readonly workspaceId: Execution["workspaceId"];
    readonly irqIds: ReadonlyArray<string>;
  }) => Effect.Effect<void>;
  /** Exact P4 recovery candidate selected from a bound NotAdmitted invocation.
   * It permits replaying its persisted ProviderTurn before its successor. */
  readonly resumeExactActionStepIdentity?: {
    readonly executionId: Execution["executionId"];
    readonly logicalStepNo: number;
    readonly repairAttempt: number;
  };
}

export interface ModelDecisionDependencies {
  readonly input: {
    readonly execution: Execution;
    readonly agentExecutionState: AgentExecutionState;
  };
  readonly capability: ModelCapability;
  readonly currentControlBasis: () => Effect.Effect<
    ControlBasis,
    ExecutionDriverError
  >;
  readonly providerRuntime: ProviderRuntimeService;
  readonly tx: TransactionPortService;
  readonly loopSteps?: AgentLoopStepStoreService;
  readonly loopStepFence?: AgentLoopStepFence;
  readonly providerTurns?: ProviderTurnStoreService;
  readonly sessions: SessionRepositoryService;
  readonly conversationCheckpoints?: ConversationCheckpointStoreService;
  readonly blobs?: Pick<BlobStorePortService, "put" | "get">;
  readonly works: WorkRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly finOpsBudget?: FinOpsBudgetReadPortService;
  readonly journal?: DomainEventJournalService;
  readonly options: ModelDecisionOptions;
  readonly budgetCalibration?: {
    readonly providerObservedTokens?: number;
    readonly priorEstimatedTokens?: number;
    readonly calibrationFactor?: number;
  };
  readonly maxTurns?: number;
  readonly pinnedWorkspaceSnapshot?: string;
  readonly repeatedActionWarning?: {
    readonly actionName: string;
    readonly count: number;
  };
  readonly admitProviderTurn: (
    operationKind: import("@arbor/ports").PortableOperationKind,
    compiledRequestHash: string,
  ) => Effect.Effect<{
    readonly activity: ExecutionActivity;
    readonly decision: "Continue" | "Stop";
  }>;
  readonly completeProviderTurn: (
    activity: ExecutionActivity,
    attemptNo?: number,
  ) => Effect.Effect<"Continue" | "Stop">;
  readonly failure: (cause: unknown) => ExecutionDriverError;
  readonly now: () => Effect.Effect<string>;
}

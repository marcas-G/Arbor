import type {
  Dependency,
  DomainEvent,
  ExecutionSettlement,
  ProjectId,
  Verification,
  Work,
  WorkBlocker,
  WorkId,
  Workspace,
  WorkspaceId,
} from "@arbor/domain";
import type {
  AssignWorkBindingAttentionFact,
  AssignWorkBindingAttentionProjectionRow,
  DeliverReplayAttentionProjectionRow,
  LegacyAdoptionAttentionFact,
  LegacyAdoptionAttentionProjectionRow,
  LegacyAdoptionAttentionResolutionFact,
  ProcessExecutionUnavailableProjectionRow,
  ReadmissionGateIntegrityFailure,
  SandboxPolicyDecisionRequiredProjectionRow,
  SandboxProviderUnavailableAttentionProjectionRow,
  SandboxRecoveryBindingFailureProjectionRow,
  SubmittedDecisionBindingAttentionFact,
  SubmittedDecisionBindingAttentionProjectionRow,
  TerminalProviderFailureSource,
  ToolObservationReplayAttentionProjectionRow,
  VerificationSignalReconciliationAttentionProjectionRow,
  WorkspaceResourceActivationAttentionProjectionRow,
} from "@arbor/ports";
import type { Effect, Option } from "effect";
import type {
  ProjectionIntegrityFailure,
  ProjectionReadError,
  ProjectionReadResultError,
} from "../errors.js";

/** Execution settlement read face (the domain Execution carries no
 * settledAt; the read side supplies it). */
export interface ExecutionSettlementReadFact {
  readonly executionId: string;
  readonly workspaceId: WorkspaceId;
  readonly settlement: ExecutionSettlement | null;
  readonly settledAt: string | null;
  readonly admittedAt?: string | null;
  readonly settlementKind?: string | null;
  readonly settlementMalformed?: boolean;
}

/** Internal canonical source binding used to determine exact Work-revision
 * freshness, with the P10 RuntimeSafetyEnvelope workspace-scoped exception
 * for valid non-Work EGP episodes. The serialized episode remains opaque to
 * adapters so malformed/unknown versions fail closed in the projection. */
export interface AttentionSourceExecutionBinding {
  readonly executionId: string;
  readonly bindingKind?: "workspace" | "execution_bound";
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly episodeJson: string | null;
  readonly workId: string | null;
  readonly workProjectId: ProjectId | null;
  readonly workWorkspaceId: WorkspaceId | null;
  readonly workRevision: number | null;
}

export type AttentionWorkBoundSourceKind =
  | "RuntimeSafetyEnvelope"
  | "ReconciliationEscalated"
  | "AssignWorkTargetBindingFailure"
  | "DeliverReplayFailure"
  | "LegacyAdoptionEvidenceInsufficient";

export type AttentionSourceIntegrityKind =
  | AttentionWorkBoundSourceKind
  | "SubmittedDecisionBindingFailure"
  | "LegacyAdoptionEvidenceInsufficient";

export type AttentionSourceIntegrityReason =
  | "SourceExecutionMissing"
  | "SourceExecutionNonUnique"
  | "SourceEpisodeStateMissing"
  | "SourceEpisodeStateNonUnique"
  | "EpisodeMalformed"
  | "EpisodeVersionUnsupported"
  | "SourceFactEventMismatch"
  | "SourceEventExecutionMismatch"
  | "SourceProjectMismatch"
  | "SourceWorkspaceMismatch"
  | "SourceTargetMismatch"
  | "WorkMissing"
  | "WorkScopeMismatch"
  | "FutureWorkRevision"
  | "SettlementMalformed";

export interface AttentionProjectionIntegrityFailure
  extends ProjectionIntegrityFailure {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId?: WorkId;
  readonly executionId: string;
  readonly sourceKind: AttentionSourceIntegrityKind;
  readonly reasonCode: AttentionSourceIntegrityReason;
}

export interface TerminalProviderFailureAttentionFact {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId;
  readonly workRevision: number;
  readonly source: TerminalProviderFailureSource;
  readonly occurredAt: string;
}

export interface TerminalProviderFailureIntegrityAttentionFact {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId;
  readonly workRevision: number;
  readonly executionId: string;
  readonly logicalStepNo: number;
  readonly repairAttempt: number;
  readonly occurredAt: string;
  readonly failureCode: ReadmissionGateIntegrityFailure["reasonCode"];
}

export type TerminalProviderFailureReadFact =
  | TerminalProviderFailureAttentionFact
  | TerminalProviderFailureIntegrityAttentionFact;

export interface ConversationNeedsAttentionReadFact {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly messageId: string;
  readonly jobRevision: number;
  readonly attentionReason: string;
  readonly safeDiagnostic?: string;
  readonly occurredAt: string;
}

export interface ConversationAttentionProjection {
  readonly messageId: string;
  readonly jobRevision: number;
  readonly attentionReason: string;
  readonly canResume: boolean;
  readonly canCancel: boolean;
  readonly safeDiagnostic?: string;
}

export interface OutcomeUnknownAttentionDetail {
  readonly executionId: string;
  readonly actionId: string;
  readonly invocationRefs: ReadonlyArray<string>;
  readonly workId?: WorkId;
  readonly workLifecycle?: Work["lifecycle"];
  readonly targetWorkRevision?: number;
  readonly actionSummary?: string;
  readonly canUseCanonicalCommand: boolean;
}

/** Read faces the Attention read-model derives from (read-only over
 * canonical tables + journal; injected — the package itself owns no
 * storage and never writes). */
export interface AttentionReadDeps {
  readonly listTerminalProviderFailures?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<TerminalProviderFailureReadFact>,
    ProjectionReadResultError
  >;
  readonly listWorkspacesByProject: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<Workspace>, ProjectionReadError>;
  readonly listWorksByWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<ReadonlyArray<Work>, ProjectionReadError>;
  readonly listExecutionSettlementFacts: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<ExecutionSettlementReadFact>,
    ProjectionReadError
  >;
  readonly listAttentionSourceExecutionBindings: (
    projectId: ProjectId,
    executionIds: ReadonlyArray<string>,
  ) => Effect.Effect<
    ReadonlyArray<AttentionSourceExecutionBinding>,
    ProjectionReadError
  >;
  readonly listOpenVerifications: () => Effect.Effect<
    ReadonlyArray<Verification>,
    ProjectionReadError
  >;
  readonly listUnsatisfiedDependencies: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<Dependency>, ProjectionReadError>;
  readonly listAnyProducerSettledWaits?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<import("../attention.js").AnyProducerSettledWaitFact>,
    ProjectionReadError
  >;
  readonly findDependency: (
    dependencyId: string,
  ) => Effect.Effect<Option.Option<Dependency>, ProjectionReadError>;
  readonly readEvents: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<DomainEvent<unknown>>, ProjectionReadError>;
  readonly findAssignWorkBindingFailure?: (
    attentionFactId: string,
  ) => Effect.Effect<
    Option.Option<AssignWorkBindingAttentionFact>,
    ProjectionReadError
  >;
  readonly findSubmittedDecisionBindingFailure?: (
    attentionFactId: string,
  ) => Effect.Effect<
    Option.Option<SubmittedDecisionBindingAttentionFact>,
    ProjectionReadError
  >;
  readonly findLegacyAdoptionFailure?: (
    attentionFactId: string,
  ) => Effect.Effect<
    Option.Option<LegacyAdoptionAttentionFact>,
    ProjectionReadError
  >;
  readonly findLegacyAdoptionResolution?: (
    attentionFactId: string,
  ) => Effect.Effect<
    Option.Option<LegacyAdoptionAttentionResolutionFact>,
    ProjectionReadError
  >;
  /** Production P10 materialization. Other historical Attention sources
   * continue to use their existing read derivation. */
  readonly listProjectedAssignWorkBindingFailures?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<AssignWorkBindingAttentionProjectionRow>,
    ProjectionReadError
  >;
  readonly listProjectedDeliverReplayFailures?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<DeliverReplayAttentionProjectionRow>,
    ProjectionReadError
  >;
  readonly listProjectedSubmittedDecisionBindingFailures?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<SubmittedDecisionBindingAttentionProjectionRow>,
    ProjectionReadError
  >;
  readonly listProjectedLegacyAdoptionFailures?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<LegacyAdoptionAttentionProjectionRow>,
    ProjectionReadError
  >;
  readonly listProjectedWorkspaceResourceActivations?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<WorkspaceResourceActivationAttentionProjectionRow>,
    ProjectionReadError
  >;
  /** Current-state Blocked source; implementations must read the canonical
   * WorkBlocker ledger rather than reconstructing it from retained events. */
  readonly listWorkBlockersByWorkRevision?: (
    workId: WorkId,
    workRevision: number,
  ) => Effect.Effect<ReadonlyArray<WorkBlocker>, ProjectionReadError>;
  /** True only for an active exact WorkEpisode at this Work revision. */
  readonly hasActiveWorkEpisode?: (
    workId: WorkId,
    workRevision: number,
  ) => Effect.Effect<boolean, ProjectionReadError>;
  readonly listProjectedToolObservationReplayFailures?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<ToolObservationReplayAttentionProjectionRow>,
    ProjectionReadError
  >;
  readonly listProjectedVerificationSignalReconciliationFailures?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<VerificationSignalReconciliationAttentionProjectionRow>,
    ProjectionReadError
  >;
  readonly listProjectedSandboxProviderUnavailableFailures?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<SandboxProviderUnavailableAttentionProjectionRow>,
    ProjectionReadError
  >;
  readonly listProjectedProcessExecutionUnavailable?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<ProcessExecutionUnavailableProjectionRow>,
    ProjectionReadError
  >;
  readonly listSandboxRecoveryBindingFailures?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<SandboxRecoveryBindingFailureProjectionRow>,
    ProjectionReadError
  >;
  readonly listSandboxPolicyDecisionRequired?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<SandboxPolicyDecisionRequiredProjectionRow>,
    ProjectionReadError
  >;
  readonly listConversationNeedsAttention?: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<ConversationNeedsAttentionReadFact>,
    ProjectionReadError
  >;
  readonly resolveOutcomeUnknownDetails?: (
    projectId: ProjectId,
    executionIds: ReadonlyArray<string>,
  ) => Effect.Effect<
    ReadonlyMap<string, OutcomeUnknownAttentionDetail>,
    ProjectionReadError
  >;
  readonly listAcknowledgedAttentionKeys?: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlySet<string>, ProjectionReadError>;
}

export interface WorkBoundAttentionReference {
  readonly executionId: string;
  readonly workspaceId: WorkspaceId;
  readonly targetWorkspaceId?: WorkspaceId;
  readonly sourceKind: AttentionWorkBoundSourceKind;
  /** Valid non-Work EGP episodes keep RuntimeSafetyEnvelope workspace scoped. */
  readonly allowWorkspaceEpisode?: boolean;
}

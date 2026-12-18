import type {
  CommandId,
  DecisionId,
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  Sha256,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { Context, type Effect, type Option } from "effect";
import type { ProviderFailureKind, RepositoryFailure } from "./errors.js";
import type { TransactionScope } from "./session.js";

export type ReadmissionSourceKind =
  | "RuntimeSafetyStopSettlement"
  | "OutcomeUnknownSettlement"
  | "DeliverReplayFact"
  | "AssignWorkBindingFact"
  | "ReconciliationEscalationEvent"
  | "SandboxProviderUnavailableFact"
  | "TerminalProviderFailureSettlement";

export const TERMINAL_PROVIDER_FAILURE_KINDS = [
  "AuthenticationFailed",
  "AuthorizationFailed",
  "RateLimited",
  "QuotaExceeded",
  "ProviderUnavailable",
  "TransportFailed",
  "StreamInterrupted",
  "RequestRejected",
  "ContextLimitExceeded",
  "ProtocolViolation",
  "UnknownProviderFailure",
] as const satisfies ReadonlyArray<Exclude<ProviderFailureKind, "Cancelled">>;

export type TerminalProviderFailureKind =
  (typeof TERMINAL_PROVIDER_FAILURE_KINDS)[number];

export interface TerminalProviderFailureSource {
  readonly sourceKind: "TerminalProviderFailureSettlement";
  readonly executionId: ExecutionId;
  readonly logicalStepNo: number;
  readonly repairAttempt: number;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptNo: number;
  readonly failureKind: TerminalProviderFailureKind;
  readonly failureFingerprint: Sha256;
}

export type ReadmissionBlockingSource =
  | {
      readonly sourceKind: Exclude<
        ReadmissionSourceKind,
        "TerminalProviderFailureSettlement"
      >;
      readonly executionId: ExecutionId;
    }
  | TerminalProviderFailureSource;

export interface ReadmissionTargetMismatch {
  readonly _tag: "ReadmissionTargetMismatch";
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId;
  readonly requestedWorkRevision: WorkRevision;
  readonly reasonCode:
    | "ReadmissionTargetMissing"
    | "ReadmissionTargetScopeMismatch"
    | "ReadmissionTargetRevisionMismatch";
}

export interface ReadmissionGateIntegrityFailure {
  readonly _tag: "ReadmissionGateIntegrityFailure";
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId;
  readonly requestedWorkRevision: WorkRevision;
  readonly executionId?: ExecutionId;
  readonly sourceKind?: ReadmissionSourceKind;
  readonly reasonCode:
    | "ReadmissionTargetMissing"
    | "ReadmissionTargetScopeMismatch"
    | "ReadmissionTargetRevisionMismatch"
    | "SourceExecutionMissing"
    | "SourceExecutionNonUnique"
    | "SourceEpisodeStateMissing"
    | "SourceEpisodeStateNonUnique"
    | "EpisodeMalformed"
    | "EpisodeVersionUnsupported"
    | "SourceFactEventMismatch"
    | "SourceFactEpisodeMismatch"
    | "SourceEventExecutionMismatch"
    | "SourceProjectMismatch"
    | "SourceWorkspaceMismatch"
    | "WorkMissing"
    | "WorkScopeMismatch"
    | "FutureWorkRevision"
    | "SettlementMalformed"
    | "SourceSettlementStepMissing"
    | "SourceSettlementStepNonUnique"
    | "SourceSettlementMismatch"
    | "SourceProviderTurnMissing"
    | "SourceProviderTurnNonUnique"
    | "SourceProviderTurnMismatch"
    | "SourceProviderAttemptMissing"
    | "SourceProviderAttemptNonUnique"
    | "SourceProviderAttemptMismatch"
    | "SourceManifestMissing"
    | "SourceManifestMismatch"
    | "FailureTaxonomyUnsupported"
    | "FailureOccurrenceTimeInvalid";
}

export type ReadmissionGateStoreError =
  RepositoryFailure<"WorkReadmissionGateStore">;

export interface WorkReadmissionHeld {
  readonly _tag: "WorkReadmissionHeld";
  readonly source: ReadmissionBlockingSource;
}

export type DecisionReadmissionBlockingSource =
  | {
      readonly sourceKind: "DecisionTerminalProviderFailure";
      readonly executionId: ExecutionId;
      readonly failureKind: TerminalProviderFailureKind;
    }
  | {
      readonly sourceKind:
        | "RuntimeSafetyStopSettlement"
        | "OutcomeUnknownSettlement";
      readonly executionId: ExecutionId;
    };

export interface DecisionReadmissionHeld {
  readonly _tag: "DecisionReadmissionHeld";
  readonly source: DecisionReadmissionBlockingSource;
}

export type WorkAdmissionBlock =
  | WorkReadmissionHeld
  | ReadmissionTargetMismatch
  | ReadmissionGateIntegrityFailure;

export interface ClearWorkReadmissionHoldRecord {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId;
  readonly workRevision: WorkRevision;
  readonly clearedByCommandId: CommandId;
  readonly clearedAt: string;
  readonly reason: string | null;
}

export interface WorkReadmissionGateStoreService {
  readonly hasBlockingSource: (input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly workId: WorkId;
    readonly workRevision: WorkRevision;
  }) => Effect.Effect<
    Option.Option<ReadmissionBlockingSource>,
    | ReadmissionTargetMismatch
    | ReadmissionGateIntegrityFailure
    | ReadmissionGateStoreError,
    TransactionScope
  >;
  readonly clearHold?: (
    input: ClearWorkReadmissionHoldRecord,
  ) => Effect.Effect<void, ReadmissionGateStoreError, TransactionScope>;
  readonly hasDecisionBlockingSource?: (input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly decisionId: DecisionId;
    readonly requestRevision: number;
  }) => Effect.Effect<
    Option.Option<DecisionReadmissionBlockingSource>,
    ReadmissionGateStoreError,
    TransactionScope
  >;
}

export class WorkReadmissionGateStore extends Context.Service<
  WorkReadmissionGateStore,
  WorkReadmissionGateStoreService
>()("arbor/WorkReadmissionGateStore") {}

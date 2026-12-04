import type {
  AgentExecutionState,
  CommandSubmissionContext,
  Execution,
  ExecutionId,
  ExecutionSettlement,
  LeaseGeneration,
  ProjectId,
  WaitSpec,
  WakeReason,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { Context, type Effect, type Option } from "effect";
import type {
  ExecutionDriverError,
  ExecutionRepositoryError,
  ExecutionSchedulerError,
  LeaseFencingRejected,
  ReconciliationSourceError,
  RunnableWorkSourceError,
  SchedulerTimerStoreError,
  WorkerDispatchError,
  WorkWaitStoreError,
} from "./errors.js";
import type { ProviderCancellationSignal } from "./provider.js";
import type { TransactionScope } from "./session.js";

export interface LeaseRecord {
  readonly executionId: ExecutionId;
  readonly workerId: string;
  /** P12 `06` §3 (TR-9): the process/instance incarnation of `workerId`.
   * The lease holder / fence identity is the triple
   * `(workerId, workerIncarnationId, generation)`. */
  readonly workerIncarnationId: string;
  readonly generation: LeaseGeneration;
  readonly expiresAt: string;
  readonly updatedAt: string;
}

export interface ExecutionRepositoryService {
  readonly tryAdmitMainExecution: (
    execution: Execution,
  ) => Effect.Effect<
    Option.Option<Execution>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  readonly admitExecution: (
    execution: Execution,
  ) => Effect.Effect<void, ExecutionRepositoryError, TransactionScope>;
  readonly findById: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    Option.Option<Execution>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  /** V21 sandbox-policy CAS reads the exact persisted
   * `executions.episode_revision`; it is not reconstructed from a lossy
   * Execution projection or caller payload. */
  readonly findEpisodeRevision: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    Option.Option<number>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  readonly findActiveMainByWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    Option.Option<Execution>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  readonly requestStop: (
    executionId: ExecutionId,
    stopRequestedAt: string,
  ) => Effect.Effect<void, ExecutionRepositoryError, TransactionScope>;
  readonly settle: (
    executionId: ExecutionId,
    settlement: ExecutionSettlement,
    settledAt: string,
  ) => Effect.Effect<void, ExecutionRepositoryError, TransactionScope>;
  readonly currentLease: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    Option.Option<LeaseRecord>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  readonly tryAcquireLease: (
    executionId: ExecutionId,
    workerId: string,
    workerIncarnationId: string,
    expiresAt: string,
  ) => Effect.Effect<
    Option.Option<LeaseRecord>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  readonly renewLease: (
    executionId: ExecutionId,
    workerId: string,
    workerIncarnationId: string,
    generation: LeaseGeneration,
    expiresAt: string,
  ) => Effect.Effect<
    Option.Option<LeaseRecord>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  readonly releaseLease: (
    executionId: ExecutionId,
    workerId: string,
    workerIncarnationId: string,
    generation: LeaseGeneration,
  ) => Effect.Effect<void, ExecutionRepositoryError, TransactionScope>;
  readonly findExpiredActiveExecutions: (
    now: string,
  ) => Effect.Effect<
    ReadonlyArray<Execution>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  readonly findUnsettledExecutions: () => Effect.Effect<
    ReadonlyArray<Execution>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  readonly findSettledExecutions?: () => Effect.Effect<
    ReadonlyArray<Execution>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  /**
   * Completed-settlement completion claims of one workspace's executions.
   *
   * The scheduler classification (P7) holds an Open Work while a settled
   * workspace execution claims its completion. This face returns the raw
   * claim rows (work binding + settlement JSON) for the workspace; whether a
   * claim holds a specific Work revision remains business semantics on the
   * caller side. The persistence adapter resolves both binding generations
   * (the 0024 episode columns and the pre-0024 `focus_*` columns) into
   * `workId` + `bindingWorkRevision`, so no caller needs to know which
   * generation is stored: `bindingWorkRevision` is `null` exactly for
   * pre-0024 rows, where the revision is only inside the settlement JSON.
   */
  readonly listCompletionClaims: (
    projectId: ProjectId,
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    ReadonlyArray<CompletionClaimRecord>,
    ExecutionRepositoryError,
    TransactionScope
  >;
}

/** One durable completion claim: a settled workspace execution asserting
 * `Completed` for a Work binding. `bindingWorkRevision` is `null` for
 * pre-0024 rows (legacy `focus_*` binding carries no revision column). */
export interface CompletionClaimRecord {
  readonly workId: WorkId;
  readonly bindingWorkRevision: WorkRevision | null;
  /** Raw settlement JSON. Callers re-check the settlement payload against
   * the exact Work revision. */
  readonly settlementJson: string;
}

/**
 * Deployment readiness of the completion-hold persistence faces (the
 * verification and acceptance reads the scheduler classification consults).
 *
 * A deployment whose persisted schema predates those faces must skip the
 * hold classification instead of failing it. Whether the backing tables
 * exist is a persistence fact, so the probe lives on the adapter; the
 * classification rule (which revision a PASS hold freezes) stays on the
 * caller. `E = never`: unavailability is a `false`, not a failure.
 */
export interface CompletionHoldReadService {
  readonly available: Effect.Effect<boolean, never>;
}

export class CompletionHoldRead extends Context.Service<
  CompletionHoldRead,
  CompletionHoldReadService
>()("arbor/CompletionHoldRead") {}

export class ExecutionRepository extends Context.Service<
  ExecutionRepository,
  ExecutionRepositoryService
>()("arbor/ExecutionRepository") {}

export interface LeaseServiceService {
  readonly acquire: (
    executionId: ExecutionId,
    workerId: string,
    workerIncarnationId: string,
  ) => Effect.Effect<
    LeaseRecord,
    LeaseFencingRejected | ExecutionRepositoryError,
    TransactionScope
  >;
  readonly renew: (
    executionId: ExecutionId,
    workerId: string,
    workerIncarnationId: string,
    generation: LeaseGeneration,
  ) => Effect.Effect<
    LeaseRecord,
    LeaseFencingRejected | ExecutionRepositoryError,
    TransactionScope
  >;
  readonly release: (
    executionId: ExecutionId,
    workerId: string,
    workerIncarnationId: string,
    generation: LeaseGeneration,
  ) => Effect.Effect<void, ExecutionRepositoryError, TransactionScope>;
  readonly invalidateExpired: (
    now: string,
  ) => Effect.Effect<number, ExecutionRepositoryError, TransactionScope>;
}

export class LeaseService extends Context.Service<
  LeaseService,
  LeaseServiceService
>()("arbor/LeaseService") {}

export interface AgentExecutionStateStoreService {
  readonly find: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    Option.Option<AgentExecutionState>,
    ExecutionRepositoryError,
    TransactionScope
  >;
  readonly upsert: (
    state: AgentExecutionState,
  ) => Effect.Effect<void, ExecutionRepositoryError, TransactionScope>;
}

export class AgentExecutionStateStore extends Context.Service<
  AgentExecutionStateStore,
  AgentExecutionStateStoreService
>()("arbor/AgentExecutionStateStore") {}

export interface DispatchTicket {
  readonly dispatchId: string;
  readonly acceptedAt: string;
}

export interface WorkerDispatchPortService {
  readonly dispatch: (request: {
    readonly executionId: ExecutionId;
    readonly workspaceId: WorkspaceId;
    readonly workerKind: "Agent" | "Verifier";
  }) => Effect.Effect<DispatchTicket, WorkerDispatchError>;
}

export class WorkerDispatchPort extends Context.Service<
  WorkerDispatchPort,
  WorkerDispatchPortService
>()("arbor/WorkerDispatchPort") {}

export interface ExecutionDriverPortService {
  readonly drive: (input: {
    readonly execution: Execution;
    readonly agentExecutionState: AgentExecutionState;
    readonly wakeReason: WakeReason;
    readonly context: CommandSubmissionContext;
    readonly safetyGate: RuntimeSafetyGateService;
    readonly cancellationSignal?: ProviderCancellationSignal;
  }) => Effect.Effect<ExecutionDriveOutcome, ExecutionDriverError>;
}

export type ExecutionDriveOutcome =
  | ExecutionSettlement
  | { readonly _tag: "RecoveryBlocked" }
  | {
      readonly _tag: "SandboxProviderUnavailable";
      readonly outcome: import("./sandbox-process.js").SandboxProviderUnavailableOutcome;
    }
  | { readonly _tag: "SandboxPolicyRequiredInterruption" }
  | {
      readonly _tag: "SubmittedDecisionBindingMismatch";
      readonly failureCode:
        | "DecisionRequestWorkspaceMismatch"
        | "StepManifestMismatch";
      readonly logicalStepNo: number;
      readonly repairAttempt: number;
      readonly providerTurnId: import("@arbor/domain").ProviderTurnId;
      readonly logicalActionId: string;
    }
  | {
      readonly _tag: "ApprovalRequired";
      readonly approvalId: string;
      readonly revision: number;
    };

export class ExecutionDriverPort extends Context.Service<
  ExecutionDriverPort,
  ExecutionDriverPortService
>()("arbor/ExecutionDriverPort") {}

export type ExecutionActivity =
  | { readonly _tag: "ProviderTurn"; readonly fingerprint: string }
  | { readonly _tag: "ToolInvocation"; readonly fingerprint: string }
  | { readonly _tag: "SpecialistAction"; readonly fingerprint: string };

export type SafetyDecision = "Continue" | "Stop";

/**
 * P12 `08` §7A (TR-10) — inherited P2 evolution. Additive, optional
 * observation channel widening the frozen two-argument `admitActivity`.
 * An existing two-argument caller compiles and behaves identically. The
 * frozen `ExecutionActivity` carries no attempt / progress / lease / rate
 * facts, so D1/D3/D4/D5/D6 each need an explicit signal.
 */
export interface RuntimeSafetyObservation {
  /** D1: 0-based retry ordinal (0 = first attempt). */
  readonly retryCount?: number;
  /** D4: durable progress since the previous turn boundary. */
  readonly durableProgress?: boolean;
  /**
   * D2: whether successful state-mutating progress occurred since the previous
   * boundary. Read-only inspections satisfy D4 turn progress (`durableProgress`)
   * without erasing D2 repeated-failure fingerprints (`mutatingProgress = false`).
   */
  readonly mutatingProgress?: boolean;
  /** D3: tool recursion / chaining depth. */
  readonly chainDepth?: number;
  /** D5: lease-scoped in-flight gauge. */
  readonly inFlight?: "begin" | "end";
  /** D5: lease generation the gauge is scoped to. */
  readonly leaseGeneration?: LeaseGeneration;
  /** D6: rate-window timestamp (ISO-8601). */
  readonly observedAt?: string;
}

export interface RuntimeSafetyGateService {
  readonly admitActivity: (
    executionId: ExecutionId,
    activity: ExecutionActivity,
    observation?: RuntimeSafetyObservation,
  ) => Effect.Effect<SafetyDecision>;
}

export class RuntimeSafetyGate extends Context.Service<
  RuntimeSafetyGate,
  RuntimeSafetyGateService
>()("arbor/RuntimeSafetyGate") {}

export type SchedulerDecision =
  | { readonly _tag: "Noop"; readonly reason: "ActiveMainExecution" }
  | { readonly _tag: "AdmitWork"; readonly workId: WorkId }
  | { readonly _tag: "SelectCurrentWork"; readonly workId: WorkId }
  | {
      readonly _tag: "RequestWorkSelection";
      readonly candidateWorkIds: ReadonlyArray<WorkId>;
    }
  | { readonly _tag: "Idle" };

export interface WorkWait {
  readonly workId: WorkId;
  readonly waitSpec: WaitSpec;
  readonly registeredAt: string;
  readonly updatedAt: string;
}

export interface SchedulerTimer {
  readonly timerId: string;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId | null;
  readonly kind: "TimeReached";
  readonly fireAt: string;
  readonly createdAt: string;
}

export interface ExecutionSchedulerService {
  readonly reevaluate: (
    workspaceId: WorkspaceId,
    wakeReason: WakeReason,
  ) => Effect.Effect<SchedulerDecision, ExecutionSchedulerError>;
  readonly registerWorkWait: (
    wait: WorkWait,
  ) => Effect.Effect<void, WorkWaitStoreError, TransactionScope>;
  readonly clearWorkWait: (
    workId: WorkId,
  ) => Effect.Effect<void, WorkWaitStoreError, TransactionScope>;
  readonly scheduleTimer: (
    timer: SchedulerTimer,
  ) => Effect.Effect<void, SchedulerTimerStoreError, TransactionScope>;
  readonly dueTimers: (
    now: string,
  ) => Effect.Effect<
    ReadonlyArray<SchedulerTimer>,
    SchedulerTimerStoreError,
    TransactionScope
  >;
}

export class ExecutionScheduler extends Context.Service<
  ExecutionScheduler,
  ExecutionSchedulerService
>()("arbor/ExecutionScheduler") {}

export interface RunnableWorkSourceService {
  readonly classify: (workspaceId: WorkspaceId) => Effect.Effect<
    {
      readonly current: Option.Option<WorkId>;
      readonly runnable: ReadonlyArray<WorkId>;
    },
    RunnableWorkSourceError
  >;
}

export class RunnableWorkSource extends Context.Service<
  RunnableWorkSource,
  RunnableWorkSourceService
>()("arbor/RunnableWorkSource") {}

export interface WorkWaitStoreService {
  readonly upsert: (
    wait: WorkWait,
  ) => Effect.Effect<void, WorkWaitStoreError, TransactionScope>;
  readonly findByWork: (
    workId: WorkId,
  ) => Effect.Effect<
    Option.Option<WorkWait>,
    WorkWaitStoreError,
    TransactionScope
  >;
  readonly clear: (
    workId: WorkId,
  ) => Effect.Effect<void, WorkWaitStoreError, TransactionScope>;
  readonly listActive: () => Effect.Effect<
    ReadonlyArray<WorkWait>,
    WorkWaitStoreError,
    TransactionScope
  >;
}

export class WorkWaitStore extends Context.Service<
  WorkWaitStore,
  WorkWaitStoreService
>()("arbor/WorkWaitStore") {}

export interface SchedulerTimerStoreService {
  readonly schedule: (
    timer: SchedulerTimer,
  ) => Effect.Effect<void, SchedulerTimerStoreError, TransactionScope>;
  readonly due: (
    now: string,
  ) => Effect.Effect<
    ReadonlyArray<SchedulerTimer>,
    SchedulerTimerStoreError,
    TransactionScope
  >;
  readonly cancel: (
    timerId: string,
  ) => Effect.Effect<void, SchedulerTimerStoreError, TransactionScope>;
}

export class SchedulerTimerStore extends Context.Service<
  SchedulerTimerStore,
  SchedulerTimerStoreService
>()("arbor/SchedulerTimerStore") {}

export type InvocationRef = string;

export interface ReconciliationSourceService {
  readonly pending: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    ReadonlyArray<InvocationRef>,
    ReconciliationSourceError,
    TransactionScope
  >;
}

export class ReconciliationSource extends Context.Service<
  ReconciliationSource,
  ReconciliationSourceService
>()("arbor/ReconciliationSource") {}

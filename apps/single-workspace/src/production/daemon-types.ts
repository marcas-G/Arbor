import type {
  AttentionPollPolicyConfig,
  AttentionPollQualificationProbe,
  CommandGateway,
  VerificationSignalReconciliationQualificationProbe,
  WorkflowSignalConsumer,
} from "@arbor/application";
import type { Principal, ProjectId } from "@arbor/domain";
import type {
  ExecutionLeaseQualificationProbe,
  ExecutionSettlementQualificationProbe,
  SubmittedDecisionRecoveryQualificationProbe,
} from "@arbor/execution-runtime";
import type {
  AcceptanceRepository,
  AgentExecutionStateStore,
  AttentionPollStore,
  AttentionProjectionStore,
  BlobStorePort,
  Clock,
  CommandStore as CommandStoreService,
  ConsumerDeadLetterStore,
  ConsumerOffsetStore,
  ControlApprovalStore,
  ConversationAttemptStore,
  ConversationResponseJobStore,
  DeliverableRepository,
  DependencyRepository,
  DomainEventJournal,
  EnvironmentResolverPort,
  EnvironmentRevisionStore,
  ExecutableApprovalStore,
  ExecutionDriverPort,
  ExecutionRepository,
  ExecutionScheduler,
  FormationFulfillmentStore,
  FormationProposalStore,
  IdGenerator,
  InboxProjectionStore,
  LeaseService,
  OwnershipWriteService,
  ProjectEnvironmentPort,
  ProjectionStore,
  ProjectRepository,
  ProviderDeploymentBreaker,
  ReconciliationSource,
  RecordEnvironmentChange,
  RecoveryAttentionFactStore,
  RetryVerificationOriginRepository,
  RuntimeSafetyGate,
  SandboxPolicyDecisionStore,
  SandboxProviderUnavailableAttentionQueue,
  SandboxProviderUnavailableStore,
  SchedulerTimerStore,
  TransactionPort,
  VerificationRepository,
  VerificationSignalReconciliationStore,
  WorkerDispatchPort,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceResourceActivationStore,
  WorkWaitStore,
} from "@arbor/ports";
import { Context, type Effect, type Scope } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { T1RecoveryState } from "../health.js";
import type {
  ConsumerLoopDaemon,
  DriftWatcherTrigger,
  ProductionDaemon,
  RecoveryDaemon,
} from "../transport/daemons.js";

export interface ConversationTickDispatchOptions {
  readonly executionScope?: Scope.Scope;
  readonly inFlightExecutions?: Set<string>;
}

export interface ProductionDaemonServiceShape<R = never> {
  readonly daemon: ProductionDaemon<R>;
  readonly recovery: RecoveryDaemon<R>;
  readonly consumers: ReadonlyArray<ConsumerLoopDaemon<R>>;
  readonly driftWatcher: DriftWatcherTrigger;
  readonly runConversationTick?: (
    options?: ConversationTickDispatchOptions,
  ) => Effect.Effect<void, unknown, R>;
}

export class ProductionDaemonService extends Context.Service<
  ProductionDaemonService,
  ProductionDaemonServiceShape<ProductionDaemonServices>
>()("arbor/ProductionDaemonService") {}

/** Test-only process-local pause seam; regular daemon startup leaves it absent. */
export type ConversationResponseQualificationProbe = (event: {
  readonly boundary:
    | "AH13BeforeResponseSweepCommit"
    | "AH13AfterResponseSweepCommit";
  readonly messageId: string;
  readonly executionId: string;
}) => Promise<void>;

/** Test-only pause seam around the real Executable-approval TTL transaction. */
export type ExecutableApprovalExpiryQualificationProbe = (
  event:
    | {
        readonly boundary: "P38BeforeExecutableApprovalExpiryTransaction";
        readonly now: string;
      }
    | {
        readonly boundary: "P38AfterExecutableApprovalExpiryMutationBeforeCommit";
        readonly now: string;
        readonly approvalIds: ReadonlyArray<string>;
      },
) => Promise<void>;

export interface ProductionDaemonConfig {
  readonly projectId?: ProjectId;
  readonly principal: Principal;
  /** Test-only startup trace; absent from ordinary production composition. */
  readonly startupDiagnosticProbe?: (phase: string) => void;
  readonly batchSize?: number;
  /** Deployment-pinned Attention poll lease, queue and backoff profile. */
  readonly attentionPollPolicy?: AttentionPollPolicyConfig;
  readonly bindingFingerprint: string;
  readonly getBindingFingerprint?: () => string;
  readonly configurationRevision: string;
  readonly executionSettlementQualificationProbe?: ExecutionSettlementQualificationProbe;
  readonly executionLeaseQualificationProbe?: ExecutionLeaseQualificationProbe;
  readonly submittedDecisionRecoveryQualificationProbe?: SubmittedDecisionRecoveryQualificationProbe;
  readonly conversationResponseQualificationProbe?: ConversationResponseQualificationProbe;
  readonly executableApprovalExpiryQualificationProbe?: ExecutableApprovalExpiryQualificationProbe;
  /** Process-local test seam for the durable Deliver Attention poll boundary. */
  readonly attentionPollQualificationProbe?: AttentionPollQualificationProbe;
  readonly verificationSignalReconciliationQualificationProbe?: VerificationSignalReconciliationQualificationProbe;
  readonly verificationRuntimeDirectory?: string;
  /** OS Delivery Gate toggle (defaults to `true` in production). */
  readonly deliveryGateEnabled?: boolean;
  /** Maximum automatic rework rounds on Delivery Gate Verifier Fail (default `2`). */
  readonly deliveryGateMaxAutoReworkRounds?: number;
}

export type ProductionDaemonServices =
  | SqlClient
  | Clock
  | CommandGateway
  | CommandStoreService
  | TransactionPort
  | DomainEventJournal
  | ConsumerOffsetStore
  | ConsumerDeadLetterStore
  | AttentionPollStore
  | AttentionProjectionStore
  | RecoveryAttentionFactStore
  | SandboxPolicyDecisionStore
  | SandboxProviderUnavailableStore
  | SandboxProviderUnavailableAttentionQueue
  | ProjectionStore
  | ExecutionRepository
  | LeaseService
  | AgentExecutionStateStore
  | ExecutionDriverPort
  | WorkerDispatchPort
  | RuntimeSafetyGate
  | ReconciliationSource
  | ExecutionScheduler
  | SchedulerTimerStore
  | IdGenerator
  | VerificationRepository
  | AcceptanceRepository
  | DependencyRepository
  | DeliverableRepository
  | WorkRepository
  | WorkWaitStore
  | WorkspaceRepository
  | WorkspaceResourceActivationStore
  | FormationProposalStore
  | FormationFulfillmentStore
  | InboxProjectionStore
  | ExecutableApprovalStore
  | WorkflowSignalConsumer
  | EnvironmentResolverPort
  | ProjectEnvironmentPort
  | RecordEnvironmentChange
  | EnvironmentRevisionStore
  | BlobStorePort
  | T1RecoveryState
  | OwnershipWriteService
  | ConversationResponseJobStore
  | ControlApprovalStore
  | ConversationAttemptStore
  | ProviderDeploymentBreaker
  | ProjectRepository
  | RetryVerificationOriginRepository
  | VerificationSignalReconciliationStore;

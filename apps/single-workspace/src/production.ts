import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  type AttentionPollPolicyConfig,
  type AttentionPollQualificationProbe,
  AuthorityResolverPort,
  CommandGateway,
  type CommandHandlerRegistry,
  type CompletionConsumerDependencies,
  type ConsumerLoopStores,
  type DependencyCoordinatorDependencies,
  type EnvironmentDriftDeps,
  ensureVerifierSpawned,
  type FormationConsumerDependencies,
  type ParentUserGovernanceFacts,
  planSnapshotRetention,
  pollOnce,
  pruneSnapshots,
  type RetentionPolicy,
  recoverConversationResponseAdmission,
  runAttentionPollOnce,
  runConversationResponseSettlementSweep,
  runConversationResponseTrigger,
  runFormationConsumer,
  runVerificationConsumer,
  runVerificationSignalReconciliationSweep,
  type SnapshotPruningResult,
  type SnapshotRetentionError,
  type SnapshotRetentionPlan,
  type VerificationConsumerDependencies,
  type VerificationSignalReconciliationQualificationProbe,
  WorkflowSignalConsumer,
} from "@arbor/application";
import { defaultBlobRoot } from "@arbor/blob-local";
import {
  conversationResponseEpisode,
  type ExecutionId,
  isHistoricalUnboundProject,
  type Principal,
  type ProjectId,
  type WakeReason,
} from "@arbor/domain";
import {
  containFencingRejection,
  type ExecutionLeaseQualificationProbe,
  type ExecutionSettlementQualificationProbe,
  preDispatchCheck,
  runExecution,
  type SubmittedDecisionRecoveryQualificationProbe,
  startupRecovery,
  sweepRecovery,
} from "@arbor/execution-runtime";
import {
  CURRENT_MIGRATIONS,
  makeProjectAttentionProjectionStore,
  P10_ATTENTION_CONSUMER_ID,
  runMigrations,
} from "@arbor/persistence-sqlite";
import {
  AcceptanceRepository,
  type AgentExecutionStateStore,
  AttentionPollStore,
  AttentionProjectionStore,
  BlobStorePort,
  Clock,
  type CommandStore,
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
  type ExecutionDriverPort,
  ExecutionRepository,
  ExecutionScheduler,
  FormationFulfillmentStore,
  FormationProposalStore,
  IdGenerator,
  InboxProjectionStore,
  type LeaseService,
  OwnershipWriteService,
  type PermissionGrantRepository,
  ProjectEnvironmentPort,
  ProjectionQueryPort,
  ProjectionStore,
  ProjectRepository,
  ProviderDeploymentBreaker,
  type ReconciliationSource,
  RecordEnvironmentChange,
  RecoveryAttentionFactStore,
  type ResourceOwnershipRepository,
  RetryVerificationOriginRepository,
  type RuntimeSafetyGate,
  type SandboxPolicyDecisionStore,
  SandboxProviderUnavailableAttentionQueue,
  SandboxProviderUnavailableStore,
  type SchedulerTimerStore,
  ToolObservationReplayAttentionFactStore,
  TransactionPort,
  VerificationRepository,
  VerificationSignalReconciliationStore,
  type WorkerDispatchPort,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceResourceActivationStore,
  WorkWaitStore,
} from "@arbor/ports";
import { reconcileProjectActivationAttention } from "@arbor/projection-runtime";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { T1RecoveryState } from "./health.js";
import { makeResponseBodyOf } from "./response-body.js";
import {
  SandboxAuthoritySnapshot,
  sandboxIssuerSnapshotOf,
} from "./sandbox-authority-bundle.js";
import type { AuthenticatorService } from "./transport/auth.js";
import {
  publishConversationSettled,
  registerExecutionMessageLink,
} from "./transport/conversation-progress-bridge.js";
import {
  type ConsumerLoopDaemon,
  completionConsumerDaemon,
  type DriftWatcherTrigger,
  dependencyCoordinatorDaemon,
  driftWatcherFromDeps,
  formationConsumerDaemon,
  makeProductionDaemon,
  type ProductionDaemon,
  type RecoveryDaemon,
  verificationConsumerDaemon,
  workflowSignalConsumerDaemon,
} from "./transport/daemons.js";
import {
  type CliShell,
  type CreateProjectPostCommitBeforeActivationQualificationProbe,
  type ExternalSubmissionPort,
  type HttpShell,
  makeCliShell,
  makeExternalSubmissionFromServices,
  makeHttpShell,
  makeRepositoryInputsLoader,
  makeTransportCore,
  makeWebShell,
  makeWebSocketShell,
  type TransportCore,
  viewQueryFaceWithRetryAvailability,
  type WebShell,
  type WebSocketShell,
} from "./transport/index.js";

/**
 * B-7 — the production deployment surfaces (P12 `10` §5, F6).
 *
 * All wiring is composition-root wiring (`apps/*`): the transport boundary,
 * the production daemon (migrate + T1 startup recovery + offset-driven
 * consumer loops), the drift-watcher probe trigger, and the snapshot-retention
 * ops surface. No daemon is a new package and none mutates canonical state
 * directly — they submit through the `CommandGateway` / Application ports
 * (CI-1). No alternative parallel runtime is introduced.
 */

// --- transport boundary ----------------------------------------------------

export interface TransportBoundaryService {
  readonly submission: ExternalSubmissionPort;
  readonly core: TransportCore;
  readonly http: HttpShell;
  readonly webSocket: WebSocketShell;
  readonly cli: CliShell;
  readonly web: WebShell;
  /** Explicit composition fact. The AuthenticatorService itself may be the
   * local fallback even when no remote authenticator was configured. */
  readonly authenticatorConfigured: boolean;
  /** The transport-boundary authenticator (P12 `10` §3) — exposed for
   * app-level transport surfaces (conversation-progress SSE ownership). */
  readonly authenticator: AuthenticatorService;
}

export class TransportBoundary extends Context.Service<
  TransportBoundary,
  TransportBoundaryService
>()("arbor/TransportBoundary") {}

export type TransportBoundaryServices =
  | ProjectionQueryPort
  | AuthorityResolverPort
  | CommandGateway
  | CommandStore
  | CommandHandlerRegistry
  | TransactionPort
  | ProjectRepository
  | WorkspaceRepository
  | WorkspaceResourceActivationStore
  | ExecutionRepository
  | WorkRepository
  | VerificationRepository
  | PermissionGrantRepository
  | Clock
  | IdGenerator
  | ExecutionScheduler
  | ProjectEnvironmentPort
  | OwnershipWriteService
  | ResourceOwnershipRepository
  | SandboxAuthoritySnapshot;

/** The production transport boundary: the composition-root submission face
 * (resolver + canonicalFacts/grants loading) plus the P12 shells bound to the
 * frozen `ProjectionQueryPort` read face. */
export const TransportBoundaryLive = (
  authenticator: AuthenticatorService,
  governance: ParentUserGovernanceFacts,
  authenticatorConfigured: boolean,
  postCommitBeforeActivationProbe?: CreateProjectPostCommitBeforeActivationQualificationProbe,
): Layer.Layer<TransportBoundary, never, TransportBoundaryServices> =>
  Layer.effect(
    TransportBoundary,
    Effect.gen(function* () {
      const queryPort = yield* ProjectionQueryPort;
      const resolver = yield* AuthorityResolverPort;
      const transaction = yield* TransactionPort;
      const authoritySnapshot = yield* SandboxAuthoritySnapshot;
      const sandboxPolicyGrantIssuerConfigSnapshot =
        sandboxIssuerSnapshotOf(authoritySnapshot);
      const retryVerificationOrigins = yield* Effect.serviceOption(
        RetryVerificationOriginRepository,
      );
      const loadInputs = yield* makeRepositoryInputsLoader(
        governance,
        sandboxPolicyGrantIssuerConfigSnapshot,
      );
      const submission = yield* makeExternalSubmissionFromServices(
        governance,
        postCommitBeforeActivationProbe,
        sandboxPolicyGrantIssuerConfigSnapshot,
      );
      const core = makeTransportCore({
        views: viewQueryFaceWithRetryAvailability(
          queryPort,
          resolver,
          loadInputs,
          (workspaceId) =>
            Option.isSome(retryVerificationOrigins)
              ? transaction
                  .transact(
                    retryVerificationOrigins.value.listCurrentUnboundLegacyInbox(
                      workspaceId,
                    ),
                  )
                  .pipe(Effect.orDie)
              : Effect.succeed([]),
        ),
        authenticator,
        submission,
      });
      return TransportBoundary.of({
        submission,
        core,
        http: makeHttpShell(core),
        webSocket: makeWebSocketShell(core),
        cli: makeCliShell(core),
        authenticator,
        authenticatorConfigured,
        web: makeWebShell(core),
      });
    }),
  );

// --- production daemon -----------------------------------------------------

export interface ProductionDaemonServiceShape<R = never> {
  readonly daemon: ProductionDaemon<R>;
  readonly recovery: RecoveryDaemon<R>;
  readonly consumers: ReadonlyArray<ConsumerLoopDaemon<R>>;
  readonly driftWatcher: DriftWatcherTrigger;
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
  /** P12 v1.43 deployment-pinned Attention poll lease, queue and backoff profile. */
  readonly attentionPollPolicy?: AttentionPollPolicyConfig;
  readonly bindingFingerprint: string;
  readonly configurationRevision: string;
  readonly executionSettlementQualificationProbe?: ExecutionSettlementQualificationProbe;
  readonly executionLeaseQualificationProbe?: ExecutionLeaseQualificationProbe;
  readonly submittedDecisionRecoveryQualificationProbe?: SubmittedDecisionRecoveryQualificationProbe;
  readonly conversationResponseQualificationProbe?: ConversationResponseQualificationProbe;
  readonly executableApprovalExpiryQualificationProbe?: ExecutableApprovalExpiryQualificationProbe;
  /** Process-local test seam for the durable Deliver Attention poll boundary. */
  readonly attentionPollQualificationProbe?: AttentionPollQualificationProbe;
  readonly verificationSignalReconciliationQualificationProbe?: VerificationSignalReconciliationQualificationProbe;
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

/** The production daemon assembly. `start` = migrations -> T1 startup recovery
 * -> mark readiness; `recoveryTick` = T2/T3 sweep; `pollConsumers` = one
 * offset-driven poll per consumer. */
export const ProductionDaemonServiceLive = (
  config: ProductionDaemonConfig,
): Layer.Layer<ProductionDaemonService, never, ProductionDaemonServices> =>
  Layer.effect(
    ProductionDaemonService,
    Effect.gen(function* () {
      const tx = yield* TransactionPort;
      const sql = yield* SqlClient;
      const clock = yield* Clock;
      const executableApprovals = yield* ExecutableApprovalStore;
      const ids = yield* IdGenerator;
      const attentionPoll = yield* AttentionPollStore;
      const journal = yield* DomainEventJournal;
      const offsets = yield* ConsumerOffsetStore;
      const deadLetters = yield* ConsumerDeadLetterStore;
      const projection = yield* ProjectionStore;
      const attentionProjection = yield* AttentionProjectionStore;
      const activationIntents = yield* WorkspaceResourceActivationStore;
      const ownershipWrite = yield* OwnershipWriteService;
      const projectEnvironment = yield* ProjectEnvironmentPort;
      const recoveryAttentionFacts = yield* RecoveryAttentionFactStore;
      const verificationSignalReconciliation = yield* Effect.serviceOption(
        VerificationSignalReconciliationStore,
      );
      const sandboxUnavailableQueue = yield* Effect.serviceOption(
        SandboxProviderUnavailableAttentionQueue,
      );
      const sandboxUnavailableFacts = yield* Effect.serviceOption(
        SandboxProviderUnavailableStore,
      );
      const toolObservationReplayAttentionFacts = yield* Effect.serviceOption(
        ToolObservationReplayAttentionFactStore,
      );
      const verifications = yield* VerificationRepository;
      const acceptances = yield* AcceptanceRepository;
      const dependencies = yield* DependencyRepository;
      const deliverables = yield* DeliverableRepository;
      const works = yield* WorkRepository;
      const proposals = yield* FormationProposalStore;
      const formationFulfillments = yield* FormationFulfillmentStore;
      const controlApprovals = yield* ControlApprovalStore;
      const inbox = yield* InboxProjectionStore;
      const workspaces = yield* WorkspaceRepository;
      const executions = yield* ExecutionRepository;
      const workflowSignals = yield* WorkflowSignalConsumer;
      const commandStore = yield* CommandStoreService;
      const retryOrigins = yield* RetryVerificationOriginRepository;
      const waitStore = yield* WorkWaitStore;
      const scheduler = yield* ExecutionScheduler;
      const projectRepository = yield* ProjectRepository;
      const hasRunnableOwner = (id: ProjectId) =>
        tx
          .transact(projectRepository.findById(id))
          .pipe(
            Effect.map(
              (owner) =>
                Option.isSome(owner) &&
                !isHistoricalUnboundProject(owner.value),
            ),
          );
      const gateway = yield* CommandGateway;
      const conversationJobs = yield* ConversationResponseJobStore;
      const conversationAttempts = yield* ConversationAttemptStore;
      const t1 = yield* T1RecoveryState;
      const resolver = yield* EnvironmentResolverPort;
      const changes = yield* RecordEnvironmentChange;
      const revisions = yield* EnvironmentRevisionStore;
      const blobs = yield* BlobStorePort;

      const formationDeps: FormationConsumerDependencies = {
        gateway,
        workspaces: {
          findById: (workspaceId) =>
            tx.transact(workspaces.findById(workspaceId)),
        },
        proposals: {
          findById: (proposalId) => tx.transact(proposals.findById(proposalId)),
        },
        fulfillments: {
          put: (record) => tx.transact(formationFulfillments.put(record)),
        },
        ownershipWrite,
        environment: projectEnvironment,
      };

      const f18ReconciliationLeaseOwner = `f18-reconciliation:${randomUUID()}`;
      const reconcileVerificationSignals = Effect.gen(function* () {
        if (Option.isNone(verificationSignalReconciliation)) return;
        const configuredProjects = yield* sql.unsafe<{
          readonly project_id: string;
        }>(
          "SELECT project_id FROM projects WHERE json_extract(resource_source_json,'$._tag') <> 'ConversationOnly' ORDER BY project_id",
        );
        for (const project of configuredProjects) {
          yield* runVerificationSignalReconciliationSweep(
            project.project_id as ProjectId,
            {
              tx,
              store: verificationSignalReconciliation.value,
              journal,
              commands: commandStore,
              retryOrigins,
              verifications,
              works,
              workspaces,
              projects: projectRepository,
              waits: waitStore,
              scheduler,
              inbox,
              clock,
              ...(config.verificationSignalReconciliationQualificationProbe ===
              undefined
                ? {}
                : {
                    qualificationProbe:
                      config.verificationSignalReconciliationQualificationProbe,
                  }),
            },
            {
              leaseOwner: f18ReconciliationLeaseOwner,
              leaseTtlMs: config.attentionPollPolicy?.leaseTtlMs ?? 30_000,
              batchSize: config.batchSize ?? 50,
            },
          );
        }
      });

      const expireExecutableApprovals = Effect.gen(function* () {
        const now = yield* clock.now();
        if (config.executableApprovalExpiryQualificationProbe !== undefined) {
          yield* Effect.promise(
            () =>
              config.executableApprovalExpiryQualificationProbe?.({
                boundary: "P38BeforeExecutableApprovalExpiryTransaction",
                now,
              }) ?? Promise.resolve(),
          );
        }
        yield* tx.transact(
          Effect.gen(function* () {
            const expired = yield* executableApprovals.expireDue({
              now,
              expiredBy: config.principal,
              ...(config.batchSize === undefined
                ? {}
                : { batchSize: config.batchSize }),
            });
            if (
              config.executableApprovalExpiryQualificationProbe !== undefined
            ) {
              yield* Effect.promise(
                () =>
                  config.executableApprovalExpiryQualificationProbe?.({
                    boundary:
                      "P38AfterExecutableApprovalExpiryMutationBeforeCommit",
                    now,
                    approvalIds: expired.map((approval) => approval.approvalId),
                  }) ?? Promise.resolve(),
              );
            }
            return expired;
          }),
        );
      }).pipe(Effect.orDie);

      const stores: ConsumerLoopStores = {
        tx,
        journal,
        offsets,
        deadLetters,
        projection,
      };

      const attentionPollPolicy = {
        leaseOwner: yield* ids.generate<string>("AttentionPollOwner"),
        leaseTtlMs: config.attentionPollPolicy?.leaseTtlMs ?? 30_000,
        eventBatchSize: config.batchSize ?? 50,
        queueBatchSize: config.attentionPollPolicy?.queueBatchSize ?? 64,
        baseBackoffMs: config.attentionPollPolicy?.baseBackoffMs ?? 1_000,
        maxBackoffMs: config.attentionPollPolicy?.maxBackoffMs ?? 60_000,
        backoffExponentCap: config.attentionPollPolicy?.backoffExponentCap ?? 6,
      };

      const consumers: Array<ConsumerLoopDaemon<ProductionDaemonServices>> = [];
      // Product shape: consumers run for EVERY open project, discovered at
      // TICK time (after migrations), incrementally registered — projects
      // created at runtime get consumers without a daemon restart. The
      // explicit config entry is always included first.
      const seenConsumerProjects = new Set<string>();
      const reconciledLegacyClaims = new Set<string>();
      const dynamicConsumers: Array<
        ConsumerLoopDaemon<ProductionDaemonServices>
      > = [];
      const verificationDeps: VerificationConsumerDependencies<never> = {
        gateway,
        verifications: {
          findOpenByWorkRevision: (workId, workRevision) =>
            tx.transact(
              verifications.findOpenByWorkRevision(workId, workRevision),
            ),
          findById: (verificationId) =>
            tx.transact(verifications.findById(verificationId)),
          listByWork: (workId) => tx.transact(verifications.listByWork(workId)),
        },
        works: { findById: (workId) => tx.transact(works.findById(workId)) },
        workspaces: {
          findById: (workspaceId) =>
            tx.transact(workspaces.findById(workspaceId)),
        },
        executions: {
          findById: (executionId) =>
            tx.transact(executions.findById(executionId)),
        },
      };
      const completionDeps: CompletionConsumerDependencies = {
        gateway,
        verifications: {
          findById: (verificationId) =>
            tx.transact(verifications.findById(verificationId)),
        },
        acceptances: {
          findByWorkRevision: (workId, workRevision) =>
            tx.transact(acceptances.findByWorkRevision(workId, workRevision)),
        },
        works: { findById: (workId) => tx.transact(works.findById(workId)) },
      };
      const dependencyDeps: DependencyCoordinatorDependencies<never> = {
        gateway,
        dependencies: {
          listUnsatisfiedByProject: (targetProjectId) =>
            tx.transact(dependencies.listUnsatisfiedByProject(targetProjectId)),
        },
        deliverables: {
          findById: (deliverableId) =>
            tx.transact(deliverables.findById(deliverableId)),
          listArtifactRoles: (deliverableId) =>
            tx.transact(deliverables.listArtifactRoles(deliverableId)),
          deliverablesByProject: (targetProjectId) =>
            Effect.gen(function* () {
              const rows = yield* tx.transact(
                deliverables.listByProject(targetProjectId),
              );
              return yield* Effect.forEach(
                rows,
                (row) =>
                  Effect.map(
                    tx.transact(
                      deliverables.listArtifactRoles(row.deliverableId),
                    ),
                    (artifactRoles) => ({
                      deliverableId: row.deliverableId,
                      sourceWorkId: row.sourceWorkId,
                      sourceWorkRevision: row.sourceWorkRevision,
                      kind: row.kind,
                      artifactRoles,
                    }),
                  ),
                { concurrency: 1 },
              );
            }),
        },
        works: {
          findById: (workId) => tx.transact(works.findById(workId)),
        },
      };

      const registerProjectConsumers = Effect.gen(function* () {
        const consumerSql = yield* SqlClient;
        const openRows = yield* Effect.orDie(
          consumerSql.unsafe<{ project_id: string }>(
            "SELECT project_id FROM projects WHERE lifecycle = 'Open' AND json_extract(resource_source_json,'$._tag') <> 'ConversationOnly'",
          ),
        );
        if (config.projectId !== undefined) {
          seenConsumerProjects.add(String(config.projectId));
        }
        for (const row of openRows) {
          seenConsumerProjects.add(row.project_id);
        }
        for (const projectIdValue of seenConsumerProjects) {
          const projectId = projectIdValue as never;
          if (!(yield* hasRunnableOwner(projectId))) continue;
          if (!reconciledLegacyClaims.has(projectIdValue)) {
            let sequence = 0;
            while (true) {
              const historical = yield* tx.transact(
                journal.readAfter(projectId, sequence, 500),
              );
              if (historical.length === 0) break;
              const claimEvents = historical.filter(
                (event) => event.eventType === "ExecutionSettled",
              );
              if (claimEvents.length > 0) {
                yield* runVerificationConsumer(
                  claimEvents.map((event) => ({
                    eventType: event.eventType,
                    payload: event.payload,
                    eventId: String(event.eventId),
                    occurredAt: event.occurredAt,
                  })),
                  verificationDeps,
                  projectId,
                  config.principal,
                );
              }
              sequence = historical.at(-1)?.sequence ?? sequence;
              if (historical.length < 500) break;
            }
            reconciledLegacyClaims.add(projectIdValue);
          }
          if (
            dynamicConsumers.some(
              (consumer) => String(consumer.projectId) === projectIdValue,
            )
          ) {
            continue;
          }
          dynamicConsumers.push(
            {
              consumerId: P10_ATTENTION_CONSUMER_ID,
              projectId,
              batchSize: config.batchSize ?? 50,
              poll: pollOnce(
                P10_ATTENTION_CONSUMER_ID,
                projectId,
                config.batchSize ?? 50,
                {
                  ...stores,
                  projection: makeProjectAttentionProjectionStore(
                    projectId,
                    recoveryAttentionFacts,
                    attentionProjection,
                    activationIntents,
                    Option.isSome(toolObservationReplayAttentionFacts)
                      ? toolObservationReplayAttentionFacts.value
                      : undefined,
                    Option.isSome(sandboxUnavailableFacts)
                      ? sandboxUnavailableFacts.value
                      : undefined,
                    Option.isSome(sandboxUnavailableQueue)
                      ? sandboxUnavailableQueue.value
                      : undefined,
                  ),
                  handlers: () => Effect.succeed([]),
                },
              ),
            },
            dependencyCoordinatorDaemon({
              consumerId: "dependency-coordinator",
              projectId,
              principal: config.principal,
              batchSize: config.batchSize ?? 50,
              stores,
              dependencies: dependencyDeps,
            }),
            formationConsumerDaemon({
              consumerId: "formation",
              projectId,
              batchSize: config.batchSize ?? 50,
              stores,
              dependencies: formationDeps,
            }),
            verificationConsumerDaemon({
              consumerId: "verification",
              projectId,
              batchSize: config.batchSize ?? 50,
              stores,
              principal: config.principal,
              dependencies: verificationDeps as never,
            }),
            completionConsumerDaemon({
              consumerId: "completion",
              projectId,
              batchSize: config.batchSize ?? 50,
              stores,
              principal: config.principal,
              dependencies: completionDeps,
            }),
            workflowSignalConsumerDaemon({
              consumerId: "workflow-signals",
              projectId,
              batchSize: config.batchSize ?? 50,
              stores,
              consumer: workflowSignals,
            }),
          );
        }
      }).pipe(Effect.asVoid);
      const spawnOpenVerifiers = Effect.gen(function* () {
        const consumerSql = yield* SqlClient;
        const rows = yield* consumerSql.unsafe<{
          verification_id: string;
          project_id: string;
        }>(
          "SELECT verification_id, project_id FROM verifications WHERE state = 'Open' ORDER BY created_at, verification_id",
        );
        for (const row of rows) {
          const verification = yield* tx.transact(
            verifications.findById(row.verification_id as never),
          );
          if (Option.isNone(verification)) continue;
          // P8 G4: execution ownership is frozen on the Verification row.
          // A later Work/Workspace ownership move must not retarget a pending
          // verifier spawn to a different owner.
          const ownerWorkspaceId = verification.value.ownerWorkspaceId;
          if (ownerWorkspaceId === undefined) continue;
          const verifierExecutionId =
            verification.value.verificationExecutionIds[0];
          if (verifierExecutionId === undefined) continue;
          const mission = verification.value.missionSnapshot;
          const required = mission.criteria.filter(
            (criterion) => criterion.required,
          ).length;
          yield* ensureVerifierSpawned(
            {
              verification: verification.value,
              projectId: row.project_id as never,
              ownerWorkspaceId,
              verifierExecutionId,
              missionDigest: `${mission.goal} [criteria=${mission.criteria.length} required=${required}]`,
            },
            {
              gateway,
              verifications,
              executions,
              tx,
              clock,
              principal: config.principal,
            },
          );
        }
      }).pipe(Effect.asVoid);
      consumers.push({
        consumerId: "dynamic-project-consumers",
        projectId: config.projectId ?? ("" as never),
        batchSize: config.batchSize ?? 50,
        poll: Effect.flatMap(registerProjectConsumers, () =>
          Effect.flatMap(
            Effect.forEach(dynamicConsumers, (consumer) => consumer.poll, {
              concurrency: 1,
            }),
            () => spawnOpenVerifiers,
          ),
        ) as never,
      });

      consumers.push({
        consumerId: P10_ATTENTION_CONSUMER_ID,
        batchSize: attentionPollPolicy.eventBatchSize,
        poll: runAttentionPollOnce(
          P10_ATTENTION_CONSUMER_ID,
          attentionPollPolicy,
          {
            tx,
            clock,
            journal,
            offsets,
            deadLetters,
            pollStore: attentionPoll,
            recoveryFacts: recoveryAttentionFacts,
            attentionRows: attentionProjection,
            ...(Option.isNone(verificationSignalReconciliation)
              ? {}
              : {
                  verificationReconciliationQueue:
                    verificationSignalReconciliation.value,
                }),
            ...(Option.isNone(sandboxUnavailableQueue)
              ? {}
              : { sandboxUnavailableQueue: sandboxUnavailableQueue.value }),
            projectionForProject: (projectId) =>
              makeProjectAttentionProjectionStore(
                projectId,
                recoveryAttentionFacts,
                attentionProjection,
                activationIntents,
                undefined,
                Option.isSome(sandboxUnavailableFacts)
                  ? sandboxUnavailableFacts.value
                  : undefined,
                Option.isSome(sandboxUnavailableQueue)
                  ? sandboxUnavailableQueue.value
                  : undefined,
              ),
            ...(config.attentionPollQualificationProbe === undefined
              ? {}
              : {
                  qualificationProbe: config.attentionPollQualificationProbe,
                }),
          },
        ),
      });

      const driftDeps: EnvironmentDriftDeps = {
        resolver,
        changes: {
          latestChange: (projectId) =>
            Effect.mapError(
              tx.transact(changes.latestChange(projectId)),
              (cause) => ({ _tag: "ChangeReadFailure" as const, cause }),
            ),
        },
        revisions: {
          current: (projectId) =>
            Effect.mapError(
              tx.transact(revisions.current(projectId)),
              (cause) => ({ _tag: "RevisionReadFailure" as const, cause }),
            ),
        },
        anchoredSnapshot: {
          readBlob: (blobRef) =>
            Effect.mapError(
              Effect.map(blobs.get(blobRef), (bytes) =>
                new TextDecoder().decode(bytes),
              ),
              (cause) => ({
                _tag: "AnchoredSnapshotReadFailure" as const,
                cause,
              }),
            ),
        },
      };

      const activationAttention = (projectId: ProjectId) =>
        reconcileProjectActivationAttention(
          {
            transactions: tx,
            activationIntents,
            attentionProjection,
          },
          projectId,
        );
      const recoverProjectResourceActivations = Effect.gen(function* () {
        const intents = yield* tx.transact(activationIntents.listAll());
        const projectIds = [
          ...new Set(intents.map((intent) => String(intent.projectId))),
        ];
        for (const projectIdValue of projectIds) {
          yield* activationAttention(projectIdValue as ProjectId);
        }
        for (const intent of intents) {
          if (
            intent.status !== "Pending" ||
            !(yield* hasRunnableOwner(intent.projectId))
          )
            continue;
          const workspace = yield* tx.transact(
            workspaces.findById(intent.workspaceId),
          );
          if (
            Option.isNone(workspace) ||
            workspace.value.projectId !== intent.projectId ||
            workspace.value.resourceBoundaryRevision !==
              intent.resourceBoundaryRevision
          ) {
            // Keep the durable intent and its path-free Attention visible;
            // never reconstruct or substitute its boundary.
            continue;
          }
          yield* Effect.match(
            intent.delegation === null || intent.delegation === undefined
              ? ownershipWrite.activatePendingWorkspaceResource(
                  intent.projectId,
                  intent.workspaceId,
                  intent.resourceBoundaryRevision,
                  workspace.value.resourceBoundary.addresses,
                )
              : ownershipWrite.activateDelegatedOwnership({
                  projectId: intent.projectId,
                  childWorkspaceId: intent.workspaceId,
                  childResourceBoundaryRevision:
                    intent.resourceBoundaryRevision,
                  delegationSourceId: intent.delegation.delegationSourceId,
                }),
            {
              onFailure: () => undefined,
              onSuccess: () => undefined,
            },
          );
          yield* activationAttention(intent.projectId);
        }
      });

      const findApprovedFormationDecision = (
        projectId: ProjectId,
        proposalId: string,
        proposalRevision: number,
      ) =>
        Effect.gen(function* () {
          let sequence = 0;
          while (true) {
            const events = yield* tx.transact(
              journal.readAfter(projectId, sequence, 500),
            );
            const found = events.find((event) => {
              if (
                event.eventType !== "DecisionRecorded" ||
                typeof event.payload !== "object" ||
                event.payload === null
              ) {
                return false;
              }
              const payload = event.payload as Record<string, unknown>;
              return (
                payload.proposalId === proposalId &&
                payload.proposalRevision === proposalRevision &&
                payload.decision === "Approve"
              );
            });
            if (found !== undefined) return Option.some(found);
            if (events.length < 500) return Option.none();
            sequence = events.at(-1)?.sequence ?? sequence;
          }
        });

      const recoverIncompleteFormations = Effect.gen(function* () {
        const incomplete = yield* tx.transact(
          formationFulfillments.listIncomplete(),
        );
        for (const fulfillment of incomplete) {
          const proposal = yield* tx.transact(
            proposals.findById(fulfillment.proposalId),
          );
          if (Option.isNone(proposal)) continue;
          const parent = yield* tx.transact(
            workspaces.findById(proposal.value.parentWorkspaceId),
          );
          if (
            Option.isNone(parent) ||
            !(yield* hasRunnableOwner(parent.value.projectId))
          )
            continue;
          const decision = yield* findApprovedFormationDecision(
            parent.value.projectId,
            String(fulfillment.proposalId),
            fulfillment.proposalRevision,
          );
          if (Option.isNone(decision)) continue;
          yield* runFormationConsumer(
            [
              {
                eventType: decision.value.eventType,
                payload: decision.value.payload,
                eventId: String(decision.value.eventId),
                occurredAt: new Date().toISOString(),
              },
            ],
            formationDeps,
            parent.value.projectId,
          );
        }
      });

      const recovery: RecoveryDaemon<ProductionDaemonServices> = {
        startup: Effect.gen(function* () {
          yield* expireExecutableApprovals;
          yield* reconcileVerificationSignals;
          yield* Effect.sync(() => {
            try {
              config.startupDiagnosticProbe?.("daemon.startup-recovery.before");
            } catch {
              // Test-only startup diagnostics are non-authoritative.
            }
          });
          yield* recoverConversationResponseAdmission({
            projects: projectRepository,
            gateway,
            jobs: conversationJobs,
            attempts: conversationAttempts,
            executions,
            clock,
            tx,
            principal: config.principal,
          });
          yield* startupRecovery(
            config.principal,
            config.submittedDecisionRecoveryQualificationProbe,
          );
          yield* Effect.sync(() => {
            try {
              config.startupDiagnosticProbe?.("daemon.startup-recovery.after");
            } catch {
              // Test-only startup diagnostics are non-authoritative.
            }
          });
          yield* recoverProjectResourceActivations;
          yield* recoverIncompleteFormations;
          yield* t1.markComplete;
        }),
        sweep: Effect.asVoid(
          Effect.gen(function* () {
            yield* expireExecutableApprovals;
            yield* reconcileVerificationSignals;
            yield* recoverConversationResponseAdmission({
              projects: projectRepository,
              gateway,
              jobs: conversationJobs,
              attempts: conversationAttempts,
              executions,
              clock,
              tx,
              principal: config.principal,
            });
            yield* sweepRecovery(
              config.principal,
              config.submittedDecisionRecoveryQualificationProbe,
            );
            yield* recoverProjectResourceActivations;
            yield* recoverIncompleteFormations;
          }),
        ),
      };

      const conversationTick = Effect.asVoid(
        Effect.gen(function* () {
          const jobs = yield* ConversationResponseJobStore;
          const attempts = yield* ConversationAttemptStore;
          const breaker = yield* ProviderDeploymentBreaker;
          const projects = yield* ProjectRepository;
          const executions = yield* ExecutionRepository;
          const gateway = yield* CommandGateway;
          const clock = yield* Clock;
          const sql = yield* SqlClient;
          const responseBodyOf = makeResponseBodyOf(sql);
          const runIfDispatchable = (
            executionId: ExecutionId,
            wakeReason: WakeReason,
          ) =>
            Effect.gen(function* () {
              if (!(yield* preDispatchCheck(executionId))) return null;
              return yield* containFencingRejection(
                runExecution(
                  executionId,
                  wakeReason,
                  config.principal,
                  undefined,
                  config.executionSettlementQualificationProbe,
                  config.executionLeaseQualificationProbe,
                ),
              );
            });
          // Product shape: the daemon drives EVERY project with conversation
          // work (any project a human submits to must be answered — a
          // single-project filter would silently orphan the rest). Per
          // project, the frozen P14 `02` step is unchanged: settle sweep
          // (Claimed → Answered / stale rollback) first, then admit the
          // FIFO-oldest pending message when idle.
          const activeProjects = yield* tx.transact(jobs.projectsWithWork());
          for (const projectId of activeProjects) {
            if (!(yield* hasRunnableOwner(projectId))) continue;
            const sweepTarget =
              config.conversationResponseQualificationProbe === undefined
                ? undefined
                : (yield* sql.unsafe<{
                    message_id: string;
                    active_execution_id: string;
                  }>(
                    "SELECT j.message_id, j.active_execution_id FROM conversation_response_jobs j JOIN executions e ON e.execution_id = j.active_execution_id WHERE j.project_id = ? AND j.state = 'Running' AND e.settled_at IS NOT NULL ORDER BY j.created_at LIMIT 1",
                    [projectId],
                  ))[0];
            if (
              sweepTarget !== undefined &&
              config.conversationResponseQualificationProbe !== undefined
            ) {
              yield* Effect.promise(
                () =>
                  config.conversationResponseQualificationProbe?.({
                    boundary: "AH13BeforeResponseSweepCommit",
                    messageId: sweepTarget.message_id,
                    executionId: sweepTarget.active_execution_id,
                  }) ?? Promise.resolve(),
              );
            }
            const sweepRecords = yield* tx.transact(
              runConversationResponseSettlementSweep(
                {
                  jobs,
                  attempts,
                  executions,
                  clock,
                  responseBodyOf,
                  breaker,
                  bindingFingerprint: config.bindingFingerprint,
                  configurationRevision: config.configurationRevision,
                },
                projectId,
              ),
            );
            if (
              sweepTarget !== undefined &&
              sweepRecords.includes(`answered:${sweepTarget.message_id}`) &&
              config.conversationResponseQualificationProbe !== undefined
            ) {
              yield* Effect.promise(
                () =>
                  config.conversationResponseQualificationProbe?.({
                    boundary: "AH13AfterResponseSweepCommit",
                    messageId: sweepTarget.message_id,
                    executionId: sweepTarget.active_execution_id,
                  }) ?? Promise.resolve(),
              );
            }
            yield* runConversationResponseTrigger(
              {
                gateway,
                jobs,
                attempts,
                breaker,
                bindingFingerprint: config.bindingFingerprint,
                configurationRevision: config.configurationRevision,
                projects,
                executions,
                clock,
                tx,
                principal: config.principal,
              },
              projectId,
            );
            // The trigger admits an exact ConversationResponseEpisode;
            // the local production composition must also hand that
            // execution to the existing fenced P2/P3 runner. Claims are
            // the exact correlation between a human turn and its main
            // execution, so ordinary Work mains are never selected here.
            const runningJobs = yield* tx.transact(jobs.listRunning(projectId));
            for (const job of runningJobs) {
              if (job.state._tag !== "Running") {
                continue;
              }
              const claimedExecutionId = job.state.executionId;
              const execution = yield* tx.transact(
                executions.findById(claimedExecutionId),
              );
              if (
                Option.isSome(execution) &&
                execution.value.state.status === "Active" &&
                conversationResponseEpisode(execution.value) !== null
              ) {
                // Conversation streaming bridge: link execution → message for
                // the presentation tap, publish terminal at settlement.
                registerExecutionMessageLink(claimedExecutionId, job.messageId);
                const settlement = yield* runIfDispatchable(
                  claimedExecutionId,
                  { _tag: "Recovery" },
                );
                if (
                  settlement !== null &&
                  settlement !== undefined &&
                  settlement._tag !== "ApprovalRequired"
                ) {
                  publishConversationSettled(
                    claimedExecutionId,
                    settlement as { readonly _tag: string },
                  );
                }
              }
            }
          }

          // ExecutionBound roles (temporary specialists and exact-bound
          // verifiers) are already admitted canonical Executions. They do
          // not participate in Workspace-main scheduling, so the daemon must
          // hand every still-active bound execution to the same fenced runner
          // explicitly. Lease acquisition inside runExecution absorbs
          // concurrent daemon/restart attempts.
          const unsettled = yield* tx.transact(
            executions.findUnsettledExecutions(),
          );
          for (const execution of unsettled) {
            if (execution.binding._tag !== "ExecutionBoundAgentBinding") {
              continue;
            }
            yield* runIfDispatchable(execution.executionId, {
              _tag: "Recovery",
            });
          }

          const approvalNow = yield* clock.now();
          const resolvedControlActions = yield* tx.transact(
            Effect.gen(function* () {
              const expired = yield* controlApprovals.expireDue(approvalNow);
              for (const approval of expired) {
                yield* inbox.markConsumed(
                  approval.workspaceId,
                  `cap:${approval.approvalId}:${approval.revision - 1}`,
                );
              }
              return yield* controlApprovals.listResolved();
            }),
          );
          for (const approval of resolvedControlActions) {
            const execution = yield* tx.transact(
              executions.findById(approval.executionId),
            );
            if (
              Option.isSome(execution) &&
              execution.value.state.status === "Active"
            ) {
              const approvalWake: WakeReason = { _tag: "HumanIntervention" };
              yield* runIfDispatchable(approval.executionId, approvalWake);
            }
          }

          // P17's resolved-approval recovery source: resolution journal/wake
          // commits can outlive a process crash before delivery. Expire first,
          // then re-read terminal truth and replay the exact active Execution.
          yield* tx.transact(
            executableApprovals.expireDue({
              now: approvalNow,
              expiredBy: config.principal,
              ...(config.batchSize === undefined
                ? {}
                : { batchSize: config.batchSize }),
            }),
          );
          for (const execution of unsettled) {
            if (execution.state.status !== "Active") continue;
            const resolvedForExecution = yield* tx.transact(
              executableApprovals.listResolved(execution.executionId),
            );
            if (
              resolvedForExecution.some(
                (approval) =>
                  approval.executionId === execution.executionId &&
                  approval.projectId === execution.projectId &&
                  approval.workspaceId === execution.workspaceId,
              )
            ) {
              const approvalWake: WakeReason = { _tag: "HumanIntervention" };
              yield* runIfDispatchable(execution.executionId, approvalWake);
            }
          }
        }),
      );

      const daemon = makeProductionDaemon({
        migrate: Effect.gen(function* () {
          yield* Effect.sync(() => {
            try {
              config.startupDiagnosticProbe?.("daemon.migrate.before");
            } catch {
              // Test-only startup diagnostics are non-authoritative.
            }
          });
          yield* runMigrations(CURRENT_MIGRATIONS);
          yield* Effect.sync(() => {
            try {
              config.startupDiagnosticProbe?.("daemon.migrate.after");
            } catch {
              // Test-only startup diagnostics are non-authoritative.
            }
          });
        }),
        recovery,
        consumers,
        conversationTick,
      });

      return ProductionDaemonService.of({
        daemon,
        recovery,
        consumers,
        driftWatcher: driftWatcherFromDeps(driftDeps),
      });
    }),
  );

// --- snapshot retention (ops action) ---------------------------------------

export interface SnapshotRetentionService {
  readonly plan: (
    entries: ReadonlyArray<{
      readonly ref: string;
      readonly capturedAt: string;
    }>,
    policy: RetentionPolicy,
    now: string,
    referencedRefs: ReadonlySet<string>,
  ) => SnapshotRetentionPlan;
  readonly prune: (
    policy: RetentionPolicy,
    now: string,
  ) => Effect.Effect<SnapshotPruningResult, SnapshotRetentionError>;
}

export class SnapshotRetention extends Context.Service<
  SnapshotRetention,
  SnapshotRetentionService
>()("arbor/SnapshotRetention") {}

/** P12 `05` §5.3 — the explicit ops pruning surface over the canonical
 * `environment_changes` catalog and the content-addressed blob store. Pruning
 * is never inline in a canonical transaction and refuses a still-referenced
 * snapshot (typed); canonical records are untouched. */
export const SnapshotRetentionLive = (
  blobRoot: string = defaultBlobRoot(),
): Layer.Layer<SnapshotRetention, never, SqlClient> =>
  Layer.effect(
    SnapshotRetention,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const catalog = Effect.gen(function* () {
        const rows = yield* sql.unsafe<{
          snapshot_blob_ref: string;
          recorded_at: string;
        }>(
          "SELECT snapshot_blob_ref, recorded_at FROM environment_changes ORDER BY recorded_at DESC",
        );
        return rows.map((row) => ({
          ref: row.snapshot_blob_ref,
          capturedAt: row.recorded_at,
        }));
      });
      return SnapshotRetention.of({
        plan: planSnapshotRetention,
        prune: (policy, now) =>
          Effect.gen(function* () {
            const entries = yield* Effect.orDie(catalog);
            const referencedRefs = new Set(entries.map((entry) => entry.ref));
            return yield* pruneSnapshots(
              {
                listSnapshots: () => entries,
                listReferencedRefs: () => referencedRefs,
                deleteSnapshot: (ref) =>
                  rmSync(join(blobRoot, ref), { force: true }),
              },
              policy,
              now,
            );
          }),
      });
    }),
  );

import {
  CommandGateway,
  type ConsumerLoopStores,
  type DependencyCoordinatorDependencies,
  type FormationConsumerDependencies,
  recoverConversationResponseAdmission,
  runAttentionPollOnce,
  runVerificationConsumer,
  type VerificationConsumerDependencies,
  WorkflowSignalConsumer,
} from "@arbor/application";
import type { ExecutionId, WakeReason } from "@arbor/domain";
import {
  containFencingRejection,
  preDispatchCheck,
  runExecution,
  startupRecovery,
  sweepRecovery,
} from "@arbor/execution-runtime";
import {
  CURRENT_MIGRATIONS,
  checkpointWalTruncateForClient,
  makeProjectAttentionProjectionStore,
  runMigrations,
  V10_ATTENTION_CONSUMER_ID,
  withSerializedSqliteRead,
} from "@arbor/persistence-sqlite";
import {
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
  ExecutionRepository,
  ExecutionScheduler,
  FormationFulfillmentStore,
  FormationProposalStore,
  IdGenerator,
  InboxProjectionStore,
  OwnershipWriteService,
  ProjectEnvironmentPort,
  ProjectionStore,
  ProjectRepository,
  ProviderDeploymentBreaker,
  RecordEnvironmentChange,
  RecoveryAttentionFactStore,
  RetryVerificationOriginRepository,
  SandboxProviderUnavailableAttentionQueue,
  SandboxProviderUnavailableStore,
  ToolObservationReplayAttentionFactStore,
  TransactionPort,
  VerificationRepository,
  VerificationSignalReconciliationStore,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceResourceActivationStore,
  WorkWaitStore,
} from "@arbor/ports";
import { Effect, Layer, Option, Semaphore } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { T1RecoveryState } from "./health.js";
import { isTransientSqliteLock } from "./main/daemon-helpers.js";
import {
  makeActivationRecovery,
  makeDriftWatcherDeps,
  makeExpireExecutableApprovals,
  makeFormationRecovery,
  makeOrphanVerificationRecovery,
  makeVerificationSignalReconciler,
  processConversationProjectsTick,
  spawnOpenVerifiersEffect,
} from "./production/daemon-sweeps.js";
import {
  type ConversationResponseQualificationProbe,
  type ConversationTickDispatchOptions,
  type ExecutableApprovalExpiryQualificationProbe,
  type ProductionDaemonConfig,
  ProductionDaemonService,
  type ProductionDaemonServiceShape,
  type ProductionDaemonServices,
} from "./production/daemon-types.js";
import {
  SnapshotRetention,
  SnapshotRetentionLive,
  type SnapshotRetentionService,
} from "./production/snapshot-retention.js";
import {
  TransportBoundary,
  TransportBoundaryLive,
  type TransportBoundaryService,
  type TransportBoundaryServices,
} from "./production/transport-boundary.js";
import { makeResponseBodyOf } from "./runtime/response-body.js";
import {
  type ConsumerLoopDaemon,
  dependencyCoordinatorDaemon,
  driftWatcherFromDeps,
  formationConsumerDaemon,
  makeProductionDaemon,
  type RecoveryDaemon,
  verificationConsumerDaemon,
  workflowSignalConsumerDaemon,
} from "./transport/daemons.js";

export {
  type ConversationResponseQualificationProbe,
  type ExecutableApprovalExpiryQualificationProbe,
  type ProductionDaemonConfig,
  ProductionDaemonService,
  type ProductionDaemonServiceShape,
  type ProductionDaemonServices,
  SnapshotRetention,
  SnapshotRetentionLive,
  type SnapshotRetentionService,
  TransportBoundary,
  TransportBoundaryLive,
  type TransportBoundaryService,
  type TransportBoundaryServices,
};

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
      const gateway = yield* CommandGateway;
      const conversationJobs = yield* ConversationResponseJobStore;
      const conversationAttempts = yield* ConversationAttemptStore;
      const t1 = yield* T1RecoveryState;
      const resolver = yield* EnvironmentResolverPort;
      const changes = yield* RecordEnvironmentChange;
      const revisions = yield* EnvironmentRevisionStore;
      const blobs = yield* BlobStorePort;
      const snapshotRetentionOpt =
        yield* Effect.serviceOption(SnapshotRetention);
      const recoverySemaphore = Semaphore.makeUnsafe(1);
      const MAINTENANCE_SWEEP_INTERVAL_MS = 60_000;
      let lastMaintenanceSweepAtMs = 0;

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

      const reconcileVerificationSignals = makeVerificationSignalReconciler({
        config,
        verificationSignalReconciliation,
        sql,
        tx,
        journal,
        commandStore,
        retryOrigins,
        verifications,
        works,
        workspaces,
        projectRepository,
        waitStore,
        scheduler,
        inbox,
        clock,
      });

      const expireExecutableApprovals = makeExpireExecutableApprovals({
        config,
        clock,
        tx,
        executableApprovals,
      });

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
        const projectRows = yield* withSerializedSqliteRead(
          consumerSql,
          consumerSql.unsafe<{ project_id: string; lifecycle: string }>(
            "SELECT project_id, lifecycle FROM projects",
          ),
        );
        const openProjects = new Set<string>(
          projectRows
            .filter((row) => row.lifecycle === "Open")
            .map((row) => row.project_id),
        );
        const closedProjects = new Set<string>(
          projectRows
            .filter((row) => row.lifecycle !== "Open")
            .map((row) => row.project_id),
        );
        if (
          config.projectId !== undefined &&
          !closedProjects.has(String(config.projectId))
        ) {
          openProjects.add(String(config.projectId));
        }
        // R2.4b: Evict consumers and tracking state for closed/disposed projects.
        for (const trackedId of [...seenConsumerProjects]) {
          if (!openProjects.has(trackedId)) {
            seenConsumerProjects.delete(trackedId);
            reconciledLegacyClaims.delete(trackedId);
          }
        }
        for (let i = dynamicConsumers.length - 1; i >= 0; i -= 1) {
          const consumer = dynamicConsumers[i];
          if (
            consumer !== undefined &&
            !openProjects.has(String(consumer.projectId))
          ) {
            dynamicConsumers.splice(i, 1);
          }
        }
        for (const projectIdValue of openProjects) {
          seenConsumerProjects.add(projectIdValue);
        }
        for (const projectIdValue of seenConsumerProjects) {
          const projectId = projectIdValue as never;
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
            // v2.0 BE-P0-16: completionConsumerDaemon retired — AcceptWorkOutcome
            // atomically completes Work within a single SQLite transaction.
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

      const spawnOpenVerifiers = spawnOpenVerifiersEffect({
        sql,
        tx,
        verifications,
        executions,
        gateway,
        clock,
        principal: config.principal,
      });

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
        consumerId: V10_ATTENTION_CONSUMER_ID,
        batchSize: attentionPollPolicy.eventBatchSize,
        poll: runAttentionPollOnce(
          V10_ATTENTION_CONSUMER_ID,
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
            ...(config.attentionPollQualificationProbe === undefined
              ? {}
              : {
                  qualificationProbe: config.attentionPollQualificationProbe,
                }),
          },
        ),
      });

      const driftDeps = makeDriftWatcherDeps({
        resolver,
        tx,
        changes,
        revisions,
        blobs,
      });
      const recoverProjectResourceActivations = makeActivationRecovery({
        tx,
        activationIntents,
        attentionProjection,
        workspaces,
        ownershipWrite,
      });
      const recoverIncompleteFormations = makeFormationRecovery({
        tx,
        journal,
        formationFulfillments,
        proposals,
        workspaces,
        formationDeps,
      });
      const recoverOrphanVerifications = makeOrphanVerificationRecovery({
        sql,
        tx,
        verifications,
        executions,
        gateway,
        clock,
        ids,
        principal: config.principal,
        sandboxUnavailableFacts,
        ...(config.verificationRuntimeDirectory !== undefined
          ? { runtimeDirectory: config.verificationRuntimeDirectory }
          : {}),
      }).pipe(Effect.asVoid);

      const runMaintenanceRetentionAndWal = Effect.gen(function* () {
        const nowMs = Date.now();
        if (nowMs - lastMaintenanceSweepAtMs < MAINTENANCE_SWEEP_INTERVAL_MS) {
          return;
        }
        lastMaintenanceSweepAtMs = nowMs;
        if (Option.isSome(snapshotRetentionOpt)) {
          const nowIso = yield* Effect.match(clock.now(), {
            onFailure: () => new Date(nowMs).toISOString(),
            onSuccess: (timestamp) => timestamp,
          });
          yield* snapshotRetentionOpt.value
            .prune({ keepLastN: 10, maxAge: "P7D" }, nowIso)
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("snapshot retention prune skipped", cause),
              ),
              Effect.ignore,
            );
        }
        yield* checkpointWalTruncateForClient(sql).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning(
              "periodic wal_checkpoint(TRUNCATE) skipped",
              cause,
            ),
          ),
          Effect.ignore,
        );
      });

      const recovery: RecoveryDaemon<ProductionDaemonServices> = {
        startup: recoverySemaphore.withPermits(1)(
          Effect.gen(function* () {
            yield* expireExecutableApprovals;
            yield* reconcileVerificationSignals;
            yield* Effect.sync(() => {
              try {
                config.startupDiagnosticProbe?.(
                  "daemon.startup-recovery.before",
                );
              } catch {
                // Test-only startup diagnostics are non-authoritative.
              }
            });
            yield* recoverConversationResponseAdmission({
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
                config.startupDiagnosticProbe?.(
                  "daemon.startup-recovery.after",
                );
              } catch {
                // Test-only startup diagnostics are non-authoritative.
              }
            });
            yield* recoverProjectResourceActivations;
            yield* recoverIncompleteFormations;
            yield* recoverOrphanVerifications;
            yield* t1.markComplete;
          }),
        ),
        sweep: recoverySemaphore.withPermits(1)(
          Effect.asVoid(
            Effect.gen(function* () {
              yield* expireExecutableApprovals;
              yield* reconcileVerificationSignals;
              yield* recoverConversationResponseAdmission({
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
              yield* recoverOrphanVerifications;
              yield* runMaintenanceRetentionAndWal;
            }),
          ),
        ),
      };

      const runConversationTick = (
        tickOptions?: ConversationTickDispatchOptions,
      ): Effect.Effect<void, unknown, ProductionDaemonServices> =>
        Effect.asVoid(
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
            const scope = tickOptions?.executionScope;
            const inFlight = tickOptions?.inFlightExecutions;
            const runIfDispatchable = (
              executionId: ExecutionId,
              wakeReason: WakeReason,
              onSettled?: (
                settlement: { readonly _tag: string } | null | undefined,
              ) => void,
            ) =>
              Effect.gen(function* () {
                const execKey = String(executionId);
                if (scope !== undefined && inFlight !== undefined) {
                  if (inFlight.has(execKey)) return null;
                  inFlight.add(execKey);
                  const task = Effect.gen(function* () {
                    if (!(yield* preDispatchCheck(executionId))) return;
                    const settlement = yield* containFencingRejection(
                      runExecution(
                        executionId,
                        wakeReason,
                        config.principal,
                        undefined,
                        config.executionSettlementQualificationProbe,
                        config.executionLeaseQualificationProbe,
                      ),
                    );
                    onSettled?.(settlement);
                  }).pipe(
                    Effect.asVoid,
                    Effect.tapError((cause) =>
                      isTransientSqliteLock(cause)
                        ? Effect.void
                        : Effect.logError(
                            "scheduler forked execution failed",
                            cause,
                          ),
                    ),
                    Effect.catchIf(isTransientSqliteLock, () => Effect.void),
                    Effect.ensuring(
                      Effect.sync(() => {
                        inFlight.delete(execKey);
                      }),
                    ),
                  );
                  yield* Effect.forkIn(task, scope);
                  return null;
                }
                if (!(yield* preDispatchCheck(executionId))) return null;
                const settlement = yield* containFencingRejection(
                  runExecution(
                    executionId,
                    wakeReason,
                    config.principal,
                    undefined,
                    config.executionSettlementQualificationProbe,
                    config.executionLeaseQualificationProbe,
                  ),
                );
                onSettled?.(settlement);
                return settlement;
              });
            yield* processConversationProjectsTick({
              config,
              sql,
              tx,
              jobs,
              attempts,
              breaker,
              projects,
              executions,
              gateway,
              clock,
              responseBodyOf,
              runIfDispatchable,
            });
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
      const conversationTick = runConversationTick();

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
        runConversationTick,
      });
    }),
  );

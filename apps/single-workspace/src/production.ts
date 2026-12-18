import { runSemanticCpuStartupRecovery } from "@arbor/agent-runtime";
import {
  CommandGateway,
  recoverConversationResponseAdmission,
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
  runMigrations,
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
  CpuIntentStore,
  CpuIrqStore,
  CpuPacketStore,
  CpuRunStore,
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
  SandboxProcessPort,
  SandboxProviderUnavailableAttentionQueue,
  SandboxProviderUnavailableStore,
  SessionRepository,
  ToolObservationReplayAttentionFactStore,
  TransactionPort,
  VerificationRepository,
  VerificationSignalReconciliationStore,
  WorkRepository,
  WorkspaceDreamRunStore,
  WorkspaceRepository,
  WorkspaceResourceActivationStore,
  WorkWaitStore,
} from "@arbor/ports";
import { Cause, Effect, Exit, Layer, Option, Semaphore } from "effect";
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
import { makeProductionConsumers } from "./production/project-consumers.js";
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
import { makeProductionPreflightExecutor } from "./production/verification-preflight-executor.js";
import { makeResponseBodyOf } from "./runtime/response-body.js";
import {
  DREAMING_STALE_RUN_TIMEOUT_MS,
  WorkspaceDreamingService,
} from "./runtime/workspace-dreaming-service.js";
import { publishExecutionSettled } from "./transport/conversation-progress-bridge.js";
import {
  driftWatcherFromDeps,
  makeProductionDaemon,
  type RecoveryDaemon,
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
      const cpuRunsOpt = yield* Effect.serviceOption(CpuRunStore);
      const cpuIrqsOpt = yield* Effect.serviceOption(CpuIrqStore);
      const cpuPacketsOpt = yield* Effect.serviceOption(CpuPacketStore);
      const cpuIntentsOpt = yield* Effect.serviceOption(CpuIntentStore);
      const dreamRunsOpt = yield* Effect.serviceOption(WorkspaceDreamRunStore);
      const sessionsOpt = yield* Effect.serviceOption(SessionRepository);
      const sandboxProcessOpt = yield* Effect.serviceOption(SandboxProcessPort);
      const preflightExecutor = Option.isSome(sandboxProcessOpt)
        ? makeProductionPreflightExecutor({
            workspaces,
            tx,
            sandboxProcess: sandboxProcessOpt.value,
            ...(config.verificationRuntimeDirectory !== undefined
              ? { runtimeDirectory: config.verificationRuntimeDirectory }
              : {}),
          })
        : undefined;
      const recoverySemaphore = Semaphore.makeUnsafe(1);
      const MAINTENANCE_SWEEP_INTERVAL_MS = 60_000;
      let lastMaintenanceSweepAtMs = 0;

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

      const leaseOwner = yield* ids.generate<string>("AttentionPollOwner");
      const { formationDeps, consumers } = makeProductionConsumers({
        config,
        sql,
        tx,
        clock,
        leaseOwner,
        gateway,
        journal,
        offsets,
        deadLetters,
        projection,
        attentionPoll,
        attentionProjection,
        activationIntents,
        ownershipWrite,
        projectEnvironment,
        recoveryAttentionFacts,
        verificationSignalReconciliation,
        sandboxUnavailableQueue,
        sandboxUnavailableFacts,
        toolObservationReplayAttentionFacts,
        verifications,
        dependencies,
        deliverables,
        works,
        proposals,
        formationFulfillments,
        workspaces,
        executions,
        blobs,
        ...(preflightExecutor !== undefined
          ? { preflight: preflightExecutor }
          : {}),
        createWorkflowSignalConsumer: (projectId, stores) =>
          workflowSignalConsumerDaemon({
            consumerId: "workflow-signals",
            projectId,
            batchSize: config.batchSize ?? 50,
            stores,
            consumer: workflowSignals,
          }),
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
        conversationJobs,
        gateway,
        clock,
        ids,
        blobs,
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
            if (
              Option.isSome(cpuRunsOpt) &&
              Option.isSome(cpuPacketsOpt) &&
              Option.isSome(cpuIntentsOpt)
            ) {
              const sweepNow = yield* clock.now();
              yield* tx
                .transact(
                  runSemanticCpuStartupRecovery({
                    now: sweepNow,
                    runs: cpuRunsOpt.value,
                    packets: cpuPacketsOpt.value,
                    intents: cpuIntentsOpt.value,
                  }),
                )
                .pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning(
                      "semantic-cpu startup recovery sweep skipped",
                      cause,
                    ),
                  ),
                  Effect.ignore,
                );
            }
            if (Option.isSome(dreamRunsOpt)) {
              const dreamNow = yield* clock.now();
              yield* tx
                .transact(
                  dreamRunsOpt.value.reconcileStaleRunning(
                    dreamNow,
                    "Daemon restarted while Dreaming was RUNNING",
                  ),
                )
                .pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning(
                      "stale dreaming reconciliation skipped",
                      cause,
                    ),
                  ),
                  Effect.ignore,
                );
            }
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
              if (Option.isSome(dreamRunsOpt)) {
                const dreamNow = yield* clock.now();
                const dreamNowMs = Date.parse(dreamNow);
                const staleBefore = Number.isFinite(dreamNowMs)
                  ? new Date(
                      dreamNowMs - DREAMING_STALE_RUN_TIMEOUT_MS,
                    ).toISOString()
                  : dreamNow;
                const activeDreamRunIds = Option.isSome(dreamingServiceOpt)
                  ? (dreamingServiceOpt.value.getActiveDreamRunIds?.() ?? [])
                  : [];
                yield* tx
                  .transact(
                    dreamRunsOpt.value.reconcileStaleRunning(
                      dreamNow,
                      "Dreaming run timed out while RUNNING",
                      {
                        startedBefore: staleBefore,
                        excludeDreamRunIds: activeDreamRunIds,
                      },
                    ),
                  )
                  .pipe(
                    Effect.tapError((cause) =>
                      Effect.logWarning(
                        "stale dreaming reconciliation skipped",
                        cause,
                      ),
                    ),
                    Effect.ignore,
                  );
              }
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

      const dreamingServiceOpt = yield* Effect.serviceOption(
        WorkspaceDreamingService,
      );
      let lastDreamSweepAtMs = 0;
      let dreamSweepInFlight = false;
      const DREAM_SWEEP_INTERVAL_MS = 60_000;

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
                  const task = Effect.flatMap(
                    Effect.exit(
                      Effect.gen(function* () {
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
                        if (
                          onSettled === undefined &&
                          settlement !== null &&
                          settlement !== undefined &&
                          settlement._tag !== "ApprovalRequired"
                        ) {
                          publishExecutionSettled(execKey, settlement);
                        }
                      }),
                    ),
                    (exit) => {
                      if (Exit.isSuccess(exit)) {
                        return Effect.void;
                      }
                      if (Cause.hasInterruptsOnly(exit.cause)) {
                        return Effect.failCause(
                          exit.cause as Cause.Cause<never>,
                        );
                      }
                      const squashed = Cause.squash(exit.cause);
                      if (isTransientSqliteLock(squashed)) {
                        return Effect.void;
                      }
                      return Effect.logError(
                        "scheduler forked execution failed",
                        squashed,
                      );
                    },
                  ).pipe(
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
                if (
                  onSettled === undefined &&
                  settlement !== null &&
                  settlement !== undefined &&
                  settlement._tag !== "ApprovalRequired"
                ) {
                  publishExecutionSettled(execKey, settlement);
                }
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
              workspaces,
              verifications,
              executions,
              gateway,
              clock,
              blobs,
              ...(Option.isSome(sessionsOpt)
                ? { sessions: sessionsOpt.value }
                : {}),
              inbox,
              ...(Option.isSome(cpuIrqsOpt)
                ? { cpuIrqs: cpuIrqsOpt.value }
                : {}),
              ...(Option.isSome(cpuRunsOpt)
                ? { cpuRuns: cpuRunsOpt.value }
                : {}),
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
            if (
              Option.isSome(dreamingServiceOpt) &&
              !dreamSweepInFlight &&
              Date.now() - lastDreamSweepAtMs >= DREAM_SWEEP_INTERVAL_MS
            ) {
              lastDreamSweepAtMs = Date.now();
              const dreamTask = Effect.sync(() => {
                dreamSweepInFlight = true;
              }).pipe(
                Effect.flatMap(() =>
                  dreamingServiceOpt.value
                    .runScheduledSweep()
                    .pipe(Effect.ignore),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    dreamSweepInFlight = false;
                  }),
                ),
              );
              if (scope !== undefined) {
                yield* Effect.forkIn(dreamTask, scope);
              } else {
                yield* dreamTask;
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

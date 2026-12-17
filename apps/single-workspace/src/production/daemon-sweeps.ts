import { randomUUID } from "node:crypto";
import {
  type CommandGatewayService,
  type EnvironmentDriftDeps,
  ensureVerifierSpawned,
  type FormationConsumerDependencies,
  newUuid7,
  runConversationResponseSettlementSweep,
  runConversationResponseTrigger,
  runFormationConsumer,
  runVerificationSignalReconciliationSweep,
  semanticRequestFingerprint,
  type VerificationConsumerDependencies,
} from "@arbor/application";
import {
  type Actor,
  type CommandId,
  conversationResponseEpisode,
  type ExecutionId,
  type ExecutionSettlement,
  type ProjectId,
  type VerificationId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import type {
  BlobStorePortService,
  ClockService,
  CommandStoreService,
  ConversationAttemptStoreService,
  ConversationResponseJobStoreService,
  CpuIrqStoreService,
  CpuRunStoreService,
  DomainEventJournalService,
  EnvironmentResolverService,
  EnvironmentRevisionStoreService,
  ExecutableApprovalStoreService,
  ExecutionRepositoryService,
  FormationFulfillmentStoreService,
  FormationProposalStoreService,
  IdGeneratorService,
  InboxProjectionStoreService,
  OwnershipWriteService,
  ProjectRepositoryService,
  ProviderDeploymentBreakerService,
  RecordEnvironmentChangeService,
  RetryVerificationOriginRepositoryService,
  SandboxProviderUnavailableStoreService,
  TransactionPortService,
  VerificationRepositoryService,
  VerificationSignalReconciliationStoreService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
  WorkspaceResourceActivationStoreService,
  WorkWaitStoreService,
} from "@arbor/ports";
import { reconcileProjectActivationAttention } from "@arbor/projection-runtime";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { isTransientSqliteLock } from "../main/daemon-helpers.js";
import {
  cleanupOrphanVerificationDirectories,
  MAX_ORPHAN_VERIFICATION_RETRIES,
  resolveVerificationRuntimeDirectory,
  shouldAutoRetryOrphanedVerification,
} from "../sandbox/verification-runtime-directory.js";
import {
  publishConversationSettled,
  registerExecutionMessageLink,
} from "../transport/conversation-progress-bridge.js";
import { deliverChildConversationReports } from "./child-conversation-report.js";
import type { ProductionDaemonConfig } from "./daemon-types.js";
import {
  type ProductionPreflightExecutor,
  runProductionVerificationPreflight,
} from "./verification-preflight-runner.js";

export { MAX_ORPHAN_VERIFICATION_RETRIES };

export const makeVerificationSignalReconciler = (deps: {
  readonly config: ProductionDaemonConfig;
  readonly verificationSignalReconciliation: Option.Option<VerificationSignalReconciliationStoreService>;
  readonly sql: SqlClient;
  readonly tx: TransactionPortService;
  readonly journal: DomainEventJournalService;
  readonly commandStore: CommandStoreService;
  readonly retryOrigins: RetryVerificationOriginRepositoryService;
  readonly verifications: VerificationRepositoryService;
  readonly works: WorkRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly projectRepository: ProjectRepositoryService;
  readonly waitStore: WorkWaitStoreService;
  readonly scheduler: import("@arbor/ports").ExecutionSchedulerService;
  readonly inbox: InboxProjectionStoreService;
  readonly clock: ClockService;
}): Effect.Effect<void, unknown> => {
  const leaseOwner = `f18-reconciliation:${randomUUID()}`;
  return Effect.gen(function* () {
    if (Option.isNone(deps.verificationSignalReconciliation)) return;
    const configuredProjects = yield* withSerializedSqliteRead(
      deps.sql,
      deps.sql.unsafe<{
        readonly project_id: string;
      }>("SELECT project_id FROM projects ORDER BY project_id"),
    );
    for (const project of configuredProjects) {
      yield* runVerificationSignalReconciliationSweep(
        project.project_id as ProjectId,
        {
          tx: deps.tx,
          store: deps.verificationSignalReconciliation.value,
          journal: deps.journal,
          commands: deps.commandStore,
          retryOrigins: deps.retryOrigins,
          verifications: deps.verifications,
          works: deps.works,
          workspaces: deps.workspaces,
          projects: deps.projectRepository,
          waits: deps.waitStore,
          scheduler: deps.scheduler,
          inbox: deps.inbox,
          clock: deps.clock,
          ...(deps.config.verificationSignalReconciliationQualificationProbe ===
          undefined
            ? {}
            : {
                qualificationProbe:
                  deps.config
                    .verificationSignalReconciliationQualificationProbe,
              }),
        },
        {
          leaseOwner,
          leaseTtlMs: deps.config.attentionPollPolicy?.leaseTtlMs ?? 30_000,
          batchSize: deps.config.batchSize ?? 50,
        },
      );
    }
  });
};

export const makeExpireExecutableApprovals = (deps: {
  readonly config: ProductionDaemonConfig;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
  readonly executableApprovals: ExecutableApprovalStoreService;
}) =>
  Effect.gen(function* () {
    const now = yield* deps.clock.now();
    if (deps.config.executableApprovalExpiryQualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          deps.config.executableApprovalExpiryQualificationProbe?.({
            boundary: "P38BeforeExecutableApprovalExpiryTransaction",
            now,
          }) ?? Promise.resolve(),
      );
    }
    yield* deps.tx.transact(
      Effect.gen(function* () {
        const expired = yield* deps.executableApprovals.expireDue({
          now,
          expiredBy: deps.config.principal,
          ...(deps.config.batchSize === undefined
            ? {}
            : { batchSize: deps.config.batchSize }),
        });
        if (
          deps.config.executableApprovalExpiryQualificationProbe !== undefined
        ) {
          yield* Effect.promise(
            () =>
              deps.config.executableApprovalExpiryQualificationProbe?.({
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
  }).pipe(
    Effect.catchIf(isTransientSqliteLock, () => Effect.void),
    Effect.tapError((cause) =>
      Effect.logError("executable approval expiry sweep failed", cause),
    ),
  );

export const makeDriftWatcherDeps = (deps: {
  readonly resolver: EnvironmentResolverService;
  readonly tx: TransactionPortService;
  readonly changes: RecordEnvironmentChangeService;
  readonly revisions: EnvironmentRevisionStoreService;
  readonly blobs: BlobStorePortService;
}): EnvironmentDriftDeps => ({
  resolver: deps.resolver,
  changes: {
    latestChange: (projectId) =>
      Effect.mapError(
        deps.tx.transact(deps.changes.latestChange(projectId)),
        (cause) => ({ _tag: "ChangeReadFailure" as const, cause }),
      ),
  },
  revisions: {
    current: (projectId) =>
      Effect.mapError(
        deps.tx.transact(deps.revisions.current(projectId)),
        (cause) => ({ _tag: "RevisionReadFailure" as const, cause }),
      ),
  },
  anchoredSnapshot: {
    readBlob: (blobRef) =>
      Effect.mapError(
        Effect.map(deps.blobs.get(blobRef), (bytes) =>
          new TextDecoder().decode(bytes),
        ),
        (cause) => ({
          _tag: "AnchoredSnapshotReadFailure" as const,
          cause,
        }),
      ),
  },
});

export const makeActivationRecovery = (deps: {
  readonly tx: TransactionPortService;
  readonly activationIntents: WorkspaceResourceActivationStoreService;
  readonly attentionProjection: import("@arbor/ports").AttentionProjectionStoreService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly ownershipWrite: Effect.Success<typeof OwnershipWriteService>;
}): Effect.Effect<void, unknown> => {
  const activationAttention = (projectId: ProjectId) =>
    reconcileProjectActivationAttention(
      {
        transactions: deps.tx,
        activationIntents: deps.activationIntents,
        attentionProjection: deps.attentionProjection,
      },
      projectId,
    );
  return Effect.gen(function* () {
    const intents = yield* deps.tx.transact(deps.activationIntents.listAll());
    const projectIds = [
      ...new Set(intents.map((intent) => String(intent.projectId))),
    ];
    for (const projectIdValue of projectIds) {
      yield* activationAttention(projectIdValue as ProjectId);
    }
    for (const intent of intents) {
      if (intent.status !== "Pending") continue;
      const workspace = yield* deps.tx.transact(
        deps.workspaces.findById(intent.workspaceId),
      );
      if (
        Option.isNone(workspace) ||
        workspace.value.projectId !== intent.projectId ||
        workspace.value.resourceBoundaryRevision !==
          intent.resourceBoundaryRevision
      ) {
        continue;
      }
      yield* Effect.match(
        intent.delegation === null || intent.delegation === undefined
          ? deps.ownershipWrite.activatePendingWorkspaceResource(
              intent.projectId,
              intent.workspaceId,
              intent.resourceBoundaryRevision,
              workspace.value.resourceBoundary.addresses,
            )
          : deps.ownershipWrite.activateDelegatedOwnership({
              projectId: intent.projectId,
              childWorkspaceId: intent.workspaceId,
              childResourceBoundaryRevision: intent.resourceBoundaryRevision,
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
};

export const makeFormationRecovery = (deps: {
  readonly tx: TransactionPortService;
  readonly journal: DomainEventJournalService;
  readonly formationFulfillments: FormationFulfillmentStoreService;
  readonly proposals: FormationProposalStoreService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly formationDeps: FormationConsumerDependencies;
}): Effect.Effect<void, unknown> => {
  const findApprovedFormationDecision = (
    projectId: ProjectId,
    proposalId: string,
    proposalRevision: number,
  ) =>
    Effect.gen(function* () {
      let sequence = 0;
      while (true) {
        const events = yield* deps.tx.transact(
          deps.journal.readAfter(projectId, sequence, 500),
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

  return Effect.gen(function* () {
    const incomplete = yield* deps.tx.transact(
      deps.formationFulfillments.listIncomplete(),
    );
    for (const fulfillment of incomplete) {
      const proposal = yield* deps.tx.transact(
        deps.proposals.findById(fulfillment.proposalId),
      );
      if (Option.isNone(proposal)) continue;
      const parent = yield* deps.tx.transact(
        deps.workspaces.findById(proposal.value.parentWorkspaceId),
      );
      if (Option.isNone(parent)) continue;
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
        deps.formationDeps,
        parent.value.projectId,
      );
    }
  });
};

export const spawnOpenVerifiersEffect = (deps: {
  readonly sql: SqlClient;
  readonly tx: TransactionPortService;
  readonly verifications: VerificationRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly principal: ProductionDaemonConfig["principal"];
  readonly preflight?: ProductionPreflightExecutor;
}) =>
  Effect.gen(function* () {
    const rows = yield* withSerializedSqliteRead(
      deps.sql,
      deps.sql.unsafe<{
        verification_id: string;
        project_id: string;
      }>(
        "SELECT verification_id, project_id FROM verifications WHERE state = 'Open' ORDER BY created_at, verification_id",
      ),
    );
    for (const row of rows) {
      const verification = yield* deps.tx.transact(
        deps.verifications.findById(row.verification_id as never),
      );
      if (Option.isNone(verification)) continue;
      const ownerWorkspaceId = verification.value.ownerWorkspaceId;
      if (ownerWorkspaceId === undefined) continue;
      const verifierExecutionId =
        verification.value.verificationExecutionIds[0];
      if (verifierExecutionId === undefined) continue;
      const mission = verification.value.missionSnapshot;
      const required = mission.criteria.filter(
        (criterion) => criterion.required,
      ).length;
      let missionDigest = `${mission.goal} [criteria=${mission.criteria.length} required=${required}]`;
      if (deps.preflight !== undefined) {
        const preflightOutcome = yield* runProductionVerificationPreflight(
          {
            verification: verification.value,
            projectId: row.project_id as never,
            ownerWorkspaceId,
            verifierExecutionId,
          },
          {
            executePreflight: deps.preflight.executePreflight,
            gateway: deps.gateway,
            verifications: deps.verifications,
            executions: deps.executions,
            tx: deps.tx,
            clock: deps.clock,
            principal: deps.principal,
          },
        );
        if (preflightOutcome._tag === "FailedAndConcluded") {
          continue;
        }
        if (preflightOutcome._tag === "Passed") {
          missionDigest = `${missionDigest}\n\n${preflightOutcome.formattedEvidence}`;
        }
      }
      yield* ensureVerifierSpawned(
        {
          verification: verification.value,
          projectId: row.project_id as never,
          ownerWorkspaceId,
          verifierExecutionId,
          missionDigest,
        },
        {
          gateway: deps.gateway,
          verifications: deps.verifications,
          executions: deps.executions,
          tx: deps.tx,
          clock: deps.clock,
          principal: deps.principal,
        },
      );
    }
  }).pipe(Effect.asVoid);

export const processConversationProjectsTick = <R = never>(deps: {
  readonly config: ProductionDaemonConfig;
  readonly sql: SqlClient;
  readonly tx: TransactionPortService;
  readonly jobs: ConversationResponseJobStoreService;
  readonly attempts: ConversationAttemptStoreService;
  readonly breaker: ProviderDeploymentBreakerService;
  readonly projects: ProjectRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly inbox?: Pick<InboxProjectionStoreService, "markConsumed">;
  readonly cpuIrqs?: CpuIrqStoreService;
  readonly cpuRuns?: CpuRunStoreService;
  readonly responseBodyOf: ReturnType<
    typeof import("../runtime/response-body.js").makeResponseBodyOf
  >;
  readonly runIfDispatchable: (
    executionId: import("@arbor/domain").ExecutionId,
    wakeReason: import("@arbor/domain").WakeReason,
    onSettled?: (
      settlement: { readonly _tag: string } | null | undefined,
    ) => void,
  ) => Effect.Effect<{ readonly _tag: string } | null | undefined, unknown, R>;
}) =>
  Effect.gen(function* () {
    const activeProjects = yield* deps.tx.transact(
      deps.jobs.projectsWithWork(),
    );
    for (const projectId of activeProjects) {
      const sweepTarget =
        deps.config.conversationResponseQualificationProbe === undefined
          ? undefined
          : (yield* withSerializedSqliteRead(
              deps.sql,
              deps.sql.unsafe<{
                message_id: string;
                active_execution_id: string;
              }>(
                "SELECT j.message_id, j.active_execution_id FROM conversation_response_jobs j JOIN executions e ON e.execution_id = j.active_execution_id WHERE j.project_id = ? AND j.state = 'Running' AND e.settled_at IS NOT NULL ORDER BY j.created_at LIMIT 1",
                [projectId],
              ),
            ))[0];
      if (
        sweepTarget !== undefined &&
        deps.config.conversationResponseQualificationProbe !== undefined
      ) {
        yield* Effect.promise(
          () =>
            deps.config.conversationResponseQualificationProbe?.({
              boundary: "AH13BeforeResponseSweepCommit",
              messageId: sweepTarget.message_id,
              executionId: sweepTarget.active_execution_id,
            }) ?? Promise.resolve(),
        );
      }
      const activeFingerprint =
        deps.config.getBindingFingerprint?.() ?? deps.config.bindingFingerprint;
      const sweepRecords = yield* deps.tx.transact(
        runConversationResponseSettlementSweep(
          {
            jobs: deps.jobs,
            attempts: deps.attempts,
            executions: deps.executions,
            clock: deps.clock,
            responseBodyOf: deps.responseBodyOf,
            ...(deps.inbox === undefined ? {} : { inbox: deps.inbox }),
            breaker: deps.breaker,
            bindingFingerprint: activeFingerprint,
            configurationRevision: activeFingerprint,
          },
          projectId,
        ),
      );
      yield* deliverChildConversationReports(sweepRecords, {
        sql: deps.sql,
        gateway: deps.gateway,
        clock: deps.clock,
        principal: deps.config.principal,
        tx: deps.tx,
        ...(deps.cpuIrqs === undefined ? {} : { cpuIrqs: deps.cpuIrqs }),
        ...(deps.cpuRuns === undefined ? {} : { cpuRuns: deps.cpuRuns }),
      });
      if (
        sweepTarget !== undefined &&
        sweepRecords.includes(`answered:${sweepTarget.message_id}`) &&
        deps.config.conversationResponseQualificationProbe !== undefined
      ) {
        yield* Effect.promise(
          () =>
            deps.config.conversationResponseQualificationProbe?.({
              boundary: "AH13AfterResponseSweepCommit",
              messageId: sweepTarget.message_id,
              executionId: sweepTarget.active_execution_id,
            }) ?? Promise.resolve(),
        );
      }
      yield* runConversationResponseTrigger(
        {
          gateway: deps.gateway,
          jobs: deps.jobs,
          attempts: deps.attempts,
          breaker: deps.breaker,
          bindingFingerprint: activeFingerprint,
          configurationRevision: activeFingerprint,
          projects: deps.projects,
          executions: deps.executions,
          clock: deps.clock,
          tx: deps.tx,
          principal: deps.config.principal,
        },
        projectId,
      );
      const runningJobs = yield* deps.tx.transact(
        deps.jobs.listRunning(projectId),
      );
      for (const job of runningJobs) {
        if (job.state._tag !== "Running") continue;
        const claimedExecutionId = job.state.executionId;
        const execution = yield* deps.tx.transact(
          deps.executions.findById(claimedExecutionId),
        );
        if (
          Option.isSome(execution) &&
          execution.value.state.status === "Active" &&
          conversationResponseEpisode(execution.value) !== null
        ) {
          registerExecutionMessageLink(claimedExecutionId, job.messageId);
          yield* deps.runIfDispatchable(
            claimedExecutionId,
            { _tag: "Recovery" },
            (settlement) => {
              if (
                settlement !== null &&
                settlement !== undefined &&
                settlement._tag !== "ApprovalRequired"
              ) {
                publishConversationSettled(claimedExecutionId, settlement);
              }
            },
          );
        }
      }
    }
  });

const NON_RETRYABLE_PROVIDER_FAILURE_PREFIXES = new Set([
  "ProviderFailure:ProviderUnavailable",
  "ProviderFailure:AuthenticationFailed",
  "ProviderFailure:AuthorizationFailed",
  "ProviderFailure:QuotaExceeded",
  "ProviderFailure:RequestRejected",
  "ProviderFailure:ContextLimitExceeded",
]);

const isAutoRetryableOrphanSettlement = (
  settlement: ExecutionSettlement | undefined,
): boolean => {
  if (settlement === undefined) return true;
  if (settlement._tag === "OutcomeUnknown") return false;
  if (
    settlement._tag === "Failed" &&
    NON_RETRYABLE_PROVIDER_FAILURE_PREFIXES.has(settlement.failure.reason)
  ) {
    return false;
  }
  return true;
};

export const makeOrphanVerificationRecovery = (deps: {
  readonly sql: SqlClient;
  readonly tx: TransactionPortService;
  readonly verifications: VerificationRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly ids: IdGeneratorService;
  readonly principal: ProductionDaemonConfig["principal"];
  readonly sandboxUnavailableFacts?: Option.Option<SandboxProviderUnavailableStoreService>;
  readonly runtimeDirectory?: string;
}): Effect.Effect<
  {
    readonly cleanedDirectories: ReadonlyArray<string>;
    readonly retriedVerificationIds: ReadonlyArray<string>;
    readonly escalatedVerificationIds: ReadonlyArray<string>;
  },
  unknown
> =>
  Effect.gen(function* () {
    const runtimeDirectory =
      deps.runtimeDirectory ?? resolveVerificationRuntimeDirectory();
    const openRows = yield* withSerializedSqliteRead(
      deps.sql,
      deps.sql.unsafe<{
        readonly verification_id: string;
        readonly project_id: string;
      }>(
        "SELECT verification_id, project_id FROM verifications WHERE state = 'Open' ORDER BY created_at, verification_id",
      ),
    );
    const activeVerificationIds = new Set<string>();
    const retriedVerificationIds: string[] = [];
    const escalatedVerificationIds: string[] = [];
    const unavailableWorkspaceCache = new Map<string, Set<string>>();

    for (const row of openRows) {
      const verification = yield* deps.tx.transact(
        deps.verifications.findById(row.verification_id as VerificationId),
      );
      if (Option.isNone(verification)) continue;
      const v = verification.value;
      const boundIds = v.verificationExecutionIds;
      if (boundIds.length === 0) {
        activeVerificationIds.add(String(v.verificationId));
        continue;
      }
      let hasActiveExecution = false;
      let hasNonRetryableSettlement = false;
      const settledIds: ExecutionId[] = [];
      for (const executionId of boundIds) {
        const execution = yield* deps.tx.transact(
          deps.executions.findById(executionId),
        );
        if (
          Option.isNone(execution) ||
          execution.value.state.status === "Active"
        ) {
          hasActiveExecution = true;
        } else {
          settledIds.push(executionId);
          if (
            !isAutoRetryableOrphanSettlement(execution.value.state.settlement)
          ) {
            hasNonRetryableSettlement = true;
          }
        }
      }
      if (hasActiveExecution) {
        activeVerificationIds.add(String(v.verificationId));
        continue;
      }
      const ownerWorkspaceId = v.ownerWorkspaceId;
      if (ownerWorkspaceId === undefined || settledIds.length === 0) {
        continue;
      }
      const sandboxFactsOption = deps.sandboxUnavailableFacts ?? Option.none();
      let sandboxUnavailable = false;
      if (Option.isSome(sandboxFactsOption)) {
        let workspaceSet = unavailableWorkspaceCache.get(row.project_id);
        if (workspaceSet === undefined) {
          const facts = yield* deps.tx.transact(
            sandboxFactsOption.value.list(row.project_id as ProjectId),
          );
          workspaceSet = new Set(facts.map((fact) => String(fact.workspaceId)));
          unavailableWorkspaceCache.set(row.project_id, workspaceSet);
        }
        sandboxUnavailable = workspaceSet.has(String(ownerWorkspaceId));
      }
      if (hasNonRetryableSettlement || sandboxUnavailable) {
        escalatedVerificationIds.push(String(v.verificationId));
        continue;
      }
      const workVerifications = yield* deps.tx.transact(
        deps.verifications.listByWork(v.workId),
      );
      const priorRetries = workVerifications.filter(
        (candidate) =>
          candidate.targetWorkRevision === v.targetWorkRevision &&
          candidate.verificationId !== v.verificationId &&
          (candidate.state === undefined ||
            (candidate.state.status === "Concluded" &&
              candidate.state.conclusionReason === "Orphaned")),
      ).length;
      if (!shouldAutoRetryOrphanedVerification(priorRetries)) {
        escalatedVerificationIds.push(String(v.verificationId));
        continue;
      }
      void deps.ids;
      const commandId =
        `cmd_${newUuid7("orphan-retry-command", String(v.verificationId))}` as CommandId;
      const successorVerificationId =
        `ver_${newUuid7("orphan-retry-verification", String(v.verificationId))}` as VerificationId;
      const verifierExecutionId =
        `exe_${newUuid7("orphan-retry-execution", String(v.verificationId))}` as ExecutionId;
      const now = yield* deps.clock.now();
      const payload = {
        workId: v.workId,
        verificationId: v.verificationId,
        expectedWorkRevision: v.targetWorkRevision,
        summaryContent:
          "Automatic recovery retry after orphaned verifier execution.",
        successorVerificationId,
        verifierExecutionId,
      };
      const projectId = row.project_id as ProjectId;
      const actor = String(deps.principal) as Actor;
      const sortedSettledIds = settledIds.toSorted();
      const outcome = yield* deps.gateway
        .execute(
          {
            commandType: "RetryVerification",
            commandId,
            projectId,
            actor,
            issuedAt: now,
            payload,
          },
          {
            _tag: "System",
            principal: deps.principal,
            causationRef: `orphan-verification-recovery:${v.verificationId}`,
          },
          {
            _tag: "RetryVerificationAuthority",
            principal: deps.principal,
            commandId,
            semanticRequestFingerprint: semanticRequestFingerprint({
              commandType: "RetryVerification",
              projectId,
              actor,
              schemaVersion: "1",
              payload,
            }),
            projectId,
            targetWorkspaceId: ownerWorkspaceId,
            currentOwnerId: ownerWorkspaceId,
            workId: v.workId,
            expectedWorkRevision: v.targetWorkRevision,
            verificationId: v.verificationId,
            settledVerifierExecutionIds: sortedSettledIds,
          },
        )
        .pipe(Effect.result);
      if (
        outcome._tag === "Success" &&
        outcome.success.resolution._tag === "Committed"
      ) {
        retriedVerificationIds.push(String(v.verificationId));
        activeVerificationIds.add(String(successorVerificationId));
      }
    }

    const cleanedDirectories = yield* Effect.sync(() =>
      cleanupOrphanVerificationDirectories(
        runtimeDirectory,
        activeVerificationIds,
      ),
    );
    return {
      cleanedDirectories,
      retriedVerificationIds,
      escalatedVerificationIds,
    };
  });

export type VerificationDeps = VerificationConsumerDependencies<never>;

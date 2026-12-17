import { randomUUID } from "node:crypto";
import {
  type CommandGatewayService,
  type EnvironmentDriftDeps,
  ensureVerifierSpawned,
  type FormationConsumerDependencies,
  runConversationResponseSettlementSweep,
  runConversationResponseTrigger,
  runFormationConsumer,
  runVerificationSignalReconciliationSweep,
  type VerificationConsumerDependencies,
} from "@arbor/application";
import { conversationResponseEpisode, type ProjectId } from "@arbor/domain";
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
  InboxProjectionStoreService,
  OwnershipWriteService,
  ProjectRepositoryService,
  ProviderDeploymentBreakerService,
  RecordEnvironmentChangeService,
  RetryVerificationOriginRepositoryService,
  SessionRepositoryService,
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
  publishConversationSettled,
  registerExecutionMessageLink,
} from "../transport/conversation-progress-bridge.js";
import { deliverChildConversationReports } from "./child-conversation-report.js";
import type { ProductionDaemonConfig } from "./daemon-types.js";
import {
  computeWorkspaceDigestEffect,
  evaluateDeliveryGateForProject,
  makeWaitExternalPredicate,
} from "./delivery-gate.js";
import {
  MAX_ORPHAN_VERIFICATION_RETRIES,
  makeOrphanVerificationRecovery,
} from "./orphan-verification-recovery.js";
import {
  type ProductionPreflightExecutor,
  runProductionVerificationPreflight,
} from "./verification-preflight-runner.js";

export { MAX_ORPHAN_VERIFICATION_RETRIES, makeOrphanVerificationRecovery };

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
  readonly blobs?: Pick<BlobStorePortService, "put">;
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
            ...(deps.blobs !== undefined ? { blobs: deps.blobs } : {}),
            tx: deps.tx,
            clock: deps.clock,
            principal: deps.principal,
          },
        );
        if (
          preflightOutcome._tag === "FailedAndConcluded" ||
          preflightOutcome._tag === "PassedAndConcluded"
        ) {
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
  readonly workspaces?: WorkspaceRepositoryService;
  readonly verifications?: VerificationRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly blobs?: Pick<BlobStorePortService, "get">;
  readonly sessions?: Pick<SessionRepositoryService, "appendEntry">;
  readonly inbox?: Pick<
    InboxProjectionStoreService,
    "markConsumed" | "listUnconsumed"
  >;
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
    const isWaitingExternal = makeWaitExternalPredicate({
      tx: deps.tx,
      ...(deps.cpuRuns !== undefined ? { cpuRuns: deps.cpuRuns } : {}),
      ...(deps.cpuIrqs !== undefined ? { cpuIrqs: deps.cpuIrqs } : {}),
      ...(deps.inbox !== undefined ? { inbox: deps.inbox } : {}),
    });
    const captureBaselineDigest =
      deps.workspaces !== undefined && deps.config.deliveryGateEnabled !== false
        ? (job: import("@arbor/ports").ConversationResponseJob) =>
            computeWorkspaceDigestEffect(
              deps.workspaces as WorkspaceRepositoryService,
              deps.tx,
              job.rootWorkspaceId,
            ).pipe(Effect.map((snap) => snap?.digest ?? null))
        : undefined;
    for (const projectId of activeProjects) {
      const heldByDeliveryGate =
        deps.workspaces !== undefined && deps.verifications !== undefined
          ? yield* evaluateDeliveryGateForProject(
              {
                config: deps.config,
                sql: deps.sql,
                tx: deps.tx,
                jobs: deps.jobs,
                attempts: deps.attempts,
                projects: deps.projects,
                workspaces: deps.workspaces,
                executions: deps.executions,
                verifications: deps.verifications,
                gateway: deps.gateway,
                clock: deps.clock,
                ...(deps.blobs !== undefined ? { blobs: deps.blobs } : {}),
                ...(deps.sessions !== undefined
                  ? { sessions: deps.sessions }
                  : {}),
                ...(deps.cpuIrqs !== undefined
                  ? { cpuIrqs: deps.cpuIrqs }
                  : {}),
                ...(deps.cpuRuns !== undefined
                  ? { cpuRuns: deps.cpuRuns }
                  : {}),
                ...(deps.inbox !== undefined ? { inbox: deps.inbox } : {}),
              },
              projectId,
            )
          : new Set<string>();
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
        !heldByDeliveryGate.has(sweepTarget.message_id) &&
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
            ...(heldByDeliveryGate.size > 0
              ? { skipMessageIds: heldByDeliveryGate }
              : {}),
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
          isWaitingExternal,
          ...(captureBaselineDigest !== undefined
            ? { captureBaselineDigest }
            : {}),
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

export type VerificationDeps = VerificationConsumerDependencies<never>;

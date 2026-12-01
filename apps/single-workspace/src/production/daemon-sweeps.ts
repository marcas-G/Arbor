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
import type {
  BlobStorePortService,
  ClockService,
  CommandStoreService,
  ConversationAttemptStoreService,
  ConversationResponseJobStoreService,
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
import {
  publishConversationSettled,
  registerExecutionMessageLink,
} from "../transport/conversation-progress-bridge.js";
import type { ProductionDaemonConfig } from "./daemon-types.js";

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
    const configuredProjects = yield* deps.sql.unsafe<{
      readonly project_id: string;
    }>("SELECT project_id FROM projects ORDER BY project_id");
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
  }).pipe(Effect.orDie);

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
}) =>
  Effect.gen(function* () {
    const rows = yield* deps.sql.unsafe<{
      verification_id: string;
      project_id: string;
    }>(
      "SELECT verification_id, project_id FROM verifications WHERE state = 'Open' ORDER BY created_at, verification_id",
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
      yield* ensureVerifierSpawned(
        {
          verification: verification.value,
          projectId: row.project_id as never,
          ownerWorkspaceId,
          verifierExecutionId,
          missionDigest: `${mission.goal} [criteria=${mission.criteria.length} required=${required}]`,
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
  readonly responseBodyOf: ReturnType<
    typeof import("../response-body.js").makeResponseBodyOf
  >;
  readonly runIfDispatchable: (
    executionId: import("@arbor/domain").ExecutionId,
    wakeReason: import("@arbor/domain").WakeReason,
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
          : (yield* deps.sql.unsafe<{
              message_id: string;
              active_execution_id: string;
            }>(
              "SELECT j.message_id, j.active_execution_id FROM conversation_response_jobs j JOIN executions e ON e.execution_id = j.active_execution_id WHERE j.project_id = ? AND j.state = 'Running' AND e.settled_at IS NOT NULL ORDER BY j.created_at LIMIT 1",
              [projectId],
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
      const sweepRecords = yield* deps.tx.transact(
        runConversationResponseSettlementSweep(
          {
            jobs: deps.jobs,
            attempts: deps.attempts,
            executions: deps.executions,
            clock: deps.clock,
            responseBodyOf: deps.responseBodyOf,
            breaker: deps.breaker,
            bindingFingerprint: deps.config.bindingFingerprint,
            configurationRevision: deps.config.configurationRevision,
          },
          projectId,
        ),
      );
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
          bindingFingerprint: deps.config.bindingFingerprint,
          configurationRevision: deps.config.configurationRevision,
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
          const settlement = yield* deps.runIfDispatchable(claimedExecutionId, {
            _tag: "Recovery",
          });
          if (
            settlement !== null &&
            settlement !== undefined &&
            settlement._tag !== "ApprovalRequired"
          ) {
            publishConversationSettled(claimedExecutionId, settlement);
          }
        }
      }
    }
  });

export type VerificationDeps = VerificationConsumerDependencies<never>;

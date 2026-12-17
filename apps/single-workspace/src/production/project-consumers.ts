import {
  type CommandGatewayService,
  type ConsumerLoopStores,
  type DependencyCoordinatorDependencies,
  type FormationConsumerDependencies,
  runAttentionPollOnce,
  runVerificationConsumer,
  type VerificationConsumerDependencies,
} from "@arbor/application";
import {
  makeProjectAttentionProjectionStore,
  V10_ATTENTION_CONSUMER_ID,
  withSerializedSqliteRead,
} from "@arbor/persistence-sqlite";
import type {
  AttentionPollStoreService,
  AttentionProjectionStoreService,
  BlobStorePortService,
  ClockService,
  ConsumerDeadLetterStoreService,
  ConsumerOffsetStoreService,
  DeliverableRepositoryService,
  DependencyRepositoryService,
  DomainEventJournalService,
  ExecutionRepositoryService,
  FormationFulfillmentStoreService,
  FormationProposalStoreService,
  OwnershipWriteServiceService,
  ProjectEnvironmentPortService,
  ProjectId,
  ProjectionStoreService,
  RecoveryAttentionFactStoreService,
  SandboxProviderUnavailableAttentionQueueService,
  SandboxProviderUnavailableStoreService,
  ToolObservationReplayAttentionFactStoreService,
  TransactionPortService,
  VerificationRepositoryService,
  VerificationSignalReconciliationStoreService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
  WorkspaceResourceActivationStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  type ConsumerLoopDaemon,
  dependencyCoordinatorDaemon,
  formationConsumerDaemon,
  verificationConsumerDaemon,
} from "../transport/daemons.js";
import { spawnOpenVerifiersEffect } from "./daemon-sweeps.js";
import type {
  ProductionDaemonConfig,
  ProductionDaemonServices,
} from "./daemon-types.js";
import type { ProductionPreflightExecutor } from "./verification-preflight-runner.js";

export interface MakeProductionConsumersDeps {
  readonly config: ProductionDaemonConfig;
  readonly sql: SqlClient;
  readonly tx: TransactionPortService;
  readonly clock: ClockService;
  readonly leaseOwner: string;
  readonly gateway: CommandGatewayService;
  readonly journal: DomainEventJournalService;
  readonly offsets: ConsumerOffsetStoreService;
  readonly deadLetters: ConsumerDeadLetterStoreService;
  readonly projection: ProjectionStoreService;
  readonly attentionPoll: AttentionPollStoreService;
  readonly attentionProjection: AttentionProjectionStoreService;
  readonly activationIntents: WorkspaceResourceActivationStoreService;
  readonly ownershipWrite: OwnershipWriteServiceService;
  readonly projectEnvironment: ProjectEnvironmentPortService;
  readonly recoveryAttentionFacts: RecoveryAttentionFactStoreService;
  readonly verificationSignalReconciliation: Option.Option<VerificationSignalReconciliationStoreService>;
  readonly sandboxUnavailableQueue: Option.Option<SandboxProviderUnavailableAttentionQueueService>;
  readonly sandboxUnavailableFacts: Option.Option<SandboxProviderUnavailableStoreService>;
  readonly toolObservationReplayAttentionFacts: Option.Option<ToolObservationReplayAttentionFactStoreService>;
  readonly verifications: VerificationRepositoryService;
  readonly dependencies: DependencyRepositoryService;
  readonly deliverables: DeliverableRepositoryService;
  readonly works: WorkRepositoryService;
  readonly proposals: FormationProposalStoreService;
  readonly formationFulfillments: FormationFulfillmentStoreService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly createWorkflowSignalConsumer: (
    projectId: ProjectId,
    stores: ConsumerLoopStores,
  ) => ConsumerLoopDaemon<ProductionDaemonServices>;
  readonly blobs?: Pick<BlobStorePortService, "put">;
  readonly preflight?: ProductionPreflightExecutor;
}

export const makeProductionConsumers = (
  deps: MakeProductionConsumersDeps,
): {
  readonly formationDeps: FormationConsumerDependencies;
  readonly consumers: Array<ConsumerLoopDaemon<ProductionDaemonServices>>;
} => {
  const {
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
    createWorkflowSignalConsumer,
  } = deps;

  const formationDeps: FormationConsumerDependencies = {
    gateway,
    workspaces: {
      findById: (workspaceId) => tx.transact(workspaces.findById(workspaceId)),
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

  const stores: ConsumerLoopStores = {
    tx,
    journal,
    offsets,
    deadLetters,
    projection,
  };

  const attentionPollPolicy = {
    leaseOwner,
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
  const dynamicConsumers: Array<ConsumerLoopDaemon<ProductionDaemonServices>> =
    [];

  const verificationDeps: VerificationConsumerDependencies<never> = {
    gateway,
    verifications: {
      findOpenByWorkRevision: (workId, workRevision) =>
        tx.transact(verifications.findOpenByWorkRevision(workId, workRevision)),
      findById: (verificationId) =>
        tx.transact(verifications.findById(verificationId)),
      listByWork: (workId) => tx.transact(verifications.listByWork(workId)),
    },
    works: { findById: (workId) => tx.transact(works.findById(workId)) },
    workspaces: {
      findById: (workspaceId) => tx.transact(workspaces.findById(workspaceId)),
    },
    executions: {
      findById: (executionId) => tx.transact(executions.findById(executionId)),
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
                tx.transact(deliverables.listArtifactRoles(row.deliverableId)),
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
        createWorkflowSignalConsumer(projectId, stores),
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
    ...(deps.blobs !== undefined ? { blobs: deps.blobs } : {}),
    ...(deps.preflight !== undefined ? { preflight: deps.preflight } : {}),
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
    poll: runAttentionPollOnce(V10_ATTENTION_CONSUMER_ID, attentionPollPolicy, {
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
    }),
  });

  return { formationDeps, consumers };
};

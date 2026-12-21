import type {
  ProjectId,
  SandboxPolicyAuthoritySnapshotV2,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  AcceptanceRepository,
  ActionApprovalStore,
  AgentLoopStepStore,
  AttentionProjectionStore,
  BlobStorePort,
  Clock,
  CommandStore,
  CurrentSandboxAuthoritySnapshotPort,
  DeliverableRepository,
  DependencyRepository,
  DomainEventJournal,
  EvidenceRepository,
  ExecutableApprovalStore,
  ExecutionRepository,
  FormationFulfillmentStore,
  FormationProposalStore,
  LocalPlanStore,
  MessageStore,
  ProjectionQueryPort,
  ProjectRepository,
  ProviderTurnStore,
  RecoveryAttentionFactStore,
  RetryVerificationOriginRepository,
  RunnableWorkSource,
  SandboxOutcomeReadPort,
  SandboxPolicyCandidateBoundaryReadPort,
  SandboxPolicyDecisionStore,
  SandboxPolicyRequirementReadPort,
  SandboxProviderUnavailableStore,
  ToolCatalogPort,
  TransactionPort,
  VerificationRepository,
  WorkBlockerStore,
  WorkReadmissionGateStore,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
  WorkWaitStore,
} from "@arbor/ports";
import {
  makeProjectionQueryService,
  type ProjectionQueryRuntimeDeps,
  type TerminalProviderFailureReadFact,
  type WorkDetailDeps,
} from "@arbor/projection-runtime";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { AttentionAcknowledgmentStore } from "./attention-acknowledgment-store.js";
import { buildAttentionAndTreeDeps } from "./projection-query/attention-and-tree.js";
import { buildOutcomeUnknownDetailReaders } from "./projection-query/outcome-unknown-details.js";
import { buildIntegrityAndBaseReaders } from "./projection-query/terminal-provider-integrity.js";
import { buildSecondaryViewDeps } from "./projection-query/transcript-and-inbox.js";
import {
  approvedToolHashFromManifest,
  isReadmissionGateIntegrityFailure,
  makeProjectionTxHelpers,
  type ProjectionQueryServices,
  type ProjectionQueryWiringServices,
} from "./projection-query/types-and-helpers.js";
import { buildWorkspaceDetailDeps } from "./projection-query/workspace-detail.js";

export { approvedToolHashFromManifest, type ProjectionQueryWiringServices };

const projectionQueryService = (
  catalogProjectId?: ProjectId,
  sandboxAuthoritySnapshot?: SandboxPolicyAuthoritySnapshotV2,
  attentionAcknowledgments?: AttentionAcknowledgmentStore,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const clock = yield* Clock;
    const tx = yield* TransactionPort;
    const workspaces = yield* WorkspaceRepository;
    const works = yield* WorkRepository;
    const executions = yield* ExecutionRepository;
    const waits = yield* WorkWaitStore;
    const blockers = Option.getOrUndefined(
      yield* Effect.serviceOption(WorkBlockerStore),
    );
    const readmissionGate = yield* WorkReadmissionGateStore;
    const dependencies = yield* DependencyRepository;
    const projectRepository = yield* Effect.serviceOption(ProjectRepository);
    const formationProposals = yield* Effect.serviceOption(
      FormationProposalStore,
    );
    const formationFulfillments = yield* Effect.serviceOption(
      FormationFulfillmentStore,
    );
    const deliverableRepository = yield* Effect.serviceOption(
      DeliverableRepository,
    );
    const commandStore = yield* Effect.serviceOption(CommandStore);
    const verifications = yield* VerificationRepository;
    const evidence = yield* EvidenceRepository;
    const acceptances = yield* AcceptanceRepository;
    const blobs = yield* Effect.serviceOption(BlobStorePort);
    const retryVerificationOrigins = yield* Effect.serviceOption(
      RetryVerificationOriginRepository,
    );
    const journal = yield* DomainEventJournal;
    const bindingAttention = yield* RecoveryAttentionFactStore;
    const attentionProjection = yield* AttentionProjectionStore;
    const workspaceAuthorizations = yield* Effect.serviceOption(
      WorkspaceSandboxAuthorizationStore,
    );
    const sandboxPolicyStore = yield* Effect.serviceOption(
      SandboxPolicyDecisionStore,
    );
    const sandboxPolicyCandidateBoundary = yield* Effect.serviceOption(
      SandboxPolicyCandidateBoundaryReadPort,
    );
    const sandboxPolicyRequirement = yield* Effect.serviceOption(
      SandboxPolicyRequirementReadPort,
    );
    const currentSandboxAuthority = yield* Effect.serviceOption(
      CurrentSandboxAuthoritySnapshotPort,
    );
    const sandboxOutcomeReadPort = yield* Effect.serviceOption(
      SandboxOutcomeReadPort,
    );
    const sandboxUnavailableStore = yield* Effect.serviceOption(
      SandboxProviderUnavailableStore,
    );
    const messages = yield* MessageStore;
    const source = yield* RunnableWorkSource;
    const executableApprovals = yield* ExecutableApprovalStore;
    const actionApprovals = Option.getOrUndefined(
      yield* Effect.serviceOption(ActionApprovalStore),
    );
    const agentLoopSteps = yield* AgentLoopStepStore;
    const providerTurns = yield* ProviderTurnStore;
    const localPlans = Option.getOrUndefined(
      yield* Effect.serviceOption(LocalPlanStore),
    );
    const toolCatalog = yield* ToolCatalogPort;
    const { inTx, inTxProjection } = makeProjectionTxHelpers(tx);

    const ctx: ProjectionQueryServices = {
      catalogProjectId,
      sandboxAuthoritySnapshot,
      sql,
      clock,
      tx,
      workspaces,
      works,
      executions,
      waits,
      blockers,
      readmissionGate,
      dependencies,
      projectRepository,
      formationProposals,
      formationFulfillments,
      deliverableRepository,
      commandStore,
      verifications,
      evidence,
      acceptances,
      blobs,
      retryVerificationOrigins,
      journal,
      bindingAttention,
      attentionProjection,
      workspaceAuthorizations,
      sandboxPolicyStore,
      sandboxPolicyCandidateBoundary,
      sandboxPolicyRequirement,
      currentSandboxAuthority,
      sandboxOutcomeReadPort,
      sandboxUnavailableStore,
      messages,
      source,
      executableApprovals,
      actionApprovals,
      agentLoopSteps,
      providerTurns,
      localPlans,
      toolCatalog,
      inTx,
      inTxProjection,
    };

    const readers = buildIntegrityAndBaseReaders(ctx);

    const listTerminalProviderFailures = (projectId: ProjectId) =>
      inTxProjection(
        Effect.gen(function* () {
          const rows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{
              work_id: string;
              workspace_id: string;
              revision: number;
            }>(
              `SELECT work_id, workspace_id, revision
                 FROM works
                WHERE project_id = ? AND lifecycle = 'Open'
                ORDER BY workspace_id, work_id`,
              [projectId],
            ),
          );
          const out: Array<TerminalProviderFailureReadFact> = [];
          for (const row of rows) {
            const input = {
              projectId,
              workspaceId: row.workspace_id as WorkspaceId,
              workId: row.work_id as WorkId,
              workRevision: Number(row.revision) as WorkRevision,
            };
            const terminalFact = yield* readmissionGate
              .hasBlockingSource(input)
              .pipe(
                Effect.flatMap((found) => {
                  const terminal = Option.filter(
                    found,
                    (
                      candidate,
                    ): candidate is import("@arbor/ports").TerminalProviderFailureSource =>
                      candidate.sourceKind ===
                      "TerminalProviderFailureSettlement",
                  );
                  if (Option.isNone(terminal)) {
                    return Effect.succeed(undefined);
                  }
                  return Effect.map(
                    readers.readTerminalFailureOccurrence(terminal.value),
                    (occurredAt) => ({
                      projectId,
                      workspaceId: input.workspaceId,
                      workId: input.workId,
                      workRevision: input.workRevision,
                      source: terminal.value,
                      occurredAt,
                    }),
                  );
                }),
                Effect.catch((error) =>
                  isReadmissionGateIntegrityFailure(error)
                    ? readers.proveTerminalProviderFailureIntegrity(
                        input,
                        error,
                      )
                    : Effect.fail(error),
                ),
              );
            if (terminalFact !== undefined) out.push(terminalFact);
          }
          return out;
        }),
      );

    const { attention, tree } = buildAttentionAndTreeDeps(
      ctx,
      readers,
      listTerminalProviderFailures,
      attentionAcknowledgments,
    );
    const outcomeUnknownReaders = buildOutcomeUnknownDetailReaders(sql);
    const workspaceDetail = buildWorkspaceDetailDeps(ctx, readers);
    const workDetail: WorkDetailDeps = {
      findWork: (workId) => inTx(works.findById(workId)),
      findOutcomeUnknown: (input) =>
        outcomeUnknownReaders.findOutcomeUnknownForWork(input),
      ...(localPlans === undefined
        ? {}
        : { findWorkPlan: (workId) => inTx(localPlans.findByWork(workId)) }),
      findAcceptanceByWorkRevision: (workId, revision) =>
        inTx(acceptances.findByWorkRevision(workId, revision)),
      findVerification: (verificationId) =>
        inTx(verifications.findById(verificationId)),
      ...(blockers === undefined
        ? {}
        : {
            listWorkBlockersByWorkRevision: (
              workId: WorkId,
              revision: number,
            ) =>
              inTx(
                blockers.listByWorkRevision(workId, revision as WorkRevision),
              ),
          }),
      findExecutionSettlement: (executionId) =>
        inTx(
          Effect.map(executions.findById(executionId), (found) =>
            Option.flatMap(found, (execution) =>
              execution.state.status === "Settled"
                ? Option.some(execution.state.settlement)
                : Option.none(),
            ),
          ),
        ),
      findTerminalProviderFailure: (input) =>
        inTxProjection(
          readmissionGate
            .hasBlockingSource({
              projectId: input.projectId,
              workspaceId: input.workspaceId,
              workId: input.workId,
              workRevision: input.workRevision as WorkRevision,
            })
            .pipe(
              Effect.flatMap((found) => {
                const terminal = Option.filter(
                  found,
                  (
                    candidate,
                  ): candidate is import("@arbor/ports").TerminalProviderFailureSource =>
                    candidate.sourceKind ===
                    "TerminalProviderFailureSettlement",
                );
                if (Option.isNone(terminal)) {
                  return Effect.succeed(Option.none());
                }
                return Effect.map(
                  readers.readTerminalFailureOccurrence(terminal.value),
                  (occurredAt) =>
                    Option.some({
                      kind: "TerminalProviderFailure" as const,
                      source: terminal.value,
                      occurredAt,
                    }),
                );
              }),
              Effect.catch((error) =>
                isReadmissionGateIntegrityFailure(error)
                  ? Effect.map(
                      readers.proveTerminalProviderFailureIntegrity(
                        {
                          projectId: input.projectId,
                          workspaceId: input.workspaceId,
                          workId: input.workId,
                          workRevision: input.workRevision as WorkRevision,
                        },
                        error,
                      ),
                      (fact) =>
                        Option.some({
                          kind: "TerminalProviderFailureIntegrity" as const,
                          workId: fact.workId,
                          workRevision: fact.workRevision,
                          occurredAt: fact.occurredAt,
                          failureCode: fact.failureCode,
                        }),
                    )
                  : Effect.fail(error),
              ),
            ),
        ),
    };
    const secondary = buildSecondaryViewDeps(ctx, readers, workspaceDetail);

    const deps: ProjectionQueryRuntimeDeps = {
      journalLastSequence: readers.journalLastSequence,
      projectIdOfWorkspace: readers.projectIdOfWorkspace,
      tree,
      attention,
      workspaceDetail,
      workDetail,
      ...secondary,
    };

    return ProjectionQueryPort.of(makeProjectionQueryService(deps));
  });

export const ProjectionQueryPortLive = (
  catalogProjectId?: ProjectId,
  sandboxAuthoritySnapshot?: SandboxPolicyAuthoritySnapshotV2,
  attentionAcknowledgments?: AttentionAcknowledgmentStore,
): Layer.Layer<ProjectionQueryPort, never, ProjectionQueryWiringServices> =>
  Layer.effect(
    ProjectionQueryPort,
    projectionQueryService(
      catalogProjectId,
      sandboxAuthoritySnapshot,
      attentionAcknowledgments,
    ),
  );

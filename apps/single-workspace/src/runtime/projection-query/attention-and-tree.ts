import {
  executionEpisode,
  type ProjectId,
  type WorkId,
  type WorkRevision,
  type WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  type AttentionReadDeps,
  type ConversationNeedsAttentionReadFact,
  deriveProjectAttention,
  projectionReadError,
  type TreeViewDeps,
} from "@arbor/projection-runtime";
import { Effect, Option } from "effect";
import type { AttentionAcknowledgmentStore } from "../attention-acknowledgment-store.js";
import { buildOutcomeUnknownDetailReaders } from "./outcome-unknown-details.js";
import type { buildIntegrityAndBaseReaders } from "./terminal-provider-integrity.js";
import {
  loadLatestDiagnosticsByMessage,
  type ProjectionQueryServices,
} from "./types-and-helpers.js";

export const buildAttentionAndTreeDeps = (
  ctx: ProjectionQueryServices,
  readers: ReturnType<typeof buildIntegrityAndBaseReaders>,
  listTerminalProviderFailures: AttentionReadDeps["listTerminalProviderFailures"],
  attentionAcknowledgments?: AttentionAcknowledgmentStore,
): { readonly attention: AttentionReadDeps; readonly tree: TreeViewDeps } => {
  const {
    sql,
    clock,
    inTx,
    works,
    executions,
    waits,
    blockers,
    dependencies,
    verifications,
    bindingAttention,
    attentionProjection,
    source,
  } = ctx;
  const outcomeUnknownReaders = buildOutcomeUnknownDetailReaders(sql);

  const attention: AttentionReadDeps = {
    ...(listTerminalProviderFailures !== undefined
      ? { listTerminalProviderFailures }
      : {}),
    listWorkspacesByProject: readers.listWorkspacesByProject,
    listWorksByWorkspace: (workspaceId) =>
      inTx(works.listByWorkspace(workspaceId)),
    listExecutionSettlementFacts: readers.listExecutionSettlementFacts,
    listAttentionSourceExecutionBindings:
      readers.listAttentionSourceExecutionBindings,
    listOpenVerifications: () => inTx(verifications.listOpen()),
    listUnsatisfiedDependencies: (projectId) =>
      inTx(dependencies.listUnsatisfiedByProject(projectId)),
    ...(readers.hasAnyProducerEvidence
      ? { listAnyProducerSettledWaits: readers.listAnyProducerSettledWaits }
      : {}),
    findDependency: (dependencyId) =>
      inTx(dependencies.findById(dependencyId as never)),
    readEvents: readers.readEvents,
    findAssignWorkBindingFailure: (attentionFactId) =>
      inTx(bindingAttention.findAssignWorkBindingFailure(attentionFactId)),
    findSubmittedDecisionBindingFailure: (attentionFactId) =>
      bindingAttention.findSubmittedDecisionBindingFailure === undefined
        ? Effect.succeed(Option.none())
        : inTx(
            bindingAttention.findSubmittedDecisionBindingFailure(
              attentionFactId,
            ),
          ),
    ...(bindingAttention.findLegacyAdoptionFailure === undefined
      ? {}
      : {
          findLegacyAdoptionFailure: (attentionFactId: string) =>
            inTx(
              bindingAttention.findLegacyAdoptionFailure?.(attentionFactId) ??
                Effect.succeed(Option.none()),
            ),
        }),
    ...(bindingAttention.findLegacyAdoptionResolution === undefined
      ? {}
      : {
          findLegacyAdoptionResolution: (attentionFactId: string) =>
            inTx(
              bindingAttention.findLegacyAdoptionResolution?.(
                attentionFactId,
              ) ?? Effect.succeed(Option.none()),
            ),
        }),
    listProjectedAssignWorkBindingFailures: (projectId) =>
      inTx(attentionProjection.listAssignWorkBindingFailures(projectId)),
    listProjectedDeliverReplayFailures: (projectId) =>
      inTx(attentionProjection.listDeliverReplayFailures(projectId)),
    ...(attentionProjection.listVerificationSignalReconciliationFailures ===
    undefined
      ? {}
      : {
          listProjectedVerificationSignalReconciliationFailures: (projectId) =>
            inTx(
              attentionProjection.listVerificationSignalReconciliationFailures?.(
                projectId,
              ) ?? Effect.succeed([]),
            ),
        }),
    ...(attentionProjection.listSubmittedDecisionBindingFailures === undefined
      ? {}
      : {
          listProjectedSubmittedDecisionBindingFailures: (projectId) =>
            inTx(
              Effect.gen(function* () {
                const factsReady =
                  bindingAttention.isSubmittedDecisionBindingAvailable;
                const markersReady =
                  attentionProjection.isSubmittedDecisionBindingAvailable;
                if (factsReady === undefined || markersReady === undefined) {
                  return yield* Effect.fail({
                    _tag: "PersistenceUnavailable" as const,
                    repository: "AttentionProjectionStore" as const,
                    operation: "submitted-decision-binding-readiness",
                    retryDisposition: "non-retryable" as const,
                    sourceTag: "SubmittedDecisionAvailabilityProbeUnavailable",
                    cause:
                      "fact and marker availability probes are required before projection reads",
                  });
                }
                const [factsAvailable, markersAvailable] = yield* Effect.all([
                  factsReady(),
                  markersReady(),
                ]);
                if (factsAvailable !== markersAvailable) {
                  return yield* Effect.fail({
                    _tag: "PersistenceCorruption" as const,
                    repository: "AttentionProjectionStore" as const,
                    operation: "submitted-decision-binding-readiness",
                    reason:
                      "RecoveryAttentionFactStore and AttentionProjectionStore availability differs",
                  });
                }
                if (!factsAvailable) return [];
                const listSubmitted =
                  attentionProjection.listSubmittedDecisionBindingFailures;
                if (listSubmitted === undefined) return [];
                return yield* listSubmitted(projectId);
              }),
            ),
        }),
    ...(attentionProjection.listLegacyAdoptionFailures === undefined
      ? {}
      : {
          listProjectedLegacyAdoptionFailures: (projectId: ProjectId) =>
            inTx(
              attentionProjection.listLegacyAdoptionFailures?.(projectId) ??
                Effect.succeed([]),
            ),
        }),
    listProjectedWorkspaceResourceActivations: (projectId) =>
      inTx(
        attentionProjection.listWorkspaceResourceActivationPending(projectId),
      ),
    ...(blockers === undefined
      ? {}
      : {
          listWorkBlockersByWorkRevision: (workId: WorkId, revision: number) =>
            inTx(blockers.listByWorkRevision(workId, revision as WorkRevision)),
        }),
    hasActiveWorkEpisode: (workId, revision) =>
      inTx(
        Effect.gen(function* () {
          const work = yield* works.findById(workId);
          if (Option.isNone(work) || work.value.revision !== revision)
            return false;
          const active = yield* executions.findActiveMainByWorkspace(
            work.value.workspaceId,
          );
          if (Option.isNone(active)) return false;
          const episode = executionEpisode(active.value);
          return (
            episode?._tag === "WorkEpisode" &&
            episode.workId === workId &&
            episode.targetWorkRevision === revision
          );
        }),
      ),
    listProjectedToolObservationReplayFailures: (projectId) =>
      attentionProjection.listToolObservationReplayFailures === undefined
        ? Effect.succeed([])
        : inTx(
            attentionProjection.listToolObservationReplayFailures(projectId),
          ),
    listProjectedSandboxProviderUnavailableFailures: (projectId) =>
      attentionProjection.listProjectedSandboxProviderUnavailableFailures ===
      undefined
        ? Effect.succeed([])
        : inTx(
            Effect.gen(function* () {
              return yield* attentionProjection.listProjectedSandboxProviderUnavailableFailures?.(
                projectId,
                yield* clock.now(),
              ) ?? Effect.succeed([]);
            }),
          ),
    listProjectedProcessExecutionUnavailable: (projectId) =>
      attentionProjection.listProjectedProcessExecutionUnavailable === undefined
        ? Effect.succeed([])
        : inTx(
            attentionProjection.listProjectedProcessExecutionUnavailable(
              projectId,
            ),
          ),
    listSandboxRecoveryBindingFailures: (projectId) =>
      attentionProjection.listSandboxRecoveryBindingFailures === undefined
        ? Effect.succeed([])
        : inTx(
            Effect.gen(function* () {
              return yield* attentionProjection.listSandboxRecoveryBindingFailures?.(
                projectId,
                yield* clock.now(),
              ) ?? Effect.succeed([]);
            }),
          ),
    listSandboxPolicyDecisionRequired: (projectId) =>
      attentionProjection.listSandboxPolicyDecisionRequired === undefined
        ? Effect.succeed([])
        : inTx(
            Effect.gen(function* () {
              return yield* attentionProjection.listSandboxPolicyDecisionRequired?.(
                projectId,
                yield* clock.now(),
              ) ?? Effect.succeed([]);
            }),
          ),
    listConversationNeedsAttention: (projectId) =>
      inTx(
        Effect.gen(function* () {
          const jobRows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{
              message_id: string;
              project_id: string;
              root_workspace_id: string;
              attention_reason: string | null;
              revision: number | null;
              updated_at: string;
            }>(
              `SELECT message_id, project_id, root_workspace_id,
                      attention_reason, revision, updated_at
               FROM conversation_response_jobs
               WHERE project_id = ? AND state = 'NeedsAttention'
               ORDER BY updated_at DESC, message_id ASC`,
              [projectId],
            ),
          );
          if (jobRows.length === 0) {
            return [] as ReadonlyArray<ConversationNeedsAttentionReadFact>;
          }
          const diagnosticsByMessage = yield* loadLatestDiagnosticsByMessage(
            sql,
            jobRows.map((row) => row.message_id),
          );
          return jobRows.map((row): ConversationNeedsAttentionReadFact => {
            const safeDiagnostic = diagnosticsByMessage.get(row.message_id);
            return {
              projectId: row.project_id as ProjectId,
              workspaceId: row.root_workspace_id as WorkspaceId,
              messageId: row.message_id,
              jobRevision: Number(row.revision ?? 0),
              attentionReason: row.attention_reason ?? "UnknownFailure",
              occurredAt: row.updated_at,
              ...(safeDiagnostic === undefined ? {} : { safeDiagnostic }),
            };
          });
        }),
      ),
    resolveOutcomeUnknownDetails: (projectId, executionIds) =>
      outcomeUnknownReaders.resolveOutcomeUnknownDetails(
        projectId,
        executionIds,
      ),
    ...(attentionAcknowledgments === undefined
      ? {}
      : {
          listAcknowledgedAttentionKeys: (projectId: ProjectId) =>
            Effect.sync(() =>
              attentionAcknowledgments.listKeysForProject(projectId),
            ),
        }),
  };

  const tree: TreeViewDeps = {
    listWorkspacesByProject: readers.listWorkspacesByProject,
    findWork: (workId) => inTx(works.findById(workId)),
    listWorksByWorkspace: (workspaceId) =>
      inTx(works.listByWorkspace(workspaceId)),
    findActiveMainExecution: (workspaceId) =>
      inTx(executions.findActiveMainByWorkspace(workspaceId)),
    listActiveWaits: () => inTx(waits.listActive()),
    listOpenVerifications: () => inTx(verifications.listOpen()),
    classify: (workspaceId) =>
      source
        .classify(workspaceId)
        .pipe(Effect.mapError((cause) => projectionReadError(cause))),
    readAttentionRows: (projectId) =>
      deriveProjectAttention(projectId, attention),
    listUsageTurns: readers.listUsageTurns,
    listWaitingExternalWorkspaces: (projectId) =>
      inTx(
        Effect.gen(function* () {
          const tableRows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{ readonly name: string }>(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cpu_runs' LIMIT 1",
            ),
          );
          if (tableRows.length === 0) {
            return new Map<WorkspaceId, string | null>();
          }
          const rows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{
              readonly workspace_id: string;
              readonly status: string;
              readonly wait_correlation_id: string | null;
              readonly wait_watch_workspaces_json: string | null;
            }>(
              `SELECT r.workspace_id, r.status, r.wait_correlation_id, r.wait_watch_workspaces_json
                 FROM cpu_runs r
                 JOIN workspaces w ON w.workspace_id = r.workspace_id
                WHERE w.project_id = ?
                ORDER BY r.updated_at DESC, r.execution_id DESC`,
              [projectId],
            ),
          );
          const seen = new Set<string>();
          const waiting = new Map<WorkspaceId, string | null>();
          for (const row of rows) {
            if (seen.has(row.workspace_id)) continue;
            seen.add(row.workspace_id);
            if (row.status !== "SUSPENDED_WAIT_EXTERNAL") continue;
            let detail: string | null = row.wait_correlation_id;
            if (
              detail === null &&
              typeof row.wait_watch_workspaces_json === "string"
            ) {
              try {
                const parsed = JSON.parse(row.wait_watch_workspaces_json);
                if (Array.isArray(parsed) && parsed.length > 0) {
                  detail = parsed
                    .filter((item): item is string => typeof item === "string")
                    .join(", ");
                }
              } catch {
                detail = null;
              }
            }
            waiting.set(row.workspace_id as WorkspaceId, detail);
          }
          return waiting;
        }),
      ),
  };

  return { attention, tree };
};

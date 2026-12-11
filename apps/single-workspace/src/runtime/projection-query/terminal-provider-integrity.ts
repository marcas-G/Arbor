import type {
  DomainEvent,
  ExecutionSettlement,
  ProjectId,
  Verification,
  WorkId,
  WorkRevision,
  Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { decodeExecutionEpisodeBinding } from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  type ReadmissionGateIntegrityFailure,
  TERMINAL_PROVIDER_FAILURE_KINDS,
  type TerminalProviderFailureSource,
  type TransactionScope,
} from "@arbor/ports";
import {
  type AttentionSourceExecutionBinding,
  type ExecutionSettlementReadFact,
  type ProjectionIntegrityFailure,
  projectionReadError,
  type TerminalProviderFailureIntegrityAttentionFact,
} from "@arbor/projection-runtime";
import { Effect, Option } from "effect";
import { listAnyProducerSettledWaits as listAnyProducerSettledWaitsQuery } from "../any-producer-attention.js";
import {
  chunkSqlParams,
  isCanonicalUtcTimestamp,
  type ProjectionQueryServices,
  recordValue,
  terminalProviderIntegrityProjectionFailure,
} from "./types-and-helpers.js";

export const buildIntegrityAndBaseReaders = (ctx: ProjectionQueryServices) => {
  const {
    sql,
    tx,
    inTx,
    workspaces,
    works,
    executions,
    waits,
    dependencies,
    verifications,
    journal,
    projectRepository,
    formationProposals,
    formationFulfillments,
    deliverableRepository,
    commandStore,
  } = ctx;

  const proveTerminalProviderFailureIntegrity = (
    input: {
      readonly projectId: ProjectId;
      readonly workspaceId: WorkspaceId;
      readonly workId: WorkId;
      readonly workRevision: WorkRevision;
    },
    error: ReadmissionGateIntegrityFailure,
  ): Effect.Effect<
    TerminalProviderFailureIntegrityAttentionFact,
    ProjectionIntegrityFailure | unknown,
    TransactionScope
  > =>
    Effect.gen(function* () {
      const failClosed = () =>
        Effect.fail(terminalProviderIntegrityProjectionFailure(error));
      if (
        error.reasonCode === "FailureOccurrenceTimeInvalid" ||
        error.sourceKind !== "TerminalProviderFailureSettlement" ||
        error.executionId === undefined ||
        error.projectId !== input.projectId ||
        error.workspaceId !== input.workspaceId ||
        error.workId !== input.workId ||
        error.requestedWorkRevision !== input.workRevision
      ) {
        return yield* failClosed();
      }
      const executionRows = yield* withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly execution_id: string;
          readonly project_id: string;
          readonly workspace_id: string;
          readonly session_id: string;
          readonly settlement_json: string | null;
          readonly episode_json: string | null;
        }>(
          `SELECT e.execution_id, e.project_id, e.workspace_id, e.session_id,
                  e.settlement_json, state.episode_json
             FROM executions AS e
             LEFT JOIN agent_execution_state AS state
               ON state.execution_id = e.execution_id
            WHERE e.execution_id = ?`,
          [error.executionId],
        ),
      );
      if (
        executionRows.length !== 1 ||
        executionRows[0]?.project_id !== input.projectId ||
        executionRows[0]?.workspace_id !== input.workspaceId ||
        executionRows[0]?.settlement_json === null ||
        executionRows[0]?.episode_json === null
      ) {
        return yield* failClosed();
      }
      const execution = executionRows[0];
      const episodeJson = execution.episode_json;
      const settlementJson = execution.settlement_json;
      if (settlementJson === null) return yield* failClosed();
      let unknownProviderFailureSettlement = false;
      try {
        const settlement = recordValue(JSON.parse(settlementJson) as unknown);
        const failure = recordValue(settlement?.failure);
        unknownProviderFailureSettlement =
          settlement?._tag === "Failed" &&
          failure?._tag === "ExecutionFailure" &&
          failure.reason === "ProviderFailure:UnknownProviderFailure";
      } catch {
        return yield* failClosed();
      }
      if (episodeJson === null) return yield* failClosed();
      let decodedEpisode: ReturnType<typeof decodeExecutionEpisodeBinding>;
      try {
        decodedEpisode = decodeExecutionEpisodeBinding(
          JSON.parse(episodeJson) as unknown,
        );
      } catch {
        decodedEpisode = undefined;
      }
      if (
        decodedEpisode === undefined ||
        decodedEpisode._tag !== "WorkEpisode" ||
        decodedEpisode.workId !== input.workId ||
        decodedEpisode.targetWorkRevision !== input.workRevision
      ) {
        return yield* failClosed();
      }
      const steps = yield* withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly logical_step_no: number;
          readonly repair_attempt: number;
          readonly provider_turn_id: string;
          readonly settlement_json: string | null;
        }>(
          `SELECT logical_step_no, repair_attempt, provider_turn_id,
                  settlement_json
             FROM agent_loop_steps
            WHERE execution_id = ? AND state = 'SettlementProposed'
            ORDER BY logical_step_no, repair_attempt`,
          [error.executionId],
        ),
      );
      const step = steps[0];
      if (
        steps.length !== 1 ||
        step === undefined ||
        !Number.isSafeInteger(step.logical_step_no) ||
        step.logical_step_no < 0 ||
        !Number.isSafeInteger(step.repair_attempt) ||
        step.repair_attempt < 0 ||
        step.settlement_json === null ||
        step.settlement_json !== execution.settlement_json ||
        step.provider_turn_id.length === 0
      ) {
        return yield* failClosed();
      }
      const turns = yield* withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly provider_turn_id: string;
          readonly execution_id: string;
          readonly session_id: string;
          readonly finish_reason: string | null;
        }>(
          `SELECT provider_turn_id, execution_id, session_id, finish_reason
             FROM provider_turns WHERE provider_turn_id = ?`,
          [step.provider_turn_id],
        ),
      );
      const turn = turns[0];
      if (
        turns.length !== 1 ||
        turn === undefined ||
        turn.provider_turn_id !== step.provider_turn_id ||
        turn.execution_id !== error.executionId ||
        turn.session_id !== execution.session_id ||
        turn.finish_reason !== "Failed"
      ) {
        return yield* failClosed();
      }
      const attempts = yield* withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly attempt_no: number;
          readonly settled_at: string | null;
          readonly outcome: string;
          readonly provider_error_kind: string | null;
          readonly retry_decision: string | null;
        }>(
          `SELECT attempt_no, settled_at, outcome, provider_error_kind,
                  retry_decision
             FROM provider_attempts
            WHERE provider_turn_id = ?
            ORDER BY attempt_no`,
          [turn.provider_turn_id],
        ),
      );
      const attempt = attempts.at(-1);
      const processLostWithoutFailureKind =
        error.reasonCode === "SourceProviderAttemptMismatch" &&
        unknownProviderFailureSettlement &&
        attempt?.provider_error_kind === null;
      if (
        attempt === undefined ||
        !Number.isSafeInteger(attempt.attempt_no) ||
        attempt.attempt_no < 0 ||
        attempt.settled_at === null ||
        !isCanonicalUtcTimestamp(attempt.settled_at) ||
        attempt.outcome !== "TerminalFailure" ||
        attempt.retry_decision !== "Stop" ||
        (!processLostWithoutFailureKind &&
          !(TERMINAL_PROVIDER_FAILURE_KINDS as ReadonlyArray<string>).includes(
            attempt.provider_error_kind ?? "",
          ))
      ) {
        return yield* failClosed();
      }
      return {
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        workId: input.workId,
        workRevision: input.workRevision,
        executionId: error.executionId,
        logicalStepNo: step.logical_step_no,
        repairAttempt: step.repair_attempt,
        occurredAt: attempt.settled_at,
        failureCode: error.reasonCode,
      };
    });

  const readTerminalFailureOccurrence = (
    source: TerminalProviderFailureSource,
  ) =>
    Effect.gen(function* () {
      const rows = yield* withSerializedSqliteRead(
        sql,
        sql.unsafe<{ readonly settled_at: string | null }>(
          `SELECT settled_at
             FROM provider_attempts
            WHERE provider_turn_id = ? AND attempt_no = ?`,
          [source.providerTurnId, source.attemptNo],
        ),
      );
      const occurredAt = rows[0]?.settled_at ?? null;
      const millis = occurredAt === null ? Number.NaN : Date.parse(occurredAt);
      if (
        rows.length !== 1 ||
        occurredAt === null ||
        !Number.isFinite(millis) ||
        new Date(millis).toISOString() !== occurredAt
      ) {
        return yield* Effect.fail({
          _tag: "ProjectionIntegrityFailure" as const,
          code: "projection/unavailable" as const,
          category: "unavailable" as const,
          correlationId: null,
          retryDisposition: "non-retryable" as const,
          safeDetails: {
            sourceTag: "TerminalProviderFailureIntegrity",
            executionId: source.executionId,
            reasonCode: "FailureOccurrenceTimeInvalid",
          },
        });
      }
      return occurredAt;
    });

  const listWorkspacesByProject = (projectId: ProjectId) =>
    inTx(
      Effect.gen(function* () {
        const rows = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<{ workspace_id: string }>(
            "SELECT workspace_id FROM workspaces WHERE project_id = ? ORDER BY workspace_id",
            [projectId],
          ),
        );
        const out: Array<Workspace> = [];
        for (const row of rows) {
          const found = yield* workspaces.findById(
            row.workspace_id as WorkspaceId,
          );
          if (Option.isSome(found)) {
            out.push(found.value);
          }
        }
        return out;
      }),
    );

  const listExecutionSettlementFacts = (projectId: ProjectId) =>
    inTx(
      Effect.gen(function* () {
        const rows = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<{
            execution_id: string;
            workspace_id: string;
            settlement_json: string | null;
            settled_at: string | null;
            admitted_at: string | null;
            settlement_kind: string | null;
          }>(
            "SELECT execution_id, workspace_id, settlement_json, settled_at, admitted_at, settlement_kind FROM executions WHERE project_id = ? ORDER BY execution_id",
            [projectId],
          ),
        );
        const facts: Array<ExecutionSettlementReadFact> = rows.map((row) => {
          let settlement: ExecutionSettlement | null = null;
          let settlementMalformed =
            row.settlement_kind !== null && row.settlement_json === null;
          if (row.settlement_json !== null) {
            try {
              settlement = JSON.parse(
                row.settlement_json,
              ) as ExecutionSettlement;
            } catch {
              settlementMalformed = true;
            }
          }
          return {
            executionId: row.execution_id,
            workspaceId: row.workspace_id as WorkspaceId,
            settlement,
            settledAt: row.settled_at,
            admittedAt: row.admitted_at,
            settlementKind: row.settlement_kind,
            settlementMalformed,
          };
        });
        return facts;
      }),
    );

  const listAttentionSourceExecutionBindings = (
    _projectId: ProjectId,
    executionIds: ReadonlyArray<string>,
  ) =>
    inTx(
      Effect.gen(function* () {
        const uniqueExecutionIds = [...new Set(executionIds)];
        if (uniqueExecutionIds.length === 0) {
          return [] as ReadonlyArray<AttentionSourceExecutionBinding>;
        }
        const executionRows = yield* withSerializedSqliteRead(
          sql,
          Effect.gen(function* () {
            const collected: Array<{
              readonly execution_id: string;
              readonly binding_kind: "workspace" | "execution_bound";
              readonly project_id: string;
              readonly workspace_id: string;
              readonly episode_json: string | null;
            }> = [];
            for (const chunk of chunkSqlParams(uniqueExecutionIds)) {
              const batch = yield* sql.unsafe<{
                readonly execution_id: string;
                readonly binding_kind: "workspace" | "execution_bound";
                readonly project_id: string;
                readonly workspace_id: string;
                readonly episode_json: string | null;
              }>(
                `SELECT e.execution_id, e.binding_kind, e.project_id, e.workspace_id,
                        state.episode_json
                   FROM executions AS e
                   LEFT JOIN agent_execution_state AS state
                     ON state.execution_id = e.execution_id
                  WHERE e.execution_id IN (${chunk.map(() => "?").join(",")})
                  ORDER BY e.execution_id`,
                chunk,
              );
              collected.push(...batch);
            }
            return collected.sort((a, b) =>
              a.execution_id.localeCompare(b.execution_id),
            );
          }),
        );
        const workIds = new Set<string>();
        for (const row of executionRows) {
          if (row.episode_json === null) continue;
          try {
            const episode: unknown = JSON.parse(row.episode_json);
            if (
              typeof episode === "object" &&
              episode !== null &&
              (episode as { readonly _tag?: unknown })._tag === "WorkEpisode" &&
              typeof (episode as { readonly workId?: unknown }).workId ===
                "string"
            ) {
              workIds.add((episode as { readonly workId: string }).workId);
            }
          } catch {
            // Invalid episode preserved as opaque data for validator.
          }
        }
        const workRows =
          workIds.size === 0
            ? []
            : yield* withSerializedSqliteRead(
                sql,
                Effect.gen(function* () {
                  const collected: Array<{
                    readonly work_id: string;
                    readonly project_id: string;
                    readonly workspace_id: string;
                    readonly revision: number;
                  }> = [];
                  for (const chunk of chunkSqlParams([...workIds])) {
                    const batch = yield* sql.unsafe<{
                      readonly work_id: string;
                      readonly project_id: string;
                      readonly workspace_id: string;
                      readonly revision: number;
                    }>(
                      `SELECT work_id, project_id, workspace_id, revision
                         FROM works
                        WHERE work_id IN (${chunk.map(() => "?").join(",")})`,
                      chunk,
                    );
                    collected.push(...batch);
                  }
                  return collected;
                }),
              );
        const workById = new Map(workRows.map((row) => [row.work_id, row]));
        return executionRows.map((row) => {
          let episodeWorkId: string | null = null;
          if (row.episode_json !== null) {
            try {
              const episode: unknown = JSON.parse(row.episode_json);
              if (
                typeof episode === "object" &&
                episode !== null &&
                (episode as { readonly _tag?: unknown })._tag ===
                  "WorkEpisode" &&
                typeof (episode as { readonly workId?: unknown }).workId ===
                  "string"
              ) {
                episodeWorkId = (episode as { readonly workId: string }).workId;
              }
            } catch {
              // Preserve invalid episode as null data.
            }
          }
          const work =
            episodeWorkId === null ? undefined : workById.get(episodeWorkId);
          return {
            executionId: row.execution_id,
            bindingKind: row.binding_kind,
            projectId: row.project_id as ProjectId,
            workspaceId: row.workspace_id as WorkspaceId,
            episodeJson: row.episode_json,
            workId: work?.work_id ?? null,
            workProjectId: (work?.project_id as ProjectId | undefined) ?? null,
            workWorkspaceId:
              (work?.workspace_id as WorkspaceId | undefined) ?? null,
            workRevision: work === undefined ? null : Number(work.revision),
          };
        });
      }),
    );

  const readEvents = (projectId: ProjectId) =>
    inTx(
      Effect.gen(function* () {
        const last = yield* journal.lastSequence(projectId);
        if (last === 0) {
          return [] as ReadonlyArray<DomainEvent<unknown>>;
        }
        const out: Array<DomainEvent<unknown>> = [];
        let sequence = 0;
        while (sequence < last) {
          const batch = yield* journal.readAfter(projectId, sequence, 500);
          if (batch.length === 0) break;
          out.push(...batch);
          const nextSeq = batch.at(-1)?.sequence ?? sequence;
          if (nextSeq <= sequence) break;
          sequence = nextSeq;
        }
        return out;
      }),
    );

  const journalLastSequence = (projectId: ProjectId) =>
    inTx(journal.lastSequence(projectId));

  const workspaceProjectIdSql = (
    workspaceId: WorkspaceId,
  ): Effect.Effect<ProjectId, unknown, TransactionScope> =>
    Effect.gen(function* () {
      const rows = yield* withSerializedSqliteRead(
        sql,
        sql.unsafe<{ project_id: string }>(
          "SELECT project_id FROM workspaces WHERE workspace_id = ?",
          [workspaceId],
        ),
      );
      return rows[0]?.project_id as ProjectId;
    });

  const projectIdOfWorkspace = (workspaceId: WorkspaceId) =>
    inTx(workspaceProjectIdSql(workspaceId));

  const listUsageTurns = (projectId: ProjectId) =>
    inTx(
      Effect.gen(function* () {
        const rows = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<{
            workspace_id: string;
            usage_json: string | null;
            settled_at: string | null;
          }>(
            "SELECT e.workspace_id AS workspace_id, pt.usage_json AS usage_json, pt.settled_at AS settled_at FROM provider_turns pt JOIN executions e ON e.execution_id = pt.execution_id WHERE e.project_id = ? ORDER BY pt.provider_turn_id",
            [projectId],
          ),
        );
        return rows.map((row) => ({
          workspaceId: row.workspace_id as WorkspaceId,
          usageJson: row.usage_json,
          settledAt: row.settled_at,
        }));
      }),
    );

  const listDependenciesByWorkspace = (workspaceId: WorkspaceId) =>
    inTx(
      Effect.gen(function* () {
        const projectId = yield* workspaceProjectIdSql(workspaceId);
        const all = yield* dependencies.listByProject(projectId);
        const owned = yield* works.listByWorkspace(workspaceId);
        const ownedIds = new Set(owned.map((work) => work.workId));
        return all.filter((dependency) =>
          ownedIds.has(dependency.consumerWorkId),
        );
      }),
    );

  const listVerificationsByWorkspace = (workspaceId: WorkspaceId) =>
    inTx(
      Effect.gen(function* () {
        const rows = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<{ verification_id: string }>(
            "SELECT v.verification_id FROM verifications v JOIN works w ON w.work_id = v.work_id WHERE w.workspace_id = ? ORDER BY v.verification_id",
            [workspaceId],
          ),
        );
        const out: Array<Verification> = [];
        for (const row of rows) {
          const found = yield* verifications.findById(
            row.verification_id as never,
          );
          if (Option.isSome(found)) {
            out.push(found.value);
          }
        }
        return out;
      }),
    );

  const anyProducerEvidenceDependencies =
    Option.isSome(projectRepository) &&
    Option.isSome(formationProposals) &&
    Option.isSome(formationFulfillments) &&
    Option.isSome(deliverableRepository)
      ? {
          projects: projectRepository.value,
          workspaces,
          listWorkspaceIdsByProject: (projectId: ProjectId) =>
            Effect.map(
              withSerializedSqliteRead(
                sql,
                sql.unsafe<{ readonly workspace_id: string }>(
                  "SELECT workspace_id FROM workspaces WHERE project_id = ? ORDER BY workspace_id",
                  [projectId],
                ),
              ),
              (rows) => rows.map((row) => row.workspace_id as WorkspaceId),
            ),
          works,
          proposals: formationProposals.value,
          fulfillments: formationFulfillments.value,
          deliverables: deliverableRepository.value,
          tx,
        }
      : undefined;

  const listAnyProducerSettledWaits = (projectId: ProjectId) => {
    if (
      anyProducerEvidenceDependencies === undefined ||
      Option.isNone(commandStore)
    ) {
      return Effect.fail(
        projectionReadError(
          new Error("APW-3 canonical evidence stores are unavailable"),
        ),
      );
    }
    return listAnyProducerSettledWaitsQuery(
      {
        evidence: anyProducerEvidenceDependencies,
        executions,
        waits,
        dependencies,
        commandReceipts: commandStore.value,
      },
      projectId,
    ).pipe(Effect.mapError(projectionReadError));
  };

  return {
    proveTerminalProviderFailureIntegrity,
    readTerminalFailureOccurrence,
    listWorkspacesByProject,
    listExecutionSettlementFacts,
    listAttentionSourceExecutionBindings,
    readEvents,
    journalLastSequence,
    projectIdOfWorkspace,
    listUsageTurns,
    listDependenciesByWorkspace,
    listVerificationsByWorkspace,
    hasAnyProducerEvidence:
      anyProducerEvidenceDependencies !== undefined &&
      Option.isSome(commandStore),
    listAnyProducerSettledWaits,
  };
};

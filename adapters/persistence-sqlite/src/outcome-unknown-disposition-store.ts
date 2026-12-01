import {
  type CommandId,
  type ExecutionId,
  isOutcomeUnknownDisposition,
  type OutcomeUnknownDisposition,
  type OutcomeUnknownDispositionRecord,
  type Principal,
  type ProjectId,
  type WorkId,
  type WorkspaceId,
} from "@arbor/domain";
import {
  OutcomeUnknownDispositionStore,
  type OutcomeUnknownDispositionStoreError,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  persistenceCorruption,
  repositoryFailure,
} from "./repository-error.js";

interface DispositionRow {
  readonly disposition_id: string;
  readonly project_id: string;
  readonly workspace_id: string;
  readonly work_id: string;
  readonly execution_id: string;
  readonly action_id: string;
  readonly disposition: string;
  readonly note: string | null;
  readonly decided_at: string;
  readonly decided_by: string;
  readonly command_id: string;
}

const decodeRow = (
  row: DispositionRow,
  operation: string,
): Effect.Effect<
  OutcomeUnknownDispositionRecord,
  OutcomeUnknownDispositionStoreError
> => {
  if (!isOutcomeUnknownDisposition(row.disposition)) {
    return Effect.fail(
      persistenceCorruption(
        "OutcomeUnknownDispositionStore",
        operation,
        `invalid disposition: ${row.disposition}`,
      ),
    );
  }
  return Effect.succeed({
    dispositionId: row.disposition_id,
    projectId: row.project_id as ProjectId,
    workspaceId: row.workspace_id as WorkspaceId,
    workId: row.work_id as WorkId,
    executionId: row.execution_id as ExecutionId,
    actionId: row.action_id,
    disposition: row.disposition as OutcomeUnknownDisposition,
    note: row.note,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by as Principal,
    commandId: row.command_id as CommandId,
  });
};

export const OutcomeUnknownDispositionStoreLive = Layer.effect(
  OutcomeUnknownDispositionStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;

    return OutcomeUnknownDispositionStore.of({
      record: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const existing = yield* sql
            .unsafe<DispositionRow>(
              `SELECT disposition_id, project_id, workspace_id, work_id,
                      execution_id, action_id, disposition, note, decided_at,
                      decided_by, command_id
                 FROM outcome_unknown_dispositions
                WHERE execution_id = ? AND action_id = ?`,
              [input.executionId, input.actionId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "OutcomeUnknownDispositionStore",
                  "record-check",
                ),
              ),
            );
          if (existing[0] !== undefined) {
            return yield* decodeRow(existing[0], "record-check");
          }
          yield* sql
            .unsafe(
              `INSERT INTO outcome_unknown_dispositions (
                 disposition_id, project_id, workspace_id, work_id,
                 execution_id, action_id, disposition, note, decided_at,
                 decided_by, command_id
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                input.dispositionId,
                input.projectId,
                input.workspaceId,
                input.workId,
                input.executionId,
                input.actionId,
                input.disposition,
                input.note,
                input.decidedAt,
                input.decidedBy,
                input.commandId,
              ],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "OutcomeUnknownDispositionStore",
                  "record-insert",
                ),
              ),
            );
          return input;
        }),

      findByExecution: (executionId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<DispositionRow>(
              `SELECT disposition_id, project_id, workspace_id, work_id,
                      execution_id, action_id, disposition, note, decided_at,
                      decided_by, command_id
                 FROM outcome_unknown_dispositions
                WHERE execution_id = ?
                ORDER BY decided_at, disposition_id`,
              [executionId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "OutcomeUnknownDispositionStore",
                  "find-by-execution",
                ),
              ),
            );
          return yield* Effect.forEach(rows, (row) =>
            decodeRow(row, "find-by-execution"),
          );
        }),

      listByWork: (workId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<DispositionRow>(
              `SELECT disposition_id, project_id, workspace_id, work_id,
                      execution_id, action_id, disposition, note, decided_at,
                      decided_by, command_id
                 FROM outcome_unknown_dispositions
                WHERE work_id = ?
                ORDER BY decided_at, disposition_id`,
              [workId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "OutcomeUnknownDispositionStore",
                  "list-by-work",
                ),
              ),
            );
          return yield* Effect.forEach(rows, (row) =>
            decodeRow(row, "list-by-work"),
          );
        }),

      listResolvedExecutionIds: (projectId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{ readonly execution_id: string }>(
              `SELECT DISTINCT execution_id
                 FROM outcome_unknown_dispositions
                WHERE project_id = ?
                ORDER BY execution_id`,
              [projectId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "OutcomeUnknownDispositionStore",
                  "list-resolved-executions",
                ),
              ),
            );
          return rows.map((row) => row.execution_id as ExecutionId);
        }),
    });
  }),
);

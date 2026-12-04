import type {
  DecisionId,
  ExecutionId,
  ProjectId,
  WorkspaceId,
} from "@arbor/domain";
import type {
  DecisionReadmissionBlockingSource,
  ReadmissionGateStoreError,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  blockingExecutionFailure,
  type ExecutionRow,
  outcomeUnknown,
  runtimeSafetyStop,
  terminalProviderFailureKind,
} from "./predicates.js";

type SqlRunner = <A>(
  effect: Effect.Effect<A, SqlError>,
) => Effect.Effect<A, ReadmissionGateStoreError>;

/**
 * Check whether any settled `DecisionEpisode` for the exact
 * `(decisionId, requestRevision)` terminated with a non-retryable / blocking
 * failure, so scheduler ticks do not re-admit the same failed selection loop.
 */
export const findDecisionBlockingSource = (
  sql: SqlClient,
  run: SqlRunner,
  input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly decisionId: DecisionId;
    readonly requestRevision: number;
  },
): Effect.Effect<
  Option.Option<DecisionReadmissionBlockingSource>,
  ReadmissionGateStoreError
> =>
  Effect.gen(function* () {
    const rows = yield* run(
      sql.unsafe<ExecutionRow>(
        `SELECT e.execution_id, e.project_id, e.binding_kind,
                e.workspace_id, e.session_id, e.admitted_at,
                e.episode_kind, e.episode_ref,
                e.episode_revision, e.settlement_kind,
                e.settlement_json, e.settled_at, e.stop_requested_at,
                s.episode_json
           FROM executions AS e
           LEFT JOIN agent_execution_state AS s
             ON s.execution_id = e.execution_id
          WHERE e.project_id = ?
            AND e.workspace_id = ?
            AND e.binding_kind = 'workspace'
            AND e.episode_kind = 'DecisionEpisode'
            AND e.episode_ref = ?
            AND e.episode_revision = ?
            AND e.settled_at IS NOT NULL
          ORDER BY e.admitted_at, e.execution_id`,
        [
          input.projectId,
          input.workspaceId,
          input.decisionId,
          input.requestRevision,
        ],
      ),
    );
    for (const row of rows) {
      const executionId = row.execution_id as ExecutionId;
      try {
        if (outcomeUnknown(row)) {
          return Option.some<DecisionReadmissionBlockingSource>({
            sourceKind: "OutcomeUnknownSettlement",
            executionId,
          });
        }
        if (runtimeSafetyStop(row) || blockingExecutionFailure(row)) {
          return Option.some<DecisionReadmissionBlockingSource>({
            sourceKind: "RuntimeSafetyStopSettlement",
            executionId,
          });
        }
        const failureKind = terminalProviderFailureKind(row);
        if (failureKind !== null) {
          return Option.some<DecisionReadmissionBlockingSource>({
            sourceKind: "DecisionTerminalProviderFailure",
            executionId,
            failureKind,
          });
        }
      } catch {
        // Fail closed on malformed settled DecisionEpisode settlement JSON so a
        // corrupted row cannot trigger an infinite readmission loop.
        return Option.some<DecisionReadmissionBlockingSource>({
          sourceKind: "RuntimeSafetyStopSettlement",
          executionId,
        });
      }
    }
    return Option.none();
  });

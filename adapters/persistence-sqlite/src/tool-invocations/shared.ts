import type {
  CanonicalResourceRegion,
  ExecutionId,
  ToolInvocationId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type InvocationApproval,
  type LeaseFencingRejected,
  type ToolExecutionFence,
  type ToolInvocationIntent,
  type ToolInvocationRecord,
  type ToolInvocationSettlement,
  type ToolInvocationStoreError,
  TransactionScope,
} from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  persistenceCorruption,
  repositoryFailure,
} from "../repository-error.js";

export interface InvocationRow {
  readonly invocation_id: string;
  readonly execution_id: string;
  readonly workspace_id: string;
  readonly tool_name: string;
  readonly tool_version: string;
  readonly side_effect_semantics: string;
  readonly arguments_json: string;
  readonly resolved_regions_json: string;
  readonly approval_id: string | null;
  readonly effect_admission_state: string;
  readonly intent_at: string;
  readonly settled_at: string | null;
  readonly settlement_kind: string | null;
  readonly settlement_json: string | null;
  readonly result_ref: string | null;
}

export interface ApprovalRow {
  readonly approval_id: string;
  readonly tool_name: string;
  readonly tool_version: string;
  readonly action_digest: string;
  readonly target_resource_space_ids_json: string;
  readonly control_basis_digest: string;
  readonly expires_at: string;
  readonly consumed_by: string | null;
}

/** Legacy unbound executable approval projection shape. Executable approval
 * rows with binding_proven=1 are only read through ExecutableApprovalStore. */
export const legacyUnifiedApprovalShape = `route_kind = 'Executable'
  AND binding_proven = 0
  AND subject_ref = 'legacy:unbound'
  AND project_id IS NULL
  AND workspace_id IS NULL
  AND execution_id IS NULL
  AND side_effect_semantics = 'LegacyUnknown'
  AND arguments_json = '{}'
  AND target_ref = target_resource_space_ids_json`;

export const toRecord = (row: InvocationRow): ToolInvocationRecord => ({
  invocationId: row.invocation_id as ToolInvocationId,
  executionId: row.execution_id as ExecutionId,
  workspaceId: row.workspace_id as WorkspaceId,
  toolName: row.tool_name,
  toolVersion: row.tool_version,
  sideEffectSemantics:
    row.side_effect_semantics as ToolInvocationRecord["sideEffectSemantics"],
  argumentsJson: row.arguments_json,
  resolvedRegions: JSON.parse(
    row.resolved_regions_json,
  ) as ReadonlyArray<CanonicalResourceRegion>,
  approvalId: row.approval_id,
  effectAdmissionState:
    row.effect_admission_state as ToolInvocationRecord["effectAdmissionState"],
  intentAt: row.intent_at,
  settledAt: row.settled_at,
  settlement:
    row.settlement_json === null
      ? null
      : (JSON.parse(row.settlement_json) as ToolInvocationSettlement),
  resultRef: row.result_ref,
});

export const toApproval = (row: ApprovalRow): InvocationApproval => ({
  approvalId: row.approval_id,
  toolName: row.tool_name,
  toolVersion: row.tool_version,
  actionDigest: row.action_digest,
  targetResourceSpaceIds: JSON.parse(
    row.target_resource_space_ids_json,
  ) as ReadonlyArray<string>,
  controlBasisDigest: row.control_basis_digest,
  expiresAt: row.expires_at,
  consumedBy: row.consumed_by as ToolInvocationId | null,
});

export type FenceGate = "Current" | "ExecutionStopping";

export const assertSameIntent = (
  existing: ToolInvocationRecord,
  incoming: ToolInvocationIntent,
): boolean =>
  existing.executionId === incoming.executionId &&
  existing.workspaceId === incoming.workspaceId &&
  existing.toolName === incoming.toolName &&
  existing.toolVersion === incoming.toolVersion &&
  existing.sideEffectSemantics === incoming.sideEffectSemantics &&
  existing.argumentsJson === incoming.argumentsJson &&
  JSON.stringify(existing.resolvedRegions) ===
    JSON.stringify(incoming.resolvedRegions) &&
  existing.approvalId === incoming.approvalId;

export const requireExecutionFence = (
  executionFence: unknown,
  operation: string,
): Effect.Effect<
  ToolExecutionFence,
  ToolInvocationStoreError,
  TransactionScope
> =>
  typeof executionFence === "object" &&
  executionFence !== null &&
  typeof (executionFence as ToolExecutionFence).executionId === "string" &&
  (executionFence as ToolExecutionFence).executionId.length > 0 &&
  typeof (executionFence as ToolExecutionFence).workerId === "string" &&
  (executionFence as ToolExecutionFence).workerId.length > 0 &&
  typeof (executionFence as ToolExecutionFence).workerIncarnationId ===
    "string" &&
  (executionFence as ToolExecutionFence).workerIncarnationId.length > 0 &&
  Number.isInteger((executionFence as ToolExecutionFence).fencingGeneration) &&
  (executionFence as ToolExecutionFence).fencingGeneration >= 0
    ? Effect.succeed(executionFence as ToolExecutionFence)
    : Effect.fail(
        persistenceCorruption(
          "ToolInvocationStore",
          operation,
          "required ExecutionOrigin fence is missing or incomplete",
        ),
      );

export interface ToolInvocationSqlContext {
  readonly sql: SqlClient;
  readonly run: <A>(
    effect: Effect.Effect<A, SqlError>,
  ) => Effect.Effect<A, ToolInvocationStoreError>;
  readonly hasUnifiedLedger: Effect.Effect<
    boolean,
    ToolInvocationStoreError,
    TransactionScope
  >;
  readonly hasRecoveryBindingColumns: () => Effect.Effect<
    boolean,
    ToolInvocationStoreError,
    TransactionScope
  >;
  readonly hasObservationColumns: () => Effect.Effect<
    boolean,
    ToolInvocationStoreError,
    TransactionScope
  >;
  readonly checkFenceAndStop: (
    executionId: ExecutionId,
    executionFence: ToolExecutionFence,
    fenceNow: string,
  ) => Effect.Effect<FenceGate, ToolInvocationStoreError, TransactionScope>;
}

export const createToolInvocationSqlContext = (
  sql: SqlClient,
): ToolInvocationSqlContext => {
  const failure = repositoryFailure("ToolInvocationStore", "invocation");
  const run = <A>(effect: Effect.Effect<A, SqlError>) =>
    effect.pipe(Effect.mapError(failure));
  const hasUnifiedLedger = Effect.gen(function* () {
    yield* TransactionScope;
    const rows = yield* run(
      sql.unsafe<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'action_approvals'",
      ),
    );
    return Number(rows[0]?.n ?? 0) === 1;
  });
  const hasRecoveryBindingColumns = () =>
    Effect.gen(function* () {
      yield* TransactionScope;
      const columns = yield* run(
        sql.unsafe<{ readonly name: string }>(
          "PRAGMA table_info(tool_invocations)",
        ),
      );
      return columns.some((column) => column.name === "recovery_binding_state");
    });
  const hasObservationColumns = () =>
    Effect.gen(function* () {
      yield* TransactionScope;
      const columns = yield* run(
        sql.unsafe<{ readonly name: string }>(
          "PRAGMA table_info(tool_invocations)",
        ),
      );
      return columns.some(
        (column) => column.name === "observation_format_version",
      );
    });
  const checkFenceAndStop = (
    executionId: ExecutionId,
    executionFence: ToolExecutionFence,
    fenceNow: string,
  ): Effect.Effect<FenceGate, ToolInvocationStoreError, TransactionScope> =>
    Effect.gen(function* () {
      yield* TransactionScope;
      const fence = yield* requireExecutionFence(executionFence, "check-fence");
      if (fence.executionId !== executionId) {
        return yield* Effect.fail<LeaseFencingRejected>({
          _tag: "LeaseFencingRejected",
          executionId,
          generation: fence.fencingGeneration,
        });
      }
      const rows = yield* run(
        sql.unsafe<{ stop_requested_at: string | null }>(
          `SELECT e.stop_requested_at
             FROM executions e
             JOIN execution_leases l ON l.execution_id = e.execution_id
            WHERE e.execution_id = ?
              AND e.settled_at IS NULL
              AND l.worker_id = ?
              AND l.worker_incarnation_id = ?
              AND l.generation = ?
              AND l.expires_at > ?`,
          [
            executionId,
            fence.workerId,
            fence.workerIncarnationId,
            fence.fencingGeneration,
            fenceNow,
          ],
        ),
      );
      const row = rows[0];
      if (row === undefined) {
        return yield* Effect.fail<LeaseFencingRejected>({
          _tag: "LeaseFencingRejected",
          executionId,
          generation: fence.fencingGeneration,
        });
      }
      return row.stop_requested_at === null
        ? ("Current" as const)
        : ("ExecutionStopping" as const);
    });
  return {
    sql,
    run,
    hasUnifiedLedger,
    hasRecoveryBindingColumns,
    hasObservationColumns,
    checkFenceAndStop,
  };
};

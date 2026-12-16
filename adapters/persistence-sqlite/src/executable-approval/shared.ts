import type { ExecutionId, Principal, ToolInvocationId } from "@arbor/domain";
import {
  type DomainEventJournalService,
  type ExecutableApprovalBinding,
  type ExecutableApprovalConsumptionReceipt,
  type ExecutableApprovalKey,
  type ExecutableApprovalRecord,
  type ExecutableApprovalRequest,
  type IdGeneratorService,
  type InboxProjectionStoreService,
  sha256Hex,
  type ToolInvocationStoreError,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  persistenceCorruption,
  repositoryFailure,
} from "../repository-error.js";

export interface ApprovalRow {
  readonly approval_id: string;
  readonly route_kind: string;
  readonly project_id: string | null;
  readonly workspace_id: string | null;
  readonly execution_id: string | null;
  readonly subject_ref: string;
  readonly stable_action_id: string;
  readonly action_version: string;
  readonly side_effect_semantics: string;
  readonly action_digest: string;
  readonly arguments_json: string;
  readonly target_ref: string;
  readonly target_resource_space_ids_json: string;
  readonly control_basis_digest: string;
  readonly state: string;
  readonly revision: number;
  readonly requested_at: string;
  readonly expires_at: string;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
  readonly decision_reason: string | null;
  readonly consumed_at: string | null;
  readonly consumed_by: string | null;
  readonly binding_proven: number;
  readonly source_state: string | null;
  readonly logical_step_no: number | null;
  readonly repair_attempt: number | null;
  readonly action_index: number | null;
  readonly logical_action_id: string | null;
  readonly call_ref: string | null;
  readonly tool_invocation_id: string | null;
  readonly cancelled_at: string | null;
  readonly cancelled_by: string | null;
  readonly cancellation_reason: string | null;
  readonly execution_project_id?: string;
  readonly execution_workspace_id?: string;
}

export const toApproval = (row: ApprovalRow): ExecutableApprovalRecord => ({
  approvalId: row.approval_id,
  routeKind: row.route_kind as "Executable",
  projectId: row.project_id as ExecutableApprovalRecord["projectId"],
  workspaceId: row.workspace_id as ExecutableApprovalRecord["workspaceId"],
  executionId: row.execution_id as ExecutableApprovalRecord["executionId"],
  subject: row.subject_ref as Principal,
  logicalStepNo: Number(row.logical_step_no),
  repairAttempt: Number(row.repair_attempt),
  actionIndex: Number(row.action_index),
  logicalActionId: row.logical_action_id as string,
  callRef: row.call_ref as string,
  toolInvocationId: row.tool_invocation_id as ToolInvocationId,
  toolName: row.stable_action_id,
  toolVersion: row.action_version,
  sideEffectSemantics:
    row.side_effect_semantics as ExecutableApprovalRecord["sideEffectSemantics"],
  argumentsJson: row.arguments_json,
  actionDigest: row.action_digest,
  targetResourceSpaceIds: JSON.parse(
    row.target_resource_space_ids_json,
  ) as ReadonlyArray<string>,
  controlBasisDigest: row.control_basis_digest,
  revision: Number(row.revision),
  requestedAt: row.requested_at,
  expiresAt: row.expires_at,
  state: row.state as ExecutableApprovalRecord["state"],
  decidedAt: row.decided_at,
  decidedBy: row.decided_by as Principal | null,
  decisionReason: row.decision_reason,
  cancelledAt: row.cancelled_at,
  cancelledBy: row.cancelled_by as Principal | null,
  cancellationReason: row.cancellation_reason,
  consumedAt: row.consumed_at,
  consumedBy: row.consumed_by as ToolInvocationId | null,
});

export const immutableBindingOf = (
  row: ExecutableApprovalRecord,
): ExecutableApprovalBinding => ({
  projectId: row.projectId,
  workspaceId: row.workspaceId,
  executionId: row.executionId,
  logicalStepNo: row.logicalStepNo,
  repairAttempt: row.repairAttempt,
  actionIndex: row.actionIndex,
  logicalActionId: row.logicalActionId,
  subject: row.subject,
  callRef: row.callRef,
  toolInvocationId: row.toolInvocationId,
  toolName: row.toolName,
  toolVersion: row.toolVersion,
  sideEffectSemantics: row.sideEffectSemantics,
  argumentsJson: row.argumentsJson,
  actionDigest: row.actionDigest,
  targetResourceSpaceIds: row.targetResourceSpaceIds,
  controlBasisDigest: row.controlBasisDigest,
});

export const consumptionReceiptOf = (
  record: ExecutableApprovalRecord,
  preConsumeRevision: number,
): ExecutableApprovalConsumptionReceipt => {
  const binding = immutableBindingOf(record);
  const digestInput = {
    approvalId: record.approvalId,
    preConsumeRevision,
    consumedRevision: record.revision,
    binding,
    expiresAt: record.expiresAt,
    consumedBy: record.consumedBy,
  };
  return {
    approvalId: record.approvalId,
    preConsumeRevision,
    consumedRevision: record.revision,
    approvalDigest: sha256Hex(JSON.stringify(digestInput)),
    binding,
    expiresAt: record.expiresAt,
    consumedBy: record.consumedBy as ToolInvocationId,
  };
};

const keyWhere =
  "route_kind = 'Executable' AND binding_proven = 1 AND execution_id = ? AND logical_step_no = ? AND repair_attempt = ? AND action_index = ? AND logical_action_id = ?";

export interface ExecutableApprovalSqlContext {
  readonly sql: SqlClient;
  readonly inbox: InboxProjectionStoreService;
  readonly journal: DomainEventJournalService;
  readonly ids: IdGeneratorService;
  readonly failure: (cause: unknown) => ToolInvocationStoreError;
  readonly run: <A>(
    effect: Effect.Effect<A, SqlError>,
  ) => Effect.Effect<A, ToolInvocationStoreError>;
  readonly findByActionKey: (
    key: ExecutableApprovalKey,
  ) => Effect.Effect<
    Option.Option<ExecutableApprovalRecord>,
    ToolInvocationStoreError,
    TransactionScope
  >;
  readonly findById: (
    approvalId: string,
  ) => Effect.Effect<
    Option.Option<ExecutableApprovalRecord>,
    ToolInvocationStoreError,
    TransactionScope
  >;
  readonly findPendingForExecution: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    Option.Option<ExecutableApprovalRecord>,
    ToolInvocationStoreError,
    TransactionScope
  >;
  readonly validateWorkerAndAction: (
    request: ExecutableApprovalRequest,
  ) => Effect.Effect<
    "Ready" | "ExecutionStopping",
    ToolInvocationStoreError,
    TransactionScope
  >;
}

export const createExecutableApprovalSqlContext = (deps: {
  readonly sql: SqlClient;
  readonly inbox: InboxProjectionStoreService;
  readonly journal: DomainEventJournalService;
  readonly ids: IdGeneratorService;
}): ExecutableApprovalSqlContext => {
  const { sql, inbox, journal, ids } = deps;
  const failure = repositoryFailure(
    "ToolInvocationStore",
    "executable-approval",
  );
  const run = <A>(effect: Effect.Effect<A, SqlError>) =>
    effect.pipe(Effect.mapError(failure));

  const findByActionKey = (
    key: ExecutableApprovalKey,
  ): Effect.Effect<
    Option.Option<ExecutableApprovalRecord>,
    ToolInvocationStoreError,
    TransactionScope
  > =>
    Effect.gen(function* () {
      yield* TransactionScope;
      const versions = yield* run(
        sql.unsafe<{ user_version: number }>("PRAGMA user_version"),
      );
      // Composition may be used by an earlier database while migrations are
      // rolling forward. Before 0038 no Executable rows can exist, and
      // querying action_approvals would fail because the table is not
      // registered yet; treat that schema generation as empty only here.
      if ((versions[0]?.user_version ?? 0) < 38) return Option.none();
      const rows = yield* run(
        sql.unsafe<ApprovalRow>(
          `SELECT * FROM action_approvals WHERE ${keyWhere}`,
          [
            key.executionId,
            key.logicalStepNo,
            key.repairAttempt,
            key.actionIndex,
            key.logicalActionId,
          ],
        ),
      );
      const row = rows[0];
      if (row === undefined) return Option.none();
      if (
        row.project_id === null ||
        row.workspace_id === null ||
        row.execution_id === null ||
        row.logical_step_no === null ||
        row.repair_attempt === null ||
        row.action_index === null ||
        row.logical_action_id === null ||
        row.call_ref === null ||
        row.tool_invocation_id === null
      ) {
        return yield* Effect.fail(
          persistenceCorruption(
            "ToolInvocationStore",
            "executable-approval-read",
            "proven Executable approval has an incomplete binding",
          ),
        );
      }
      return Option.some(toApproval(row));
    });

  const findById = (approvalId: string) =>
    Effect.gen(function* () {
      yield* TransactionScope;
      const rows = yield* run(
        sql.unsafe<ApprovalRow>(
          "SELECT * FROM action_approvals WHERE approval_id = ? AND route_kind = 'Executable' AND binding_proven = 1",
          [approvalId],
        ),
      );
      const row = rows[0];
      return row === undefined ? Option.none() : Option.some(toApproval(row));
    });

  const findPendingForExecution = (executionId: ExecutionId) =>
    Effect.gen(function* () {
      yield* TransactionScope;
      const versions = yield* run(
        sql.unsafe<{ user_version: number }>("PRAGMA user_version"),
      );
      if ((versions[0]?.user_version ?? 0) < 38) return Option.none();
      const rows = yield* run(
        sql.unsafe<ApprovalRow>(
          `SELECT * FROM action_approvals
            WHERE execution_id = ? AND route_kind = 'Executable'
              AND binding_proven = 1 AND state = 'Pending'
            ORDER BY logical_step_no, repair_attempt, action_index, approval_id
            LIMIT 1`,
          [executionId],
        ),
      );
      const row = rows[0];
      return row === undefined ? Option.none() : Option.some(toApproval(row));
    });

  const validateWorkerAndAction = (
    request: ExecutableApprovalRequest,
  ): Effect.Effect<
    "Ready" | "ExecutionStopping",
    ToolInvocationStoreError,
    TransactionScope
  > =>
    Effect.gen(function* () {
      yield* TransactionScope;
      const fence = request.executionFence;
      if (fence.executionId !== request.executionId) {
        return yield* Effect.fail({
          _tag: "LeaseFencingRejected" as const,
          executionId: request.executionId,
          generation: fence.fencingGeneration,
        });
      }
      const executions = yield* run(
        sql.unsafe<{
          project_id: string;
          workspace_id: string;
          stop_requested_at: string | null;
          settled_at: string | null;
        }>(
          `SELECT e.project_id, e.workspace_id, e.stop_requested_at, e.settled_at
             FROM executions e
             JOIN execution_leases l ON l.execution_id = e.execution_id
            WHERE e.execution_id = ?
              AND l.worker_id = ?
              AND l.worker_incarnation_id = ?
              AND l.generation = ?
              AND l.expires_at > ?`,
          [
            request.executionId,
            fence.workerId,
            fence.workerIncarnationId,
            fence.fencingGeneration,
            request.requestedAt,
          ],
        ),
      );
      const execution = executions[0];
      if (execution === undefined) {
        return yield* Effect.fail({
          _tag: "LeaseFencingRejected" as const,
          executionId: request.executionId,
          generation: fence.fencingGeneration,
        });
      }
      if (
        execution.settled_at !== null ||
        execution.stop_requested_at !== null
      ) {
        return "ExecutionStopping" as const;
      }
      if (
        execution.project_id !== request.projectId ||
        execution.workspace_id !== request.workspaceId
      ) {
        return yield* Effect.fail(
          persistenceCorruption(
            "ToolInvocationStore",
            "executable-approval-write",
            "approval binding does not match the fenced Execution",
          ),
        );
      }

      const actions = yield* run(
        sql.unsafe<{
          step_state: string;
          action_state: string;
          action_input_hash: string;
          action_kind: string;
          action_call_ref: string;
          action_route_kind: string;
        }>(
          `SELECT s.state AS step_state, a.state AS action_state,
                  a.input_hash AS action_input_hash, a.action_kind,
                  a.call_ref AS action_call_ref, a.route_kind AS action_route_kind
             FROM agent_loop_steps s
             JOIN agent_loop_step_actions a
               ON a.execution_id = s.execution_id
              AND a.logical_step_no = s.logical_step_no
              AND a.repair_attempt = s.repair_attempt
            WHERE s.execution_id = ? AND s.logical_step_no = ?
              AND s.repair_attempt = ? AND a.action_index = ?
              AND a.logical_action_id = ?`,
          [
            request.executionId,
            request.logicalStepNo,
            request.repairAttempt,
            request.actionIndex,
            request.logicalActionId,
          ],
        ),
      );
      const action = actions[0];
      if (action === undefined) {
        // Arbor v3.0 Dual-LLM Semantic-CPU: an executable tool invoked inside a
        // live Pending `dispatch_executor` Control action uses a scoped child
        // action key (`actionIndex >= 1000`, `<parent>:ex:<inner>`). Verify the
        // exact parent `dispatch_executor` step action is still Pending in
        // `ActionsInProgress` before admitting or consuming the approval.
        const exLogicalIdx = request.logicalActionId.indexOf(":ex:");
        const exCallIdx = request.callRef.indexOf(":ex:");
        if (request.actionIndex >= 1000 && exLogicalIdx > 0 && exCallIdx > 0) {
          const parentActionIndex = Math.floor(request.actionIndex / 1000) - 1;
          const parentLogicalActionId = request.logicalActionId.slice(
            0,
            exLogicalIdx,
          );
          const parentCallRef = request.callRef.slice(0, exCallIdx);
          const parentRows = yield* run(
            sql.unsafe<{
              step_state: string;
              action_state: string;
              action_kind: string;
              action_call_ref: string;
              action_route_kind: string;
            }>(
              `SELECT s.state AS step_state, a.state AS action_state,
                      a.action_kind, a.call_ref AS action_call_ref,
                      a.route_kind AS action_route_kind
                 FROM agent_loop_steps s
                 JOIN agent_loop_step_actions a
                   ON a.execution_id = s.execution_id
                  AND a.logical_step_no = s.logical_step_no
                  AND a.repair_attempt = s.repair_attempt
                WHERE s.execution_id = ? AND s.logical_step_no = ?
                  AND s.repair_attempt = ? AND a.action_index = ?
                  AND a.logical_action_id = ?`,
              [
                request.executionId,
                request.logicalStepNo,
                request.repairAttempt,
                parentActionIndex,
                parentLogicalActionId,
              ],
            ),
          );
          const parentAction = parentRows[0];
          if (
            parentAction !== undefined &&
            parentAction.step_state === "ActionsInProgress" &&
            parentAction.action_state === "Pending" &&
            parentAction.action_route_kind === "Control" &&
            parentAction.action_kind === "dispatch_executor" &&
            parentAction.action_call_ref === parentCallRef
          ) {
            return "Ready" as const;
          }
        }
      }
      if (
        action === undefined ||
        action.step_state !== "ActionsInProgress" ||
        action.action_state !== "Pending" ||
        action.action_route_kind !== "Executable" ||
        action.action_call_ref !== request.callRef ||
        action.action_kind !== request.toolName ||
        action.action_input_hash !== sha256Hex(request.argumentsJson)
      ) {
        return yield* Effect.fail(
          persistenceCorruption(
            "ToolInvocationStore",
            "executable-approval-write",
            "approval does not bind the exact Pending Executable action",
          ),
        );
      }
      return "Ready" as const;
    });

  return {
    sql,
    inbox,
    journal,
    ids,
    failure,
    run,
    findByActionKey,
    findById,
    findPendingForExecution,
    validateWorkerAndAction,
  };
};

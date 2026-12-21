import type { Actor } from "@arbor/domain";
import {
  DomainEventJournal,
  ExecutableApprovalStore,
  executableApprovalBindingMatches,
  executableApprovalKeyOf,
  IdGenerator,
  InboxProjectionStore,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { createExecutableApprovalLifecycleOperations } from "./executable-approval/lifecycle.js";
import {
  type ApprovalRow,
  consumptionReceiptOf,
  createExecutableApprovalSqlContext,
  immutableBindingOf,
  toApproval,
} from "./executable-approval/shared.js";
import { persistenceCorruption } from "./repository-error.js";

export const ExecutableApprovalStoreLive: Layer.Layer<
  ExecutableApprovalStore,
  never,
  SqlClient | InboxProjectionStore | DomainEventJournal | IdGenerator
> = Layer.effect(
  ExecutableApprovalStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const inbox = yield* InboxProjectionStore;
    const journal = yield* DomainEventJournal;
    const ids = yield* IdGenerator;
    const ctx = createExecutableApprovalSqlContext({
      sql,
      inbox,
      journal,
      ids,
    });
    const {
      failure,
      run,
      findByActionKey,
      findById,
      findPendingForExecution,
      validateWorkerAndAction,
    } = ctx;
    const { decide, expireDue, cancelForExecution } =
      createExecutableApprovalLifecycleOperations(ctx);

    return ExecutableApprovalStore.of({
      findByActionKey,
      findById,
      findPendingForExecution,
      decide,
      listResolved: (executionId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<ApprovalRow>(
              `SELECT * FROM action_approvals
                WHERE route_kind = 'Executable' AND binding_proven = 1
                  AND execution_id = ?
                  -- Consumed is also a resolved terminal approval state. It
                  -- is the important crash-recovery case: the invocation may
                  -- have consumed the human approval in the same transaction
                  -- as the invocation intent, then the process may die before
                  -- effect admission/settlement. Recovery must redispatch
                  -- the exact execution so the idempotent invocation can
                  -- finish instead of leaving ActionsInProgress stranded.
                  AND state IN ('Approved','Rejected','Consumed','Expired','Cancelled')
                ORDER BY COALESCE(decided_at, cancelled_at, expires_at), approval_id`,
              [executionId],
            ),
          );
          return rows.map(toApproval);
        }),
      expireDue,
      consumeApproved: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const current = yield* findById(input.approvalId);
          if (Option.isNone(current)) return false;
          const record = current.value;
          if (
            !executableApprovalBindingMatches(
              immutableBindingOf(record),
              input.binding,
            )
          ) {
            return false;
          }
          if (
            record.state === "Consumed" &&
            record.consumedBy === input.consumedBy &&
            record.revision === input.expectedRevision + 1
          ) {
            const invocation = yield* run(
              sql.unsafe<{ invocation_id: string }>(
                "SELECT invocation_id FROM tool_invocations WHERE invocation_id = ? AND execution_id = ?",
                [input.consumedBy, record.executionId],
              ),
            );
            return invocation.length === 1
              ? consumptionReceiptOf(record, input.expectedRevision)
              : false;
          }
          if (
            record.state !== "Approved" ||
            record.revision !== input.expectedRevision ||
            record.expiresAt <= input.consumedAt
          ) {
            return false;
          }
          const ready = yield* validateWorkerAndAction({
            ...input.binding,
            approvalId: input.approvalId,
            requestedAt: input.consumedAt,
            expiresAt: record.expiresAt,
            executionFence: input.executionFence,
          });
          if (ready === "ExecutionStopping") return ready;
          const consumed = yield* run(
            sql.unsafe<ApprovalRow>(
              `UPDATE action_approvals
                  SET state = 'Consumed', revision = revision + 1,
                      consumed_at = ?, consumed_by = ?
                WHERE approval_id = ? AND route_kind = 'Executable'
                  AND binding_proven = 1 AND revision = ?
                  AND state = 'Approved' AND consumed_by IS NULL
                RETURNING *`,
              [
                input.consumedAt,
                input.consumedBy,
                input.approvalId,
                input.expectedRevision,
              ],
            ),
          );
          const row = consumed[0];
          return row === undefined
            ? false
            : consumptionReceiptOf(toApproval(row), input.expectedRevision);
        }),
      putPendingExact: (request) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const ready = yield* validateWorkerAndAction(request);
          if (ready === "ExecutionStopping") return ready;

          const resourceIdsJson = JSON.stringify(
            request.targetResourceSpaceIds,
          );
          const kindColRows = yield* run(
            sql.unsafe<{ readonly n: number }>(
              "SELECT COUNT(*) AS n FROM pragma_table_info('action_approvals') WHERE name = 'approval_kind'",
            ),
          );
          const hasApprovalKind = Number(kindColRows[0]?.n ?? 0) === 1;
          const approvalKind =
            request.toolName === "shell" ? "Command" : "Tool";
          const inserted = yield* run(
            sql.unsafe<ApprovalRow>(
              hasApprovalKind
                ? `INSERT INTO action_approvals (
                 approval_id, route_kind, approval_kind, project_id, workspace_id, execution_id,
                 subject_ref, stable_action_id, action_version, side_effect_semantics,
                 action_digest, arguments_json, target_ref,
                 target_resource_space_ids_json, control_basis_digest,
                 state, revision, requested_at, expires_at, decided_at, decided_by,
                 decision_reason, consumed_at, consumed_by, binding_proven,
                 source_state, logical_step_no, repair_attempt, action_index,
                 logical_action_id, call_ref, tool_invocation_id,
                 cancelled_at, cancelled_by, cancellation_reason
               ) VALUES (?, 'Executable', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                         'Pending', 0, ?, ?, NULL, NULL, NULL, NULL, NULL, 1,
                         NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
               ON CONFLICT DO NOTHING
               RETURNING *`
                : `INSERT INTO action_approvals (
                 approval_id, route_kind, project_id, workspace_id, execution_id,
                 subject_ref, stable_action_id, action_version, side_effect_semantics,
                 action_digest, arguments_json, target_ref,
                 target_resource_space_ids_json, control_basis_digest,
                 state, revision, requested_at, expires_at, decided_at, decided_by,
                 decision_reason, consumed_at, consumed_by, binding_proven,
                 source_state, logical_step_no, repair_attempt, action_index,
                 logical_action_id, call_ref, tool_invocation_id,
                 cancelled_at, cancelled_by, cancellation_reason
               ) VALUES (?, 'Executable', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                         'Pending', 0, ?, ?, NULL, NULL, NULL, NULL, NULL, 1,
                         NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
               ON CONFLICT DO NOTHING
               RETURNING *`,
              [
                request.approvalId,
                ...(hasApprovalKind ? [approvalKind] : []),
                request.projectId,
                request.workspaceId,
                request.executionId,
                request.subject,
                request.toolName,
                request.toolVersion,
                request.sideEffectSemantics,
                request.actionDigest,
                request.argumentsJson,
                resourceIdsJson,
                resourceIdsJson,
                request.controlBasisDigest,
                request.requestedAt,
                request.expiresAt,
                request.logicalStepNo,
                request.repairAttempt,
                request.actionIndex,
                request.logicalActionId,
                request.callRef,
                request.toolInvocationId,
              ],
            ),
          );
          const insertedRow = inserted[0];
          if (insertedRow !== undefined) {
            const inboxKey = `eap:${request.approvalId}:0`;
            yield* inbox
              .admitUpsert({
                recipientWorkspaceId: request.workspaceId,
                entryKey: inboxKey,
                kind: "Governance",
                summary: JSON.stringify({
                  kind: "ExecutableApproval",
                  approvalId: request.approvalId,
                  revision: 0,
                  toolName: request.toolName,
                  toolVersion: request.toolVersion,
                  targetResourceSpaceIds: request.targetResourceSpaceIds,
                  expiresAt: request.expiresAt,
                }),
                correlationId: request.logicalActionId,
                admittedAt: request.requestedAt,
              })
              .pipe(Effect.mapError(failure));
            yield* journal
              .append([
                {
                  projectId: request.projectId,
                  eventType: "ExecutableApprovalRequested",
                  eventVersion: 1,
                  occurredAt: request.requestedAt,
                  aggregateRef: request.approvalId,
                  actor: request.subject as unknown as Actor,
                  correlationRef: request.logicalActionId,
                  payload: {
                    approvalId: request.approvalId,
                    routeKind: "Executable",
                    executionId: request.executionId,
                    workspaceId: request.workspaceId,
                    logicalActionId: request.logicalActionId,
                    toolInvocationId: request.toolInvocationId,
                    revision: 0,
                    expiresAt: request.expiresAt,
                    actionDigest: request.actionDigest,
                  },
                },
              ])
              .pipe(
                Effect.provideService(IdGenerator, ids),
                Effect.mapError(failure),
              );
            return toApproval(insertedRow);
          }

          const winner = yield* findByActionKey(
            executableApprovalKeyOf(request),
          );
          if (
            Option.isNone(winner) ||
            !executableApprovalBindingMatches(
              immutableBindingOf(winner.value),
              request,
            )
          ) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "executable-approval-write",
                "unique-key conflict has no matching Executable approval winner",
              ),
            );
          }
          return winner.value;
        }),
      cancelForExecution,
    });
  }),
);

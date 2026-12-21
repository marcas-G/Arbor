import type { Actor } from "@arbor/domain";
import {
  type ExecutableApprovalRecord,
  type ExecutableApprovalStoreService,
  executableApprovalBindingMatches,
  IdGenerator,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { persistenceCorruption } from "../repository-error.js";
import {
  type ApprovalRow,
  type ExecutableApprovalSqlContext,
  immutableBindingOf,
  toApproval,
} from "./shared.js";

export const createExecutableApprovalLifecycleOperations = (
  ctx: ExecutableApprovalSqlContext,
): Pick<
  ExecutableApprovalStoreService,
  "decide" | "expireDue" | "cancelForExecution"
> => {
  const { sql, inbox, journal, ids, failure, run, findById } = ctx;

  return {
    decide: (input) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const before = yield* findById(input.approvalId);
        if (Option.isNone(before)) return Option.none();
        const changed = yield* run(
          sql.unsafe<ApprovalRow>(
            `UPDATE action_approvals
                SET state = CASE WHEN expires_at <= ? THEN 'Expired' ELSE ? END,
                    revision = revision + 1,
                    decided_at = CASE WHEN expires_at <= ? THEN decided_at ELSE ? END,
                    decided_by = CASE WHEN expires_at <= ? THEN decided_by ELSE ? END,
                    decision_reason = CASE WHEN expires_at <= ? THEN decision_reason ELSE ? END
              WHERE approval_id = ? AND route_kind = 'Executable'
                AND binding_proven = 1 AND revision = ? AND state = 'Pending'
              RETURNING *`,
            [
              input.decidedAt,
              input.decision === "Approve" ? "Approved" : "Rejected",
              input.decidedAt,
              input.decidedAt,
              input.decidedAt,
              input.decidedBy,
              input.decidedAt,
              input.reason,
              input.approvalId,
              input.expectedRevision,
            ],
          ),
        );
        const row = changed[0];
        if (row === undefined) return Option.none();
        const record = toApproval(row);
        const inboxKey = `eap:${record.approvalId}:${input.expectedRevision}`;
        const inboxRows = yield* run(
          sql.unsafe<{ consumed_at: string | null }>(
            "SELECT consumed_at FROM inbox_entries WHERE workspace_id = ? AND entry_key = ?",
            [record.workspaceId, inboxKey],
          ),
        );
        if (inboxRows.length !== 1 || inboxRows[0]?.consumed_at !== null) {
          return yield* Effect.fail(
            persistenceCorruption(
              "ToolInvocationStore",
              "executable-approval-decide",
              "approval decision has no exact unconsumed Inbox entry",
            ),
          );
        }
        yield* inbox
          .markConsumed(record.workspaceId, inboxKey)
          .pipe(Effect.mapError(failure));
        yield* journal
          .append([
            {
              projectId: record.projectId,
              eventType: "ExecutableApprovalResolved",
              eventVersion: 1,
              occurredAt: input.decidedAt,
              aggregateRef: record.approvalId,
              actor: input.decidedBy as unknown as Actor,
              causedByCommandId: input.commandId,
              correlationRef: record.logicalActionId,
              payload: {
                approvalId: record.approvalId,
                routeKind: "Executable",
                executionId: record.executionId,
                workspaceId: record.workspaceId,
                logicalActionId: record.logicalActionId,
                toolInvocationId: record.toolInvocationId,
                revision: record.revision,
                resolution: record.state,
                ...(record.state === "Expired"
                  ? { reasonCode: "TTLExpired" }
                  : {}),
              },
            },
          ])
          .pipe(
            Effect.provideService(IdGenerator, ids),
            Effect.mapError(failure),
          );
        return Option.some(record);
      }),
    expireDue: (input) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const batchSize = Math.max(
          1,
          Math.min(1000, Math.floor(input.batchSize ?? 100)),
        );
        const candidates = yield* run(
          sql.unsafe<ApprovalRow>(
            `SELECT * FROM action_approvals
              WHERE route_kind = 'Executable' AND binding_proven = 1
                AND state IN ('Pending','Approved')
                AND expires_at <= ? AND consumed_by IS NULL
              ORDER BY expires_at, approval_id
              LIMIT ?`,
            [input.now, batchSize],
          ),
        );
        const expired: Array<ExecutableApprovalRecord> = [];
        for (const candidate of candidates) {
          if (
            candidate.project_id === null ||
            candidate.workspace_id === null ||
            candidate.execution_id === null ||
            candidate.logical_step_no === null ||
            candidate.repair_attempt === null ||
            candidate.action_index === null ||
            candidate.logical_action_id === null ||
            candidate.call_ref === null ||
            candidate.tool_invocation_id === null
          ) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "executable-approval-expire",
                "proven Executable approval has an incomplete binding",
              ),
            );
          }
          const inboxKey = `eap:${candidate.approval_id}:0`;
          const inboxRows = yield* run(
            sql.unsafe<{ consumed_at: string | null }>(
              "SELECT consumed_at FROM inbox_entries WHERE workspace_id = ? AND entry_key = ?",
              [candidate.workspace_id, inboxKey],
            ),
          );
          if (
            inboxRows.length !== 1 ||
            (candidate.state === "Pending"
              ? inboxRows[0]?.consumed_at !== null
              : inboxRows[0]?.consumed_at === null)
          ) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "executable-approval-expire",
                "approval expiry has no exact Inbox revision to resolve",
              ),
            );
          }
          const changed = yield* run(
            sql.unsafe<ApprovalRow>(
              `UPDATE action_approvals
                  SET state = 'Expired', revision = revision + 1
                WHERE approval_id = ? AND route_kind = 'Executable'
                  AND binding_proven = 1 AND revision = ?
                  AND state = ? AND expires_at <= ? AND consumed_by IS NULL
                RETURNING *`,
              [
                candidate.approval_id,
                candidate.revision,
                candidate.state,
                input.now,
              ],
            ),
          );
          const row = changed[0];
          if (row === undefined) continue;
          const record = toApproval(row);
          if (candidate.state === "Pending") {
            yield* inbox
              .markConsumed(record.workspaceId, inboxKey)
              .pipe(Effect.mapError(failure));
          }
          yield* journal
            .append([
              {
                projectId: record.projectId,
                eventType: "ExecutableApprovalResolved",
                eventVersion: 1,
                occurredAt: input.now,
                aggregateRef: record.approvalId,
                actor: input.expiredBy as unknown as Actor,
                correlationRef: record.logicalActionId,
                payload: {
                  approvalId: record.approvalId,
                  routeKind: "Executable",
                  executionId: record.executionId,
                  workspaceId: record.workspaceId,
                  logicalActionId: record.logicalActionId,
                  toolInvocationId: record.toolInvocationId,
                  revision: record.revision,
                  resolution: "Expired",
                  reasonCode: "TTLExpired",
                },
              },
            ])
            .pipe(
              Effect.provideService(IdGenerator, ids),
              Effect.mapError(failure),
            );
          expired.push(record);
        }
        return expired;
      }),
    cancelForExecution: (input) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const versions = yield* run(
          sql.unsafe<{ user_version: number }>("PRAGMA user_version"),
        );
        if (Number(versions[0]?.user_version ?? 0) < 38) {
          // Pre-0038 databases cannot contain a proven Executable approval.
          // Once user_version reaches 38, all columns are required and
          // any SQL/schema failure aborts the stop transaction.
          return [];
        }
        const stops = yield* run(
          sql.unsafe<{ execution_id: string }>(
            "SELECT execution_id FROM executions WHERE execution_id = ? AND stop_requested_at IS NOT NULL AND settled_at IS NULL",
            [input.executionId],
          ),
        );
        if (stops.length !== 1) {
          return yield* Effect.fail(
            persistenceCorruption(
              "ToolInvocationStore",
              "executable-approval-cancel",
              "StopExecution must commit its stop flag before approval cancellation",
            ),
          );
        }
        const candidates = yield* run(
          sql.unsafe<ApprovalRow>(
            `SELECT a.*, e.project_id AS execution_project_id,
                    e.workspace_id AS execution_workspace_id
               FROM action_approvals a
               JOIN executions e ON e.execution_id = a.execution_id
              WHERE a.route_kind = 'Executable' AND a.binding_proven = 1
                AND a.execution_id = ? AND a.state IN ('Pending','Approved')
                AND a.consumed_by IS NULL
              ORDER BY a.logical_step_no, a.repair_attempt, a.action_index,
                       a.logical_action_id`,
            [input.executionId],
          ),
        );
        const cancelled: Array<ExecutableApprovalRecord> = [];
        for (const candidate of candidates) {
          if (
            candidate.project_id === null ||
            candidate.workspace_id === null ||
            candidate.project_id !== candidate.execution_project_id ||
            candidate.workspace_id !== candidate.execution_workspace_id ||
            candidate.execution_id === null ||
            candidate.logical_step_no === null ||
            candidate.repair_attempt === null ||
            candidate.action_index === null ||
            candidate.logical_action_id === null ||
            candidate.call_ref === null ||
            candidate.tool_invocation_id === null
          ) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "executable-approval-cancel",
                "proven Executable approval has an incomplete or foreign binding",
              ),
            );
          }
          const changed = yield* run(
            sql.unsafe<ApprovalRow>(
              `UPDATE action_approvals
                  SET state = 'Cancelled', revision = revision + 1,
                      cancelled_at = ?, cancelled_by = ?,
                      cancellation_reason = ?
                WHERE approval_id = ? AND route_kind = 'Executable'
                  AND binding_proven = 1 AND project_id = ?
                  AND execution_id = ? AND revision = ?
                  AND state IN ('Pending','Approved') AND consumed_by IS NULL
                RETURNING *`,
              [
                input.cancelledAt,
                input.cancelledBy,
                input.reason,
                candidate.approval_id,
                candidate.project_id,
                input.executionId,
                candidate.revision,
              ],
            ),
          );
          const row = changed[0];
          if (row === undefined) {
            const latestRows = yield* run(
              sql.unsafe<ApprovalRow>(
                `SELECT * FROM action_approvals
                  WHERE approval_id = ? AND route_kind = 'Executable'
                    AND binding_proven = 1 AND project_id = ?
                    AND execution_id = ?`,
                [
                  candidate.approval_id,
                  candidate.project_id,
                  input.executionId,
                ],
              ),
            );
            const latest = latestRows[0];
            if (latest === undefined) {
              return yield* Effect.fail(
                persistenceCorruption(
                  "ToolInvocationStore",
                  "executable-approval-cancel",
                  "approval disappeared during Stop/Expire CAS",
                ),
              );
            }
            const latestApproval = toApproval(latest);
            if (
              !executableApprovalBindingMatches(
                immutableBindingOf(toApproval(candidate)),
                immutableBindingOf(latestApproval),
              )
            ) {
              return yield* Effect.fail(
                persistenceCorruption(
                  "ToolInvocationStore",
                  "executable-approval-cancel",
                  "approval binding changed during Stop/Expire CAS",
                ),
              );
            }
            // Resolve/Expire/Consume won the same exact-revision CAS before
            // Stop. Its Inbox and wake fact already committed, so Stop keeps
            // its own stop transaction and does not emit a duplicate event.
            if (
              ["Rejected", "Expired", "Consumed", "Cancelled"].includes(
                latestApproval.state,
              )
            ) {
              continue;
            }
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "executable-approval-cancel",
                "approval CAS lost without an exact terminal winner",
              ),
            );
          }
          const inboxConsumed = yield* run(
            sql.unsafe<{ entry_key: string }>(
              "UPDATE inbox_entries SET consumed_at = ? WHERE workspace_id = ? AND entry_key = ? AND consumed_at IS NULL RETURNING entry_key",
              [
                input.cancelledAt,
                candidate.workspace_id,
                `eap:${candidate.approval_id}:0`,
              ],
            ),
          );
          // A still-Pending approval has never had its original Inbox item
          // consumed; absence here is a broken atomic-admission invariant.
          // An Approved row's revision-0 Inbox key may already be consumed
          // by the human decision, so preserve that historical state.
          if (candidate.state === "Pending" && inboxConsumed.length !== 1) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "executable-approval-cancel",
                "Pending approval has no unconsumed exact Inbox entry",
              ),
            );
          }
          cancelled.push(toApproval(row));
        }
        const cancelledProxyRows = yield* run(
          sql.unsafe<{
            readonly approval_id: string;
            readonly route_kind: string;
            readonly workspace_id: string | null;
            readonly revision: number;
          }>(
            `UPDATE action_approvals
                SET state = 'Cancelled', revision = revision + 1,
                    cancelled_at = ?, cancelled_by = ?,
                    cancellation_reason = ?
              WHERE execution_id = ?
                AND (route_kind = 'Domain' OR (route_kind = 'Control' AND action_digest LIKE 'git-receive-pack:%'))
                AND state = 'Pending'
              RETURNING approval_id, route_kind, workspace_id, revision`,
            [
              input.cancelledAt,
              input.cancelledBy,
              input.reason,
              input.executionId,
            ],
          ),
        );
        for (const item of cancelledProxyRows) {
          if (item.workspace_id === null) continue;
          const priorRevision = Number(item.revision) - 1;
          const prefix = item.route_kind === "Control" ? "cap" : "dap";
          yield* run(
            sql.unsafe(
              `UPDATE inbox_entries
                  SET consumed_at = COALESCE(consumed_at, ?)
                WHERE workspace_id = ? AND entry_key = ?`,
              [
                input.cancelledAt,
                item.workspace_id,
                `${prefix}:${item.approval_id}:${priorRevision}`,
              ],
            ),
          );
        }
        return cancelled;
      }),
  };
};

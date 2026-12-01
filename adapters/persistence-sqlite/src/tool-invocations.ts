import type { ExecutionId } from "@arbor/domain";
import {
  type LeaseFencingRejected,
  ToolInvocationStore,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { persistenceCorruption } from "./repository-error.js";
import { createAdmissionOperation } from "./tool-invocations/admission.js";
import { createDenialAndInterruptionOperations } from "./tool-invocations/denial-and-interruption.js";
import {
  type ApprovalRow,
  assertSameIntent,
  createToolInvocationSqlContext,
  type InvocationRow,
  legacyUnifiedApprovalShape,
  requireExecutionFence,
  toApproval,
  toRecord,
} from "./tool-invocations/shared.js";

export const ToolInvocationStoreLive: Layer.Layer<
  ToolInvocationStore,
  never,
  SqlClient
> = Layer.effect(
  ToolInvocationStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const ctx = createToolInvocationSqlContext(sql);
    const {
      run,
      hasUnifiedLedger,
      hasRecoveryBindingColumns,
      checkFenceAndStop,
    } = ctx;
    const { recordNoEffectDenial, recordNoEffectInterruption } =
      createDenialAndInterruptionOperations(ctx);
    const admitEffect = createAdmissionOperation(ctx);

    return ToolInvocationStore.of({
      recordIntent: (invocation, executionFence, fenceNow) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const gate = yield* checkFenceAndStop(
            invocation.executionId,
            executionFence,
            fenceNow ?? invocation.intentAt,
          );
          if (gate === "ExecutionStopping") return gate;
          const priorRows = yield* run(
            sql.unsafe<InvocationRow>(
              "SELECT * FROM tool_invocations WHERE invocation_id = ?",
              [invocation.invocationId],
            ),
          );
          const prior = priorRows[0];
          if (prior !== undefined) {
            const record = toRecord(prior);
            if (
              assertSameIntent(record, invocation) &&
              record.effectAdmissionState === "NotAdmitted" &&
              record.settlement === null
            ) {
              return "Recorded" as const;
            }
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "record-intent",
                "invocation identity conflicts with an existing terminal or non-admissible record",
              ),
            );
          }
          if (yield* hasRecoveryBindingColumns()) {
            yield* run(
              sql.unsafe(
                `INSERT INTO tool_invocations (
                   invocation_id, execution_id, workspace_id, tool_name,
                   tool_version, side_effect_semantics, arguments_json,
                   resolved_regions_json, approval_id, effect_admission_state,
                   recovery_binding_state, recovery_binding_sha256,
                   settlement_provenance, selected_attempt_no, selected_fact_id,
                   intent_at, settled_at, settlement_kind, settlement_json,
                   result_ref
                 ) VALUES (?,?,?,?,?,?,?,?,?,'NotAdmitted',
                   'LegacyBindingUnproven',NULL,NULL,NULL,NULL,?,NULL,NULL,NULL,NULL)`,
                [
                  invocation.invocationId,
                  invocation.executionId,
                  invocation.workspaceId,
                  invocation.toolName,
                  invocation.toolVersion,
                  invocation.sideEffectSemantics,
                  invocation.argumentsJson,
                  JSON.stringify(invocation.resolvedRegions),
                  invocation.approvalId,
                  invocation.intentAt,
                ],
              ),
            );
          } else {
            yield* run(
              sql.unsafe(
                "INSERT INTO tool_invocations (invocation_id, execution_id, workspace_id, tool_name, tool_version, side_effect_semantics, arguments_json, resolved_regions_json, approval_id, effect_admission_state, intent_at, settled_at, settlement_kind, settlement_json, result_ref) VALUES (?,?,?,?,?,?,?,?,?,'NotAdmitted',?,NULL,NULL,NULL,NULL)",
                [
                  invocation.invocationId,
                  invocation.executionId,
                  invocation.workspaceId,
                  invocation.toolName,
                  invocation.toolVersion,
                  invocation.sideEffectSemantics,
                  invocation.argumentsJson,
                  JSON.stringify(invocation.resolvedRegions),
                  invocation.approvalId,
                  invocation.intentAt,
                ],
              ),
            );
          }
          return "Recorded" as const;
        }),
      recordNoEffectDenial,
      recordNoEffectInterruption,
      admitEffect,
      settle: (
        invocationId,
        settlement,
        resultRef,
        settledAt,
        executionFence,
        fenceNow,
      ) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const fence = yield* requireExecutionFence(executionFence, "settle");
          const fenced = yield* run(
            sql.unsafe<{ readonly ok: number }>(
              `SELECT 1 AS ok
                 FROM tool_invocations i
                 JOIN executions e ON e.execution_id = i.execution_id
                 JOIN execution_leases l ON l.execution_id = e.execution_id
                WHERE i.invocation_id = ?
                  AND i.execution_id = ?
                  AND e.settled_at IS NULL
                  AND l.worker_id = ?
                  AND l.worker_incarnation_id = ?
                  AND l.generation = ?
                  AND l.expires_at > ?`,
              [
                invocationId,
                fence.executionId,
                fence.workerId,
                fence.workerIncarnationId,
                fence.fencingGeneration,
                fenceNow ?? settledAt,
              ],
            ),
          );
          if (fenced.length === 0) {
            return yield* Effect.fail<LeaseFencingRejected>({
              _tag: "LeaseFencingRejected",
              executionId: fence.executionId,
              generation: fence.fencingGeneration,
            });
          }
          const rows = yield* run(
            sql.unsafe(
              "UPDATE tool_invocations SET settled_at = ?, settlement_kind = ?, settlement_json = ?, result_ref = ? WHERE invocation_id = ? AND settled_at IS NULL RETURNING invocation_id",
              [
                settledAt,
                settlement._tag,
                JSON.stringify(settlement),
                resultRef,
                invocationId,
              ],
            ),
          );
          return rows.length > 0;
        }),
      consumeApproval: (approvalId, invocationId, executionFence, fenceNow) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const fence = yield* requireExecutionFence(
            executionFence,
            "consume-approval",
          );
          const invocationRows = yield* run(
            sql.unsafe<{ execution_id: string }>(
              "SELECT execution_id FROM tool_invocations WHERE invocation_id = ?",
              [invocationId],
            ),
          );
          const invocation = invocationRows[0];
          if (invocation === undefined) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "consume-approval",
                "approval cannot be consumed before its ToolInvocation intent",
              ),
            );
          }
          const gate = yield* checkFenceAndStop(
            invocation.execution_id as ExecutionId,
            fence,
            fenceNow ?? new Date().toISOString(),
          );
          if (gate === "ExecutionStopping") return gate;
          const unified = yield* hasUnifiedLedger;
          if (unified) return false;
          const rows = yield* run(
            sql.unsafe<{ approval_id: string }>(
              "UPDATE invocation_approvals SET consumed_by = ? WHERE approval_id = ? AND consumed_by IS NULL RETURNING approval_id",
              [invocationId, approvalId],
            ),
          );
          return rows.length > 0;
        }),
      findApproval: (approvalId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const unified = yield* hasUnifiedLedger;
          const rows = yield* run(
            sql.unsafe<ApprovalRow>(
              unified
                ? `SELECT approval_id, stable_action_id AS tool_name,
                          action_version AS tool_version, action_digest,
                          target_resource_space_ids_json, control_basis_digest,
                          expires_at, consumed_by
                     FROM action_approvals
                    WHERE approval_id = ? AND ${legacyUnifiedApprovalShape}
                      AND ((source_state = 'Approved' AND state = 'Expired')
                        OR (source_state = 'Consumed' AND state = 'Consumed'))`
                : "SELECT * FROM invocation_approvals WHERE approval_id = ?",
              [approvalId],
            ),
          );
          const row = rows[0];
          return row === undefined
            ? Option.none()
            : Option.some(toApproval(row));
        }),
      findById: (invocationId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<InvocationRow>(
              "SELECT * FROM tool_invocations WHERE invocation_id = ?",
              [invocationId],
            ),
          );
          const row = rows[0];
          return row === undefined ? Option.none() : Option.some(toRecord(row));
        }),
      findUnsettled: (executionId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<InvocationRow>(
              "SELECT * FROM tool_invocations WHERE execution_id = ? AND settled_at IS NULL",
              [executionId],
            ),
          );
          return rows.map(toRecord);
        }),
    });
  }),
);

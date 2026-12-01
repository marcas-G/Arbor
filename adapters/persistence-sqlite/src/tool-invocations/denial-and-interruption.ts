import type { ExecutionId } from "@arbor/domain";
import {
  type NoEffectDenialCode,
  sha256Hex,
  type ToolInvocationStoreService,
  TransactionScope,
} from "@arbor/ports";
import { Effect } from "effect";
import { persistenceCorruption } from "../repository-error.js";
import { encodeToolObservationEvidence } from "../tool-observation-evidence-codec.js";
import {
  assertSameIntent,
  type InvocationRow,
  requireExecutionFence,
  type ToolInvocationSqlContext,
  toRecord,
} from "./shared.js";

export const createDenialAndInterruptionOperations = (
  ctx: ToolInvocationSqlContext,
): Pick<
  ToolInvocationStoreService,
  "recordNoEffectDenial" | "recordNoEffectInterruption"
> => {
  const {
    sql,
    run,
    hasRecoveryBindingColumns,
    hasObservationColumns,
    checkFenceAndStop,
  } = ctx;

  return {
    recordNoEffectDenial: (
      invocation,
      reasonCode: NoEffectDenialCode,
      settledAt,
      executionFence,
      fenceNow,
      sourceIdentity,
    ) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        const nativeProcessModeDenial =
          reasonCode === "ProcessExecutionDisabled" ||
          reasonCode === "NativeOsTupleUnavailable";
        if (
          nativeProcessModeDenial &&
          (sourceIdentity === undefined ||
            sourceIdentity.executionId !== invocation.executionId ||
            invocation.toolName !== "shell")
        ) {
          return yield* Effect.fail(
            persistenceCorruption(
              "ToolInvocationStore",
              "record-no-effect-denial",
              "Native process denial requires the exact P3 source identity",
            ),
          );
        }
        const gate = yield* checkFenceAndStop(
          invocation.executionId,
          executionFence,
          fenceNow ?? settledAt,
        );
        if (gate === "ExecutionStopping") return gate;
        const recoveryColumnsEnabled = yield* hasRecoveryBindingColumns();
        const nativeSourcePredicate =
          nativeProcessModeDenial && sourceIdentity !== undefined
            ? ` AND invocation_id = ?
                AND execution_id = ?
                AND workspace_id = ?
                AND tool_name = ?
                AND tool_version = ?
                AND side_effect_semantics = ?
                AND arguments_json = ?
                AND resolved_regions_json = ?
                AND approval_id IS ?
                AND intent_at = ?
                AND EXISTS (
                  SELECT 1
                    FROM agent_loop_step_actions AS act
                    JOIN agent_loop_steps AS step
                      ON step.execution_id = act.execution_id
                     AND step.logical_step_no = act.logical_step_no
                     AND step.repair_attempt = act.repair_attempt
                   WHERE act.execution_id = tool_invocations.execution_id
                     AND act.logical_step_no = ?
                     AND act.repair_attempt = ?
                     AND act.logical_action_id = ?
                     AND act.action_index = ?
                     AND act.call_ref = ?
                     AND act.state = 'Pending'
                     AND act.route_kind = 'Executable'
                     AND act.action_kind = tool_invocations.tool_name
                     AND act.input_hash = ?
                     AND step.provider_turn_id = ?
                )
                AND EXISTS (
                  SELECT 1
                    FROM executions AS e
                    JOIN execution_leases AS l
                      ON l.execution_id = e.execution_id
                   WHERE e.execution_id = tool_invocations.execution_id
                     AND e.workspace_id = tool_invocations.workspace_id
                     AND e.settled_at IS NULL
                     AND e.stop_requested_at IS NULL
                     AND l.worker_id = ?
                     AND l.worker_incarnation_id = ?
                     AND l.generation = ?
                     AND l.expires_at > ?
                )`
            : "";
        const nativeSourceParameters =
          nativeProcessModeDenial && sourceIdentity !== undefined
            ? [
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
                sourceIdentity.logicalStepNo,
                sourceIdentity.repairAttempt,
                sourceIdentity.logicalActionId,
                sourceIdentity.actionIndex,
                sourceIdentity.callRef,
                sha256Hex(invocation.argumentsJson),
                sourceIdentity.providerTurnId,
                executionFence.workerId,
                executionFence.workerIncarnationId,
                executionFence.fencingGeneration,
                fenceNow ?? settledAt,
              ]
            : [];
        const nativeReplaySourcePredicate = nativeSourcePredicate.replace(
          "act.state = 'Pending'",
          "act.state IN ('Pending', 'TerminalRejected')",
        );

        const existingRows = yield* run(
          sql.unsafe<InvocationRow>(
            "SELECT * FROM tool_invocations WHERE invocation_id = ?",
            [invocation.invocationId],
          ),
        );
        const existing = existingRows[0];
        if (existing !== undefined) {
          const record = toRecord(existing);
          if (
            !assertSameIntent(record, invocation) ||
            (nativeProcessModeDenial &&
              existing.intent_at !== invocation.intentAt)
          ) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "record-no-effect-denial",
                "ToolInvocation identity conflicts with the rejected intent",
              ),
            );
          }
          if (record.settlement !== null) {
            if (
              record.settlement._tag === "Denied" &&
              record.settlement.reasonCode === reasonCode &&
              record.effectAdmissionState === "NotAdmitted"
            ) {
              if (nativeProcessModeDenial) {
                const exactSource = yield* run(
                  sql.unsafe<{ readonly invocation_id: string }>(
                    `SELECT invocation_id FROM tool_invocations
                      WHERE settled_at IS NOT NULL
                        AND effect_admission_state = 'NotAdmitted'
                        ${nativeReplaySourcePredicate}`,
                    nativeSourceParameters,
                  ),
                );
                if (exactSource.length !== 1) {
                  return yield* Effect.fail(
                    persistenceCorruption(
                      "ToolInvocationStore",
                      "record-no-effect-denial",
                      "committed Native denial no longer matches its exact P3/P4 source or lease",
                    ),
                  );
                }
              }
              return record;
            }
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "record-no-effect-denial",
                "terminal invocation cannot be rewritten as a different no-effect denial",
              ),
            );
          }
          if (record.effectAdmissionState !== "NotAdmitted") {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "record-no-effect-denial",
                "MayHaveStarted or LegacyUnknown invocation cannot be classified as no-effect Denied",
              ),
            );
          }
          const denialJson = JSON.stringify({
            _tag: "Denied",
            reasonCode,
            projectionVersion: 1,
          });
          let updated: ReadonlyArray<{ readonly invocation_id: string }>;
          if (recoveryColumnsEnabled) {
            if (nativeProcessModeDenial && sourceIdentity === undefined) {
              return yield* Effect.fail(
                persistenceCorruption(
                  "ToolInvocationStore",
                  "record-no-effect-denial",
                  "Native process denial source identity is missing",
                ),
              );
            }
            const stateRows = yield* run(
              sql.unsafe<{
                readonly recovery_binding_state: string;
                readonly recovery_binding_sha256: string | null;
              }>(
                `SELECT recovery_binding_state, recovery_binding_sha256
                   FROM tool_invocations WHERE invocation_id = ?`,
                [invocation.invocationId],
              ),
            );
            const state = stateRows[0];
            if (
              state?.recovery_binding_state !== "LegacyBindingUnproven" &&
              state?.recovery_binding_state !== "Bound"
            ) {
              return yield* Effect.fail(
                persistenceCorruption(
                  "ToolInvocationStore",
                  "record-no-effect-denial",
                  "only an unbound provisional or exact Bound P39 invocation may be denied",
                ),
              );
            }
            if (
              (state.recovery_binding_state === "LegacyBindingUnproven" &&
                state.recovery_binding_sha256 !== null) ||
              (state.recovery_binding_state === "Bound" &&
                state.recovery_binding_sha256 === null)
            ) {
              return yield* Effect.fail(
                persistenceCorruption(
                  "ToolInvocationStore",
                  "record-no-effect-denial",
                  "P39 binding state and digest disagree",
                ),
              );
            }
            updated = yield* run(
              sql.unsafe<{ readonly invocation_id: string }>(
                `UPDATE tool_invocations
                    SET settled_at = ?, settlement_kind = 'Denied',
                        settlement_json = ?, result_ref = NULL,
                        settlement_provenance = 'Ordinary',
                        recovery_binding_state = CASE recovery_binding_state
                          WHEN 'LegacyBindingUnproven' THEN 'DeniedUnbound'
                          ELSE recovery_binding_state END
                  WHERE invocation_id = ? AND settled_at IS NULL
                    AND effect_admission_state = 'NotAdmitted'
                    AND recovery_binding_state = ?
                    AND recovery_binding_sha256 IS ?
                    AND NOT EXISTS (
                      SELECT 1 FROM tool_invocation_effect_attempts AS a
                       WHERE a.invocation_id = tool_invocations.invocation_id
                         AND a.admission_state <> 'NotAdmitted')
                    ${nativeSourcePredicate}
                  RETURNING invocation_id`,
                [
                  settledAt,
                  denialJson,
                  invocation.invocationId,
                  state.recovery_binding_state,
                  state.recovery_binding_sha256,
                  ...nativeSourceParameters,
                ],
              ),
            );
          } else {
            updated = yield* run(
              sql.unsafe<{ readonly invocation_id: string }>(
                `UPDATE tool_invocations
                    SET settled_at = ?, settlement_kind = 'Denied',
                        settlement_json = ?, result_ref = NULL
                  WHERE invocation_id = ? AND settled_at IS NULL
                    AND effect_admission_state = 'NotAdmitted'
                    ${nativeSourcePredicate}
                  RETURNING invocation_id`,
                [
                  settledAt,
                  denialJson,
                  invocation.invocationId,
                  ...nativeSourceParameters,
                ],
              ),
            );
          }
          if (updated.length === 0) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "record-no-effect-denial",
                "no-effect Denied compare-and-set did not apply",
              ),
            );
          }
        } else {
          if (nativeProcessModeDenial) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ToolInvocationStore",
                "record-no-effect-denial",
                "Native process denial requires an existing durable P4 intent",
              ),
            );
          }
          const denialJson = JSON.stringify({
            _tag: "Denied",
            reasonCode,
            projectionVersion: 1,
          });
          if (recoveryColumnsEnabled) {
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
                 ) VALUES (?,?,?,?,?,?,?,?,?,'NotAdmitted','DeniedUnbound',
                   NULL,'Ordinary',NULL,NULL,?,?,'Denied',?,NULL)`,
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
                  settledAt,
                  denialJson,
                ],
              ),
            );
          } else {
            yield* run(
              sql.unsafe(
                `INSERT INTO tool_invocations (
                   invocation_id, execution_id, workspace_id, tool_name,
                   tool_version, side_effect_semantics, arguments_json,
                   resolved_regions_json, approval_id, effect_admission_state,
                   intent_at, settled_at, settlement_kind, settlement_json,
                   result_ref
                 ) VALUES (?,?,?,?,?,?,?,?,?,'NotAdmitted',?,?,'Denied',?,NULL)`,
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
                  settledAt,
                  denialJson,
                ],
              ),
            );
          }
        }
        const rows = yield* run(
          sql.unsafe<InvocationRow>(
            "SELECT * FROM tool_invocations WHERE invocation_id = ?",
            [invocation.invocationId],
          ),
        );
        const row = rows[0];
        if (row === undefined) {
          return yield* Effect.fail(
            persistenceCorruption(
              "ToolInvocationStore",
              "record-no-effect-denial",
              "terminal Denied record was not readable after commit scope",
            ),
          );
        }
        return toRecord(row);
      }),
    recordNoEffectInterruption: (
      invocationId,
      settledAt,
      executionFence,
      fenceNow,
    ) =>
      Effect.gen(function* () {
        yield* TransactionScope;
        yield* requireExecutionFence(
          executionFence,
          "record-no-effect-interruption",
        );
        const rows = yield* run(
          sql.unsafe<InvocationRow>(
            "SELECT * FROM tool_invocations WHERE invocation_id = ?",
            [invocationId],
          ),
        );
        const row = rows[0];
        if (row === undefined) return false;
        const gate = yield* checkFenceAndStop(
          row.execution_id as ExecutionId,
          executionFence,
          fenceNow ?? settledAt,
        );
        if (gate !== "ExecutionStopping") return false;
        const record = toRecord(row);
        if (
          record.effectAdmissionState !== "NotAdmitted" ||
          (record.settlement !== null &&
            record.settlement._tag !== "Interrupted")
        ) {
          return false;
        }
        if (record.settlement?._tag === "Interrupted") return true;
        const observationColumnsEnabled = yield* hasObservationColumns();
        const settlement = { _tag: "Interrupted" as const };
        const encoded = observationColumnsEnabled
          ? encodeToolObservationEvidence({
              observation: settlement,
              settlement,
              resultRef: null,
            })
          : undefined;
        if (encoded?._tag === "Failure") {
          return yield* Effect.fail(
            persistenceCorruption(
              "ToolInvocationStore",
              "record-no-effect-interruption",
              `could not encode P40 Interrupted observation: ${encoded.failureCode}`,
            ),
          );
        }
        const updated = observationColumnsEnabled
          ? yield* run(
              sql.unsafe(
                `UPDATE tool_invocations
                    SET settled_at = ?, settlement_kind = 'Interrupted',
                        settlement_json = ?, result_ref = NULL,
                        observation_format_version = ?, observation_json = ?,
                        observation_sha256 = ?, settlement_provenance = 'Ordinary',
                        selected_attempt_no = NULL, selected_fact_id = NULL
                  WHERE invocation_id = ? AND settled_at IS NULL
                    AND effect_admission_state = 'NotAdmitted'
                  RETURNING invocation_id`,
                [
                  settledAt,
                  JSON.stringify(settlement),
                  encoded?.evidence.formatVersion,
                  encoded?.evidence.bytes,
                  encoded?.evidence.sha256,
                  invocationId,
                ],
              ),
            )
          : yield* run(
              sql.unsafe(
                `UPDATE tool_invocations
                    SET settled_at = ?, settlement_kind = 'Interrupted',
                        settlement_json = ?, result_ref = NULL
                  WHERE invocation_id = ? AND settled_at IS NULL
                    AND effect_admission_state = 'NotAdmitted'
                  RETURNING invocation_id`,
                [settledAt, JSON.stringify(settlement), invocationId],
              ),
            );
        return updated.length > 0;
      }),
  };
};

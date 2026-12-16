import type {
  CanonicalPacketId,
  CanonicalRegRef,
  CpuIntentStatus,
  CpuPacketStatus,
  CpuRunStatus,
  CpuWaitTargetKind,
  EffectClass,
  ExecutionId,
  InstructionOpcode,
  SessionId,
  ToolInvocationId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type CpuInstructionIntentRecord,
  CpuIntentStore,
  type CpuPacketRecord,
  CpuPacketStore,
  type CpuRunRecord,
  CpuRunStore,
  type SemanticCpuStoreError,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";

const storeError =
  (operation: string) =>
  (cause: SqlError): SemanticCpuStoreError => ({
    _tag: "SemanticCpuStoreError",
    operation,
    cause,
  });

interface CpuRunRow {
  readonly execution_id: string;
  readonly workspace_id: string;
  readonly session_id: string;
  readonly work_id: string | null;
  readonly work_revision: number | null;
  readonly frontier_epoch: number;
  readonly context_epoch_number: number;
  readonly turn_seq: number;
  readonly next_packet_seq: number;
  readonly warm_executor_session_id: string | null;
  readonly warm_executor_epoch: number;
  readonly status: string;
  readonly consecutive_format_errors: number;
  readonly budget_spec_json: string | null;
  readonly budget_usage_json: string;
  readonly suspended_packet_id: string | null;
  readonly suspended_instr_index: number | null;
  readonly wait_target_kind: string | null;
  readonly wait_correlation_id: string | null;
  readonly wait_watch_workspaces_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const toCpuRun = (row: CpuRunRow): CpuRunRecord => ({
  executionId: row.execution_id as ExecutionId,
  workspaceId: row.workspace_id as WorkspaceId,
  sessionId: row.session_id as SessionId,
  workId: row.work_id as WorkId | null,
  workRevision: row.work_revision,
  frontierEpoch: row.frontier_epoch,
  contextEpochNumber: row.context_epoch_number,
  turnSeq: row.turn_seq,
  nextPacketSeq: row.next_packet_seq,
  warmExecutorSessionId: row.warm_executor_session_id as SessionId | null,
  warmExecutorEpoch: row.warm_executor_epoch,
  status: row.status as CpuRunStatus,
  consecutiveFormatErrors: row.consecutive_format_errors,
  budgetSpecJson: row.budget_spec_json,
  budgetUsageJson: row.budget_usage_json,
  suspendedPacketId: row.suspended_packet_id as CanonicalPacketId | null,
  suspendedInstrIndex: row.suspended_instr_index,
  waitTargetKind: row.wait_target_kind as CpuWaitTargetKind | null,
  waitCorrelationId: row.wait_correlation_id,
  waitWatchWorkspacesJson: row.wait_watch_workspaces_json,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const CpuRunStoreLive: Layer.Layer<CpuRunStore, never, SqlClient> =
  Layer.effect(
    CpuRunStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return CpuRunStore.of({
        upsert: (r) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            yield* sql
              .unsafe(
                `INSERT INTO cpu_runs (
                  execution_id, workspace_id, session_id, work_id, work_revision,
                  frontier_epoch, context_epoch_number, turn_seq, next_packet_seq,
                  warm_executor_session_id, warm_executor_epoch, status,
                  consecutive_format_errors, budget_spec_json, budget_usage_json,
                  suspended_packet_id, suspended_instr_index, wait_target_kind,
                  wait_correlation_id, wait_watch_workspaces_json, created_at, updated_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(execution_id) DO UPDATE SET
                  frontier_epoch=excluded.frontier_epoch,
                  context_epoch_number=excluded.context_epoch_number,
                  next_packet_seq=excluded.next_packet_seq,
                  warm_executor_session_id=excluded.warm_executor_session_id,
                  warm_executor_epoch=excluded.warm_executor_epoch,
                  status=excluded.status,
                  consecutive_format_errors=excluded.consecutive_format_errors,
                  budget_spec_json=excluded.budget_spec_json,
                  budget_usage_json=excluded.budget_usage_json,
                  suspended_packet_id=excluded.suspended_packet_id,
                  suspended_instr_index=excluded.suspended_instr_index,
                  wait_target_kind=excluded.wait_target_kind,
                  wait_correlation_id=excluded.wait_correlation_id,
                  wait_watch_workspaces_json=excluded.wait_watch_workspaces_json,
                  updated_at=excluded.updated_at`,
                [
                  r.executionId,
                  r.workspaceId,
                  r.sessionId,
                  r.workId,
                  r.workRevision,
                  r.frontierEpoch,
                  r.contextEpochNumber,
                  r.turnSeq,
                  r.nextPacketSeq,
                  r.warmExecutorSessionId,
                  r.warmExecutorEpoch,
                  r.status,
                  r.consecutiveFormatErrors,
                  r.budgetSpecJson,
                  r.budgetUsageJson,
                  r.suspendedPacketId,
                  r.suspendedInstrIndex,
                  r.waitTargetKind,
                  r.waitCorrelationId,
                  r.waitWatchWorkspacesJson,
                  r.createdAt,
                  r.updatedAt,
                ],
              )
              .pipe(Effect.mapError(storeError("cpu_runs.upsert")));
          }),
        findByExecutionId: (executionId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<CpuRunRow>(
                "SELECT * FROM cpu_runs WHERE execution_id = ?",
                [executionId],
              )
              .pipe(Effect.mapError(storeError("cpu_runs.findByExecutionId")));
            return rows[0] === undefined
              ? Option.none()
              : Option.some(toCpuRun(rows[0]));
          }),
        findActiveByWorkspace: (workspaceId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<CpuRunRow>(
                "SELECT * FROM cpu_runs WHERE workspace_id = ? AND status NOT IN ('COMPLETED','FAILED') ORDER BY created_at ASC",
                [workspaceId],
              )
              .pipe(
                Effect.mapError(storeError("cpu_runs.findActiveByWorkspace")),
              );
            return rows.map(toCpuRun);
          }),
        listByStatuses: (statuses) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            if (statuses.length === 0) return [];
            const placeholders = statuses.map(() => "?").join(",");
            const rows = yield* sql
              .unsafe<CpuRunRow>(
                `SELECT * FROM cpu_runs WHERE status IN (${placeholders}) ORDER BY created_at ASC`,
                [...statuses],
              )
              .pipe(Effect.mapError(storeError("cpu_runs.listByStatuses")));
            return rows.map(toCpuRun);
          }),
        nextTurnSeqForSession: (sessionId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<{ readonly max_turn: number | null }>(
                "SELECT MAX(turn_seq) AS max_turn FROM cpu_runs WHERE session_id = ?",
                [sessionId],
              )
              .pipe(
                Effect.mapError(storeError("cpu_runs.nextTurnSeqForSession")),
              );
            return (rows[0]?.max_turn ?? 0) + 1;
          }),
        getWorkspaceFrontierEpoch: (workspaceId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<{ readonly current_frontier_epoch: number }>(
                "SELECT current_frontier_epoch FROM workspaces WHERE workspace_id = ?",
                [workspaceId],
              )
              .pipe(
                Effect.mapError(
                  storeError("workspaces.getWorkspaceFrontierEpoch"),
                ),
              );
            return rows[0]?.current_frontier_epoch ?? 0;
          }),
        advanceWorkspaceFrontierEpoch: (workspaceId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<{ readonly current_frontier_epoch: number }>(
                "UPDATE workspaces SET current_frontier_epoch = current_frontier_epoch + 1 WHERE workspace_id = ? RETURNING current_frontier_epoch",
                [workspaceId],
              )
              .pipe(
                Effect.mapError(
                  storeError("workspaces.advanceWorkspaceFrontierEpoch"),
                ),
              );
            return rows[0]?.current_frontier_epoch ?? 0;
          }),
      });
    }),
  );

interface CpuPacketRow {
  readonly execution_id: string;
  readonly packet_id: string;
  readonly packet_seq: number;
  readonly provider_turn_id: string;
  readonly tool_call_refs_json: string;
  readonly packet_json: string;
  readonly decode_plan_json: string;
  readonly status: string;
  readonly report_json: string | null;
  readonly created_at: string;
  readonly committed_at: string | null;
}

const toCpuPacket = (row: CpuPacketRow): CpuPacketRecord => ({
  executionId: row.execution_id as ExecutionId,
  packetId: row.packet_id as CanonicalPacketId,
  packetSeq: row.packet_seq,
  providerTurnId: row.provider_turn_id,
  toolCallRefsJson: row.tool_call_refs_json,
  packetJson: row.packet_json,
  decodePlanJson: row.decode_plan_json,
  status: row.status as CpuPacketStatus,
  reportJson: row.report_json,
  createdAt: row.created_at,
  committedAt: row.committed_at,
});

export const CpuPacketStoreLive: Layer.Layer<CpuPacketStore, never, SqlClient> =
  Layer.effect(
    CpuPacketStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return CpuPacketStore.of({
        insert: (r) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            yield* sql
              .unsafe(
                `INSERT INTO cpu_packets (
                  execution_id, packet_id, packet_seq, provider_turn_id,
                  tool_call_refs_json, packet_json, decode_plan_json,
                  status, report_json, created_at, committed_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
                [
                  r.executionId,
                  r.packetId,
                  r.packetSeq,
                  r.providerTurnId,
                  r.toolCallRefsJson,
                  r.packetJson,
                  r.decodePlanJson,
                  r.status,
                  r.reportJson,
                  r.createdAt,
                  r.committedAt,
                ],
              )
              .pipe(Effect.mapError(storeError("cpu_packets.insert")));
          }),
        updateStatus: (input) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            yield* sql
              .unsafe(
                `UPDATE cpu_packets
                   SET status = ?,
                       report_json = COALESCE(?, report_json),
                       committed_at = COALESCE(?, committed_at)
                 WHERE execution_id = ? AND packet_id = ?`,
                [
                  input.status,
                  input.reportJson ?? null,
                  input.committedAt ?? null,
                  input.executionId,
                  input.packetId,
                ],
              )
              .pipe(Effect.mapError(storeError("cpu_packets.updateStatus")));
          }),
        find: (executionId, packetId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<CpuPacketRow>(
                "SELECT * FROM cpu_packets WHERE execution_id = ? AND packet_id = ?",
                [executionId, packetId],
              )
              .pipe(Effect.mapError(storeError("cpu_packets.find")));
            return rows[0] === undefined
              ? Option.none()
              : Option.some(toCpuPacket(rows[0]));
          }),
        listOpenByExecution: (executionId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<CpuPacketRow>(
                "SELECT * FROM cpu_packets WHERE execution_id = ? AND status != 'REPORT_COMMITTED' ORDER BY packet_seq ASC",
                [executionId],
              )
              .pipe(
                Effect.mapError(storeError("cpu_packets.listOpenByExecution")),
              );
            return rows.map(toCpuPacket);
          }),
      });
    }),
  );

interface CpuIntentRow {
  readonly seq: number;
  readonly execution_id: string;
  readonly packet_id: string;
  readonly instruction_index: number;
  readonly attempt: number;
  readonly opcode: string;
  readonly target_name: string;
  readonly effect_class: string;
  readonly non_idempotent: number;
  readonly args_canonical_sha256: string;
  readonly args_summary_json: string;
  readonly status: string;
  readonly tool_invocation_id: string | null;
  readonly approval_id: string | null;
  readonly command_id: string | null;
  readonly result_reg_ref: string | null;
  readonly failure_json: string | null;
  readonly resolved_by_principal: string | null;
  readonly resolved_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const toCpuIntent = (row: CpuIntentRow): CpuInstructionIntentRecord => ({
  seq: row.seq,
  executionId: row.execution_id as ExecutionId,
  packetId: row.packet_id as CanonicalPacketId,
  instructionIndex: row.instruction_index,
  attempt: row.attempt,
  opcode: row.opcode as InstructionOpcode,
  targetName: row.target_name,
  effectClass: row.effect_class as EffectClass,
  nonIdempotent: row.non_idempotent === 1,
  argsCanonicalSha256: row.args_canonical_sha256,
  argsSummaryJson: row.args_summary_json,
  status: row.status as CpuIntentStatus,
  toolInvocationId: row.tool_invocation_id as ToolInvocationId | null,
  approvalId: row.approval_id,
  commandId: row.command_id,
  resultRegRef: row.result_reg_ref as CanonicalRegRef | null,
  failureJson: row.failure_json,
  resolvedByPrincipal: row.resolved_by_principal,
  resolvedAt: row.resolved_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const CpuIntentStoreLive: Layer.Layer<CpuIntentStore, never, SqlClient> =
  Layer.effect(
    CpuIntentStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return CpuIntentStore.of({
        insert: (r) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<CpuIntentRow>(
                `INSERT INTO cpu_instruction_intents (
                  execution_id, packet_id, instruction_index, attempt, opcode,
                  target_name, effect_class, non_idempotent, args_canonical_sha256,
                  args_summary_json, status, tool_invocation_id, approval_id,
                  command_id, result_reg_ref, failure_json, resolved_by_principal,
                  resolved_at, created_at, updated_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`,
                [
                  r.executionId,
                  r.packetId,
                  r.instructionIndex,
                  r.attempt,
                  r.opcode,
                  r.targetName,
                  r.effectClass,
                  r.nonIdempotent ? 1 : 0,
                  r.argsCanonicalSha256,
                  r.argsSummaryJson,
                  r.status,
                  r.toolInvocationId,
                  r.approvalId,
                  r.commandId,
                  r.resultRegRef,
                  r.failureJson,
                  r.resolvedByPrincipal,
                  r.resolvedAt,
                  r.createdAt,
                  r.updatedAt,
                ],
              )
              .pipe(Effect.mapError(storeError("cpu_intents.insert")));
            return toCpuIntent(rows[0] as CpuIntentRow);
          }),
        updateStatus: (input) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            yield* sql
              .unsafe(
                `UPDATE cpu_instruction_intents
                   SET status = ?,
                       tool_invocation_id = COALESCE(?, tool_invocation_id),
                       approval_id = COALESCE(?, approval_id),
                       command_id = COALESCE(?, command_id),
                       result_reg_ref = COALESCE(?, result_reg_ref),
                       failure_json = COALESCE(?, failure_json),
                       resolved_by_principal = COALESCE(?, resolved_by_principal),
                       resolved_at = COALESCE(?, resolved_at),
                       updated_at = ?
                 WHERE execution_id = ? AND packet_id = ? AND instruction_index = ? AND attempt = ?`,
                [
                  input.status,
                  input.toolInvocationId ?? null,
                  input.approvalId ?? null,
                  input.commandId ?? null,
                  input.resultRegRef ?? null,
                  input.failureJson ?? null,
                  input.resolvedByPrincipal ?? null,
                  input.resolvedAt ?? null,
                  input.updatedAt,
                  input.executionId,
                  input.packetId,
                  input.instructionIndex,
                  input.attempt,
                ],
              )
              .pipe(Effect.mapError(storeError("cpu_intents.updateStatus")));
          }),
        listByPacket: (executionId, packetId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<CpuIntentRow>(
                "SELECT * FROM cpu_instruction_intents WHERE execution_id = ? AND packet_id = ? ORDER BY instruction_index ASC, attempt ASC",
                [executionId, packetId],
              )
              .pipe(Effect.mapError(storeError("cpu_intents.listByPacket")));
            return rows.map(toCpuIntent);
          }),
        listUnfinished: (executionId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* (
              executionId !== undefined
                ? sql.unsafe<CpuIntentRow>(
                    "SELECT * FROM cpu_instruction_intents WHERE execution_id = ? AND status IN ('INTENT_PENDING','AWAITING_APPROVAL','INTENT_DISPATCHED','OUTCOME_UNKNOWN') ORDER BY seq ASC",
                    [executionId],
                  )
                : sql.unsafe<CpuIntentRow>(
                    "SELECT * FROM cpu_instruction_intents WHERE status IN ('INTENT_PENDING','AWAITING_APPROVAL','INTENT_DISPATCHED','OUTCOME_UNKNOWN') ORDER BY seq ASC",
                    [],
                  )
            ).pipe(Effect.mapError(storeError("cpu_intents.listUnfinished")));
            return rows.map(toCpuIntent);
          }),
      });
    }),
  );

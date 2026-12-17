import {
  type CpuWarmSessionRecord,
  CpuWarmSessionStore,
  type SemanticCpuStoreError,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";

const storeError =
  (operation: string) =>
  (cause: unknown): SemanticCpuStoreError => ({
    _tag: "SemanticCpuStoreError",
    operation,
    cause,
  });

const mapWarmSessionRow = (
  row: Record<string, unknown>,
): CpuWarmSessionRecord => ({
  workspaceId: String(row.workspace_id) as CpuWarmSessionRecord["workspaceId"],
  frontierEpoch: Number(row.frontier_epoch),
  warmEpoch: Number(row.warm_epoch),
  stepCount: Number(row.step_count),
  estimatedTokens: Number(row.estimated_tokens),
  messagesJson: String(row.messages_json),
  dcacheJson: String(row.dcache_json),
  pausedApprovalJson:
    row.paused_approval_json === null ? null : String(row.paused_approval_json),
  nextInnerToolSeq: Number(row.next_inner_tool_seq),
  updatedAt: String(row.updated_at),
});

export const CpuWarmSessionStoreLive = Layer.effect(
  CpuWarmSessionStore,
  Effect.map(SqlClient, (sql) =>
    CpuWarmSessionStore.of({
      findByWorkspaceFrontier: (workspaceId, frontierEpoch) =>
        TransactionScope.pipe(
          Effect.flatMap(() =>
            sql
              .unsafe<Record<string, unknown>>(
                "SELECT * FROM cpu_warm_sessions WHERE workspace_id = ? AND frontier_epoch = ?",
                [workspaceId, frontierEpoch],
              )
              .pipe(
                Effect.map((rows) =>
                  rows[0] === undefined
                    ? Option.none<CpuWarmSessionRecord>()
                    : Option.some(mapWarmSessionRow(rows[0])),
                ),
                Effect.mapError(
                  storeError("cpu_warm_sessions.findByWorkspaceFrontier"),
                ),
              ),
          ),
        ),
      upsert: (record) =>
        TransactionScope.pipe(
          Effect.flatMap(() =>
            sql
              .unsafe(
                `INSERT INTO cpu_warm_sessions (
                  workspace_id, frontier_epoch, warm_epoch, step_count,
                  estimated_tokens, messages_json, dcache_json,
                  paused_approval_json, next_inner_tool_seq, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(workspace_id, frontier_epoch) DO UPDATE SET
                  warm_epoch = excluded.warm_epoch,
                  step_count = excluded.step_count,
                  estimated_tokens = excluded.estimated_tokens,
                  messages_json = excluded.messages_json,
                  dcache_json = excluded.dcache_json,
                  paused_approval_json = excluded.paused_approval_json,
                  next_inner_tool_seq = MAX(cpu_warm_sessions.next_inner_tool_seq, excluded.next_inner_tool_seq),
                  updated_at = excluded.updated_at`,
                [
                  record.workspaceId,
                  record.frontierEpoch,
                  record.warmEpoch,
                  record.stepCount,
                  record.estimatedTokens,
                  record.messagesJson,
                  record.dcacheJson,
                  record.pausedApprovalJson,
                  record.nextInnerToolSeq,
                  record.updatedAt,
                ],
              )
              .pipe(
                Effect.asVoid,
                Effect.mapError(storeError("cpu_warm_sessions.upsert")),
              ),
          ),
        ),
      deleteByWorkspace: (workspaceId) =>
        TransactionScope.pipe(
          Effect.flatMap(() =>
            sql
              .unsafe<{ readonly workspace_id: string }>(
                "DELETE FROM cpu_warm_sessions WHERE workspace_id = ? RETURNING workspace_id",
                [workspaceId],
              )
              .pipe(
                Effect.map((rows) => rows.length),
                Effect.mapError(
                  storeError("cpu_warm_sessions.deleteByWorkspace"),
                ),
              ),
          ),
        ),
      reserveInnerToolSeq: (workspaceId, frontierEpoch, updatedAt) =>
        TransactionScope.pipe(
          Effect.flatMap(() =>
            sql
              .unsafe<{ readonly next_inner_tool_seq: number }>(
                `INSERT INTO cpu_warm_sessions (
                  workspace_id, frontier_epoch, warm_epoch, step_count,
                  estimated_tokens, messages_json, dcache_json,
                  paused_approval_json, next_inner_tool_seq, updated_at
                ) VALUES (?, ?, 0, 0, 0, '[]', '{"entries":{},"pendingInvalidations":[]}', NULL, 1, ?)
                ON CONFLICT(workspace_id, frontier_epoch) DO UPDATE SET
                  next_inner_tool_seq = cpu_warm_sessions.next_inner_tool_seq + 1,
                  updated_at = excluded.updated_at
                RETURNING next_inner_tool_seq`,
                [workspaceId, frontierEpoch, updatedAt],
              )
              .pipe(
                Effect.map((rows) =>
                  Math.max(0, Number(rows[0]?.next_inner_tool_seq ?? 1) - 1),
                ),
                Effect.mapError(
                  storeError("cpu_warm_sessions.reserveInnerToolSeq"),
                ),
              ),
          ),
        ),
    }),
  ),
);

import type {
  CanonicalPacketId,
  CanonicalRegRef,
  ExecutionId,
  SessionId,
  StatusFlag,
  TrustLevel,
  TrustSourceKind,
  WorkspaceId,
} from "@arbor/domain";
import {
  CpuBlobPinStore,
  type CpuIrqRecord,
  CpuIrqStore,
  type CpuRegisterRecord,
  CpuRegisterStore,
  type CpuWorkingNoteRecord,
  CpuWorkingNotesStore,
  type SemanticCpuStoreError,
  TransactionScope,
  type WorkspaceDreamRunRecord,
  WorkspaceDreamRunStore,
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

interface CpuRegisterRow {
  readonly session_id: string;
  readonly reg_ref: string;
  readonly frontier_epoch: number;
  readonly execution_id: string;
  readonly packet_id: string | null;
  readonly source_op: string;
  readonly flag: string;
  readonly kind: string;
  readonly size_bytes: number;
  readonly trust_level: string;
  readonly source_kind: string;
  readonly external_tainted: number;
  readonly origin_tag: string | null;
  readonly value_mode: string;
  readonly inline_json: string | null;
  readonly blob_id: string | null;
  readonly preview_text: string | null;
  readonly archived_at: string | null;
  readonly created_at: string;
}

const toCpuRegister = (row: CpuRegisterRow): CpuRegisterRecord => ({
  sessionId: row.session_id as SessionId,
  regRef: row.reg_ref as CanonicalRegRef,
  frontierEpoch: row.frontier_epoch,
  executionId: row.execution_id as ExecutionId,
  packetId: row.packet_id as CanonicalPacketId | null,
  sourceOp: row.source_op,
  flag: row.flag as StatusFlag,
  kind: row.kind,
  sizeBytes: row.size_bytes,
  trust: {
    trustLevel: row.trust_level as TrustLevel,
    sourceKind: row.source_kind as TrustSourceKind,
    externalTainted: row.external_tainted === 1,
    ...(row.origin_tag !== null ? { originTag: row.origin_tag } : {}),
  },
  valueMode: row.value_mode as "INLINE" | "BLOB_REF",
  inlineJson: row.inline_json,
  blobId: row.blob_id,
  previewText: row.preview_text,
  archivedAt: row.archived_at,
  createdAt: row.created_at,
});

export const CpuRegisterStoreLive: Layer.Layer<
  CpuRegisterStore,
  never,
  SqlClient
> = Layer.effect(
  CpuRegisterStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return CpuRegisterStore.of({
      insert: (r) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          yield* sql
            .unsafe(
              `INSERT INTO cpu_registers (
                session_id, reg_ref, frontier_epoch, execution_id, packet_id,
                source_op, flag, kind, size_bytes, trust_level, source_kind,
                external_tainted, origin_tag, value_mode, inline_json,
                blob_id, preview_text, archived_at, created_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              [
                r.sessionId,
                r.regRef,
                r.frontierEpoch,
                r.executionId,
                r.packetId,
                r.sourceOp,
                r.flag,
                r.kind,
                r.sizeBytes,
                r.trust.trustLevel,
                r.trust.sourceKind,
                r.trust.externalTainted ? 1 : 0,
                r.trust.originTag ?? null,
                r.valueMode,
                r.inlineJson,
                r.blobId,
                r.previewText,
                r.archivedAt,
                r.createdAt,
              ],
            )
            .pipe(Effect.mapError(storeError("cpu_registers.insert")));
        }),
      find: (sessionId, regRef) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<CpuRegisterRow>(
              "SELECT * FROM cpu_registers WHERE session_id = ? AND reg_ref = ?",
              [sessionId, regRef],
            )
            .pipe(Effect.mapError(storeError("cpu_registers.find")));
          return rows[0] === undefined
            ? Option.none()
            : Option.some(toCpuRegister(rows[0]));
        }),
      listActive: (sessionId, frontierEpoch) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<CpuRegisterRow>(
              "SELECT * FROM cpu_registers WHERE session_id = ? AND frontier_epoch = ? AND archived_at IS NULL ORDER BY created_at ASC",
              [sessionId, frontierEpoch],
            )
            .pipe(Effect.mapError(storeError("cpu_registers.listActive")));
          return rows.map(toCpuRegister);
        }),
      archiveUpToFrontier: (sessionId, maxFrontierEpoch, archivedAt) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{ readonly reg_ref: string }>(
              "UPDATE cpu_registers SET archived_at = ? WHERE session_id = ? AND frontier_epoch <= ? AND archived_at IS NULL RETURNING reg_ref",
              [archivedAt, sessionId, maxFrontierEpoch],
            )
            .pipe(
              Effect.mapError(storeError("cpu_registers.archiveUpToFrontier")),
            );
          return rows.length;
        }),
    });
  }),
);

interface CpuWorkingNoteRow {
  readonly session_id: string;
  readonly workspace_id: string;
  readonly frontier_epoch: number;
  readonly note_key: string;
  readonly version: number;
  readonly status: string;
  readonly value_mode: string;
  readonly inline_json: string | null;
  readonly blob_id: string | null;
  readonly preview_text: string | null;
  readonly char_count: number;
  readonly trust_level: string;
  readonly source_kind: string;
  readonly external_tainted: number;
  readonly source_reg_ref: string | null;
  readonly invalidate_reason: string | null;
  readonly materialized_at_context_epoch: number;
  readonly updated_at: string;
}

const toWorkingNote = (row: CpuWorkingNoteRow): CpuWorkingNoteRecord => ({
  sessionId: row.session_id as SessionId,
  workspaceId: row.workspace_id as WorkspaceId,
  frontierEpoch: row.frontier_epoch,
  noteKey: row.note_key,
  version: row.version,
  status: row.status as "ACTIVE" | "INVALIDATED" | "ARCHIVED",
  valueMode: row.value_mode as "INLINE" | "BLOB_REF",
  inlineJson: row.inline_json,
  blobId: row.blob_id,
  previewText: row.preview_text,
  charCount: row.char_count,
  trust: {
    trustLevel: row.trust_level as TrustLevel,
    sourceKind: row.source_kind as TrustSourceKind,
    externalTainted: row.external_tainted === 1,
  },
  sourceRegRef: row.source_reg_ref as CanonicalRegRef | null,
  invalidateReason: row.invalidate_reason,
  materializedAtContextEpoch: row.materialized_at_context_epoch,
  updatedAt: row.updated_at,
});

export const CpuWorkingNotesStoreLive: Layer.Layer<
  CpuWorkingNotesStore,
  never,
  SqlClient
> = Layer.effect(
  CpuWorkingNotesStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return CpuWorkingNotesStore.of({
      upsert: (r) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          yield* sql
            .unsafe(
              `INSERT INTO cpu_working_notes (
                session_id, workspace_id, frontier_epoch, note_key, version,
                status, value_mode, inline_json, blob_id, preview_text,
                char_count, trust_level, source_kind, external_tainted,
                source_reg_ref, invalidate_reason, materialized_at_context_epoch, updated_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(session_id, frontier_epoch, note_key) DO UPDATE SET
                version=excluded.version,
                status=excluded.status,
                value_mode=excluded.value_mode,
                inline_json=excluded.inline_json,
                blob_id=excluded.blob_id,
                preview_text=excluded.preview_text,
                char_count=excluded.char_count,
                source_kind=excluded.source_kind,
                external_tainted=excluded.external_tainted,
                source_reg_ref=excluded.source_reg_ref,
                invalidate_reason=excluded.invalidate_reason,
                materialized_at_context_epoch=excluded.materialized_at_context_epoch,
                updated_at=excluded.updated_at`,
              [
                r.sessionId,
                r.workspaceId,
                r.frontierEpoch,
                r.noteKey,
                r.version,
                r.status,
                r.valueMode,
                r.inlineJson,
                r.blobId,
                r.previewText,
                r.charCount,
                "UNTRUSTED_DATA",
                r.trust.sourceKind,
                r.trust.externalTainted ? 1 : 0,
                r.sourceRegRef,
                r.invalidateReason,
                r.materializedAtContextEpoch,
                r.updatedAt,
              ],
            )
            .pipe(Effect.mapError(storeError("cpu_working_notes.upsert")));
        }),
      find: (sessionId, frontierEpoch, noteKey) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<CpuWorkingNoteRow>(
              "SELECT * FROM cpu_working_notes WHERE session_id = ? AND frontier_epoch = ? AND note_key = ?",
              [sessionId, frontierEpoch, noteKey],
            )
            .pipe(Effect.mapError(storeError("cpu_working_notes.find")));
          return rows[0] === undefined
            ? Option.none()
            : Option.some(toWorkingNote(rows[0]));
        }),
      listByFrontier: (sessionId, frontierEpoch) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<CpuWorkingNoteRow>(
              "SELECT * FROM cpu_working_notes WHERE session_id = ? AND frontier_epoch = ? ORDER BY note_key ASC",
              [sessionId, frontierEpoch],
            )
            .pipe(
              Effect.mapError(storeError("cpu_working_notes.listByFrontier")),
            );
          return rows.map(toWorkingNote);
        }),
      listRecentBySession: (sessionId, limit = 64) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<CpuWorkingNoteRow>(
              "SELECT * FROM cpu_working_notes WHERE session_id = ? ORDER BY updated_at DESC, frontier_epoch DESC, note_key ASC LIMIT ?",
              [sessionId, limit],
            )
            .pipe(
              Effect.mapError(
                storeError("cpu_working_notes.listRecentBySession"),
              ),
            );
          return rows.map(toWorkingNote);
        }),
      archiveUpToFrontier: (sessionId, maxFrontierEpoch, updatedAt) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{ readonly note_key: string }>(
              "UPDATE cpu_working_notes SET status = 'ARCHIVED', updated_at = ? WHERE session_id = ? AND frontier_epoch <= ? AND status != 'ARCHIVED' RETURNING note_key",
              [updatedAt, sessionId, maxFrontierEpoch],
            )
            .pipe(
              Effect.mapError(
                storeError("cpu_working_notes.archiveUpToFrontier"),
              ),
            );
          return rows.length;
        }),
    });
  }),
);

export const CpuBlobPinStoreLive: Layer.Layer<
  CpuBlobPinStore,
  never,
  SqlClient
> = Layer.effect(
  CpuBlobPinStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return CpuBlobPinStore.of({
      pin: (r) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          yield* sql
            .unsafe(
              `INSERT INTO cpu_blob_pins (
                blob_id, owner_kind, owner_id, workspace_id, frontier_epoch,
                trust_level, external_tainted, created_at
              ) VALUES (?,?,?,?,?,?,?,?)
              ON CONFLICT(blob_id, owner_kind, owner_id) DO NOTHING`,
              [
                r.blobId,
                r.ownerKind,
                r.ownerId,
                r.workspaceId,
                r.frontierEpoch,
                r.trust.trustLevel,
                r.trust.externalTainted ? 1 : 0,
                r.createdAt,
              ],
            )
            .pipe(Effect.mapError(storeError("cpu_blob_pins.pin")));
        }),
      unpinOwner: (ownerKind, ownerId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{ readonly blob_id: string }>(
              "DELETE FROM cpu_blob_pins WHERE owner_kind = ? AND owner_id = ? RETURNING blob_id",
              [ownerKind, ownerId],
            )
            .pipe(Effect.mapError(storeError("cpu_blob_pins.unpinOwner")));
          return rows.length;
        }),
      releaseByFrontier: (workspaceId, maxFrontierEpoch) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{ readonly blob_id: string }>(
              "DELETE FROM cpu_blob_pins WHERE workspace_id = ? AND frontier_epoch <= ? RETURNING blob_id",
              [workspaceId, maxFrontierEpoch],
            )
            .pipe(
              Effect.mapError(storeError("cpu_blob_pins.releaseByFrontier")),
            );
          return rows.length;
        }),
      releaseByWorkspace: (workspaceId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{ readonly blob_id: string }>(
              "DELETE FROM cpu_blob_pins WHERE workspace_id = ? RETURNING blob_id",
              [workspaceId],
            )
            .pipe(
              Effect.mapError(storeError("cpu_blob_pins.releaseByWorkspace")),
            );
          return rows.length;
        }),
      countPins: (blobId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{ readonly cnt: number }>(
              "SELECT COUNT(*) AS cnt FROM cpu_blob_pins WHERE blob_id = ?",
              [blobId],
            )
            .pipe(Effect.mapError(storeError("cpu_blob_pins.countPins")));
          return rows[0]?.cnt ?? 0;
        }),
      listPinnedBlobIds: () =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{ readonly blob_id: string }>(
              "SELECT DISTINCT blob_id FROM cpu_blob_pins ORDER BY blob_id ASC",
              [],
            )
            .pipe(
              Effect.mapError(storeError("cpu_blob_pins.listPinnedBlobIds")),
            );
          return rows.map((row) => row.blob_id);
        }),
    });
  }),
);

interface CpuIrqRow {
  readonly irq_id: string;
  readonly workspace_id: string;
  readonly execution_id: string | null;
  readonly origin_frontier_epoch: number;
  readonly priority: number;
  readonly source_kind: string;
  readonly trust_level: string;
  readonly external_tainted: number;
  readonly dedup_key: string;
  readonly payload_mode: string;
  readonly inline_json: string | null;
  readonly blob_id: string | null;
  readonly preview_text: string | null;
  readonly payload_reg_ref: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly consumed_at: string | null;
}

const toCpuIrq = (row: CpuIrqRow): CpuIrqRecord => ({
  irqId: row.irq_id,
  workspaceId: row.workspace_id as WorkspaceId,
  executionId: row.execution_id as ExecutionId | null,
  originFrontierEpoch: row.origin_frontier_epoch,
  priority: row.priority as 0 | 1 | 2,
  sourceKind: row.source_kind,
  trust: {
    trustLevel: row.trust_level as TrustLevel,
    externalTainted: row.external_tainted === 1,
  },
  dedupKey: row.dedup_key,
  payloadMode: row.payload_mode as "INLINE" | "BLOB_REF",
  inlineJson: row.inline_json,
  blobId: row.blob_id,
  previewText: row.preview_text,
  payloadRegRef: row.payload_reg_ref as CanonicalRegRef | null,
  status: row.status as "PENDING" | "CONSUMED" | "CANCELLED",
  createdAt: row.created_at,
  consumedAt: row.consumed_at,
});

export const CpuIrqStoreLive: Layer.Layer<CpuIrqStore, never, SqlClient> =
  Layer.effect(
    CpuIrqStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return CpuIrqStore.of({
        enqueueIdempotent: (r) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const inserted = yield* sql
              .unsafe<CpuIrqRow>(
                `INSERT INTO cpu_irq_queue (
                  irq_id, workspace_id, execution_id, origin_frontier_epoch,
                  priority, source_kind, trust_level, external_tainted,
                  dedup_key, payload_mode, inline_json, blob_id, preview_text,
                  payload_reg_ref, status, created_at, consumed_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(workspace_id, dedup_key) DO NOTHING RETURNING *`,
                [
                  r.irqId,
                  r.workspaceId,
                  r.executionId,
                  r.originFrontierEpoch,
                  r.priority,
                  r.sourceKind,
                  r.trust.trustLevel,
                  r.trust.externalTainted ? 1 : 0,
                  r.dedupKey,
                  r.payloadMode,
                  r.inlineJson,
                  r.blobId,
                  r.previewText,
                  r.payloadRegRef,
                  r.status,
                  r.createdAt,
                  r.consumedAt,
                ],
              )
              .pipe(Effect.mapError(storeError("cpu_irq_queue.enqueue")));
            if (inserted[0] !== undefined) {
              return { inserted: true, record: toCpuIrq(inserted[0]) };
            }
            const existing = yield* sql
              .unsafe<CpuIrqRow>(
                "SELECT * FROM cpu_irq_queue WHERE workspace_id = ? AND dedup_key = ?",
                [r.workspaceId, r.dedupKey],
              )
              .pipe(Effect.mapError(storeError("cpu_irq_queue.findByDedup")));
            return {
              inserted: false,
              record: existing[0] !== undefined ? toCpuIrq(existing[0]) : r,
            };
          }),
        listPending: (workspaceId, frontierEpoch) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* (
              frontierEpoch !== undefined
                ? sql.unsafe<CpuIrqRow>(
                    "SELECT * FROM cpu_irq_queue WHERE workspace_id = ? AND status = 'PENDING' AND origin_frontier_epoch = ? ORDER BY priority ASC, created_at ASC",
                    [workspaceId, frontierEpoch],
                  )
                : sql.unsafe<CpuIrqRow>(
                    "SELECT * FROM cpu_irq_queue WHERE workspace_id = ? AND status = 'PENDING' ORDER BY priority ASC, created_at ASC",
                    [workspaceId],
                  )
            ).pipe(Effect.mapError(storeError("cpu_irq_queue.listPending")));
            return rows.map(toCpuIrq);
          }),
        markConsumed: (input) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            yield* sql
              .unsafe(
                "UPDATE cpu_irq_queue SET status = 'CONSUMED', payload_reg_ref = COALESCE(?, payload_reg_ref), consumed_at = ? WHERE irq_id = ?",
                [input.payloadRegRef ?? null, input.consumedAt, input.irqId],
              )
              .pipe(Effect.mapError(storeError("cpu_irq_queue.markConsumed")));
          }),
        cancelUpToFrontier: (workspaceId, maxFrontierEpoch) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* sql
              .unsafe<{ readonly irq_id: string }>(
                "UPDATE cpu_irq_queue SET status = 'CANCELLED' WHERE workspace_id = ? AND origin_frontier_epoch <= ? AND status = 'PENDING' RETURNING irq_id",
                [workspaceId, maxFrontierEpoch],
              )
              .pipe(
                Effect.mapError(storeError("cpu_irq_queue.cancelUpToFrontier")),
              );
            return rows.length;
          }),
      });
    }),
  );

interface DreamRunRow {
  readonly dream_run_id: string;
  readonly workspace_id: string;
  readonly trigger_kind: string;
  readonly status: string;
  readonly daily_bucket: string;
  readonly covered_through_seq: number;
  readonly summary_text: string | null;
  readonly error_detail: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
}

const toDreamRun = (row: DreamRunRow): WorkspaceDreamRunRecord => ({
  dreamRunId: row.dream_run_id,
  workspaceId: row.workspace_id as WorkspaceId,
  triggerKind: row.trigger_kind as "AUTO" | "MANUAL",
  status: row.status as "RUNNING" | "COMPLETED" | "FAILED" | "SKIPPED",
  dailyBucket: row.daily_bucket,
  coveredThroughSeq: row.covered_through_seq,
  summaryText: row.summary_text,
  errorDetail: row.error_detail,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});

export const WorkspaceDreamRunStoreLive: Layer.Layer<
  WorkspaceDreamRunStore,
  never,
  SqlClient
> = Layer.effect(
  WorkspaceDreamRunStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return WorkspaceDreamRunStore.of({
      insert: (r) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          yield* sql
            .unsafe(
              `INSERT INTO workspace_dream_runs (
                dream_run_id, workspace_id, trigger_kind, status, daily_bucket,
                covered_through_seq, summary_text, error_detail, started_at, finished_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
              [
                r.dreamRunId,
                r.workspaceId,
                r.triggerKind,
                r.status,
                r.dailyBucket,
                r.coveredThroughSeq,
                r.summaryText,
                r.errorDetail,
                r.startedAt,
                r.finishedAt,
              ],
            )
            .pipe(Effect.mapError(storeError("workspace_dream_runs.insert")));
        }),
      finish: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          if (input.status === "FAILED") {
            yield* sql
              .unsafe(
                `UPDATE workspace_dream_runs
                   SET status = 'FAILED',
                       covered_through_seq = COALESCE(?, covered_through_seq),
                       summary_text = COALESCE(?, summary_text),
                       error_detail = COALESCE(?, error_detail),
                       finished_at = ?
                 WHERE dream_run_id = ?
                   AND status <> 'COMPLETED'`,
                [
                  input.coveredThroughSeq ?? null,
                  input.summaryText ?? null,
                  input.errorDetail ?? null,
                  input.finishedAt,
                  input.dreamRunId,
                ],
              )
              .pipe(Effect.mapError(storeError("workspace_dream_runs.finish")));
            return;
          }
          yield* sql
            .unsafe(
              `UPDATE workspace_dream_runs
                 SET status = ?,
                     covered_through_seq = COALESCE(?, covered_through_seq),
                     summary_text = COALESCE(?, summary_text),
                     error_detail = NULL,
                     finished_at = ?
               WHERE dream_run_id = ?
                 AND (? = 'COMPLETED' OR status <> 'COMPLETED')`,
              [
                input.status,
                input.coveredThroughSeq ?? null,
                input.summaryText ?? null,
                input.finishedAt,
                input.dreamRunId,
                input.status,
              ],
            )
            .pipe(Effect.mapError(storeError("workspace_dream_runs.finish")));
        }),
      latestCompleted: (workspaceId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<DreamRunRow>(
              "SELECT * FROM workspace_dream_runs WHERE workspace_id = ? AND status = 'COMPLETED' ORDER BY finished_at DESC, started_at DESC LIMIT 1",
              [workspaceId],
            )
            .pipe(
              Effect.mapError(
                storeError("workspace_dream_runs.latestCompleted"),
              ),
            );
          return rows[0] === undefined
            ? Option.none()
            : Option.some(toDreamRun(rows[0]));
        }),
      countAutoRunsForDay: (workspaceId, dailyBucket) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{ readonly cnt: number }>(
              "SELECT COUNT(*) AS cnt FROM workspace_dream_runs WHERE workspace_id = ? AND trigger_kind = 'AUTO' AND daily_bucket = ? AND status IN ('RUNNING', 'COMPLETED')",
              [workspaceId, dailyBucket],
            )
            .pipe(
              Effect.mapError(
                storeError("workspace_dream_runs.countAutoRunsForDay"),
              ),
            );
          return rows[0]?.cnt ?? 0;
        }),
      listRecent: (workspaceId, limit = 10) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<DreamRunRow>(
              "SELECT * FROM workspace_dream_runs WHERE workspace_id = ? ORDER BY started_at DESC LIMIT ?",
              [workspaceId, limit],
            )
            .pipe(
              Effect.mapError(storeError("workspace_dream_runs.listRecent")),
            );
          return rows.map(toDreamRun);
        }),
      reconcileStaleRunning: (
        finishedAt,
        errorDetail = "Interrupted by daemon restart",
        options,
      ) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const whereClauses: string[] = ["status = 'RUNNING'"];
          const params: Array<string> = [errorDetail, finishedAt];
          if (options?.startedBefore !== undefined) {
            whereClauses.push("started_at <= ?");
            params.push(options.startedBefore);
          }
          const excluded = (options?.excludeDreamRunIds ?? []).filter(
            (id) => id.length > 0,
          );
          if (excluded.length > 0) {
            whereClauses.push(
              `dream_run_id NOT IN (${excluded.map(() => "?").join(", ")})`,
            );
            params.push(...excluded);
          }
          const rows = yield* sql
            .unsafe<{ readonly dream_run_id: string }>(
              `UPDATE workspace_dream_runs SET status = 'FAILED', error_detail = COALESCE(error_detail, ?), finished_at = ? WHERE ${whereClauses.join(" AND ")} RETURNING dream_run_id`,
              params,
            )
            .pipe(
              Effect.mapError(
                storeError("workspace_dream_runs.reconcileStaleRunning"),
              ),
            );
          return rows.length;
        }),
    });
  }),
);

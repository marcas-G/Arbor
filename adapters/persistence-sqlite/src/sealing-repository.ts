import type {
  SealedRecordReasonCode,
  WorkId,
  WorkSealing,
} from "@arbor/domain";
import {
  TransactionScope,
  WorkSealingStore,
  type WorkSealingStoreError,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { repositoryFailure } from "./repository-error.js";

interface WorkSealingRow {
  readonly work_id: string;
  readonly sealed_read_only: number;
  readonly reason_code: SealedRecordReasonCode;
  readonly sealed_at: string;
  readonly audit_summary: string;
  readonly replaced_by_work_id: string | null;
}

const toWorkSealing = (row: WorkSealingRow): WorkSealing => ({
  sealedReadOnly: true,
  reasonCode: row.reason_code,
  sealedAt: row.sealed_at,
  auditSummary: row.audit_summary,
  replacedByWorkId: (row.replaced_by_work_id as WorkId | null) ?? null,
});

export const SealingRepositoryLive: Layer.Layer<
  WorkSealingStore,
  never,
  SqlClient
> = Layer.effect(
  WorkSealingStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const failure = repositoryFailure("WorkSealingStore", "sql");
    const run = <A>(effect: Effect.Effect<A, SqlError>) =>
      effect.pipe(Effect.mapError(failure));
    const conflict: WorkSealingStoreError = {
      _tag: "WorkSealingStoreRevisionConflict",
    };

    return WorkSealingStore.of({
      findByWorkId: (workId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<WorkSealingRow>(
              "SELECT * FROM work_sealing_records WHERE work_id = ?",
              [workId],
            ),
          );
          const row = rows[0];
          return row === undefined
            ? Option.none()
            : Option.some(toWorkSealing(row));
        }),
      sealWork: ({ workId, sealing }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          yield* run(
            sql.unsafe(
              `INSERT INTO work_sealing_records (
                work_id, sealed_read_only, reason_code, sealed_at, audit_summary, replaced_by_work_id
              ) VALUES (?, 1, ?, ?, ?, ?)`,
              [
                workId,
                sealing.reasonCode,
                sealing.sealedAt,
                sealing.auditSummary,
                sealing.replacedByWorkId ?? null,
              ],
            ),
          );
        }),
      markReplacedByWork: ({ sealedWorkId, replacementWorkId }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<{ work_id: string }>(
              `UPDATE work_sealing_records
                  SET replaced_by_work_id = ?
                WHERE work_id = ? AND replaced_by_work_id IS NULL
               RETURNING work_id`,
              [replacementWorkId, sealedWorkId],
            ),
          );
          if (rows.length === 0) {
            return yield* Effect.fail(conflict);
          }
        }),
    });
  }),
);

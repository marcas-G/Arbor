import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  planSnapshotRetention,
  pruneSnapshots,
  type RetentionPolicy,
  type SnapshotPruningResult,
  type SnapshotRetentionError,
  type SnapshotRetentionPlan,
} from "@arbor/application";
import { defaultBlobRoot } from "@arbor/blob-local";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";

export interface SnapshotRetentionService {
  readonly plan: (
    entries: ReadonlyArray<{
      readonly ref: string;
      readonly capturedAt: string;
    }>,
    policy: RetentionPolicy,
    now: string,
    referencedRefs: ReadonlySet<string>,
  ) => SnapshotRetentionPlan;
  readonly prune: (
    policy: RetentionPolicy,
    now: string,
  ) => Effect.Effect<SnapshotPruningResult, SnapshotRetentionError>;
}

export class SnapshotRetention extends Context.Service<
  SnapshotRetention,
  SnapshotRetentionService
>()("arbor/SnapshotRetention") {}

/** Explicit ops pruning surface over the canonical `environment_changes`
 * catalog and the content-addressed blob store. Pruning is never inline in a
 * canonical transaction and refuses a still-referenced snapshot. */
export const SnapshotRetentionLive = (
  blobRoot: string = defaultBlobRoot(),
): Layer.Layer<SnapshotRetention, never, SqlClient> =>
  Layer.effect(
    SnapshotRetention,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const catalog = Effect.gen(function* () {
        const rows = yield* sql.unsafe<{
          snapshot_blob_ref: string;
          recorded_at: string;
        }>(
          "SELECT snapshot_blob_ref, recorded_at FROM environment_changes ORDER BY recorded_at DESC",
        );
        return rows.map((row) => ({
          ref: row.snapshot_blob_ref,
          capturedAt: row.recorded_at,
        }));
      });
      return SnapshotRetention.of({
        plan: planSnapshotRetention,
        prune: (policy, now) =>
          Effect.gen(function* () {
            const entries = yield* Effect.orDie(catalog);
            const referencedRefs = new Set(entries.map((entry) => entry.ref));
            return yield* pruneSnapshots(
              {
                listSnapshots: () => entries,
                listReferencedRefs: () => referencedRefs,
                deleteSnapshot: (ref) =>
                  rmSync(join(blobRoot, ref), { force: true }),
              },
              policy,
              now,
            );
          }),
      });
    }),
  );

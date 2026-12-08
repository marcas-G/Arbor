import { existsSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  planSnapshotRetention,
  pruneSnapshots,
  type RetentionPolicy,
  type SnapshotPruningResult,
  type SnapshotRetentionError,
  type SnapshotRetentionPlan,
} from "@arbor/application";
import { defaultBlobRoot } from "@arbor/blob-local";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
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

const safeDeleteBlobInRoot = (blobRoot: string, ref: string): void => {
  if (
    ref.length === 0 ||
    ref.includes("/") ||
    ref.includes("\\") ||
    ref.includes("..") ||
    !existsSync(blobRoot)
  ) {
    return;
  }
  const rootReal = realpathSync(blobRoot);
  const candidate = resolve(rootReal, ref);
  const rel = relative(rootReal, candidate);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return;
  }
  rmSync(candidate, { force: true });
};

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
      const loadCatalogAndReferenced = withSerializedSqliteRead(
        sql,
        Effect.gen(function* () {
          const changeRows = yield* sql.unsafe<{
            project_id: string;
            to_revision: string;
            snapshot_blob_ref: string;
            recorded_at: string;
          }>(
            "SELECT project_id, to_revision, snapshot_blob_ref, recorded_at FROM environment_changes ORDER BY recorded_at DESC",
          );
          const entries = changeRows.map((row) => ({
            ref: row.snapshot_blob_ref,
            capturedAt: row.recorded_at,
          }));

          const referencedRefs = new Set<string>();
          const currentRevisions = yield* sql.unsafe<{
            project_id: string;
            revision: string;
          }>("SELECT project_id, revision FROM environment_revisions");
          const currentRevByProject = new Map<string, string>(
            currentRevisions.map((r) => [r.project_id, String(r.revision)]),
          );
          const latestByProject = new Map<
            string,
            { readonly revNum: number; readonly ref: string }
          >();
          for (const row of changeRows) {
            if (
              currentRevByProject.get(row.project_id) ===
              String(row.to_revision)
            ) {
              referencedRefs.add(row.snapshot_blob_ref);
            }
            const revNum = Number.parseInt(String(row.to_revision), 10);
            const prev = latestByProject.get(row.project_id);
            if (
              prev === undefined ||
              (Number.isFinite(revNum) && revNum > prev.revNum)
            ) {
              latestByProject.set(row.project_id, {
                revNum: Number.isFinite(revNum) ? revNum : -1,
                ref: row.snapshot_blob_ref,
              });
            }
          }
          for (const entry of latestByProject.values()) {
            referencedRefs.add(entry.ref);
          }

          const activeRefs = yield* sql.unsafe<{ ref: string | null }>(
            `SELECT environment_snapshot_ref AS ref FROM verifications WHERE state = 'Open' AND environment_snapshot_ref IS NOT NULL
             UNION ALL
             SELECT blob_ref AS ref FROM artifacts WHERE blob_ref IS NOT NULL
             UNION ALL
             SELECT summary_ref AS ref FROM verifications WHERE summary_ref IS NOT NULL
             UNION ALL
             SELECT body_ref AS ref FROM messages WHERE kind <> 'Deliver' AND body_ref IS NOT NULL
             UNION ALL
             SELECT checkpoint_ref AS ref FROM conversation_checkpoint_owners WHERE checkpoint_kind = 'Summary' AND checkpoint_ref IS NOT NULL`,
          );
          for (const row of activeRefs) {
            if (typeof row.ref === "string" && row.ref.length > 0) {
              referencedRefs.add(row.ref);
            }
          }
          return { entries, referencedRefs };
        }),
      );
      return SnapshotRetention.of({
        plan: planSnapshotRetention,
        prune: (policy, now) =>
          Effect.gen(function* () {
            const { entries, referencedRefs } = yield* Effect.match(
              loadCatalogAndReferenced,
              {
                onFailure: () => ({
                  entries: [] as ReadonlyArray<{
                    readonly ref: string;
                    readonly capturedAt: string;
                  }>,
                  referencedRefs: new Set<string>(),
                }),
                onSuccess: (loaded) => loaded,
              },
            );
            return yield* pruneSnapshots(
              {
                listSnapshots: () => entries,
                listReferencedRefs: () => referencedRefs,
                deleteSnapshot: (ref) => safeDeleteBlobInRoot(blobRoot, ref),
              },
              policy,
              now,
            );
          }),
      });
    }),
  );

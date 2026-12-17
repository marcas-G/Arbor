import type {
  Workspace,
  WorkspaceId,
  WorkspaceIsolationRoot,
} from "@arbor/domain";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { advanceGitWorktreeBaselineAsync } from "./workspace-isolation-git.js";

/**
 * Persists an updated `isolationRoot` (e.g., advanced git `baseCommitSha` or
 * snapshot `baseSnapshotDigest`) into `workspaces.resource_boundary` so
 * subsequent diffs, merges, and `AcceptWorkOutcome` integrations stay aligned
 * with the already-merged parent baseline (V3.1-D4).
 */
export const persistUpdatedIsolationRoot = (
  sql: SqlClient,
  workspaceId: WorkspaceId,
  updatedIsolationRoot: WorkspaceIsolationRoot,
): Effect.Effect<void, never, never> =>
  Effect.gen(function* () {
    const rows = yield* sql
      .unsafe<{ readonly resource_boundary: string }>(
        "SELECT resource_boundary FROM workspaces WHERE workspace_id = ? LIMIT 1",
        [workspaceId],
      )
      .pipe(Effect.catchTag("SqlError", () => Effect.succeed([])));
    const currentRaw = rows[0]?.resource_boundary;
    if (typeof currentRaw !== "string") return;
    let parsed: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(currentRaw);
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return;
      }
      parsed = { ...(value as Record<string, unknown>) };
    } catch {
      return;
    }
    parsed.isolationRoot = updatedIsolationRoot;
    yield* sql
      .unsafe(
        "UPDATE workspaces SET resource_boundary = ?, updated_at = ? WHERE workspace_id = ?",
        [JSON.stringify(parsed), new Date().toISOString(), workspaceId],
      )
      .pipe(Effect.catchTag("SqlError", () => Effect.void));
  });

/**
 * Advances a child workspace's merged baseline (`baseCommitSha` for
 * `IsolatedGitWorktree`, `baseSnapshotDigest` for `IsolatedSnapshotCopy`) and
 * optionally persists it to SQLite.
 */
export const syncMergedChildIsolationBaseline = (input: {
  readonly child: Workspace;
  readonly headSnapshotRef?: string | undefined;
  readonly sql?: SqlClient | undefined;
}): Effect.Effect<WorkspaceIsolationRoot | undefined, never, never> =>
  Effect.gen(function* () {
    const isolationRoot = input.child.isolationRoot;
    if (isolationRoot === undefined) return undefined;
    let updatedIsolationRoot: WorkspaceIsolationRoot | undefined;
    if (isolationRoot._tag === "IsolatedGitWorktree") {
      const newBaseCommitSha = yield* Effect.promise(() =>
        advanceGitWorktreeBaselineAsync(isolationRoot.worktreePath).catch(
          () => undefined,
        ),
      );
      if (
        newBaseCommitSha !== undefined &&
        newBaseCommitSha !== isolationRoot.baseCommitSha
      ) {
        updatedIsolationRoot = {
          ...isolationRoot,
          baseCommitSha: newBaseCommitSha,
        };
      }
    } else if (
      isolationRoot._tag === "IsolatedSnapshotCopy" &&
      input.headSnapshotRef !== undefined &&
      input.headSnapshotRef !== isolationRoot.baseSnapshotDigest
    ) {
      updatedIsolationRoot = {
        ...isolationRoot,
        baseSnapshotDigest: input.headSnapshotRef,
      };
    }
    if (updatedIsolationRoot !== undefined && input.sql !== undefined) {
      yield* persistUpdatedIsolationRoot(
        input.sql,
        input.child.workspaceId,
        updatedIsolationRoot,
      );
    }
    return updatedIsolationRoot;
  });

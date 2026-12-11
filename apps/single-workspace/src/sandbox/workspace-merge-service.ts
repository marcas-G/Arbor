import type { WorkspaceMergeToParentRes } from "@arbor/api-contracts";
import type {
  Workspace,
  WorkspaceId,
  WorkspaceIsolationRoot,
} from "@arbor/domain";
import type {
  BlobStorePortService,
  TransactionPortService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { advanceGitWorktreeBaselineAsync } from "./workspace-isolation-git.js";
import {
  buildChildChangesetForAcceptance,
  makeProductionChangesetMergePort,
} from "./workspace-isolation-materializer.js";

export type MergeChildToParentFailure =
  | { readonly _tag: "NotFound"; readonly workspaceId: WorkspaceId }
  | {
      readonly _tag: "NotActive";
      readonly workspaceId: WorkspaceId;
      readonly lifecycle: Workspace["lifecycle"];
    }
  | { readonly _tag: "NotChild"; readonly workspaceId: WorkspaceId }
  | {
      readonly _tag: "NotDirectChild";
      readonly parentWorkspaceId: WorkspaceId;
      readonly workspaceId: WorkspaceId;
    }
  | { readonly _tag: "NotIsolated"; readonly workspaceId: WorkspaceId };

export type MergeChildToParentOutcome =
  | {
      readonly ok: true;
      readonly result: WorkspaceMergeToParentRes;
      readonly updatedIsolationRoot?: WorkspaceIsolationRoot;
    }
  | { readonly ok: false; readonly error: MergeChildToParentFailure };

const persistUpdatedIsolationRoot = (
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
 * Shared safe child-to-parent changeset merge service used by both HTTP
 * `POST /api/v1/workspaces/:id/merge-to-parent` and the parent `merge_child`
 * control tool. Enforces active lifecycle, isolated root, responsibility scope
 * guard, 3-way conflict staging, and post-merge git baseline synchronization.
 */
export const mergeChildWorkspaceToParent = async (input: {
  readonly childWorkspaceId: WorkspaceId;
  readonly expectedParentWorkspaceId?: WorkspaceId | undefined;
  readonly allowOutOfScope: boolean;
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly tx: TransactionPortService;
  readonly blobs?: Pick<BlobStorePortService, "put"> | undefined;
  readonly sql?: SqlClient | undefined;
  readonly onIsolationRootUpdated?:
    | ((
        workspaceId: WorkspaceId,
        isolationRoot: WorkspaceIsolationRoot,
      ) => void)
    | undefined;
}): Promise<MergeChildToParentOutcome> => {
  const childOpt = await Effect.runPromise(
    input.tx.transact(input.workspaces.findById(input.childWorkspaceId)),
  );
  if (Option.isNone(childOpt)) {
    return {
      ok: false,
      error: { _tag: "NotFound", workspaceId: input.childWorkspaceId },
    };
  }
  const child = childOpt.value;
  if (child.lifecycle !== "Active") {
    return {
      ok: false,
      error: {
        _tag: "NotActive",
        workspaceId: input.childWorkspaceId,
        lifecycle: child.lifecycle,
      },
    };
  }
  if (child.parentWorkspaceId === null) {
    return {
      ok: false,
      error: { _tag: "NotChild", workspaceId: input.childWorkspaceId },
    };
  }
  if (
    input.expectedParentWorkspaceId !== undefined &&
    child.parentWorkspaceId !== input.expectedParentWorkspaceId
  ) {
    return {
      ok: false,
      error: {
        _tag: "NotDirectChild",
        parentWorkspaceId: input.expectedParentWorkspaceId,
        workspaceId: input.childWorkspaceId,
      },
    };
  }
  const isolationRoot = child.isolationRoot;
  const hasIsolatedRoot =
    isolationRoot?._tag === "IsolatedGitWorktree" ||
    isolationRoot?._tag === "IsolatedSnapshotCopy";
  if (!hasIsolatedRoot) {
    return {
      ok: false,
      error: { _tag: "NotIsolated", workspaceId: input.childWorkspaceId },
    };
  }

  const changeset = await Effect.runPromise(
    buildChildChangesetForAcceptance({
      childWorkspaceId: input.childWorkspaceId,
      tx: input.tx,
      workspaces: input.workspaces,
      blobs: input.blobs,
    }),
  );
  if (changeset === undefined || changeset.changedPaths.length === 0) {
    return {
      ok: true,
      result: {
        status: "Empty",
        changedPaths: [],
        outOfScopePaths: [],
        stagedConflictPaths: [],
      },
    };
  }

  if (!changeset.withinResponsibilityScope && !input.allowOutOfScope) {
    return {
      ok: true,
      result: {
        status: "OutOfScope",
        changedPaths: changeset.changedPaths,
        outOfScopePaths: changeset.outOfScopePaths,
        stagedConflictPaths: [],
      },
    };
  }

  const mergePort = makeProductionChangesetMergePort({
    workspaces: input.workspaces,
  });
  const outcome = await Effect.runPromise(
    input.tx.transact(
      mergePort.applyChangeset({
        childWorkspaceId: input.childWorkspaceId,
        parentWorkspaceId: child.parentWorkspaceId,
        changeset,
      }),
    ),
  );

  if (outcome._tag !== "Merged") {
    return {
      ok: true,
      result: {
        status: "Staged",
        changedPaths: changeset.changedPaths,
        outOfScopePaths: changeset.outOfScopePaths,
        stagedConflictPaths: outcome.conflictedPaths,
      },
    };
  }

  let updatedIsolationRoot: WorkspaceIsolationRoot | undefined;
  if (isolationRoot._tag === "IsolatedGitWorktree") {
    const newBaseCommitSha = await advanceGitWorktreeBaselineAsync(
      isolationRoot.worktreePath,
    );
    if (
      newBaseCommitSha !== undefined &&
      newBaseCommitSha !== isolationRoot.baseCommitSha
    ) {
      updatedIsolationRoot = {
        ...isolationRoot,
        baseCommitSha: newBaseCommitSha,
      };
      if (input.sql !== undefined) {
        await Effect.runPromise(
          input.tx.transact(
            persistUpdatedIsolationRoot(
              input.sql,
              input.childWorkspaceId,
              updatedIsolationRoot,
            ),
          ),
        );
      }
      input.onIsolationRootUpdated?.(
        input.childWorkspaceId,
        updatedIsolationRoot,
      );
    }
  } else if (
    isolationRoot._tag === "IsolatedSnapshotCopy" &&
    changeset.headSnapshotRef !== isolationRoot.baseSnapshotDigest
  ) {
    updatedIsolationRoot = {
      ...isolationRoot,
      baseSnapshotDigest: changeset.headSnapshotRef,
    };
    if (input.sql !== undefined) {
      await Effect.runPromise(
        input.tx.transact(
          persistUpdatedIsolationRoot(
            input.sql,
            input.childWorkspaceId,
            updatedIsolationRoot,
          ),
        ),
      );
    }
    input.onIsolationRootUpdated?.(
      input.childWorkspaceId,
      updatedIsolationRoot,
    );
  }

  return {
    ok: true,
    result: {
      status: "Merged",
      changedPaths: changeset.changedPaths,
      outOfScopePaths: changeset.outOfScopePaths,
      stagedConflictPaths: [],
    },
    ...(updatedIsolationRoot === undefined ? {} : { updatedIsolationRoot }),
  };
};

import type { AgentActionHandler } from "@arbor/agent-runtime";
import type {
  BlobStorePortService,
  TransactionPortService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { mergeChildWorkspaceToParent } from "../../sandbox/workspace-merge-service.js";
import { actionError, actionOperationalFailure } from "./command-receipts.js";

export interface MergeChildActionDependencies {
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly tx: TransactionPortService;
  readonly blobs?: Pick<BlobStorePortService, "put"> | undefined;
  readonly sql?: SqlClient | undefined;
}

/**
 * Parent-only `merge_child` control tool handler.
 * Reuses the shared safe child-to-parent changeset merge service (active direct
 * child enforcement, responsibility scope guard, 3-way conflict staging, and
 * post-merge baseline sync).
 */
export const mergeChildHandler = (
  dependencies: MergeChildActionDependencies,
): AgentActionHandler => ({
  action: "MergeChild",
  handle: ({ action, execution }) =>
    Effect.gen(function* () {
      if (action._tag !== "MergeChild") {
        return yield* Effect.fail(
          actionOperationalFailure("MergeChild.dispatch")(
            "MergeChild handler received a different AgentAction",
          ),
        );
      }
      const outcome = yield* Effect.tryPromise({
        try: () =>
          mergeChildWorkspaceToParent({
            childWorkspaceId: action.childWorkspaceId,
            expectedParentWorkspaceId: execution.workspaceId,
            allowOutOfScope: action.allowOutOfScope === true,
            workspaces: dependencies.workspaces,
            tx: dependencies.tx,
            blobs: dependencies.blobs,
            sql: dependencies.sql,
          }),
        catch: actionOperationalFailure("MergeChild.execute"),
      });

      if (!outcome.ok) {
        switch (outcome.error._tag) {
          case "NotFound":
            return yield* Effect.fail(
              actionError(
                `merge_child failed: child workspace ${outcome.error.workspaceId} not found`,
              ),
            );
          case "NotActive":
            return yield* Effect.fail(
              actionError(
                `merge_child failed: child workspace ${outcome.error.workspaceId} is not Active (lifecycle=${outcome.error.lifecycle})`,
              ),
            );
          case "NotChild":
            return yield* Effect.fail(
              actionError(
                `merge_child failed: workspace ${outcome.error.workspaceId} is a Root Workspace and cannot merge to a parent`,
              ),
            );
          case "NotDirectChild":
            return yield* Effect.fail(
              actionError(
                `merge_child failed: workspace ${outcome.error.workspaceId} is not a direct child of ${outcome.error.parentWorkspaceId}`,
              ),
            );
          case "NotIsolated":
            return yield* Effect.fail(
              actionError(
                `merge_child failed: child workspace ${outcome.error.workspaceId} does not have an isolated execution root`,
              ),
            );
        }
      }

      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: JSON.stringify({
            childWorkspaceId: action.childWorkspaceId,
            ...outcome.result,
          }),
          truncated: false,
        },
      };
    }),
});

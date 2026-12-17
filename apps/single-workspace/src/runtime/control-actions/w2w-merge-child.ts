import type { AgentActionHandler } from "@arbor/agent-runtime";
import { formatW2WProtocolError } from "@arbor/domain";
import type {
  BlobStorePortService,
  TransactionPortService,
  VerificationRepositoryService,
  WorkspacePlacementPortService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { computeWorkspaceChangesetDigest } from "../../production/delivery-gate-snapshot.js";
import { resolveWorkspaceTreePath } from "../../sandbox/workspace-isolation-materializer.js";
import { mergeChildWorkspaceToParent } from "../../sandbox/workspace-merge-service.js";
import { actionError, actionOperationalFailure } from "./command-receipts.js";

export interface MergeChildActionDependencies {
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly placement?: Pick<WorkspacePlacementPortService, "resolveChildRef">;
  readonly verifications?: Pick<
    VerificationRepositoryService,
    "findLatestPassedByWorkspaceAndDigest"
  >;
  readonly tx: TransactionPortService;
  readonly blobs?: Pick<BlobStorePortService, "put"> | undefined;
  readonly sql?: SqlClient | undefined;
}

/**
 * Parent-only `merge_child` control tool handler (V3.1-D2 / V3.1-D4).
 * Accepts preferred opaque `childWorkspaceRef` (`wref_...`) or backward-compatible
 * `childWorkspaceId` (`ws_...`), enforces child `requireVerification` against
 * canonical `(workspaceId, changesetDigest)` PASS receipts unless overridden,
 * reuses the shared safe child-to-parent merge service, and returns actionable
 * conflict resolution guidance when changes are staged.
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

      let childWorkspaceId = action.childWorkspaceId;
      if (action.childWorkspaceRef !== undefined) {
        if (dependencies.placement === undefined) {
          return yield* Effect.fail(
            actionError(
              "merge_child failed: WorkspacePlacementPort is unavailable to resolve childWorkspaceRef",
            ),
          );
        }
        const resolved = yield* dependencies.placement
          .resolveChildRef(execution.workspaceId, action.childWorkspaceRef)
          .pipe(
            Effect.mapError(actionOperationalFailure("MergeChild.resolve")),
          );
        if (Option.isNone(resolved)) {
          return yield* Effect.fail(
            actionError(
              formatW2WProtocolError({
                code: "NotDirectParentChildEdge",
                reason:
                  "childWorkspaceRef is stale, foreign, retired, or not an active direct Child.",
                allowedNextActions: ["list_workspaces", "read_workspace"],
                doNotMutate: ["allocate_workspace_sandbox"],
              }),
              "action/target-unavailable",
              "RetryWithChangedInput",
            ),
          );
        }
        if (
          childWorkspaceId !== undefined &&
          childWorkspaceId !== resolved.value.targetWorkspaceId
        ) {
          return yield* Effect.fail(
            actionError(
              "merge_child failed: childWorkspaceRef and childWorkspaceId refer to different workspaces",
            ),
          );
        }
        childWorkspaceId = resolved.value.targetWorkspaceId;
      }

      if (childWorkspaceId === undefined) {
        return yield* Effect.fail(
          actionError(
            "merge_child failed: requires childWorkspaceRef (wref_...) or childWorkspaceId (ws_...)",
          ),
        );
      }

      const childOpt = yield* dependencies.tx
        .transact(dependencies.workspaces.findById(childWorkspaceId))
        .pipe(
          Effect.mapError(actionOperationalFailure("MergeChild.findChild")),
        );
      const childPolicyRequiresVerification =
        Option.isSome(childOpt) &&
        (childOpt.value.workspacePolicy as Readonly<Record<string, unknown>>)
          .requireVerification === true;
      const effectiveRequireVerification =
        action.requireVerification === true || childPolicyRequiresVerification;

      if (
        effectiveRequireVerification &&
        action.overrideUnverified !== true &&
        Option.isSome(childOpt) &&
        childOpt.value.parentWorkspaceId === execution.workspaceId &&
        childOpt.value.lifecycle === "Active"
      ) {
        const childTreePath = resolveWorkspaceTreePath(childOpt.value);
        const findLatestPassed =
          dependencies.verifications?.findLatestPassedByWorkspaceAndDigest;
        if (childTreePath !== null && findLatestPassed !== undefined) {
          const digest = computeWorkspaceChangesetDigest(childTreePath);
          if (digest !== null) {
            const passed = yield* dependencies.tx
              .transact(findLatestPassed(childWorkspaceId, digest))
              .pipe(
                Effect.mapError(
                  actionOperationalFailure("MergeChild.checkVerification"),
                ),
              );
            if (Option.isNone(passed)) {
              return {
                _tag: "Observation" as const,
                source: "Runtime" as const,
                observation: {
                  text: JSON.stringify({
                    childWorkspaceId,
                    ...(action.childWorkspaceRef === undefined
                      ? {}
                      : { childWorkspaceRef: action.childWorkspaceRef }),
                    status: "VerificationRequired",
                    changesetDigest: digest,
                    guidance:
                      "Child workspace requires an Independent Verification PASS for its current changeset digest before merging into Parent. Wait for child verification to pass, trigger workspace verification, or pass overrideUnverified: true only after explicit human confirmation.",
                  }),
                  truncated: false,
                },
              };
            }
          }
        }
      }

      const outcome = yield* Effect.tryPromise({
        try: () =>
          mergeChildWorkspaceToParent({
            childWorkspaceId,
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

      const conflictResolutionGuidance =
        outcome.result.status === "Staged"
          ? `Merge conflicts were staged on [${outcome.result.stagedConflictPaths.join(", ")}] without overwriting Parent files. Inspect the conflicting paths in Parent and either resolve them or call guide_child on this child Workspace with concrete conflict details so it can rebase and rework.`
          : undefined;

      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: JSON.stringify({
            childWorkspaceId,
            ...(action.childWorkspaceRef === undefined
              ? {}
              : { childWorkspaceRef: action.childWorkspaceRef }),
            ...outcome.result,
            ...(conflictResolutionGuidance === undefined
              ? {}
              : { conflictResolutionGuidance }),
          }),
          truncated: false,
        },
      };
    }),
});

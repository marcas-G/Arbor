import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import {
  disposeStagedMerge,
  promoteStagedMerge,
  stageThreeWayMergeConflict,
} from "../../apps/single-workspace/dist/sandbox/merge-staging.js";
import {
  parse,
  ResourceBoundaryRevision,
} from "../../packages/domain/dist/index.js";
import {
  ResourceOwnershipRepository,
  TransactionPort,
} from "../../packages/ports/dist/index.js";

export const ensureEvalChildOwnershipClaim = ({
  childWorktreePath,
  childWorkspaceId,
  newId,
}) =>
  Effect.gen(function* () {
    if (!existsSync(childWorktreePath)) return;
    const ownership = yield* ResourceOwnershipRepository;
    const tx = yield* TransactionPort;
    const active = yield* tx.transact(
      ownership.listActiveByWorkspace(childWorkspaceId),
    );
    if (active.length > 0) return;
    const resolvedChildTree = realpathSync(childWorktreePath);
    yield* tx.transact(
      ownership.insertClaim({
        claimId: newId("roc"),
        workspaceId: childWorkspaceId,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "FileTree", path: resolvedChildTree },
        },
        sourceAddressSnapshot: {
          _tag: "FileTree",
          path: resolvedChildTree,
        },
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        resolvedAtEnvironmentRevision: "local",
        createdAt: new Date().toISOString(),
        releasedAt: null,
      }),
    );
  });

export const buildMergeConflictReconcileObjective = ({
  staged,
  parentObjective,
  childObjective,
}) =>
  [
    "Resolve the 3-way merge conflicts in this isolated staging repository so BOTH Parent Feature A and Child Feature B work together cleanly.",
    "Do NOT leave any `<<<<<<<`, `=======`, or `>>>>>>>` conflict markers in any file.",
    "Run `PYTHONPATH=.:src .venv/bin/pytest -q` (or targeted tests) to verify no regressions, then call `claim_completion`.",
    "",
    staged.artifactSummary,
    "",
    "=== Parent Objective (Feature A) ===",
    parentObjective.slice(0, 1500),
    "",
    "=== Child Objective (Feature B) ===",
    childObjective.slice(0, 1500),
  ].join("\n");

export const makeConflictReconciler =
  ({
    runArborWorkTask,
    taskId,
    parentObjective,
    childObjective,
    providerConfig,
  }) =>
  (staged) =>
    runArborWorkTask({
      taskId: `${taskId}-reconcile`,
      repoDir: staged.stagingRoot,
      objective: buildMergeConflictReconcileObjective({
        staged,
        parentObjective,
        childObjective,
      }),
      providerConfig,
      timeoutMs: 120_000,
    });

export const applyChildWorktreeDiffIfNeeded = async ({
  childWorktreePath,
  repoDir,
  reconcileConflict,
}) => {
  let childDiffApplied = false;
  let childDiffError = null;
  let conflictReconciled = false;
  if (childWorktreePath !== null && existsSync(childWorktreePath)) {
    try {
      const childDiff = execFileSync("git", ["-C", childWorktreePath, "diff"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (childDiff.trim().length > 0) {
        try {
          execFileSync("git", ["-C", repoDir, "apply", "--3way"], {
            input: childDiff,
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
          });
          childDiffApplied = true;
        } catch {
          try {
            execFileSync("git", ["-C", repoDir, "apply"], {
              input: childDiff,
              encoding: "utf8",
              stdio: ["pipe", "pipe", "pipe"],
            });
            childDiffApplied = true;
          } catch (applyErr) {
            const changedPaths = execFileSync(
              "git",
              ["-C", childWorktreePath, "diff", "--name-only"],
              { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
            )
              .trim()
              .split(/\r?\n/u)
              .filter(Boolean);
            const baselineDir = join(dirname(childWorktreePath), "baseline");
            if (
              reconcileConflict !== undefined &&
              changedPaths.length > 0 &&
              existsSync(baselineDir)
            ) {
              const stagingRoot = join(
                dirname(childWorktreePath),
                "merge-staging",
              );
              const staged = stageThreeWayMergeConflict({
                stagingRoot,
                baseDir: baselineDir,
                parentDir: repoDir,
                childDir: childWorktreePath,
                changedPaths,
              });
              try {
                if (staged.conflictedFiles.length > 0) {
                  await reconcileConflict(staged);
                }
                const promoted = promoteStagedMerge({
                  stagingRoot,
                  parentDir: repoDir,
                  targetPaths: staged.targetPaths,
                });
                if (promoted._tag === "Promoted") {
                  childDiffApplied = true;
                  conflictReconciled = staged.conflictedFiles.length > 0;
                } else {
                  childDiffError = promoted.reason;
                }
              } finally {
                disposeStagedMerge(stagingRoot);
              }
            } else {
              throw applyErr;
            }
          }
        }
      }
    } catch (diffErr) {
      childDiffError =
        diffErr instanceof Error ? diffErr.message : String(diffErr);
    } finally {
      try {
        execFileSync(
          "git",
          ["-C", repoDir, "worktree", "remove", "--force", childWorktreePath],
          { stdio: "pipe" },
        );
      } catch {
        // Best-effort git worktree metadata cleanup before removing tempRoot
      }
    }
  }
  return { childDiffApplied, childDiffError, conflictReconciled };
};

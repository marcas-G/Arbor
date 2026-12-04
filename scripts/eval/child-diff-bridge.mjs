import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { Effect } from "effect";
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

export const applyChildWorktreeDiffIfNeeded = ({
  childWorktreePath,
  repoDir,
}) => {
  let childDiffApplied = false;
  let childDiffError = null;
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
          execFileSync("git", ["-C", repoDir, "apply"], {
            input: childDiff,
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
          });
          childDiffApplied = true;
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
  return { childDiffApplied, childDiffError };
};

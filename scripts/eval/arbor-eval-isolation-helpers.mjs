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

export const registerFilesystemOwnershipClaim = (input) =>
  Effect.gen(function* () {
    const ownership = yield* ResourceOwnershipRepository;
    const tx = yield* TransactionPort;
    const resolvedPath = realpathSync(input.path);
    yield* tx.transact(
      ownership.insertClaim({
        claimId: input.claimId,
        workspaceId: input.workspaceId,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "FileTree", path: resolvedPath },
        },
        sourceAddressSnapshot: { _tag: "FileTree", path: resolvedPath },
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        resolvedAtEnvironmentRevision: "local",
        createdAt: new Date().toISOString(),
        releasedAt: null,
      }),
    );
  });

export const applyIsolatedChildDiff = (childTreePath, targetRepoDir) => {
  if (childTreePath === null || !existsSync(childTreePath)) {
    return { applied: false, error: null };
  }
  try {
    const childDiff = execFileSync("git", ["-C", childTreePath, "diff"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (childDiff.trim().length === 0) {
      return { applied: false, error: null };
    }
    try {
      execFileSync("git", ["-C", targetRepoDir, "apply", "--3way"], {
        input: childDiff,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      execFileSync("git", ["-C", targetRepoDir, "apply"], {
        input: childDiff,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
    return { applied: true, error: null };
  } catch (err) {
    return {
      applied: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};

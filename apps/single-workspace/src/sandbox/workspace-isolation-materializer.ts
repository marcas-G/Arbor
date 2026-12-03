import { cpSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { WorkspaceIsolationMaterializer } from "@arbor/application";
import type { WorkspaceIsolationRoot } from "@arbor/domain";
import { sha256Hex } from "@arbor/ports";
import { Effect } from "effect";

/**
 * Production materializer for Child Workspace isolated execution roots.
 *
 * Uses pure filesystem snapshot copies (`IsolatedSnapshotCopy`) so that
 * `apps/single-workspace` never spawns native child processes outside the
 * audited `SandboxProcessPort` boundary, while giving every Child Workspace
 * a completely independent writable tree (preserving `.git` and `.venv`
 * metadata so git diffs and local virtualenvs work inside the child sandbox).
 */
export const makeProductionWorkspaceIsolationMaterializer =
  (): WorkspaceIsolationMaterializer => ({
    materialize: ({ parentRootPath, expectedTreePath }) =>
      Effect.sync((): WorkspaceIsolationRoot => {
        mkdirSync(dirname(expectedTreePath), { recursive: true, mode: 0o700 });
        const parentExists =
          parentRootPath.length > 0 && existsSync(parentRootPath);
        if (parentExists) {
          const resolvedParent = realpathSync(parentRootPath);
          mkdirSync(expectedTreePath, { recursive: true, mode: 0o700 });
          cpSync(resolvedParent, expectedTreePath, {
            recursive: true,
            verbatimSymlinks: true,
          });
          return {
            _tag: "IsolatedSnapshotCopy",
            copyPath: expectedTreePath,
            baseSnapshotDigest: sha256Hex(
              `snapshot:${resolvedParent}:${expectedTreePath}:${Date.now()}`,
            ),
          };
        }
        mkdirSync(expectedTreePath, { recursive: true, mode: 0o700 });
        return {
          _tag: "IsolatedSnapshotCopy",
          copyPath: expectedTreePath,
          baseSnapshotDigest: sha256Hex(`empty:${expectedTreePath}`),
        };
      }),
  });

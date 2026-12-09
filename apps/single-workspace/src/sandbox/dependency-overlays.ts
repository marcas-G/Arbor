import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import type { Workspace, WorkspaceId } from "@arbor/domain";
import type {
  SandboxReadOnlyDependencyOverlay,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { resolveWorkspaceTreePath } from "./workspace-isolation-materializer.js";

const DEPENDENCY_DIR_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  ".venv",
  "venv",
  "target",
]);

const SKIPPED_WALK_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "dist",
  "build",
  ".next",
  "coverage",
  ".cache",
  ".turbo",
]);

const MAX_SCAN_DEPTH = 3;
const DEFAULT_MAX_OVERLAYS = 32;

const safeCanonical = (path: string): string | undefined => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

const contained = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
};

const directoryHasEntries = (dirPath: string): boolean => {
  try {
    return readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
};

const canMountInsideTargetRoot = (
  targetRootReal: string,
  relPath: string,
): boolean => {
  const segments = relPath.split("/");
  if (segments.length === 0) return false;
  let current = targetRootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg === undefined || seg.length === 0) return false;
    current = join(current, seg);
    try {
      const st = lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  const targetLeaf = join(current, segments[segments.length - 1] ?? "");
  try {
    const st = lstatSync(targetLeaf);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    // Do not shadow dependencies already installed in the target workspace/copy.
    return !directoryHasEntries(targetLeaf);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
  }
};

export const discoverReadOnlyDependencyOverlays = (input: {
  readonly mountRef: string;
  readonly targetMountRoot: string;
  readonly sourceRoots: ReadonlyArray<string>;
  readonly maxOverlays?: number;
}): ReadonlyArray<SandboxReadOnlyDependencyOverlay> => {
  const targetReal = safeCanonical(input.targetMountRoot);
  if (targetReal === undefined) return [];
  const maxOverlays = input.maxOverlays ?? DEFAULT_MAX_OVERLAYS;
  const discovered = new Map<string, SandboxReadOnlyDependencyOverlay>();

  for (const sourceRoot of input.sourceRoots) {
    const sourceReal = safeCanonical(sourceRoot);
    if (sourceReal === undefined) continue;

    const walk = (absDir: string, relPrefix: string, depth: number): void => {
      if (depth > MAX_SCAN_DEPTH || discovered.size >= maxOverlays * 2) return;
      const entries = (() => {
        try {
          return readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
        } catch {
          return [];
        }
      })();
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (SKIPPED_WALK_DIRS.has(entry.name)) continue;
        const absEntry = join(absDir, entry.name);
        const entryReal = safeCanonical(absEntry);
        if (entryReal === undefined || !contained(sourceReal, entryReal)) {
          continue;
        }
        const relPath =
          relPrefix.length === 0
            ? entry.name
            : posix.join(relPrefix, entry.name);
        if (DEPENDENCY_DIR_NAMES.has(entry.name)) {
          if (
            !discovered.has(relPath) &&
            directoryHasEntries(entryReal) &&
            canMountInsideTargetRoot(targetReal, relPath)
          ) {
            discovered.set(relPath, {
              mountRef: input.mountRef,
              relativePath: relPath,
              hostPath: entryReal,
            });
          }
          continue;
        }
        walk(entryReal, relPath, depth + 1);
      }
    };

    walk(sourceReal, "", 0);
  }

  return [...discovered.values()]
    .sort((a, b) => {
      const aDepth = a.relativePath.split("/").length;
      const bDepth = b.relativePath.split("/").length;
      return aDepth - bDepth || a.relativePath.localeCompare(b.relativePath);
    })
    .slice(0, maxOverlays);
};

export const collectAncestorTreePathsFromLineage = (
  lineage: ReadonlyArray<Workspace>,
  workspace: Workspace,
  maxDepth = 8,
): ReadonlyArray<string> => {
  const byId = new Map(lineage.map((ws) => [ws.workspaceId, ws]));
  const paths: string[] = [];
  const visited = new Set<WorkspaceId>([workspace.workspaceId]);
  let cursor = workspace.parentWorkspaceId;
  while (cursor !== null && paths.length < maxDepth && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = byId.get(cursor);
    if (parent === undefined) break;
    const treePath = resolveWorkspaceTreePath(parent);
    if (treePath !== null) paths.push(treePath);
    cursor = parent.parentWorkspaceId;
  }
  return paths;
};

export const loadAncestorWorkspaceTreePaths = (
  workspaces: Pick<WorkspaceRepositoryService, "findById">,
  workspace: Workspace,
  maxDepth = 8,
) =>
  Effect.gen(function* () {
    const paths: string[] = [];
    const visited = new Set<WorkspaceId>([workspace.workspaceId]);
    let cursor = workspace.parentWorkspaceId;
    while (cursor !== null && paths.length < maxDepth && !visited.has(cursor)) {
      visited.add(cursor);
      const parent = yield* workspaces.findById(cursor);
      if (Option.isNone(parent)) break;
      const treePath = resolveWorkspaceTreePath(parent.value);
      if (treePath !== null) paths.push(treePath);
      cursor = parent.value.parentWorkspaceId;
    }
    return paths;
  });

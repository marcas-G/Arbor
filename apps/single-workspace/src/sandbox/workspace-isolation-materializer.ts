import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import type {
  ChangesetMergePort,
  ChildWorkspaceBaselineSynchronizer,
  WorkspaceIsolationCleaner,
  WorkspaceIsolationMaterializer,
} from "@arbor/application";
import {
  type ChangesetDeliverable,
  DEFAULT_RESPONSIBILITY_SCOPE,
  isWithinResponsibilityScope,
  normalizeWorkspaceRelativePath,
  outOfScopeChangedPaths,
  type ResponsibilityScope,
  type Workspace,
  type WorkspaceId,
  type WorkspaceIsolationRoot,
  workspaceIsolationTreePath,
} from "@arbor/domain";
import {
  type BlobStorePortService,
  sha256Hex,
  type TransactionPortService,
  type TransactionScope,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";

const COPY_IGNORED_ENTRIES = new Set([
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  "coverage",
  ".cache",
  ".turbo",
  ".parcel-cache",
]);

const IGNORED_SOURCE_ENTRIES = new Set([
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".eggs",
  ...COPY_IGNORED_ENTRIES,
]);

const isCopyIgnoredRelativePath = (relPath: string): boolean => {
  if (relPath.length === 0) return false;
  if (relPath.endsWith(".tsbuildinfo")) return true;
  return relPath
    .split(/[\\/]/u)
    .some((segment) => COPY_IGNORED_ENTRIES.has(segment));
};

const baselineDirOf = (childTreePath: string): string =>
  join(dirname(childTreePath), "baseline");

export const resolveWorkspaceTreePath = (
  workspace: Workspace,
): string | null => {
  if (workspace.isolationRoot?._tag === "ProjectRootDirect") {
    return workspace.isolationRoot.hostRealPath;
  }
  if (workspace.isolationRoot?._tag === "IsolatedGitWorktree") {
    return workspace.isolationRoot.worktreePath;
  }
  if (workspace.isolationRoot?._tag === "IsolatedSnapshotCopy") {
    return workspace.isolationRoot.copyPath;
  }
  const addresses = Array.isArray(workspace.resourceBoundary?.addresses)
    ? workspace.resourceBoundary.addresses
    : [];
  const address = addresses.find(
    (entry) => entry._tag === "FileTree" || entry._tag === "GitWorktree",
  );
  return address?.path ?? null;
};

const isContainedWithin = (rootReal: string, targetReal: string): boolean => {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const safeRealpath = (targetPath: string): string | undefined => {
  try {
    return realpathSync(targetPath);
  } catch {
    return undefined;
  }
};

const hasSymlinkSegmentUnder = (
  rootReal: string,
  targetPath: string,
): boolean => {
  const rel = relative(rootReal, targetPath);
  if (rel.startsWith("..") || isAbsolute(rel)) return true;
  if (rel === "") return false;
  let current = rootReal;
  for (const segment of rel.split("/")) {
    if (segment.length === 0) continue;
    current = join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      return true;
    }
  }
  return false;
};

const collectRegularFiles = (
  rootDir: string,
  excludedAbsPrefix?: string,
): Map<string, Uint8Array> => {
  const files = new Map<string, Uint8Array>();
  const rootReal = safeRealpath(rootDir);
  if (rootReal === undefined) return files;
  const excludedReal =
    excludedAbsPrefix !== undefined
      ? (safeRealpath(excludedAbsPrefix) ?? resolve(excludedAbsPrefix))
      : undefined;

  const walk = (absDir: string, relPrefix: string): void => {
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
      if (IGNORED_SOURCE_ENTRIES.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const absPath = join(absDir, entry.name);
      const absReal = safeRealpath(absPath);
      if (absReal === undefined || !isContainedWithin(rootReal, absReal)) {
        continue;
      }
      if (
        excludedReal !== undefined &&
        isContainedWithin(excludedReal, absReal)
      ) {
        continue;
      }
      const relPath =
        relPrefix.length === 0 ? entry.name : posix.join(relPrefix, entry.name);
      if (entry.isDirectory()) {
        walk(absReal, relPath);
      } else if (entry.isFile()) {
        try {
          const fd = openSync(
            absReal,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
          );
          try {
            if (!fstatSync(fd).isFile()) continue;
            files.set(relPath, new Uint8Array(readFileSync(fd)));
          } finally {
            closeSync(fd);
          }
        } catch {
          // Ignore disappeared or unreadable files during snapshot collection.
        }
      }
    }
  };

  walk(rootReal, "");
  return files;
};

const computeSnapshotDigest = (
  files: ReadonlyMap<string, Uint8Array>,
): string => {
  const parts: string[] = [];
  for (const relPath of [...files.keys()].sort()) {
    const content = files.get(relPath);
    if (content !== undefined) {
      const contentHash = sha256Hex(Buffer.from(content).toString("base64"));
      parts.push(`${relPath}:${contentHash}`);
    }
  }
  return sha256Hex(parts.join("\n"));
};

const bytesEqual = (
  left: Uint8Array | undefined,
  right: Uint8Array | undefined,
): boolean => {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  if (left.byteLength !== right.byteLength) return false;
  return Buffer.compare(Buffer.from(left), Buffer.from(right)) === 0;
};

const statModeOrUndefined = (targetPath: string): number | undefined => {
  try {
    return lstatSync(targetPath).mode & 0o777;
  } catch {
    return undefined;
  }
};

const writeAtomicBytes = (
  targetPath: string,
  bytes: Uint8Array,
  mode?: number,
): void => {
  const parent = dirname(targetPath);
  mkdirSync(parent, { recursive: true });
  const tempPath = join(
    parent,
    `.arbor-merge-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  writeFileSync(tempPath, bytes);
  if (mode !== undefined) {
    chmodSync(tempPath, mode & 0o777);
  }
  renameSync(tempPath, targetPath);
};

const removeFileIfExists = (targetPath: string): void => {
  try {
    if (existsSync(targetPath)) {
      unlinkSync(targetPath);
    }
  } catch {
    // Best-effort cleanup if already absent
  }
};

const isLikelyBinary = (bytes: Uint8Array): boolean => {
  const sampleLength = Math.min(bytes.byteLength, 2048);
  for (let i = 0; i < sampleLength; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

const renderFileDiff = (
  relPath: string,
  before: Uint8Array | undefined,
  after: Uint8Array | undefined,
): string => {
  if (
    (before !== undefined && isLikelyBinary(before)) ||
    (after !== undefined && isLikelyBinary(after))
  ) {
    return `Binary files a/${relPath} and b/${relPath} differ\n`;
  }
  const beforeLines =
    before === undefined
      ? []
      : new TextDecoder().decode(before).replace(/\n$/u, "").split("\n");
  const afterLines =
    after === undefined
      ? []
      : new TextDecoder().decode(after).replace(/\n$/u, "").split("\n");
  const headerA = before === undefined ? "/dev/null" : `a/${relPath}`;
  const headerB = after === undefined ? "/dev/null" : `b/${relPath}`;
  const hunkHeader = `@@ -${before === undefined ? "0,0" : `1,${beforeLines.length}`} +${after === undefined ? "0,0" : `1,${afterLines.length}`} @@`;
  const removed = beforeLines.map((line) => `-${line}`);
  const added = afterLines.map((line) => `+${line}`);
  return [
    `--- ${headerA}`,
    `+++ ${headerB}`,
    hunkHeader,
    ...removed,
    ...added,
    "",
  ].join("\n");
};

export interface ComputedIsolatedChangeset {
  readonly baseSnapshotDigest: string;
  readonly headSnapshotDigest: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly withinResponsibilityScope: boolean;
  readonly outOfScopePaths: ReadonlyArray<string>;
  readonly diffText: string;
}

export const computeIsolatedWorkspaceChangeset = (input: {
  readonly childTreePath: string;
  readonly scope?: ResponsibilityScope | undefined;
}): ComputedIsolatedChangeset => {
  const baselineDir = baselineDirOf(input.childTreePath);
  const baseFiles = collectRegularFiles(baselineDir);
  const headFiles = collectRegularFiles(input.childTreePath);
  const allPaths = new Set<string>([...baseFiles.keys(), ...headFiles.keys()]);
  const changedPaths: string[] = [];
  const diffChunks: string[] = [];

  for (const rawPath of [...allPaths].sort()) {
    const normalized = normalizeWorkspaceRelativePath(rawPath);
    if (normalized === null) continue;
    const before = baseFiles.get(rawPath);
    const after = headFiles.get(rawPath);
    if (!bytesEqual(before, after)) {
      changedPaths.push(normalized);
      diffChunks.push(renderFileDiff(normalized, before, after));
    }
  }

  const effectiveScope = input.scope ?? DEFAULT_RESPONSIBILITY_SCOPE;
  const outOfScopePaths = outOfScopeChangedPaths(changedPaths, effectiveScope);
  const fullDiff = diffChunks.join("\n");
  return {
    baseSnapshotDigest: computeSnapshotDigest(baseFiles),
    headSnapshotDigest: computeSnapshotDigest(headFiles),
    changedPaths,
    withinResponsibilityScope: isWithinResponsibilityScope(
      changedPaths,
      effectiveScope,
    ),
    outOfScopePaths,
    diffText:
      fullDiff.length > 64_000
        ? `${fullDiff.slice(0, 64_000)}\n...[diff truncated]`
        : fullDiff,
  };
};

/**
 * Production materializer for Child Workspace isolated execution roots.
 *
 * Uses pure filesystem snapshot copies (`IsolatedSnapshotCopy`) + a sibling
 * `baseline/` source snapshot so `apps/single-workspace` never spawns native
 * child processes outside `SandboxProcessPort` while supporting exact 3-way
 * changeset diffing, Scope Guard enforcement, atomic parent merge, and
 * Parent->Child baseline synchronization across multi-Work lifecycles.
 */
export const makeProductionWorkspaceIsolationMaterializer =
  (): WorkspaceIsolationMaterializer => ({
    materialize: ({ dataDir, parentRootPath, expectedTreePath }) =>
      Effect.sync((): WorkspaceIsolationRoot => {
        const workspaceContainerDir = dirname(expectedTreePath);
        const baselineDir = baselineDirOf(expectedTreePath);
        const resolvedDataDir = resolve(dataDir);
        mkdirSync(workspaceContainerDir, { recursive: true, mode: 0o700 });
        const parentExists =
          parentRootPath.length > 0 && existsSync(parentRootPath);
        if (parentExists) {
          const resolvedParent = realpathSync(parentRootPath);
          const excludedReal = safeRealpath(resolvedDataDir) ?? resolvedDataDir;
          const containerReal =
            safeRealpath(workspaceContainerDir) ??
            resolve(workspaceContainerDir);
          mkdirSync(expectedTreePath, { recursive: true, mode: 0o700 });
          cpSync(resolvedParent, expectedTreePath, {
            recursive: true,
            verbatimSymlinks: true,
            filter: (src) => {
              const resolvedSrc = resolve(src);
              if (
                isContainedWithin(excludedReal, resolvedSrc) ||
                isContainedWithin(containerReal, resolvedSrc)
              ) {
                return false;
              }
              try {
                const stat = lstatSync(src);
                if (
                  stat.isSocket() ||
                  stat.isFIFO() ||
                  stat.isBlockDevice() ||
                  stat.isCharacterDevice()
                ) {
                  return false;
                }
                const relPath = relative(resolvedParent, resolvedSrc);
                if (isCopyIgnoredRelativePath(relPath)) {
                  return false;
                }
                const firstSegment = relPath.split("/")[0] ?? "";
                const isVenvSubtree =
                  firstSegment === ".venv" || firstSegment === "venv";
                if (stat.isSymbolicLink()) {
                  if (isVenvSubtree) {
                    return true;
                  }
                  const targetReal = safeRealpath(src);
                  if (
                    targetReal === undefined ||
                    !isContainedWithin(resolvedParent, targetReal) ||
                    isContainedWithin(excludedReal, targetReal)
                  ) {
                    return false;
                  }
                  return true;
                }
                const srcReal = safeRealpath(src);
                if (
                  srcReal === undefined ||
                  !isContainedWithin(resolvedParent, srcReal) ||
                  isContainedWithin(excludedReal, srcReal)
                ) {
                  return false;
                }
              } catch {
                return false;
              }
              return true;
            },
          });
          const baseFiles = collectRegularFiles(
            resolvedParent,
            resolvedDataDir,
          );
          mkdirSync(baselineDir, { recursive: true, mode: 0o700 });
          for (const [relPath, bytes] of baseFiles) {
            writeAtomicBytes(
              join(baselineDir, relPath),
              bytes,
              statModeOrUndefined(join(resolvedParent, relPath)),
            );
          }
          return {
            _tag: "IsolatedSnapshotCopy",
            copyPath: expectedTreePath,
            baseSnapshotDigest: computeSnapshotDigest(baseFiles),
          };
        }
        mkdirSync(expectedTreePath, { recursive: true, mode: 0o700 });
        mkdirSync(baselineDir, { recursive: true, mode: 0o700 });
        return {
          _tag: "IsolatedSnapshotCopy",
          copyPath: expectedTreePath,
          baseSnapshotDigest: computeSnapshotDigest(new Map()),
        };
      }),
  });

export const makeProductionChangesetMergePort = (deps: {
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
}): ChangesetMergePort => ({
  applyChangeset: ({
    childWorkspaceId,
    parentWorkspaceId,
    changeset,
  }): Effect.Effect<
    | { readonly _tag: "Merged" }
    | {
        readonly _tag: "Conflict";
        readonly conflictedPaths: ReadonlyArray<string>;
        readonly reason: string;
      },
    never,
    TransactionScope
  > =>
    Effect.gen(function* () {
      const childOpt = yield* Effect.match(
        deps.workspaces.findById(childWorkspaceId),
        {
          onFailure: () => Option.none(),
          onSuccess: (value) => value,
        },
      );
      const parentOpt = yield* Effect.match(
        deps.workspaces.findById(parentWorkspaceId),
        {
          onFailure: () => Option.none(),
          onSuccess: (value) => value,
        },
      );
      if (Option.isNone(childOpt) || Option.isNone(parentOpt)) {
        return {
          _tag: "Conflict" as const,
          reason: "Child or Parent Workspace record unavailable for merge",
          conflictedPaths: [],
        };
      }
      const childTreePath = resolveWorkspaceTreePath(childOpt.value);
      const parentTreePath = resolveWorkspaceTreePath(parentOpt.value);
      if (
        childTreePath === null ||
        parentTreePath === null ||
        !existsSync(childTreePath) ||
        !existsSync(parentTreePath)
      ) {
        return {
          _tag: "Conflict" as const,
          reason: "Child or Parent workspace tree missing on disk",
          conflictedPaths: [],
        };
      }

      const baselineDir = baselineDirOf(childTreePath);
      const baseFiles = collectRegularFiles(baselineDir);
      const childFiles = collectRegularFiles(childTreePath);
      const parentFiles = collectRegularFiles(parentTreePath);

      const candidatePaths = new Set<string>(changeset.changedPaths);
      for (const relPath of new Set([
        ...baseFiles.keys(),
        ...childFiles.keys(),
      ])) {
        if (!bytesEqual(baseFiles.get(relPath), childFiles.get(relPath))) {
          const normalized = normalizeWorkspaceRelativePath(relPath);
          if (normalized !== null) candidatePaths.add(normalized);
        }
      }

      const sortedChanged = [...candidatePaths].sort();
      const conflictedPaths: string[] = [];
      for (const relPath of sortedChanged) {
        const baseBytes = baseFiles.get(relPath);
        const childBytes = childFiles.get(relPath);
        const parentBytes = parentFiles.get(relPath);
        if (
          !bytesEqual(parentBytes, baseBytes) &&
          !bytesEqual(parentBytes, childBytes)
        ) {
          conflictedPaths.push(relPath);
        }
      }
      if (conflictedPaths.length > 0) {
        return {
          _tag: "Conflict" as const,
          reason:
            "Parent workspace modified overlapping file(s) after Child baseline",
          conflictedPaths,
        };
      }

      const parentReal = safeRealpath(parentTreePath);
      const baselineReal = safeRealpath(baselineDir);
      if (parentReal === undefined) {
        return {
          _tag: "Conflict" as const,
          reason: "Parent workspace root missing or invalid",
          conflictedPaths: [],
        };
      }
      for (const relPath of sortedChanged) {
        const childBytes = childFiles.get(relPath);
        const parentTarget = join(parentReal, relPath);
        const baselineTarget = join(baselineReal ?? baselineDir, relPath);
        if (hasSymlinkSegmentUnder(parentReal, parentTarget)) {
          continue;
        }
        if (
          baselineReal !== undefined &&
          hasSymlinkSegmentUnder(baselineReal, baselineTarget)
        ) {
          continue;
        }
        if (childBytes === undefined) {
          removeFileIfExists(parentTarget);
          removeFileIfExists(baselineTarget);
        } else {
          const mode = statModeOrUndefined(join(childTreePath, relPath));
          writeAtomicBytes(parentTarget, childBytes, mode);
          writeAtomicBytes(baselineTarget, childBytes, mode);
        }
      }

      return { _tag: "Merged" as const };
    }),
});

export const makeProductionChildBaselineSynchronizer =
  (): ChildWorkspaceBaselineSynchronizer => ({
    syncFromParent: ({ parentRootPath, childTreePath }) =>
      Effect.sync(() => {
        if (!existsSync(parentRootPath) || !existsSync(childTreePath)) return;
        const baselineDir = baselineDirOf(childTreePath);
        mkdirSync(baselineDir, { recursive: true, mode: 0o700 });
        const baseFiles = collectRegularFiles(baselineDir);
        const childFiles = collectRegularFiles(childTreePath);
        const parentFiles = collectRegularFiles(parentRootPath);
        const allPaths = new Set<string>([
          ...baseFiles.keys(),
          ...parentFiles.keys(),
        ]);

        for (const relPath of allPaths) {
          const baseBytes = baseFiles.get(relPath);
          const childBytes = childFiles.get(relPath);
          const parentBytes = parentFiles.get(relPath);
          // Only fast-forward paths where Child has no unmerged local edits
          if (
            bytesEqual(childBytes, baseBytes) &&
            !bytesEqual(parentBytes, baseBytes)
          ) {
            const childTarget = join(childTreePath, relPath);
            const baseTarget = join(baselineDir, relPath);
            if (parentBytes === undefined) {
              removeFileIfExists(childTarget);
              removeFileIfExists(baseTarget);
            } else {
              const mode = statModeOrUndefined(join(parentRootPath, relPath));
              writeAtomicBytes(childTarget, parentBytes, mode);
              writeAtomicBytes(baseTarget, parentBytes, mode);
            }
          }
        }
      }),
  });

export const computeChildChangesetForWorkspace = (input: {
  readonly childWorkspace: import("@arbor/domain").Workspace;
  readonly blobs?: Pick<BlobStorePortService, "put"> | undefined;
}): Effect.Effect<ChangesetDeliverable | undefined> =>
  Effect.gen(function* () {
    if (input.childWorkspace.parentWorkspaceId === null) {
      return undefined;
    }
    const childTreePath = resolveWorkspaceTreePath(input.childWorkspace);
    if (childTreePath === null || !existsSync(childTreePath)) {
      return undefined;
    }
    const computed = computeIsolatedWorkspaceChangeset({
      childTreePath,
      scope: input.childWorkspace.responsibilityScope,
    });
    const diffBlobRef =
      input.blobs === undefined
        ? `sha256:${sha256Hex(computed.diffText)}`
        : String(
            yield* input.blobs
              .put(new TextEncoder().encode(computed.diffText))
              .pipe(
                Effect.catchTag("BlobStoreError", () =>
                  Effect.succeed(
                    `sha256:${sha256Hex(computed.diffText)}` as never,
                  ),
                ),
              ),
          );
    return {
      baseSnapshotRef: computed.baseSnapshotDigest,
      headSnapshotRef: computed.headSnapshotDigest,
      changedPaths: computed.changedPaths,
      diffBlobRef,
      withinResponsibilityScope: computed.withinResponsibilityScope,
      outOfScopePaths: computed.outOfScopePaths,
    };
  });

export const buildChildChangesetForAcceptance = (input: {
  readonly childWorkspaceId: WorkspaceId;
  readonly tx: TransactionPortService;
  readonly workspaces?:
    | Pick<WorkspaceRepositoryService, "findById">
    | undefined;
  readonly blobs?: Pick<BlobStorePortService, "put"> | undefined;
}): Effect.Effect<ChangesetDeliverable | undefined> =>
  Effect.gen(function* () {
    if (input.workspaces === undefined) return undefined;
    const wsRepo = input.workspaces;
    const childWs = yield* Effect.match(
      input.tx.transact(wsRepo.findById(input.childWorkspaceId)),
      {
        onFailure: () => Option.none(),
        onSuccess: (value) => value,
      },
    );
    if (Option.isNone(childWs)) {
      return undefined;
    }
    return yield* computeChildChangesetForWorkspace({
      childWorkspace: childWs.value,
      blobs: input.blobs,
    });
  });

export const makeProductionWorkspaceIsolationCleaner =
  (): WorkspaceIsolationCleaner => ({
    cleanup: ({ dataDir, workspaceId, isolationRoot }) =>
      Effect.sync(() => {
        const treePath =
          isolationRoot?._tag === "IsolatedGitWorktree"
            ? isolationRoot.worktreePath
            : isolationRoot?._tag === "IsolatedSnapshotCopy"
              ? isolationRoot.copyPath
              : workspaceIsolationTreePath(dataDir, workspaceId);
        const containerDir = dirname(treePath);
        if (existsSync(containerDir)) {
          rmSync(containerDir, { recursive: true, force: true });
        }
      }),
  });

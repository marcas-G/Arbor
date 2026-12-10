import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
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
import {
  disposeStagedMerge,
  promoteStagedMerge,
  stageThreeWayMergeConflict,
} from "./merge-staging.js";
import {
  decodeValidUtf8,
  isLikelyBinary,
  mergeThreeWayText,
  renderUnifiedDiff,
} from "./text-diff-merge.js";

export { disposeStagedMerge, promoteStagedMerge, stageThreeWayMergeConflict };

import {
  collectFileIndex,
  computeIndexDigest,
  copyAtomicReflinkFile,
  copyTreeWithReflink,
  filesEqualByPath,
  hasSymlinkSegmentUnder,
  type IndexedFileEntry,
  readRegularFileBytes,
  removeFileIfExists,
  safeRealpath,
  writeAtomicBytes,
} from "./workspace-isolation-fs.js";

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

const statModeOrUndefined = (targetPath: string): number | undefined => {
  try {
    return lstatSync(targetPath).mode & 0o777;
  } catch {
    return undefined;
  }
};

const renderFileDiff = (
  relPath: string,
  beforeEntry: IndexedFileEntry | undefined,
  afterEntry: IndexedFileEntry | undefined,
): string => {
  const before =
    beforeEntry === undefined
      ? undefined
      : readRegularFileBytes(beforeEntry.absPath);
  const after =
    afterEntry === undefined
      ? undefined
      : readRegularFileBytes(afterEntry.absPath);
  return renderUnifiedDiff(relPath, before, after);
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
  const baseFiles = collectFileIndex(baselineDir);
  const headFiles = collectFileIndex(input.childTreePath);
  const allPaths = new Set<string>([...baseFiles.keys(), ...headFiles.keys()]);
  const changedPaths: string[] = [];
  const diffChunks: string[] = [];

  for (const rawPath of [...allPaths].sort()) {
    const normalized = normalizeWorkspaceRelativePath(rawPath);
    if (normalized === null) continue;
    const before = baseFiles.get(rawPath);
    const after = headFiles.get(rawPath);
    if (!filesEqualByPath(before, after)) {
      changedPaths.push(normalized);
      diffChunks.push(renderFileDiff(normalized, before, after));
    }
  }

  const effectiveScope = input.scope ?? DEFAULT_RESPONSIBILITY_SCOPE;
  const outOfScopePaths = outOfScopeChangedPaths(changedPaths, effectiveScope);
  const fullDiff = diffChunks.join("\n");
  return {
    baseSnapshotDigest: computeIndexDigest(baseFiles),
    headSnapshotDigest: computeIndexDigest(headFiles),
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
 * Uses CoW reflink filesystem copies (`IsolatedSnapshotCopy`) + a sibling
 * `baseline/` source snapshot and streaming path comparisons so
 * `apps/single-workspace` avoids buffering full repo contents in memory while
 * supporting exact 3-way changeset diffing, Scope Guard enforcement, atomic
 * parent merge, and Parent->Child baseline synchronization.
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
          const parentReal = realpathSync(parentRootPath);
          const excludedReal = safeRealpath(resolvedDataDir) ?? resolvedDataDir;
          const containerReal =
            safeRealpath(workspaceContainerDir) ??
            resolve(workspaceContainerDir);
          const baseSnapshotDigest = copyTreeWithReflink({
            parentReal,
            treePath: expectedTreePath,
            baselineDir,
            excludedReal,
            containerReal,
          });
          return {
            _tag: "IsolatedSnapshotCopy",
            copyPath: expectedTreePath,
            baseSnapshotDigest,
          };
        }
        mkdirSync(expectedTreePath, { recursive: true, mode: 0o700 });
        mkdirSync(baselineDir, { recursive: true, mode: 0o700 });
        return {
          _tag: "IsolatedSnapshotCopy",
          copyPath: expectedTreePath,
          baseSnapshotDigest: computeIndexDigest(new Map()),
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
      const baseFiles = collectFileIndex(baselineDir);
      const childFiles = collectFileIndex(childTreePath);
      const parentFiles = collectFileIndex(parentTreePath);

      const candidatePaths = new Set<string>(changeset.changedPaths);
      for (const relPath of new Set([
        ...baseFiles.keys(),
        ...childFiles.keys(),
      ])) {
        if (
          !filesEqualByPath(baseFiles.get(relPath), childFiles.get(relPath))
        ) {
          const normalized = normalizeWorkspaceRelativePath(relPath);
          if (normalized !== null) candidatePaths.add(normalized);
        }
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

      const sortedChanged = [...candidatePaths].sort();
      const conflictedPaths: string[] = [];
      const mergedFiles = new Map<string, Uint8Array>();
      for (const relPath of sortedChanged) {
        const parentTarget = join(parentReal, relPath);
        const baselineTarget = join(baselineReal ?? baselineDir, relPath);
        if (
          hasSymlinkSegmentUnder(parentReal, parentTarget) ||
          (baselineReal !== undefined &&
            hasSymlinkSegmentUnder(baselineReal, baselineTarget))
        ) {
          conflictedPaths.push(relPath);
          continue;
        }
        const baseEntry = baseFiles.get(relPath);
        const childEntry = childFiles.get(relPath);
        const parentEntry = parentFiles.get(relPath);
        if (
          !filesEqualByPath(parentEntry, baseEntry) &&
          !filesEqualByPath(parentEntry, childEntry)
        ) {
          if (
            baseEntry !== undefined &&
            parentEntry !== undefined &&
            childEntry !== undefined
          ) {
            const baseBytes = readRegularFileBytes(baseEntry.absPath);
            const parentBytes = readRegularFileBytes(parentEntry.absPath);
            const childBytes = readRegularFileBytes(childEntry.absPath);
            if (
              baseBytes !== undefined &&
              parentBytes !== undefined &&
              childBytes !== undefined &&
              !isLikelyBinary(baseBytes) &&
              !isLikelyBinary(parentBytes) &&
              !isLikelyBinary(childBytes)
            ) {
              const baseText = decodeValidUtf8(baseBytes);
              const parentText = decodeValidUtf8(parentBytes);
              const childText = decodeValidUtf8(childBytes);
              const merged =
                baseText !== undefined &&
                parentText !== undefined &&
                childText !== undefined
                  ? mergeThreeWayText(baseText, parentText, childText)
                  : ({ _tag: "Conflict" } as const);
              if (merged._tag === "Merged") {
                mergedFiles.set(relPath, new TextEncoder().encode(merged.text));
                continue;
              }
            }
          }
          conflictedPaths.push(relPath);
        }
      }
      if (conflictedPaths.length > 0) {
        const stagingRoot = join(dirname(childTreePath), "merge-staging");
        let conflictDetail =
          "Parent workspace modified overlapping file(s) after Child baseline";
        try {
          const staged = stageThreeWayMergeConflict({
            stagingRoot,
            baseDir: baselineDir,
            parentDir: parentReal,
            childDir: childTreePath,
            changedPaths: sortedChanged,
          });
          conflictDetail = `${conflictDetail}. ${staged.artifactSummary}`;
        } catch {
          // Preserve fail-closed conflict result even if staging fails.
        }
        return {
          _tag: "Conflict" as const,
          reason: conflictDetail,
          conflictedPaths,
        };
      }

      for (const relPath of sortedChanged) {
        const childEntry = childFiles.get(relPath);
        const parentTarget = join(parentReal, relPath);
        const baselineTarget = join(baselineReal ?? baselineDir, relPath);
        const mergedBytes = mergedFiles.get(relPath);
        if (mergedBytes !== undefined) {
          const mode =
            childEntry?.mode ?? parentFiles.get(relPath)?.mode ?? 0o644;
          writeAtomicBytes(parentTarget, mergedBytes, mode);
          if (childEntry !== undefined) {
            const childBytes = readRegularFileBytes(childEntry.absPath);
            if (childBytes !== undefined) {
              writeAtomicBytes(baselineTarget, childBytes, childEntry.mode);
            }
          }
          continue;
        }
        if (childEntry === undefined) {
          removeFileIfExists(parentTarget);
          removeFileIfExists(baselineTarget);
        } else {
          const childBytes = readRegularFileBytes(childEntry.absPath);
          if (childBytes === undefined) continue;
          writeAtomicBytes(parentTarget, childBytes, childEntry.mode);
          writeAtomicBytes(baselineTarget, childBytes, childEntry.mode);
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
        const baseFiles = collectFileIndex(baselineDir);
        const childFiles = collectFileIndex(childTreePath);
        const parentFiles = collectFileIndex(parentRootPath);
        const allPaths = new Set<string>([
          ...baseFiles.keys(),
          ...parentFiles.keys(),
        ]);

        for (const relPath of allPaths) {
          const baseEntry = baseFiles.get(relPath);
          const childEntry = childFiles.get(relPath);
          const parentEntry = parentFiles.get(relPath);
          // Only fast-forward paths where Child has no unmerged local edits
          if (
            filesEqualByPath(childEntry, baseEntry) &&
            !filesEqualByPath(parentEntry, baseEntry)
          ) {
            const childTarget = join(childTreePath, relPath);
            const baseTarget = join(baselineDir, relPath);
            if (parentEntry === undefined) {
              removeFileIfExists(childTarget);
              removeFileIfExists(baseTarget);
            } else {
              const mode =
                statModeOrUndefined(join(parentRootPath, relPath)) ??
                parentEntry.mode;
              copyAtomicReflinkFile(parentEntry.absPath, childTarget, mode);
              copyAtomicReflinkFile(parentEntry.absPath, baseTarget, mode);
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

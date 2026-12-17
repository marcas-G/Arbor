import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  ChangesetMergePort,
  ChildWorkspaceBaselineSynchronizer,
  WorkspaceIsolationCleaner,
  WorkspaceIsolationMaterializationError,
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
  workspaceIsolationBranchName,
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
import type { SqlClient } from "effect/unstable/sql/SqlClient";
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
import { syncMergedChildIsolationBaseline } from "./workspace-isolation-baseline-persist.js";

export { disposeStagedMerge, promoteStagedMerge, stageThreeWayMergeConflict };

import {
  collectFileIndex,
  computeIndexDigest,
  copyAtomicReflinkFile,
  copyTreeWithReflinkAsync,
  filesEqualByPath,
  findDangerousRootViolation,
  hasSymlinkSegmentUnder,
  type IndexedFileEntry,
  readRegularFileBytes,
  removeFileIfExists,
  safeRealpath,
  writeAtomicBytes,
} from "./workspace-isolation-fs.js";
import {
  createDetachedGitWorktree,
  detectGitRepoRootAndHead,
  gitRevParseHeadSync,
  isGitWorktreeDirectory,
  listGitWorktreeChangedPathsSync,
  readGitObjectBytesSync,
  removeGitWorktreeAsync,
  syncGitWorktreeFromParentAsync,
} from "./workspace-isolation-git.js";

const bytesEqual = (
  left: Uint8Array | undefined,
  right: Uint8Array | undefined,
): boolean => {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  if (left.byteLength !== right.byteLength) return false;
  return Buffer.compare(left, right) === 0;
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
  readonly baseCommitSha?: string | undefined;
}): ComputedIsolatedChangeset => {
  const baselineDir = baselineDirOf(input.childTreePath);
  const effectiveBaseCommit =
    input.baseCommitSha ??
    (!existsSync(baselineDir) && isGitWorktreeDirectory(input.childTreePath)
      ? gitRevParseHeadSync(input.childTreePath)
      : undefined);
  const effectiveScope = input.scope ?? DEFAULT_RESPONSIBILITY_SCOPE;

  if (effectiveBaseCommit !== undefined) {
    const candidatePaths = listGitWorktreeChangedPathsSync(
      input.childTreePath,
      effectiveBaseCommit,
    );
    const changedPaths: string[] = [];
    const diffChunks: string[] = [];
    const headDigestParts: string[] = [];

    for (const relPath of candidatePaths) {
      const before = readGitObjectBytesSync(
        input.childTreePath,
        effectiveBaseCommit,
        relPath,
      );
      const after = readRegularFileBytes(join(input.childTreePath, relPath));
      if (!bytesEqual(before, after)) {
        changedPaths.push(relPath);
        diffChunks.push(renderUnifiedDiff(relPath, before, after));
        headDigestParts.push(
          `${relPath}:${after === undefined ? "deleted" : sha256Hex(Buffer.from(after).toString("base64"))}`,
        );
      }
    }

    const outOfScopePaths = outOfScopeChangedPaths(
      changedPaths,
      effectiveScope,
    );
    const fullDiff = diffChunks.join("\n");
    return {
      baseSnapshotDigest: sha256Hex(`git:${effectiveBaseCommit}`),
      headSnapshotDigest: sha256Hex(
        `git:${effectiveBaseCommit}\n${headDigestParts.join("\n")}`,
      ),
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
  }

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

export interface ProductionWorkspaceIsolationMaterializerOptions {
  readonly maxSnapshotFiles?: number | undefined;
  readonly maxSnapshotBytes?: number | undefined;
}

/**
 * Production materializer for Child Workspace isolated execution roots.
 *
 * Primary path for Git repositories: creates a detached `IsolatedGitWorktree`
 * asynchronously without duplicating the repository into a `baseline/` copy.
 * Fallback for non-Git directories: creates an async, bounded CoW reflink
 * `IsolatedSnapshotCopy` guarded against dangerous host roots and runaway
 * file/byte budgets.
 */
export const makeProductionWorkspaceIsolationMaterializer = (
  options?: ProductionWorkspaceIsolationMaterializerOptions,
): WorkspaceIsolationMaterializer => ({
  materialize: ({ dataDir, workspaceId, parentRootPath, expectedTreePath }) =>
    Effect.tryPromise({
      try: async (): Promise<WorkspaceIsolationRoot> => {
        const workspaceContainerDir = dirname(expectedTreePath);
        const baselineDir = baselineDirOf(expectedTreePath);
        const resolvedDataDir = resolve(dataDir);
        const parentExists =
          parentRootPath.length > 0 && existsSync(parentRootPath);
        if (parentExists) {
          const parentReal = await realpath(parentRootPath);
          const violation = findDangerousRootViolation(parentReal);
          if (violation !== undefined) {
            throw new Error(violation);
          }
          const detectedGit = await detectGitRepoRootAndHead(parentReal);
          if (detectedGit !== undefined) {
            await createDetachedGitWorktree({
              repoRoot: detectedGit.repoRoot,
              worktreePath: expectedTreePath,
              headSha: detectedGit.headSha,
              sourcePath: parentReal,
            });
            return {
              _tag: "IsolatedGitWorktree",
              worktreePath: expectedTreePath,
              branchName: workspaceIsolationBranchName(workspaceId),
              baseCommitSha: detectedGit.headSha,
            };
          }
          await mkdir(workspaceContainerDir, { recursive: true, mode: 0o700 });
          const excludedReal = safeRealpath(resolvedDataDir) ?? resolvedDataDir;
          const containerReal =
            safeRealpath(workspaceContainerDir) ??
            resolve(workspaceContainerDir);
          const baseSnapshotDigest = await copyTreeWithReflinkAsync({
            parentReal,
            treePath: expectedTreePath,
            baselineDir,
            excludedReal,
            containerReal,
            maxFiles: options?.maxSnapshotFiles,
            maxBytes: options?.maxSnapshotBytes,
          });
          return {
            _tag: "IsolatedSnapshotCopy",
            copyPath: expectedTreePath,
            baseSnapshotDigest,
          };
        }
        await mkdir(expectedTreePath, { recursive: true, mode: 0o700 });
        await mkdir(baselineDir, { recursive: true, mode: 0o700 });
        return {
          _tag: "IsolatedSnapshotCopy",
          copyPath: expectedTreePath,
          baseSnapshotDigest: computeIndexDigest(new Map()),
        };
      },
      catch: (error): WorkspaceIsolationMaterializationError => ({
        _tag: "WorkspaceIsolationMaterializationFailed",
        reason: error instanceof Error ? error.message : String(error),
      }),
    }),
});

export const makeProductionChangesetMergePort = (deps: {
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly sql?: SqlClient | undefined;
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
      const gitBaseCommit =
        childOpt.value.isolationRoot?._tag === "IsolatedGitWorktree"
          ? childOpt.value.isolationRoot.baseCommitSha
          : !existsSync(baselineDir) && isGitWorktreeDirectory(childTreePath)
            ? gitRevParseHeadSync(childTreePath)
            : undefined;

      const parentReal = safeRealpath(parentTreePath);
      if (parentReal === undefined) {
        return {
          _tag: "Conflict" as const,
          reason: "Parent workspace root missing or invalid",
          conflictedPaths: [],
        };
      }

      if (gitBaseCommit !== undefined) {
        const candidatePaths = new Set<string>(changeset.changedPaths);
        for (const relPath of listGitWorktreeChangedPathsSync(
          childTreePath,
          gitBaseCommit,
        )) {
          candidatePaths.add(relPath);
        }
        const sortedChanged = [...candidatePaths].sort();
        const conflictedPaths: string[] = [];
        const mergedFiles = new Map<string, Uint8Array>();

        for (const relPath of sortedChanged) {
          const parentTarget = join(parentReal, relPath);
          if (hasSymlinkSegmentUnder(parentReal, parentTarget)) {
            conflictedPaths.push(relPath);
            continue;
          }
          const baseBytes = readGitObjectBytesSync(
            childTreePath,
            gitBaseCommit,
            relPath,
          );
          const childBytes = readRegularFileBytes(join(childTreePath, relPath));
          const parentBytes = readRegularFileBytes(parentTarget);
          if (
            !bytesEqual(parentBytes, baseBytes) &&
            !bytesEqual(parentBytes, childBytes)
          ) {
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
              readBaseText: (rel) => {
                const bytes = readGitObjectBytesSync(
                  childTreePath,
                  gitBaseCommit,
                  rel,
                );
                if (bytes === undefined || isLikelyBinary(bytes)) {
                  return undefined;
                }
                return decodeValidUtf8(bytes);
              },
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
          const parentTarget = join(parentReal, relPath);
          const childTarget = join(childTreePath, relPath);
          const mergedBytes = mergedFiles.get(relPath);
          if (mergedBytes !== undefined) {
            const mode =
              statModeOrUndefined(childTarget) ??
              statModeOrUndefined(parentTarget) ??
              0o644;
            writeAtomicBytes(parentTarget, mergedBytes, mode);
            continue;
          }
          const childBytes = readRegularFileBytes(childTarget);
          if (childBytes === undefined) {
            removeFileIfExists(parentTarget);
          } else {
            const mode = statModeOrUndefined(childTarget) ?? 0o644;
            writeAtomicBytes(parentTarget, childBytes, mode);
          }
        }
        if (deps.sql !== undefined) {
          yield* syncMergedChildIsolationBaseline({
            child: childOpt.value,
            headSnapshotRef: changeset.headSnapshotRef,
            sql: deps.sql,
          });
        }
        return { _tag: "Merged" as const };
      }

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

      const baselineReal = safeRealpath(baselineDir);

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

      if (deps.sql !== undefined) {
        yield* syncMergedChildIsolationBaseline({
          child: childOpt.value,
          headSnapshotRef: changeset.headSnapshotRef,
          sql: deps.sql,
        });
      }
      return { _tag: "Merged" as const };
    }),
});

export const makeProductionChildBaselineSynchronizer =
  (): ChildWorkspaceBaselineSynchronizer => ({
    syncFromParent: ({ parentRootPath, childTreePath }) =>
      Effect.promise(async () => {
        if (!existsSync(parentRootPath) || !existsSync(childTreePath)) return;
        const baselineDir = baselineDirOf(childTreePath);
        if (!existsSync(baselineDir) && isGitWorktreeDirectory(childTreePath)) {
          await syncGitWorktreeFromParentAsync({
            parentRootPath,
            childTreePath,
          });
          return;
        }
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
      ...(input.childWorkspace.isolationRoot?._tag === "IsolatedGitWorktree"
        ? { baseCommitSha: input.childWorkspace.isolationRoot.baseCommitSha }
        : {}),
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
      Effect.promise(async () => {
        const treePath =
          isolationRoot?._tag === "IsolatedGitWorktree"
            ? isolationRoot.worktreePath
            : isolationRoot?._tag === "IsolatedSnapshotCopy"
              ? isolationRoot.copyPath
              : workspaceIsolationTreePath(dataDir, workspaceId);
        if (
          isolationRoot?._tag === "IsolatedGitWorktree" ||
          isGitWorktreeDirectory(treePath)
        ) {
          await removeGitWorktreeAsync(treePath).catch(() => undefined);
        }
        const containerDir = dirname(treePath);
        if (existsSync(containerDir)) {
          await rm(containerDir, { recursive: true, force: true }).catch(
            () => undefined,
          );
        }
      }),
  });

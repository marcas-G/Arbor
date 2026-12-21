import { createHash } from "node:crypto";
import { existsSync, lstatSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { normalizeWorkspaceRelativePath } from "@arbor/domain";
import {
  TrustedLocalProcessPort,
  type TrustedLocalProcessRequest,
} from "@arbor/ports";
import { TrustedLocalProcessPortLive } from "@arbor/sandbox-local";
import { Effect } from "effect";
import {
  makeGitObjectLookup,
  readTreeRecursive,
  resolveGitDirs,
  resolveHeadOid,
} from "../runtime/git-pack-reader.js";
import {
  collectFileIndex,
  isSourceIgnoredRelativePath,
  readRegularFileBytes,
  safeRealpath,
} from "./workspace-isolation-fs.js";

const GIT_SHA_RE = /^[0-9a-f]{40,}$/iu;
const DEFAULT_GIT_TIMEOUT_MS = 30_000;

const buildGitProcessRequest = (
  cwdRoot: string,
  args: ReadonlyArray<string>,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): TrustedLocalProcessRequest => ({
  policy: {
    kind: "TrustedLocalUnconfinedRuntimePolicy",
    executionId: "exe_workspace_isolation" as never,
    episodeBinding: {
      _tag: "WorkEpisode",
      workId: "work_workspace_isolation" as never,
      targetWorkRevision: 0 as never,
    },
    sandboxHandleId: "sbx_workspace_isolation_git",
    policyRevision: 1,
    profile: "FullAccess",
    providerId: "TrustedLocal",
    providerVersion: "builtin-v1",
    capabilityRevision: "builtin-v1",
    boundary: "TrustedLocal",
    trustedRuntimeIdentity: "TrustedLocal",
    trustedRuntimeVersion: "builtin-v1",
    networkBoundary: "Unconfined",
    policyDigest: "0".repeat(64),
    admittedMounts: [
      { ref: "workspace", rootPath: cwdRoot, access: "ReadWrite" },
    ],
    environmentAllowlist: [
      "PATH",
      "HOME",
      "USER",
      "LANG",
      "LC_ALL",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
    ],
    limits: {
      wallTimeMs: timeoutMs,
      stdoutBytes: 4 * 1024 * 1024,
      stderrBytes: 1024 * 1024,
      processCount: 16,
      memoryBytes: 512 * 1024 * 1024,
      cpuTimeMs: timeoutMs,
    },
    auditRefs: ["workspace-isolation-git"],
  },
  handle: {
    handleId: "sbx_workspace_isolation_git",
    rootPath: cwdRoot,
    mounts: [
      {
        ref: "workspace",
        rootPath: cwdRoot,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "FileTree", path: cwdRoot },
        },
        access: "ReadWrite",
      },
    ],
    writableRegions: [],
  },
  executable: "git",
  args: ["-c", "core.hooksPath=/dev/null", ...args],
  cwd: { mount: "workspace", path: "." },
  timeoutMs,
  ambientEnvironment: process.env,
});

const runGitAsync = async (
  cwd: string,
  args: ReadonlyArray<string>,
): Promise<
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly stderr: string }
> => {
  const cwdReal = safeRealpath(cwd) ?? resolve(cwd);
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const port = yield* TrustedLocalProcessPort;
      return yield* port.run(buildGitProcessRequest(cwdReal, args));
    }).pipe(Effect.provide(TrustedLocalProcessPortLive)),
  );
  if (
    outcome._tag === "Completed" &&
    outcome.exitCode === 0 &&
    !outcome.timedOut
  ) {
    return { ok: true, stdout: outcome.stdout };
  }
  return {
    ok: false,
    stderr:
      outcome._tag === "Completed"
        ? outcome.stderr.trim() || `git exited with code ${outcome.exitCode}`
        : outcome._tag,
  };
};

export interface DetectedGitRepo {
  readonly repoRoot: string;
  readonly headSha: string;
}

/**
 * Detect whether `parentReal` is itself the top-level directory of a Git
 * repository with a valid `HEAD` commit.
 *
 * Refuses to attach to an ancestor Git repository when `parentReal` is a
 * subdirectory of a larger repo.
 */
export const detectGitRepoRootAndHead = async (
  parentReal: string,
): Promise<DetectedGitRepo | undefined> => {
  const toplevelRes = await runGitAsync(parentReal, [
    "rev-parse",
    "--show-toplevel",
  ]);
  if (!toplevelRes.ok) return undefined;
  const toplevelReal = safeRealpath(toplevelRes.stdout.trim());
  if (toplevelReal === undefined || toplevelReal !== parentReal) {
    return undefined;
  }
  const headRes = await runGitAsync(parentReal, [
    "rev-parse",
    "--verify",
    "HEAD",
  ]);
  if (!headRes.ok) return undefined;
  const headSha = headRes.stdout.trim();
  if (!GIT_SHA_RE.test(headSha)) return undefined;
  return { repoRoot: parentReal, headSha };
};

export const createDetachedGitWorktree = async (input: {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly headSha: string;
  readonly sourcePath?: string;
}): Promise<void> => {
  const containerDir = dirname(input.worktreePath);
  await mkdir(containerDir, { recursive: true, mode: 0o700 });
  if (existsSync(input.worktreePath)) {
    await runGitAsync(input.repoRoot, [
      "worktree",
      "remove",
      "--force",
      input.worktreePath,
    ]);
    await rm(input.worktreePath, { recursive: true, force: true });
  }
  await rm(join(containerDir, "baseline"), { recursive: true, force: true });
  const addRes = await runGitAsync(input.repoRoot, [
    "worktree",
    "add",
    "--detach",
    input.worktreePath,
    input.headSha,
  ]);
  if (!addRes.ok) {
    throw new Error(
      `Failed to create git worktree at "${input.worktreePath}": ${addRes.stderr}`,
    );
  }
  const sourcePath = input.sourcePath ?? input.repoRoot;
  const quietDiff = await runGitAsync(sourcePath, [
    "diff",
    "--quiet",
    input.headSha,
  ]);
  if (!quietDiff.ok) {
    const patchFilePath = join(
      containerDir,
      `.arbor-parent-diff-${process.pid}-${Date.now()}.patch`,
    );
    try {
      const diffRes = await runGitAsync(sourcePath, [
        "diff",
        "--binary",
        `--output=${patchFilePath}`,
        input.headSha,
      ]);
      if (
        diffRes.ok &&
        existsSync(patchFilePath) &&
        statSync(patchFilePath).size > 0
      ) {
        const applyRes = await runGitAsync(input.worktreePath, [
          "apply",
          "--whitespace=nowarn",
          patchFilePath,
        ]);
        if (!applyRes.ok) {
          throw new Error(
            `Failed to apply uncommitted parent diff into "${input.worktreePath}": ${applyRes.stderr}`,
          );
        }
      }
    } finally {
      await rm(patchFilePath, { force: true });
    }
  }
};

export const isGitWorktreeDirectory = (dirPath: string): boolean => {
  try {
    return lstatSync(join(dirPath, ".git")).isFile();
  } catch {
    return false;
  }
};

export const gitRevParseHeadSync = (
  worktreePath: string,
): string | undefined => {
  const dirs = resolveGitDirs(worktreePath);
  if (dirs === null) return undefined;
  const oid = resolveHeadOid(dirs.gitDir, dirs.commonDir);
  return oid !== null && GIT_SHA_RE.test(oid) ? oid : undefined;
};

const readCommitTreeMapSync = (
  worktreePath: string,
  commitSha: string,
): {
  readonly files: Map<string, string>;
  readonly readObject: ReturnType<typeof makeGitObjectLookup>;
} | null => {
  const dirs = resolveGitDirs(worktreePath);
  if (dirs === null) return null;
  const readObject = makeGitObjectLookup(dirs.commonDir);
  const commitObj = readObject(commitSha);
  if (commitObj === null || commitObj.type !== "commit") return null;
  const commitText = Buffer.from(commitObj.body).toString("utf8");
  const treeMatch = /^tree\s+([0-9a-f]{40})$/mu.exec(commitText);
  const treeOid = treeMatch?.[1];
  if (treeOid === undefined) return null;
  const files = new Map<string, string>();
  readTreeRecursive(readObject, treeOid, "", files);
  return { files, readObject };
};

const computeGitBlobSha1 = (bytes: Uint8Array): string => {
  const hash = createHash("sha1");
  hash.update(`blob ${bytes.byteLength}\0`);
  hash.update(bytes);
  return hash.digest("hex");
};

export const listGitWorktreeChangedPathsSync = (
  worktreePath: string,
  baseCommitSha: string,
): ReadonlyArray<string> => {
  const commitTree = readCommitTreeMapSync(worktreePath, baseCommitSha);
  if (commitTree === null) return [];
  const workingFiles = collectFileIndex(worktreePath);
  const allPaths = new Set<string>([
    ...commitTree.files.keys(),
    ...workingFiles.keys(),
  ]);
  const changed = new Set<string>();

  for (const rawPath of allPaths) {
    const rel = normalizeWorkspaceRelativePath(rawPath);
    if (rel === null || isSourceIgnoredRelativePath(rel)) continue;
    const baseOid = commitTree.files.get(rawPath);
    const workingEntry = workingFiles.get(rawPath);
    if (baseOid === undefined || workingEntry === undefined) {
      changed.add(rel);
      continue;
    }
    const workingBytes = readRegularFileBytes(workingEntry.absPath);
    if (workingBytes === undefined) {
      changed.add(rel);
      continue;
    }
    if (computeGitBlobSha1(workingBytes) !== baseOid) {
      changed.add(rel);
    }
  }
  return [...changed].sort();
};

export const readGitObjectBytesSync = (
  worktreePath: string,
  commitSha: string,
  relPath: string,
): Uint8Array | undefined => {
  const commitTree = readCommitTreeMapSync(worktreePath, commitSha);
  if (commitTree === null) return undefined;
  const blobOid = commitTree.files.get(relPath);
  if (blobOid === undefined) return undefined;
  const blob = commitTree.readObject(blobOid);
  return blob?.type === "blob" ? blob.body : undefined;
};

export const removeGitWorktreeAsync = async (
  worktreePath: string,
): Promise<void> => {
  if (!existsSync(worktreePath)) return;
  const dirs = resolveGitDirs(worktreePath);
  if (dirs !== null) {
    const repoCwd = dirname(dirs.commonDir);
    if (existsSync(repoCwd)) {
      await runGitAsync(repoCwd, [
        "worktree",
        "remove",
        "--force",
        worktreePath,
      ]);
      await runGitAsync(repoCwd, ["worktree", "prune"]);
    }
  }
};

export const syncGitWorktreeFromParentAsync = async (input: {
  readonly parentRootPath: string;
  readonly childTreePath: string;
}): Promise<void> => {
  const parentHead = gitRevParseHeadSync(input.parentRootPath);
  const childHead = gitRevParseHeadSync(input.childTreePath);
  if (
    parentHead === undefined ||
    childHead === undefined ||
    parentHead === childHead
  ) {
    return;
  }
  const statusRes = await runGitAsync(input.childTreePath, [
    "status",
    "--porcelain",
  ]);
  if (statusRes.ok && statusRes.stdout.trim().length === 0) {
    await runGitAsync(input.childTreePath, [
      "checkout",
      "--detach",
      parentHead,
    ]);
  }
};

/**
 * After a child `IsolatedGitWorktree`'s changes have been merged into its
 * parent workspace, snapshot/commit any remaining working-tree changes inside
 * the isolated child worktree and return its updated HEAD commit SHA so the
 * child's persisted `isolationRoot.baseCommitSha` advances cleanly and
 * subsequent `/diff` / `merge-to-parent` calls see 0 unmerged changes.
 */
export const advanceGitWorktreeBaselineAsync = async (
  worktreePath: string,
): Promise<string | undefined> => {
  if (!existsSync(worktreePath) || !isGitWorktreeDirectory(worktreePath)) {
    return undefined;
  }
  const statusRes = await runGitAsync(worktreePath, ["status", "--porcelain"]);
  if (statusRes.ok && statusRes.stdout.trim().length > 0) {
    const addRes = await runGitAsync(worktreePath, ["add", "-A"]);
    if (!addRes.ok) return undefined;
    const commitRes = await runGitAsync(worktreePath, [
      "-c",
      "user.name=Arbor Workspace",
      "-c",
      "user.email=arbor@localhost",
      "commit",
      "--no-verify",
      "-m",
      "arbor: sync child baseline after merge to parent",
    ]);
    if (!commitRes.ok) {
      // If commit failed because nothing remained staged, still inspect HEAD.
      const recheck = await runGitAsync(worktreePath, [
        "status",
        "--porcelain",
      ]);
      if (!recheck.ok || recheck.stdout.trim().length > 0) {
        return undefined;
      }
    }
  }
  return gitRevParseHeadSync(worktreePath);
};

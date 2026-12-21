import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  normalizeProtectedRelativeSegments,
  parseGitConfigProtectedMetadata,
} from "@arbor/domain";
import type { ProtectedPlaceholderCleanupEntry } from "./types.js";

const MAX_GIT_CONFIG_BYTES = 64 * 1024;
const MAX_GIT_CONFIG_FILES = 8;
const MAX_SUBMODULE_DEPTH = 6;
const MAX_SUBMODULE_DIRS = 64;

let cachedEmptyPlaceholderFile: string | undefined;
const activePlaceholderRefcounts = new Map<string, number>();

const isWithin = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
};

export const readRegularTextNoFollow = (
  filePath: string,
  maxBytes = 4096,
): string | undefined => {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = readSync(
        fd,
        buffer,
        offset,
        buffer.length - offset,
        null,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
};

/**
 * Lazily allocate a process-local 0-byte regular file (mode 0444) used as a
 * read-only bind source for absent protected files such as `.git/config.worktree`.
 * Using a regular file avoids the `MS_NODEV` `EACCES` error that occurs when
 * bind-mounting `/dev/null` inside `--unshare-user`.
 */
export const ensureProtectedEmptyPlaceholderFile = (): string => {
  if (cachedEmptyPlaceholderFile !== undefined) {
    try {
      const info = lstatSync(cachedEmptyPlaceholderFile);
      if (info.isFile() && !info.isSymbolicLink() && info.size === 0) {
        return cachedEmptyPlaceholderFile;
      }
    } catch {
      cachedEmptyPlaceholderFile = undefined;
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "arbor-bwrap-ro-"));
  const filePath = join(dir, "empty");
  writeFileSync(filePath, "", { mode: 0o444 });
  chmodSync(filePath, 0o444);
  cachedEmptyPlaceholderFile = realpathSync.native(filePath);
  return cachedEmptyPlaceholderFile;
};

/**
 * Acquire refcounted cleanup ownership for host-side placeholder mountpoints
 * that did not exist before `bwrap` started. Returns a release function that
 * removes empty placeholders once the last concurrent sandbox run finishes.
 */
export const acquireProtectedPlaceholderCleanupLease = (
  entries: ReadonlyArray<ProtectedPlaceholderCleanupEntry> | undefined,
): (() => void) => {
  if (entries === undefined || entries.length === 0) return () => {};
  const acquired: ProtectedPlaceholderCleanupEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.hostPath)) continue;
    seen.add(entry.hostPath);
    const current = activePlaceholderRefcounts.get(entry.hostPath) ?? 0;
    if (current > 0) {
      activePlaceholderRefcounts.set(entry.hostPath, current + 1);
      acquired.push(entry);
      continue;
    }
    try {
      lstatSync(entry.hostPath);
      // Already existed before this sandbox run — never delete it.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        activePlaceholderRefcounts.set(entry.hostPath, 1);
        acquired.push(entry);
      }
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    // Remove deepest paths first so empty child directories are removed before
    // any empty parent directories that bwrap also had to mkdir.
    const ordered = [...acquired].sort(
      (left, right) => right.hostPath.length - left.hostPath.length,
    );
    for (const entry of ordered) {
      const remaining =
        (activePlaceholderRefcounts.get(entry.hostPath) ?? 1) - 1;
      if (remaining > 0) {
        activePlaceholderRefcounts.set(entry.hostPath, remaining);
        continue;
      }
      activePlaceholderRefcounts.delete(entry.hostPath);
      try {
        const info = lstatSync(entry.hostPath);
        if (entry.kind === "file") {
          if (info.isFile() && !info.isSymbolicLink() && info.size === 0) {
            unlinkSync(entry.hostPath);
          }
        } else if (info.isDirectory() && !info.isSymbolicLink()) {
          rmdirSync(entry.hostPath);
        }
      } catch {
        // Already absent or populated concurrently by host user — leave intact.
      }
    }
  };
};

interface OverlayAccumulator {
  readonly argvArgs: string[];
  readonly cleanupPaths: ProtectedPlaceholderCleanupEntry[];
  readonly seenSandboxPaths: Set<string>;
  readonly coveredRoDirs: string[];
  readonly emptyPlaceholderFile: string;
}

const isCoveredByRoDir = (
  acc: OverlayAccumulator,
  sandboxPath: string,
): boolean =>
  acc.coveredRoDirs.some(
    (roDir) => sandboxPath === roDir || sandboxPath.startsWith(`${roDir}/`),
  );

const recordMissingDirChain = (
  acc: OverlayAccumulator,
  rootBoundary: string,
  hostDirPath: string,
): void => {
  let cursor = hostDirPath;
  while (cursor !== rootBoundary && isWithin(rootBoundary, cursor)) {
    try {
      lstatSync(cursor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") break;
      acc.cleanupPaths.push({ hostPath: cursor, kind: "dir" });
      cursor = dirname(cursor);
    }
  }
};

type OverlayFailure = {
  readonly _tag: "Unavailable";
  readonly failureCode: "ProtectedPathSymlinkInvalid";
};

const addProtectedOverlay = (
  acc: OverlayAccumulator,
  input: {
    readonly rootBoundary: string;
    readonly sandboxRoot: string;
    readonly hostPath: string;
    readonly sandboxPath: string;
    readonly absentKind: "dir" | "file";
  },
): OverlayFailure | undefined => {
  if (
    acc.seenSandboxPaths.has(input.sandboxPath) ||
    isCoveredByRoDir(acc, input.sandboxPath)
  ) {
    return undefined;
  }
  let info: ReturnType<typeof lstatSync> | undefined;
  try {
    info = lstatSync(input.hostPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        _tag: "Unavailable",
        failureCode: "ProtectedPathSymlinkInvalid",
      };
    }
  }
  if (info === undefined) {
    acc.seenSandboxPaths.add(input.sandboxPath);
    if (input.absentKind === "dir") {
      acc.argvArgs.push(
        "--tmpfs",
        input.sandboxPath,
        "--remount-ro",
        input.sandboxPath,
      );
      acc.coveredRoDirs.push(input.sandboxPath);
      recordMissingDirChain(acc, input.rootBoundary, input.hostPath);
    } else {
      acc.argvArgs.push(
        "--ro-bind",
        acc.emptyPlaceholderFile,
        input.sandboxPath,
      );
      acc.cleanupPaths.push({ hostPath: input.hostPath, kind: "file" });
    }
    return undefined;
  }
  if (info.isSymbolicLink()) {
    let resolvedTarget: string;
    try {
      resolvedTarget = realpathSync.native(input.hostPath);
    } catch {
      return {
        _tag: "Unavailable",
        failureCode: "ProtectedPathSymlinkInvalid",
      };
    }
    if (!isWithin(input.rootBoundary, resolvedTarget)) {
      return {
        _tag: "Unavailable",
        failureCode: "ProtectedPathSymlinkInvalid",
      };
    }
    const targetRel = relative(input.rootBoundary, resolvedTarget)
      .split(sep)
      .join("/");
    const targetSandboxPath =
      targetRel.length === 0
        ? input.sandboxRoot
        : `${input.sandboxRoot}/${targetRel}`;
    const targetIsDir = lstatSync(resolvedTarget).isDirectory();
    if (
      targetSandboxPath !== input.sandboxRoot &&
      !acc.seenSandboxPaths.has(targetSandboxPath) &&
      !isCoveredByRoDir(acc, targetSandboxPath)
    ) {
      acc.seenSandboxPaths.add(targetSandboxPath);
      acc.argvArgs.push("--ro-bind", resolvedTarget, targetSandboxPath);
      if (targetIsDir) acc.coveredRoDirs.push(targetSandboxPath);
    }
    acc.seenSandboxPaths.add(input.sandboxPath);
    acc.argvArgs.push("--ro-bind", resolvedTarget, input.sandboxPath);
    if (targetIsDir) acc.coveredRoDirs.push(input.sandboxPath);
    return undefined;
  }
  acc.seenSandboxPaths.add(input.sandboxPath);
  acc.argvArgs.push("--ro-bind", input.hostPath, input.sandboxPath);
  if (info.isDirectory()) {
    acc.coveredRoDirs.push(input.sandboxPath);
  }
  return undefined;
};

const collectConfiguredHooksPaths = (input: {
  readonly canonicalRoot: string;
  readonly gitDirs: ReadonlyArray<string>;
}): ReadonlyArray<ReadonlyArray<string>> => {
  const allowedRoots = [input.canonicalRoot, ...input.gitDirs];
  const queue: string[] = [];
  for (const dir of input.gitDirs) {
    queue.push(resolve(dir, "config"));
    queue.push(resolve(dir, "config.worktree"));
  }
  const visited = new Set<string>();
  const prefixes: Array<ReadonlyArray<string>> = [];
  const seenKeys = new Set<string>();

  while (queue.length > 0 && visited.size < MAX_GIT_CONFIG_FILES) {
    const filePath = queue.shift() as string;
    if (visited.has(filePath)) continue;
    visited.add(filePath);
    const content = readRegularTextNoFollow(filePath, MAX_GIT_CONFIG_BYTES);
    if (content === undefined) continue;
    const parsed = parseGitConfigProtectedMetadata(content);
    for (const rawHooksPath of parsed.hooksPaths) {
      const candidate = isAbsolute(rawHooksPath)
        ? resolve(rawHooksPath)
        : resolve(input.canonicalRoot, rawHooksPath);
      if (isWithin(input.canonicalRoot, candidate)) {
        const rel = relative(input.canonicalRoot, candidate)
          .split(sep)
          .join("/");
        const segs = normalizeProtectedRelativeSegments(rel);
        if (segs !== undefined && segs.length > 0) {
          const key = segs.join("/");
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            prefixes.push(segs);
          }
        }
      }
    }
    const baseDir = dirname(filePath);
    for (const includeRel of parsed.includePaths) {
      if (includeRel.startsWith("~")) continue;
      const resolvedInclude = resolve(baseDir, includeRel);
      if (
        !visited.has(resolvedInclude) &&
        allowedRoots.some((root) => isWithin(root, resolvedInclude))
      ) {
        queue.push(resolvedInclude);
      }
    }
  }
  return prefixes;
};

const protectGitDirControls = (
  acc: OverlayAccumulator,
  input: {
    readonly rootBoundary: string;
    readonly sandboxRoot: string;
    readonly hostGitDir: string;
    readonly sandboxGitDir: string;
    readonly includeMainConfig: boolean;
  },
): OverlayFailure | undefined => {
  const dirTargets = ["hooks", "info"] as const;
  for (const name of dirTargets) {
    const err = addProtectedOverlay(acc, {
      rootBoundary: input.rootBoundary,
      sandboxRoot: input.sandboxRoot,
      hostPath: join(input.hostGitDir, name),
      sandboxPath: `${input.sandboxGitDir}/${name}`,
      absentKind: "dir",
    });
    if (err !== undefined) return err;
  }

  const requiredFiles = input.includeMainConfig
    ? (["config", "config.worktree"] as const)
    : (["config.worktree"] as const);
  for (const name of requiredFiles) {
    const err = addProtectedOverlay(acc, {
      rootBoundary: input.rootBoundary,
      sandboxRoot: input.sandboxRoot,
      hostPath: join(input.hostGitDir, name),
      sandboxPath: `${input.sandboxGitDir}/${name}`,
      absentKind: "file",
    });
    if (err !== undefined) return err;
  }

  // Also protect any additional existing `.git/config*` files (e.g. config.local).
  try {
    for (const entry of readdirSync(input.hostGitDir)) {
      if (!entry.startsWith("config")) continue;
      const err = addProtectedOverlay(acc, {
        rootBoundary: input.rootBoundary,
        sandboxRoot: input.sandboxRoot,
        hostPath: join(input.hostGitDir, entry),
        sandboxPath: `${input.sandboxGitDir}/${entry}`,
        absentKind: "file",
      });
      if (err !== undefined) return err;
    }
  } catch {
    // Directory unreadable or absent — handled by required overlays above.
  }
  return undefined;
};

const protectWorktreesAndSubmodules = (
  acc: OverlayAccumulator,
  input: {
    readonly rootBoundary: string;
    readonly sandboxRoot: string;
    readonly hostGitDir: string;
    readonly sandboxGitDir: string;
  },
): OverlayFailure | undefined => {
  // Protect `.git/worktrees/*/config.worktree` (and hooks/info inside each).
  const worktreesDir = join(input.hostGitDir, "worktrees");
  try {
    const wtInfo = lstatSync(worktreesDir);
    if (wtInfo.isDirectory() && !wtInfo.isSymbolicLink()) {
      for (const name of readdirSync(worktreesDir).sort()) {
        const hostWt = join(worktreesDir, name);
        try {
          const entryInfo = lstatSync(hostWt);
          if (!entryInfo.isDirectory() || entryInfo.isSymbolicLink()) continue;
        } catch {
          continue;
        }
        const err = protectGitDirControls(acc, {
          rootBoundary: input.rootBoundary,
          sandboxRoot: input.sandboxRoot,
          hostGitDir: hostWt,
          sandboxGitDir: `${input.sandboxGitDir}/worktrees/${name}`,
          includeMainConfig: false,
        });
        if (err !== undefined) return err;
      }
    }
  } catch {
    // No `.git/worktrees` directory.
  }

  // Protect `.git/modules/**` submodule hooks, config*, and info recursively.
  const modulesRoot = join(input.hostGitDir, "modules");
  let submoduleCount = 0;
  const walkModules = (
    hostDir: string,
    sandboxDir: string,
    depth: number,
  ): OverlayFailure | undefined => {
    if (depth > MAX_SUBMODULE_DEPTH || submoduleCount >= MAX_SUBMODULE_DIRS) {
      return undefined;
    }
    let entries: string[];
    try {
      entries = readdirSync(hostDir).sort();
    } catch {
      return undefined;
    }
    const looksLikeGitDir =
      entries.includes("HEAD") ||
      entries.includes("config") ||
      entries.includes("hooks") ||
      entries.includes("objects");
    if (looksLikeGitDir) {
      submoduleCount += 1;
      const err = protectGitDirControls(acc, {
        rootBoundary: input.rootBoundary,
        sandboxRoot: input.sandboxRoot,
        hostGitDir: hostDir,
        sandboxGitDir: sandboxDir,
        includeMainConfig: true,
      });
      if (err !== undefined) return err;
    }
    for (const entry of entries) {
      if (looksLikeGitDir && entry !== "modules") {
        continue;
      }
      const childHost = join(hostDir, entry);
      try {
        const childInfo = lstatSync(childHost);
        if (!childInfo.isDirectory() || childInfo.isSymbolicLink()) continue;
      } catch {
        continue;
      }
      const err = walkModules(childHost, `${sandboxDir}/${entry}`, depth + 1);
      if (err !== undefined) return err;
    }
    return undefined;
  };
  try {
    const modInfo = lstatSync(modulesRoot);
    if (modInfo.isDirectory() && !modInfo.isSymbolicLink()) {
      const err = walkModules(modulesRoot, `${input.sandboxGitDir}/modules`, 0);
      if (err !== undefined) return err;
    }
  } catch {
    // No `.git/modules` directory.
  }
  return undefined;
};

const resolveWorktreeLinkedGitDirs = (mountRoot: string): string[] => {
  const dotGitPath = resolve(mountRoot, ".git");
  const raw = readRegularTextNoFollow(dotGitPath);
  if (raw === undefined) return [];
  const match = /^gitdir:\s*(.+)$/mu.exec(raw);
  const target = match?.[1]?.trim();
  if (target === undefined || target.length === 0) return [];
  try {
    const canonicalGitDir = realpathSync.native(resolve(mountRoot, target));
    if (!lstatSync(canonicalGitDir).isDirectory()) return [];
    const worktreesParent = dirname(canonicalGitDir);
    if (basename(worktreesParent) !== "worktrees") return [];
    const backRaw = readRegularTextNoFollow(
      resolve(canonicalGitDir, "gitdir"),
    )?.trim();
    if (backRaw === undefined || backRaw.length === 0) return [];
    const resolvedBack = realpathSync.native(resolve(canonicalGitDir, backRaw));
    if (resolvedBack !== realpathSync.native(dotGitPath)) return [];
    const parentGitDir = realpathSync.native(dirname(worktreesParent));
    if (
      !lstatSync(parentGitDir).isDirectory() ||
      !lstatSync(resolve(parentGitDir, "HEAD")).isFile()
    ) {
      return [];
    }
    const dirs = [canonicalGitDir];
    const commonRel = readRegularTextNoFollow(
      resolve(canonicalGitDir, "commondir"),
    )?.trim();
    if (commonRel !== undefined && commonRel.length > 0) {
      const canonicalCommon = realpathSync.native(
        resolve(canonicalGitDir, commonRel),
      );
      if (canonicalCommon === parentGitDir) {
        dirs.push(canonicalCommon);
      }
    }
    return dirs;
  } catch {
    return [];
  }
};

export interface ProtectedPathMountResult {
  readonly _tag: "Ready";
  readonly argvArgs: ReadonlyArray<string>;
  readonly cleanupPaths: ReadonlyArray<ProtectedPlaceholderCleanupEntry>;
}

/**
 * Compute read-only `bwrap` overlays for all INV-13 protected paths
 * (`.arbor/`, `.git/hooks`, `.git/config*`, `.git/info`, `.git/worktrees/*`,
 * `.git/modules/**`, and configured `core.hooksPath`) across every writable
 * workspace mount and writable worktree gitdir.
 */
export const resolveProtectedPathMounts = (input: {
  readonly roots: ReadonlyArray<{
    readonly ref: string;
    readonly root: string;
    readonly access: "ReadOnly" | "ReadWrite";
  }>;
  readonly extraGitDirs: ReadonlyArray<
    readonly [string, "ReadOnly" | "ReadWrite"]
  >;
  readonly emptyPlaceholderFile?: string;
}): ProtectedPathMountResult | OverlayFailure => {
  const acc: OverlayAccumulator = {
    argvArgs: [],
    cleanupPaths: [],
    seenSandboxPaths: new Set(),
    coveredRoDirs: [],
    emptyPlaceholderFile:
      input.emptyPlaceholderFile ?? ensureProtectedEmptyPlaceholderFile(),
  };

  for (const mount of input.roots) {
    if (mount.access !== "ReadWrite") continue;
    const sandboxRoot = `/arbor/mounts/${mount.ref}`;

    // 1. Always protect `.arbor/` (RO bind if present, RO empty tmpfs if absent).
    const arborErr = addProtectedOverlay(acc, {
      rootBoundary: mount.root,
      sandboxRoot,
      hostPath: join(mount.root, ".arbor"),
      sandboxPath: `${sandboxRoot}/.arbor`,
      absentKind: "dir",
    });
    if (arborErr !== undefined) return arborErr;

    // 2. Protect Git control paths when `.git` exists (directory or worktree file).
    const dotGitHost = join(mount.root, ".git");
    let dotGitInfo: ReturnType<typeof lstatSync> | undefined;
    try {
      dotGitInfo = lstatSync(dotGitHost);
    } catch {
      dotGitInfo = undefined;
    }

    const configSourceGitDirs: string[] = [];
    if (dotGitInfo !== undefined) {
      if (dotGitInfo.isSymbolicLink()) {
        return {
          _tag: "Unavailable",
          failureCode: "ProtectedPathSymlinkInvalid",
        };
      }
      if (dotGitInfo.isDirectory()) {
        const gitErr = protectGitDirControls(acc, {
          rootBoundary: mount.root,
          sandboxRoot,
          hostGitDir: dotGitHost,
          sandboxGitDir: `${sandboxRoot}/.git`,
          includeMainConfig: true,
        });
        if (gitErr !== undefined) return gitErr;
        const subErr = protectWorktreesAndSubmodules(acc, {
          rootBoundary: mount.root,
          sandboxRoot,
          hostGitDir: dotGitHost,
          sandboxGitDir: `${sandboxRoot}/.git`,
        });
        if (subErr !== undefined) return subErr;
        configSourceGitDirs.push(dotGitHost);
      } else if (dotGitInfo.isFile()) {
        // Child git worktree `.git` pointer file must be read-only.
        const dotGitFileErr = addProtectedOverlay(acc, {
          rootBoundary: mount.root,
          sandboxRoot,
          hostPath: dotGitHost,
          sandboxPath: `${sandboxRoot}/.git`,
          absentKind: "file",
        });
        if (dotGitFileErr !== undefined) return dotGitFileErr;
        configSourceGitDirs.push(...resolveWorktreeLinkedGitDirs(mount.root));
      }
    }

    // 3. Protect configured `core.hooksPath` directories inside the workspace.
    if (configSourceGitDirs.length > 0) {
      const hooksPrefixes = collectConfiguredHooksPaths({
        canonicalRoot: mount.root,
        gitDirs: configSourceGitDirs,
      });
      for (const segs of hooksPrefixes) {
        const relPath = segs.join("/");
        const err = addProtectedOverlay(acc, {
          rootBoundary: mount.root,
          sandboxRoot,
          hostPath: join(mount.root, ...segs),
          sandboxPath: `${sandboxRoot}/${relPath}`,
          absentKind: "dir",
        });
        if (err !== undefined) return err;
      }
    }
  }

  // 4. Protect writable worktree admin dirs mounted in `extraGitDirs`
  //    (`<parent>/.git/worktrees/<name>`). Parent common `.git` is already RO.
  for (const [gitDir, access] of input.extraGitDirs) {
    if (access !== "ReadWrite") continue;
    const err = protectGitDirControls(acc, {
      rootBoundary: gitDir,
      sandboxRoot: gitDir,
      hostGitDir: gitDir,
      sandboxGitDir: gitDir,
      includeMainConfig: false,
    });
    if (err !== undefined) return err;
  }

  return {
    _tag: "Ready",
    argvArgs: acc.argvArgs,
    cleanupPaths: acc.cleanupPaths,
  };
};

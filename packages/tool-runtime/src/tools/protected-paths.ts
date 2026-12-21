import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  classifyProtectedWorkspacePathSegments,
  normalizeProtectedRelativeSegments,
  type ProtectedWorkspacePathReason,
  parseGitConfigProtectedMetadata,
  WORKSPACE_PROTECTED_PATH_ERROR_CODE,
} from "@arbor/domain";
import type { SandboxHandle } from "@arbor/ports";
import { resolveSandboxTarget, type SandboxTarget } from "../sandbox-target.js";
import { sandboxPathSegments } from "./filesystem-walk.js";

const MAX_GIT_CONFIG_BYTES = 64 * 1024;
const MAX_GIT_CONFIG_FILES = 8;

export const FS_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "multi_edit",
  "patch",
  "delete",
  "move",
]);

export class WorkspaceProtectedPathError extends Error {
  readonly code = WORKSPACE_PROTECTED_PATH_ERROR_CODE;
  readonly reason: ProtectedWorkspacePathReason;

  constructor(toolName: string, reason: ProtectedWorkspacePathReason) {
    super(
      `${WORKSPACE_PROTECTED_PATH_ERROR_CODE}: ${toolName} cannot modify protected workspace path (${reason})`,
    );
    this.name = "WorkspaceProtectedPathError";
    this.reason = reason;
  }
}

const isWithinDir = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
};

const readRegularFileBoundedNoFollow = (
  filePath: string,
  maxBytes = MAX_GIT_CONFIG_BYTES,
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
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
};

const resolveValidatedGitDirsForRoot = (
  canonicalRoot: string,
): {
  readonly gitDir?: string;
  readonly commonDir?: string;
} => {
  const dotGitPath = resolve(canonicalRoot, ".git");
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(dotGitPath);
  } catch {
    return {};
  }
  if (info.isSymbolicLink()) return {};
  if (info.isDirectory()) {
    return { gitDir: dotGitPath, commonDir: dotGitPath };
  }
  if (!info.isFile()) return {};
  const raw = readRegularFileBoundedNoFollow(dotGitPath, 4096);
  if (raw === undefined) return {};
  const match = /^gitdir:\s*(.+)$/mu.exec(raw);
  const target = match?.[1]?.trim();
  if (target === undefined || target.length === 0) return {};
  try {
    const canonicalGitDir = realpathSync.native(resolve(canonicalRoot, target));
    if (!lstatSync(canonicalGitDir).isDirectory()) return {};
    const worktreesParent = dirname(canonicalGitDir);
    if (basename(worktreesParent) !== "worktrees") return {};
    const backRaw = readRegularFileBoundedNoFollow(
      resolve(canonicalGitDir, "gitdir"),
      4096,
    )?.trim();
    if (backRaw === undefined || backRaw.length === 0) return {};
    const resolvedBack = realpathSync.native(resolve(canonicalGitDir, backRaw));
    if (resolvedBack !== dotGitPath) return {};
    const parentGitDir = realpathSync.native(dirname(worktreesParent));
    if (
      !lstatSync(parentGitDir).isDirectory() ||
      !lstatSync(resolve(parentGitDir, "HEAD")).isFile()
    ) {
      return {};
    }
    let commonDir: string | undefined;
    const commonRel = readRegularFileBoundedNoFollow(
      resolve(canonicalGitDir, "commondir"),
      4096,
    )?.trim();
    if (commonRel !== undefined && commonRel.length > 0) {
      const candidate = realpathSync.native(
        resolve(canonicalGitDir, commonRel),
      );
      if (candidate === parentGitDir) commonDir = candidate;
    }
    return {
      gitDir: canonicalGitDir,
      ...(commonDir !== undefined ? { commonDir } : {}),
    };
  } catch {
    return {};
  }
};

const toWorkspaceRelativeSegments = (
  canonicalRoot: string,
  rawHooksPath: string,
): ReadonlyArray<ReadonlyArray<string>> => {
  const results: Array<ReadonlyArray<string>> = [];
  const candidate = isAbsolute(rawHooksPath)
    ? resolve(rawHooksPath)
    : resolve(canonicalRoot, rawHooksPath);
  if (isWithinDir(canonicalRoot, candidate)) {
    const rel = relative(canonicalRoot, candidate).split(sep).join("/");
    const normalized = normalizeProtectedRelativeSegments(rel);
    if (normalized !== undefined && normalized.length > 0) {
      results.push(normalized);
    }
  }
  try {
    const resolvedReal = realpathSync.native(candidate);
    if (isWithinDir(canonicalRoot, resolvedReal)) {
      const relReal = relative(canonicalRoot, resolvedReal)
        .split(sep)
        .join("/");
      const normalizedReal = normalizeProtectedRelativeSegments(relReal);
      if (
        normalizedReal !== undefined &&
        normalizedReal.length > 0 &&
        !results.some(
          (existing) => existing.join("/") === normalizedReal.join("/"),
        )
      ) {
        results.push(normalizedReal);
      }
    }
  } catch {
    // Target hooks directory may not exist yet; logical path above still protects it.
  }
  return results;
};

/**
 * Discover workspace-relative `core.hooksPath` prefixes from the repository's
 * `.git/config`, `.git/config.worktree`, worktree `commondir`, and bounded
 * in-repo `[include]` files without spawning a `git` subprocess.
 */
export const discoverWorkspaceHooksPathPrefixes = (
  workspaceRoot: string,
): ReadonlyArray<ReadonlyArray<string>> => {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync.native(workspaceRoot);
  } catch {
    return [];
  }
  const { gitDir, commonDir } = resolveValidatedGitDirsForRoot(canonicalRoot);
  if (gitDir === undefined && commonDir === undefined) return [];

  const allowedRoots = [
    canonicalRoot,
    ...(gitDir !== undefined ? [gitDir] : []),
    ...(commonDir !== undefined ? [commonDir] : []),
  ];
  const queue: string[] = [];
  if (commonDir !== undefined) {
    queue.push(resolve(commonDir, "config"));
  }
  if (gitDir !== undefined) {
    if (gitDir !== commonDir) {
      queue.push(resolve(gitDir, "config"));
    }
    queue.push(resolve(gitDir, "config.worktree"));
  }

  const visited = new Set<string>();
  const prefixes: Array<ReadonlyArray<string>> = [];
  const seenKeys = new Set<string>();

  while (queue.length > 0 && visited.size < MAX_GIT_CONFIG_FILES) {
    const filePath = queue.shift() as string;
    if (visited.has(filePath)) continue;
    visited.add(filePath);
    const content = readRegularFileBoundedNoFollow(filePath);
    if (content === undefined) continue;
    const parsed = parseGitConfigProtectedMetadata(content);
    for (const rawHooksPath of parsed.hooksPaths) {
      for (const segs of toWorkspaceRelativeSegments(
        canonicalRoot,
        rawHooksPath,
      )) {
        const key = segs.join("/");
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          prefixes.push(segs);
        }
      }
    }
    const baseDir = dirname(filePath);
    for (const includeRel of parsed.includePaths) {
      if (includeRel.startsWith("~")) continue;
      const resolvedInclude = resolve(baseDir, includeRel);
      if (
        !visited.has(resolvedInclude) &&
        allowedRoots.some((root) => isWithinDir(root, resolvedInclude))
      ) {
        queue.push(resolvedInclude);
      }
    }
  }
  return prefixes;
};

export const findProtectedWorkspacePathViolation = (
  workspaceRoot: string,
  rawPath: string,
  options?: { readonly blockAncestors?: boolean },
): ProtectedWorkspacePathReason | undefined => {
  const segments = normalizeProtectedRelativeSegments(rawPath);
  if (segments === undefined) return undefined;
  const extraProtectedPrefixes =
    discoverWorkspaceHooksPathPrefixes(workspaceRoot);
  return classifyProtectedWorkspacePathSegments(segments, {
    extraProtectedPrefixes,
    ...(options?.blockAncestors !== undefined
      ? { blockAncestors: options.blockAncestors }
      : {}),
  });
};

export const assertWritableTargetNotProtected = (
  sandbox: SandboxHandle,
  target: SandboxTarget,
  toolName: string,
  options?: { readonly blockAncestors?: boolean },
): ReadonlyArray<string> => {
  const segments = sandboxPathSegments(target.path);
  const root = resolveSandboxTarget(
    sandbox,
    { mount: target.mount, path: "." },
    { access: "ReadWrite" },
  );
  const extraProtectedPrefixes = discoverWorkspaceHooksPathPrefixes(root);
  const violation = classifyProtectedWorkspacePathSegments(segments, {
    extraProtectedPrefixes,
    ...(options?.blockAncestors !== undefined
      ? { blockAncestors: options.blockAncestors }
      : {}),
  });
  if (violation !== undefined) {
    throw new WorkspaceProtectedPathError(toolName, violation);
  }
  return segments;
};

export const extractWriteToolRelativeTargets = (
  toolName: string,
  argumentsJson: string,
): ReadonlyArray<string> => {
  if (!FS_WRITE_TOOL_NAMES.has(toolName)) return [];
  try {
    const parsed = JSON.parse(argumentsJson) as {
      target?: { readonly mount?: unknown; readonly path?: unknown };
      source?: { readonly mount?: unknown; readonly path?: unknown };
    };
    const targets: string[] = [];
    if (
      parsed.target?.mount === "workspace" &&
      typeof parsed.target.path === "string"
    ) {
      targets.push(parsed.target.path);
    }
    if (
      toolName === "move" &&
      parsed.source?.mount === "workspace" &&
      typeof parsed.source.path === "string"
    ) {
      targets.push(parsed.source.path);
    }
    return targets;
  } catch {
    return [];
  }
};

export const findProtectedWriteToolViolation = (input: {
  readonly toolName: string;
  readonly argumentsJson: string;
  readonly boundaryRegions: ReadonlyArray<{
    readonly resourceSpaceId: string;
    readonly normalizedRegion: unknown;
  }>;
  readonly fallbackRootPath?: string | undefined;
}): ProtectedWorkspacePathReason | undefined => {
  if (!FS_WRITE_TOOL_NAMES.has(input.toolName)) return undefined;
  const boundaryFsRegion = input.boundaryRegions.find(
    (candidate) =>
      candidate.resourceSpaceId === "filesystem" &&
      typeof candidate.normalizedRegion === "object" &&
      candidate.normalizedRegion !== null &&
      typeof (candidate.normalizedRegion as { readonly path?: unknown })
        .path === "string",
  );
  const workspaceBoundaryPath =
    (
      boundaryFsRegion?.normalizedRegion as
        | { readonly path?: string }
        | undefined
    )?.path ?? input.fallbackRootPath;
  if (typeof workspaceBoundaryPath !== "string") return undefined;
  const blockAncestors =
    input.toolName === "delete" || input.toolName === "move";
  for (const rawTarget of extractWriteToolRelativeTargets(
    input.toolName,
    input.argumentsJson,
  )) {
    const violation = findProtectedWorkspacePathViolation(
      workspaceBoundaryPath,
      rawTarget,
      { blockAncestors },
    );
    if (violation !== undefined) return violation;
  }
  return undefined;
};

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import type {
  WorkDiffFileEntry,
  WorkDiffFileStatus,
  WorkDiffRes,
  WorkspaceDiffRes,
} from "@arbor/api-contracts";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { renderUnifiedDiff } from "../sandbox/text-diff-merge.js";
import type {
  WorkDiffProvider,
  WorkspaceDiffProvider,
} from "../transport/v1-permission-diff-handlers.js";
import {
  makeGitObjectLookup,
  readGitIndex,
  readTreeRecursive,
  resolveGitDirs,
  resolveHeadOid,
} from "./git-pack-reader.js";

const MAX_DIFF_FILES = 200;
const MAX_UNTRACKED_DIFF_FILES = 100;
const MAX_UNTRACKED_READ_BYTES = 128 * 1024 + 1;
const MAX_UNIFIED_DIFF_CHARS = 64 * 1024;
const MAX_READ_FILE_BYTES = 128 * 1024;

const IGNORED_ENTRIES = new Set([
  ".git",
  ".arbor",
  ".dev-data",
  ".ci-tmp",
  ".test-results",
  ".functional-test-results",
  ".tooling",
  "corepack",
  "pnpm-home",
  "pnpm-store",
  ".venv",
  "venv",
  "node_modules",
  "dist",
  ".next",
  ".turbo",
  "coverage",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".eggs",
  "target",
]);

const isIgnoredDiffEntry = (name: string): boolean =>
  IGNORED_ENTRIES.has(name) ||
  name.startsWith(".arbor-") ||
  isSecretEnvEntry(name);

interface BoundaryAddress {
  readonly _tag?: string;
  readonly path?: string;
}

interface ParsedBoundary {
  readonly addresses?: ReadonlyArray<BoundaryAddress>;
  readonly isolationRoot?: {
    readonly _tag?: string;
    readonly worktreePath?: string;
    readonly copyPath?: string;
    readonly hostRealPath?: string;
    readonly baseCommitSha?: string;
  };
}

const isWithinRoot = (rootDir: string, candidate: string): boolean => {
  const rel = relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const extractRootAndBaseFromBoundary = (
  rawBoundary: string | null | undefined,
  rawParentBoundary?: string | null,
): { readonly root: string | null; readonly baseCommitSha?: string } => {
  if (typeof rawBoundary !== "string") return { root: null };
  try {
    const parsed = JSON.parse(rawBoundary) as ParsedBoundary;
    const isolation = parsed.isolationRoot;
    const baseCommitSha =
      isolation?._tag === "IsolatedGitWorktree" &&
      typeof isolation.baseCommitSha === "string" &&
      isolation.baseCommitSha.trim().length > 0
        ? isolation.baseCommitSha.trim()
        : undefined;
    const isoPath =
      isolation?._tag === "IsolatedGitWorktree"
        ? isolation.worktreePath
        : isolation?._tag === "IsolatedSnapshotCopy"
          ? isolation.copyPath
          : isolation?._tag === "ProjectRootDirect"
            ? isolation.hostRealPath
            : undefined;
    const addressPath = parsed.addresses?.find(
      (entry) =>
        (entry._tag === "FileTree" || entry._tag === "GitWorktree") &&
        typeof entry.path === "string" &&
        entry.path.length > 0,
    )?.path;
    const rawPath = isoPath ?? addressPath;
    if (rawPath === undefined || rawPath.trim().length === 0) {
      return { root: null };
    }
    if (isAbsolute(rawPath)) {
      return {
        root: resolve(rawPath),
        ...(baseCommitSha === undefined ? {} : { baseCommitSha }),
      };
    }
    if (typeof rawParentBoundary === "string") {
      const parentInfo = extractRootAndBaseFromBoundary(rawParentBoundary);
      if (parentInfo.root !== null) {
        const candidate = resolve(parentInfo.root, rawPath);
        if (isWithinRoot(parentInfo.root, candidate)) {
          return {
            root: candidate,
            ...(baseCommitSha === undefined ? {} : { baseCommitSha }),
          };
        }
      }
    }
    return { root: null };
  } catch {
    return { root: null };
  }
};

const clipDiff = (
  raw: string,
): { readonly unifiedDiff: string; readonly truncated: boolean } => {
  if (raw.length <= MAX_UNIFIED_DIFF_CHARS) {
    return { unifiedDiff: raw, truncated: false };
  }
  return {
    unifiedDiff: `${raw.slice(0, MAX_UNIFIED_DIFF_CHARS)}\n... [diff truncated]`,
    truncated: true,
  };
};

const clipBytes = (
  bytes: Uint8Array,
): { readonly bytes: Uint8Array; readonly truncated: boolean } =>
  bytes.byteLength > MAX_READ_FILE_BYTES
    ? {
        bytes: new Uint8Array(bytes.subarray(0, MAX_READ_FILE_BYTES)),
        truncated: true,
      }
    : { bytes, truncated: false };

const readRegularFileBytes = (
  absPath: string,
  maxBytes?: number,
): Uint8Array | null => {
  try {
    const fd = openSync(
      absPath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return null;
      if (maxBytes === undefined) {
        return new Uint8Array(readFileSync(fd));
      }
      const buffer = Buffer.allocUnsafe(maxBytes);
      const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
      return new Uint8Array(buffer.subarray(0, bytesRead));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
};

const readBoundedBytes = (
  absPath: string,
): { readonly bytes: Uint8Array; readonly truncated: boolean } | null => {
  const bytes = readRegularFileBytes(absPath, MAX_READ_FILE_BYTES + 1);
  return bytes === null ? null : clipBytes(bytes);
};

const isSecretEnvEntry = (name: string): boolean =>
  name === ".env" ||
  (name.startsWith(".env.") &&
    !name.endsWith(".example") &&
    !name.endsWith(".sample") &&
    !name.endsWith(".template"));

const makeGitignoreMatcher = (
  rootDir: string,
): ((rel: string, name: string, isDir: boolean) => boolean) => {
  const ignorePath = join(rootDir, ".gitignore");
  const rawBytes = readRegularFileBytes(ignorePath, 64 * 1024);
  if (rawBytes === null) return () => false;
  const rules = Buffer.from(rawBytes)
    .toString("utf8")
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("!"));
  return (rel: string, name: string, isDir: boolean): boolean => {
    for (const rawRule of rules) {
      const dirOnly = rawRule.endsWith("/");
      const rule = (dirOnly ? rawRule.slice(0, -1) : rawRule).replace(
        /^\/+/u,
        "",
      );
      if (rule.length === 0) continue;
      if (dirOnly && !isDir && !rel.startsWith(`${rule}/`)) continue;
      if (rule.startsWith("*.")) {
        if (name.endsWith(rule.slice(1))) return true;
        continue;
      }
      if (!rule.includes("/") && name === rule) return true;
      if (rel === rule || rel.startsWith(`${rule}/`)) return true;
    }
    return false;
  };
};

const collectTrackedAncestorDirs = (
  trackedPaths: ReadonlySet<string>,
): ReadonlySet<string> => {
  const dirs = new Set<string>();
  for (const relPath of trackedPaths) {
    let idx = relPath.lastIndexOf("/");
    while (idx > 0) {
      const parent = relPath.slice(0, idx);
      if (dirs.has(parent)) break;
      dirs.add(parent);
      idx = parent.lastIndexOf("/");
    }
  }
  return dirs;
};

const listRelativeFiles = (
  rootDir: string,
  options?: {
    readonly trackedPaths?: ReadonlySet<string>;
    readonly maxUntrackedFiles?: number;
  },
): {
  readonly files: Map<string, string>;
  readonly untrackedTruncated: boolean;
} => {
  const out = new Map<string, string>();
  const isIgnored = makeGitignoreMatcher(rootDir);
  const trackedPaths = options?.trackedPaths;
  const maxUntrackedFiles = options?.maxUntrackedFiles;
  const trackedDirs =
    trackedPaths !== undefined
      ? collectTrackedAncestorDirs(trackedPaths)
      : undefined;
  let untrackedCount = 0;
  let untrackedTruncated = false;

  const walk = (absDir: string, relPrefix: string): void => {
    let entries: ReadonlyArray<import("node:fs").Dirent>;
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || isIgnoredDiffEntry(entry.name)) {
        continue;
      }
      const abs = join(absDir, entry.name);
      const rel =
        relPrefix.length === 0 ? entry.name : posix.join(relPrefix, entry.name);
      const isDir = entry.isDirectory();
      if (isIgnored(rel, entry.name, isDir)) continue;
      if (isDir) {
        if (
          maxUntrackedFiles !== undefined &&
          untrackedCount >= maxUntrackedFiles &&
          trackedDirs !== undefined &&
          !trackedDirs.has(rel)
        ) {
          untrackedTruncated = true;
          continue;
        }
        walk(abs, rel);
      } else if (entry.isFile()) {
        if (
          trackedPaths !== undefined &&
          maxUntrackedFiles !== undefined &&
          !trackedPaths.has(rel)
        ) {
          if (untrackedCount >= maxUntrackedFiles) {
            untrackedTruncated = true;
            continue;
          }
          untrackedCount += 1;
        }
        out.set(rel, abs);
      }
    }
  };
  walk(rootDir, "");
  return { files: out, untrackedTruncated };
};

const gitBlobSha1 = (bytes: Uint8Array): string =>
  createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");

const collectGitDiffFiles = (
  cwd: string,
  baseCommitSha?: string,
): {
  readonly files: ReadonlyArray<WorkDiffFileEntry>;
  readonly truncated: boolean;
} | null => {
  const dirs = resolveGitDirs(cwd);
  if (dirs === null) return null;
  const readGitObject = makeGitObjectLookup(dirs.commonDir);

  const baseMap = new Map<string, string>();
  const normalizedBaseCommit =
    typeof baseCommitSha === "string" &&
    /^[0-9a-f]{40}$/iu.test(baseCommitSha.trim())
      ? baseCommitSha.trim().toLowerCase()
      : null;
  const headCommitOid = resolveHeadOid(dirs.gitDir, dirs.commonDir);
  const candidateCommits = [
    ...(normalizedBaseCommit !== null ? [normalizedBaseCommit] : []),
    ...(headCommitOid !== null && headCommitOid !== normalizedBaseCommit
      ? [headCommitOid]
      : []),
  ];
  for (const commitOid of candidateCommits) {
    const commitObj = readGitObject(commitOid);
    if (commitObj !== null && commitObj.type === "commit") {
      const treeMatch = /^tree ([0-9a-f]{40})$/mu.exec(
        new TextDecoder().decode(commitObj.body),
      );
      if (treeMatch?.[1] !== undefined) {
        readTreeRecursive(readGitObject, treeMatch[1], "", baseMap);
        break;
      }
    }
  }
  if (baseMap.size === 0) {
    for (const [k, v] of readGitIndex(dirs.gitDir)) {
      baseMap.set(k, v);
    }
  }

  const trackedPaths = new Set(baseMap.keys());
  const listed = listRelativeFiles(cwd, {
    trackedPaths,
    maxUntrackedFiles: MAX_UNTRACKED_DIFF_FILES,
  });
  const diskFiles = listed.files;
  const allRel = [...new Set([...baseMap.keys(), ...diskFiles.keys()])].sort();
  const files: WorkDiffFileEntry[] = [];
  let truncated = listed.untrackedTruncated;

  for (const relPath of allRel) {
    const baseOid = baseMap.get(relPath);
    const diskAbs = diskFiles.get(relPath);
    let diskRead: {
      readonly bytes: Uint8Array;
      readonly truncated: boolean;
    } | null = null;
    if (diskAbs !== undefined) {
      if (baseOid !== undefined) {
        const rawDisk = readRegularFileBytes(diskAbs);
        if (rawDisk === null) continue;
        if (gitBlobSha1(rawDisk) === baseOid) {
          continue;
        }
        diskRead = clipBytes(rawDisk);
      } else {
        const rawUntracked = readRegularFileBytes(
          diskAbs,
          MAX_UNTRACKED_READ_BYTES,
        );
        if (rawUntracked === null) continue;
        diskRead = clipBytes(rawUntracked);
      }
    }
    if (files.length >= MAX_DIFF_FILES) {
      truncated = true;
      break;
    }
    const status: WorkDiffFileStatus =
      baseOid === undefined
        ? "Added"
        : diskAbs === undefined
          ? "Deleted"
          : "Modified";
    const baseObj = baseOid !== undefined ? readGitObject(baseOid) : null;
    const baseRead = baseObj !== null ? clipBytes(baseObj.body) : null;
    const rawDiff =
      baseOid !== undefined && baseRead === null
        ? `--- a/${relPath}\n+++ ${diskAbs === undefined ? "/dev/null" : `b/${relPath}`}\n`
        : renderUnifiedDiff(relPath, baseRead?.bytes, diskRead?.bytes);
    const clipped = clipDiff(rawDiff);
    const fileTruncated =
      clipped.truncated ||
      diskRead?.truncated === true ||
      baseRead?.truncated === true;
    if (fileTruncated) truncated = true;
    files.push({
      path: relPath,
      status,
      unifiedDiff: clipped.unifiedDiff,
      truncated: fileTruncated,
    });
  }
  return { files, truncated };
};

const collectSnapshotDiffFiles = (
  treeDir: string,
): {
  readonly files: ReadonlyArray<WorkDiffFileEntry>;
  readonly truncated: boolean;
} | null => {
  const baselineDir = join(dirname(treeDir), "baseline");
  if (!existsSync(baselineDir)) return null;

  const baseFiles = listRelativeFiles(baselineDir).files;
  const currentFiles = listRelativeFiles(treeDir).files;
  const allRel = [
    ...new Set([...baseFiles.keys(), ...currentFiles.keys()]),
  ].sort();

  const files: WorkDiffFileEntry[] = [];
  let truncated = false;
  for (const relPath of allRel) {
    const oldAbs = baseFiles.get(relPath);
    const newAbs = currentFiles.get(relPath);
    if (oldAbs !== undefined && newAbs !== undefined) {
      try {
        const oldBuf = readFileSync(oldAbs);
        const newBuf = readFileSync(newAbs);
        if (Buffer.compare(oldBuf, newBuf) === 0) continue;
      } catch {
        continue;
      }
    }
    if (files.length >= MAX_DIFF_FILES) {
      truncated = true;
      break;
    }
    const status: WorkDiffFileStatus =
      oldAbs === undefined
        ? "Added"
        : newAbs === undefined
          ? "Deleted"
          : "Modified";
    const oldRead = oldAbs !== undefined ? readBoundedBytes(oldAbs) : null;
    const newRead = newAbs !== undefined ? readBoundedBytes(newAbs) : null;
    const rawDiff = renderUnifiedDiff(relPath, oldRead?.bytes, newRead?.bytes);
    const clipped = clipDiff(rawDiff);
    if (clipped.truncated || oldRead?.truncated || newRead?.truncated) {
      truncated = true;
    }
    files.push({
      path: relPath,
      status,
      unifiedDiff: clipped.unifiedDiff,
      truncated:
        clipped.truncated ||
        oldRead?.truncated === true ||
        newRead?.truncated === true,
    });
  }
  return { files, truncated };
};

const collectWorkspaceDiffForRow = async (
  sql: SqlClient,
  input: {
    readonly projectId: string;
    readonly resourceBoundary: string;
    readonly rootResourceBoundary: string | null;
  },
): Promise<{
  readonly files: ReadonlyArray<WorkDiffFileEntry>;
  readonly truncated: boolean;
  readonly baseCommitSha?: string;
}> => {
  let files: ReadonlyArray<WorkDiffFileEntry> = [];
  let truncated = false;
  let fsDiff: {
    readonly files: ReadonlyArray<WorkDiffFileEntry>;
    readonly truncated: boolean;
  } | null = null;
  let baseCommitSha: string | undefined;

  try {
    const extracted = extractRootAndBaseFromBoundary(
      input.resourceBoundary,
      input.rootResourceBoundary,
    );
    baseCommitSha = extracted.baseCommitSha;
    const hostRoot = extracted.root;
    if (hostRoot !== null && existsSync(hostRoot)) {
      fsDiff =
        collectSnapshotDiffFiles(hostRoot) ??
        collectGitDiffFiles(hostRoot, baseCommitSha);
      if (fsDiff !== null) {
        files = fsDiff.files;
        truncated = fsDiff.truncated;
      }
    }
  } catch {
    // Fall back to persisted environment_changes if host tree inspection fails.
  }

  if (fsDiff === null) {
    const seen = new Map<string, WorkDiffFileEntry>();
    try {
      const changeRows = await Effect.runPromise(
        withSerializedSqliteRead(
          sql,
          sql.unsafe<{ readonly changed_regions_json: string }>(
            `SELECT changed_regions_json FROM environment_changes
             WHERE project_id = ? ORDER BY recorded_at DESC LIMIT 25`,
            [input.projectId],
          ),
        ),
      );
      for (const row of changeRows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.changed_regions_json);
        } catch {
          continue;
        }
        if (!Array.isArray(parsed)) continue;
        for (const item of parsed) {
          if (seen.size >= MAX_DIFF_FILES) {
            truncated = true;
            break;
          }
          const rec =
            typeof item === "object" && item !== null
              ? (item as Record<string, unknown>)
              : null;
          const nested =
            typeof rec?.normalizedRegion === "object" &&
            rec.normalizedRegion !== null
              ? (rec.normalizedRegion as Record<string, unknown>)
              : null;
          const rawPath =
            typeof rec?.path === "string"
              ? rec.path
              : typeof rec?.relativePath === "string"
                ? rec.relativePath
                : typeof nested?.path === "string"
                  ? nested.path
                  : undefined;
          const trimmed = rawPath?.trim();
          if (trimmed && !seen.has(trimmed)) {
            seen.set(trimmed, {
              path: trimmed,
              status: "Modified",
              unifiedDiff: "",
              truncated: false,
            });
          }
        }
      }
    } catch {
      // Ignore missing environment_changes rows.
    }
    files = [...seen.values()];
  }

  return {
    files,
    truncated,
    ...(baseCommitSha === undefined ? {} : { baseCommitSha }),
  };
};

export const makeDaemonWorkDiffProvider = (
  sql: SqlClient,
): WorkDiffProvider => {
  return async (workId): Promise<WorkDiffRes | null> => {
    const workRows = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly work_id: string;
          readonly project_id: string;
          readonly workspace_id: string;
          readonly revision: number;
        }>(
          "SELECT work_id, project_id, workspace_id, revision FROM works WHERE work_id = ?",
          [workId],
        ),
      ),
    );
    const work = workRows[0];
    if (work === undefined) return null;

    let resourceBoundary = "";
    let rootResourceBoundary: string | null = null;
    try {
      const wsRows = await Effect.runPromise(
        withSerializedSqliteRead(
          sql,
          sql.unsafe<{
            readonly resource_boundary: string;
            readonly root_resource_boundary: string | null;
          }>(
            `SELECT w.resource_boundary, rw.resource_boundary AS root_resource_boundary
               FROM workspaces w
               LEFT JOIN projects p ON p.project_id = w.project_id
               LEFT JOIN workspaces rw ON rw.workspace_id = p.root_workspace_id
              WHERE w.workspace_id = ?`,
            [work.workspace_id],
          ),
        ),
      );
      const ws = wsRows[0];
      if (ws !== undefined) {
        resourceBoundary = ws.resource_boundary;
        rootResourceBoundary = ws.root_resource_boundary;
      }
    } catch {
      // Fall through to environment_changes fallback.
    }

    const diff = await collectWorkspaceDiffForRow(sql, {
      projectId: work.project_id,
      resourceBoundary,
      rootResourceBoundary,
    });

    return {
      workId: work.work_id,
      baseRevision: Number(work.revision),
      files: diff.files,
      truncated: diff.truncated,
    };
  };
};

export const makeDaemonWorkspaceDiffProvider = (
  sql: SqlClient,
): WorkspaceDiffProvider => {
  return async (workspaceId): Promise<WorkspaceDiffRes | null> => {
    const wsRows = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly workspace_id: string;
          readonly project_id: string;
          readonly revision: number;
          readonly resource_boundary: string;
          readonly root_resource_boundary: string | null;
        }>(
          `SELECT w.workspace_id, w.project_id, w.revision, w.resource_boundary,
                  rw.resource_boundary AS root_resource_boundary
             FROM workspaces w
             LEFT JOIN projects p ON p.project_id = w.project_id
             LEFT JOIN workspaces rw ON rw.workspace_id = p.root_workspace_id
            WHERE w.workspace_id = ?`,
          [workspaceId],
        ),
      ),
    );
    const ws = wsRows[0];
    if (ws === undefined) return null;

    const diff = await collectWorkspaceDiffForRow(sql, {
      projectId: ws.project_id,
      resourceBoundary: ws.resource_boundary,
      rootResourceBoundary: ws.root_resource_boundary,
    });

    const revision = Number(ws.revision);
    return {
      workspaceId: ws.workspace_id,
      revision,
      baseRevision: revision,
      ...(diff.baseCommitSha === undefined
        ? {}
        : { baseCommitSha: diff.baseCommitSha }),
      files: diff.files,
      truncated: diff.truncated,
    };
  };
};

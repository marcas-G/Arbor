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
} from "@arbor/api-contracts";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { WorkDiffProvider } from "../transport/v1-permission-diff-handlers.js";
import {
  makeGitObjectLookup,
  readGitIndex,
  readTreeRecursive,
  resolveGitDirs,
  resolveHeadOid,
} from "./git-pack-reader.js";

const MAX_DIFF_FILES = 200;
const MAX_UNIFIED_DIFF_CHARS = 64 * 1024;
const MAX_READ_FILE_BYTES = 128 * 1024;
const MAX_LCS_CELLS = 2_500_000;

const IGNORED_ENTRIES = new Set([
  ".git",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".eggs",
  "target",
]);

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
  };
}

const isWithinRoot = (rootDir: string, candidate: string): boolean => {
  const rel = relative(rootDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const extractRootFromBoundary = (
  rawBoundary: string | null | undefined,
  rawParentBoundary?: string | null,
): string | null => {
  if (typeof rawBoundary !== "string") return null;
  try {
    const parsed = JSON.parse(rawBoundary) as ParsedBoundary;
    const isolation = parsed.isolationRoot;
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
    if (rawPath === undefined || rawPath.trim().length === 0) return null;
    if (isAbsolute(rawPath)) return resolve(rawPath);
    if (typeof rawParentBoundary === "string") {
      const parentRoot = extractRootFromBoundary(rawParentBoundary);
      if (parentRoot !== null) {
        const candidate = resolve(parentRoot, rawPath);
        if (isWithinRoot(parentRoot, candidate)) return candidate;
      }
    }
    return null;
  } catch {
    return null;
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

const isLikelyBinary = (bytes: Uint8Array): boolean => {
  const limit = Math.min(bytes.byteLength, 2048);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

const splitLines = (bytes: Uint8Array): ReadonlyArray<string> => {
  if (bytes.byteLength === 0) return [];
  const text = new TextDecoder().decode(bytes).replace(/\n$/u, "");
  return text.split("\n");
};

const renderUnifiedDiff = (
  relPath: string,
  oldBytes: Uint8Array | undefined,
  newBytes: Uint8Array | undefined,
): string => {
  if (
    (oldBytes !== undefined && isLikelyBinary(oldBytes)) ||
    (newBytes !== undefined && isLikelyBinary(newBytes))
  ) {
    const labelA = oldBytes === undefined ? "/dev/null" : `a/${relPath}`;
    const labelB = newBytes === undefined ? "/dev/null" : `b/${relPath}`;
    return `Binary files ${labelA} and ${labelB} differ\n`;
  }
  const aLines = oldBytes === undefined ? [] : splitLines(oldBytes);
  const bLines = newBytes === undefined ? [] : splitLines(newBytes);
  const headerA = oldBytes === undefined ? "/dev/null" : `a/${relPath}`;
  const headerB = newBytes === undefined ? "/dev/null" : `b/${relPath}`;

  if (oldBytes === undefined) {
    if (bLines.length === 0) return "";
    return [
      `--- ${headerA}`,
      `+++ ${headerB}`,
      `@@ -0,0 +1,${bLines.length} @@`,
      ...bLines.map((line) => `+${line}`),
      "",
    ].join("\n");
  }
  if (newBytes === undefined) {
    if (aLines.length === 0) return "";
    return [
      `--- ${headerA}`,
      `+++ ${headerB}`,
      `@@ -1,${aLines.length} +0,0 @@`,
      ...aLines.map((line) => `-${line}`),
      "",
    ].join("\n");
  }

  const m = aLines.length;
  const n = bLines.length;
  if (m * n > MAX_LCS_CELLS) {
    return [
      `--- ${headerA}`,
      `+++ ${headerB}`,
      `@@ -1,${m} +1,${n} @@`,
      ...aLines.map((line) => `-${line}`),
      ...bLines.map((line) => `+${line}`),
      "",
    ].join("\n");
  }

  // LCS matrix for concise context hunks.
  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aLines[i] === bLines[j]) {
        dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
      } else {
        const down = dp[nextRow + j] ?? 0;
        const right = dp[row + j + 1] ?? 0;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  type Op = { readonly kind: " " | "-" | "+"; readonly line: string };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aLines[i] === bLines[j]) {
      ops.push({ kind: " ", line: aLines[i] ?? "" });
      i += 1;
      j += 1;
    } else if (
      (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)
    ) {
      ops.push({ kind: "-", line: aLines[i] ?? "" });
      i += 1;
    } else {
      ops.push({ kind: "+", line: bLines[j] ?? "" });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ kind: "-", line: aLines[i] ?? "" });
    i += 1;
  }
  while (j < n) {
    ops.push({ kind: "+", line: bLines[j] ?? "" });
    j += 1;
  }

  const changedIndices: number[] = [];
  for (let k = 0; k < ops.length; k += 1) {
    if (ops[k]?.kind !== " ") changedIndices.push(k);
  }
  if (changedIndices.length === 0) return "";

  const out: string[] = [`--- ${headerA}`, `+++ ${headerB}`];
  const context = 3;
  let idx = 0;
  while (idx < changedIndices.length) {
    const firstChanged = changedIndices[idx] ?? 0;
    let endChanged = firstChanged;
    while (
      idx + 1 < changedIndices.length &&
      (changedIndices[idx + 1] ?? 0) <= endChanged + context * 2 + 1
    ) {
      idx += 1;
      endChanged = changedIndices[idx] ?? endChanged;
    }
    const startOp = Math.max(0, firstChanged - context);
    const stopOp = Math.min(ops.length - 1, endChanged + context);

    let oldStart = 1;
    let newStart = 1;
    for (let k = 0; k < startOp; k += 1) {
      const kind = ops[k]?.kind;
      if (kind !== "+") oldStart += 1;
      if (kind !== "-") newStart += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let k = startOp; k <= stopOp; k += 1) {
      const op = ops[k];
      if (op === undefined) continue;
      if (op.kind !== "+") oldCount += 1;
      if (op.kind !== "-") newCount += 1;
      body.push(`${op.kind}${op.line}`);
    }
    out.push(
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      ...body,
    );
    idx += 1;
  }
  out.push("");
  return out.join("\n");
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
  const bytes = readRegularFileBytes(absPath);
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

const listRelativeFiles = (rootDir: string): Map<string, string> => {
  const out = new Map<string, string>();
  const isIgnored = makeGitignoreMatcher(rootDir);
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
      if (IGNORED_ENTRIES.has(entry.name) || isSecretEnvEntry(entry.name)) {
        continue;
      }
      const abs = join(absDir, entry.name);
      const rel =
        relPrefix.length === 0 ? entry.name : posix.join(relPrefix, entry.name);
      const isDir = entry.isDirectory();
      if (isIgnored(rel, entry.name, isDir)) continue;
      if (isDir) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        out.set(rel, abs);
      }
    }
  };
  walk(rootDir, "");
  return out;
};

const gitBlobSha1 = (bytes: Uint8Array): string =>
  createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");

const collectGitDiffFiles = (
  cwd: string,
): {
  readonly files: ReadonlyArray<WorkDiffFileEntry>;
  readonly truncated: boolean;
} | null => {
  const dirs = resolveGitDirs(cwd);
  if (dirs === null) return null;
  const readGitObject = makeGitObjectLookup(dirs.commonDir);

  const baseMap = new Map<string, string>();
  const headCommitOid = resolveHeadOid(dirs.gitDir, dirs.commonDir);
  if (headCommitOid !== null) {
    const commitObj = readGitObject(headCommitOid);
    if (commitObj !== null && commitObj.type === "commit") {
      const treeMatch = /^tree ([0-9a-f]{40})$/mu.exec(
        new TextDecoder().decode(commitObj.body),
      );
      if (treeMatch?.[1] !== undefined) {
        readTreeRecursive(readGitObject, treeMatch[1], "", baseMap);
      }
    }
  }
  if (baseMap.size === 0) {
    for (const [k, v] of readGitIndex(dirs.gitDir)) {
      baseMap.set(k, v);
    }
  }

  const diskFiles = listRelativeFiles(cwd);
  const allRel = [...new Set([...baseMap.keys(), ...diskFiles.keys()])].sort();
  const files: WorkDiffFileEntry[] = [];
  let truncated = false;

  for (const relPath of allRel) {
    const baseOid = baseMap.get(relPath);
    const diskAbs = diskFiles.get(relPath);
    let diskRead: {
      readonly bytes: Uint8Array;
      readonly truncated: boolean;
    } | null = null;
    if (diskAbs !== undefined) {
      const rawDisk = readRegularFileBytes(diskAbs);
      if (rawDisk === null) continue;
      if (baseOid !== undefined && gitBlobSha1(rawDisk) === baseOid) {
        continue;
      }
      diskRead = clipBytes(rawDisk);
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

  const baseFiles = listRelativeFiles(baselineDir);
  const currentFiles = listRelativeFiles(treeDir);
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

    let files: ReadonlyArray<WorkDiffFileEntry> = [];
    let truncated = false;
    let fsDiff: {
      readonly files: ReadonlyArray<WorkDiffFileEntry>;
      readonly truncated: boolean;
    } | null = null;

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
      const hostRoot =
        ws !== undefined
          ? extractRootFromBoundary(
              ws.resource_boundary,
              ws.root_resource_boundary,
            )
          : null;
      if (hostRoot !== null && existsSync(hostRoot)) {
        fsDiff =
          collectSnapshotDiffFiles(hostRoot) ?? collectGitDiffFiles(hostRoot);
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
              [work.project_id],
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
      workId: work.work_id,
      baseRevision: Number(work.revision),
      files,
      truncated,
    };
  };
};

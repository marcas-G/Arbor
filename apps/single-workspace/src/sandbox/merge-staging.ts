import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  hasConflictMarkers,
  mergeThreeWayTextWithConflicts,
  type ThreeWayConflictHunk,
} from "./text-diff-merge.js";

export interface StagedConflictFile {
  readonly path: string;
  readonly conflictCount: number;
  readonly hunks: ReadonlyArray<ThreeWayConflictHunk>;
}

export interface StagedMergeConflictResult {
  readonly stagingRoot: string;
  readonly cleanMergedPaths: ReadonlyArray<string>;
  readonly conflictedFiles: ReadonlyArray<StagedConflictFile>;
  readonly targetPaths: ReadonlyArray<string>;
  readonly artifactSummary: string;
}

export type PromoteStagedMergeResult =
  | { readonly _tag: "Promoted"; readonly promotedPaths: ReadonlyArray<string> }
  | {
      readonly _tag: "Rejected";
      readonly reason: string;
      readonly unresolvedPaths: ReadonlyArray<string>;
    };

type RegularUtf8Read =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Unsupported" }
  | { readonly _tag: "Utf8"; readonly text: string };

const readRegularUtf8Atomic = (absPath: string): RegularUtf8Read => {
  let fd: number | undefined;
  try {
    fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) return { _tag: "Unsupported" };
    const buf = readFileSync(fd);
    if (buf.includes(0)) return { _tag: "Unsupported" };
    return { _tag: "Utf8", text: buf.toString("utf8") };
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      err.code === "ENOENT"
    ) {
      return { _tag: "Missing" };
    }
    return { _tag: "Unsupported" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
};

const readUtf8IfRegularFile = (absPath: string): string | undefined => {
  const res = readRegularUtf8Atomic(absPath);
  return res._tag === "Utf8" ? res.text : undefined;
};

const writeAtomicUtf8 = (absPath: string, content: string, mode = 0o644) => {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.arbor-stage-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  try {
    chmodSync(tmpPath, mode);
  } catch {
    // Ignore chmod failures on filesystems that disallow mode updates.
  }
  renameSync(tmpPath, absPath);
};

/**
 * Stage a Child -> Parent 3-way merge into an isolated `merge-staging`
 * directory so Parent can resolve overlapping conflicts without ever
 * mutating the live Parent working tree prior to verified promotion.
 */
export const stageThreeWayMergeConflict = (input: {
  readonly stagingRoot: string;
  readonly baseDir: string;
  readonly parentDir: string;
  readonly childDir: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly parentLabel?: string;
  readonly childLabel?: string;
  readonly readBaseText?: (relPath: string) => string | undefined;
}): StagedMergeConflictResult => {
  mkdirSync(dirname(input.stagingRoot), { recursive: true, mode: 0o700 });
  rmSync(input.stagingRoot, { recursive: true, force: true });
  cpSync(input.parentDir, input.stagingRoot, {
    recursive: true,
    verbatimSymlinks: true,
  });

  const cleanMergedPaths: string[] = [];
  const conflictedFiles: StagedConflictFile[] = [];
  const targetPaths: string[] = [];

  for (const relPath of [...new Set(input.changedPaths)].sort()) {
    const baseText =
      (input.readBaseText !== undefined
        ? input.readBaseText(relPath)
        : readUtf8IfRegularFile(join(input.baseDir, relPath))) ?? "";
    const parentPath = join(input.parentDir, relPath);
    const childPath = join(input.childDir, relPath);
    const parentText = readUtf8IfRegularFile(parentPath);
    const childText = readUtf8IfRegularFile(childPath);
    const stagedTarget = join(input.stagingRoot, relPath);

    if (childText === undefined) {
      if (parentText === baseText) {
        rmSync(stagedTarget, { force: true });
        cleanMergedPaths.push(relPath);
        targetPaths.push(relPath);
      } else if (parentText !== undefined) {
        const marked = [
          `<<<<<<< ${input.parentLabel ?? "parent"}`,
          parentText.replace(/\n$/u, ""),
          "=======",
          `>>>>>>> ${input.childLabel ?? "child"} (deleted)`,
          "",
        ].join("\n");
        writeAtomicUtf8(stagedTarget, marked);
        conflictedFiles.push({
          path: relPath,
          conflictCount: 1,
          hunks: [
            {
              baseStartLine: 1,
              baseEndLine: 1,
              parentLines: parentText.split(/\r?\n/u),
              childLines: [],
            },
          ],
        });
        targetPaths.push(relPath);
      }
      continue;
    }

    if (parentText === undefined) {
      writeAtomicUtf8(stagedTarget, childText);
      cleanMergedPaths.push(relPath);
      targetPaths.push(relPath);
      continue;
    }

    const rendered = mergeThreeWayTextWithConflicts(
      baseText,
      parentText,
      childText,
      {
        parentLabel: input.parentLabel ?? "parent",
        childLabel: input.childLabel ?? "child",
      },
    );
    if (rendered._tag === "Merged") {
      writeAtomicUtf8(stagedTarget, rendered.text);
      cleanMergedPaths.push(relPath);
    } else {
      writeAtomicUtf8(stagedTarget, rendered.markedText);
      conflictedFiles.push({
        path: relPath,
        conflictCount: rendered.conflictCount,
        hunks: rendered.hunks,
      });
    }
    targetPaths.push(relPath);
  }

  const summaryLines = [
    `Staged 3-way merge conflict summary (${conflictedFiles.length} conflicting file(s), ${cleanMergedPaths.length} cleanly merged):`,
    ...conflictedFiles.map(
      (f) =>
        `- ${f.path}: ${f.conflictCount} conflict block(s) at lines ${f.hunks.map((h) => `${h.baseStartLine}-${h.baseEndLine}`).join(", ")}`,
    ),
  ];

  return {
    stagingRoot: input.stagingRoot,
    cleanMergedPaths,
    conflictedFiles,
    targetPaths,
    artifactSummary: summaryLines.join("\n"),
  };
};

/**
 * Atomically promote resolved files from `stagingRoot` into `parentDir`.
 * Fails closed if ANY target file still contains unresolved conflict markers.
 */
export const promoteStagedMerge = (input: {
  readonly stagingRoot: string;
  readonly parentDir: string;
  readonly targetPaths: ReadonlyArray<string>;
}): PromoteStagedMergeResult => {
  const unresolvedPaths: string[] = [];
  const stagedContents = new Map<string, string | null>();

  for (const relPath of input.targetPaths) {
    const stagedPath = join(input.stagingRoot, relPath);
    const read = readRegularUtf8Atomic(stagedPath);
    if (read._tag === "Missing") {
      stagedContents.set(relPath, null);
      continue;
    }
    if (read._tag === "Unsupported") {
      unresolvedPaths.push(relPath);
      continue;
    }
    if (hasConflictMarkers(read.text)) {
      unresolvedPaths.push(relPath);
      continue;
    }
    stagedContents.set(relPath, read.text);
  }

  if (unresolvedPaths.length > 0) {
    return {
      _tag: "Rejected",
      reason: `Unresolved merge conflict markers remain in: ${unresolvedPaths.join(", ")}`,
      unresolvedPaths,
    };
  }

  const promotedPaths: string[] = [];
  for (const [relPath, content] of stagedContents) {
    const parentTarget = join(input.parentDir, relPath);
    if (content === null) {
      rmSync(parentTarget, { force: true });
    } else {
      writeAtomicUtf8(parentTarget, content);
    }
    promotedPaths.push(relPath);
  }
  return { _tag: "Promoted", promotedPaths };
};

export const disposeStagedMerge = (stagingRoot: string): void => {
  rmSync(stagingRoot, { recursive: true, force: true });
};

export interface StagedMergeFileStatus {
  readonly path: string;
  readonly hasConflictMarkers: boolean;
}

export interface StagedMergeInspection {
  readonly staged: boolean;
  readonly stagingRoot: string;
  readonly files: ReadonlyArray<StagedMergeFileStatus>;
  readonly unresolvedPaths: ReadonlyArray<string>;
}

const walkRelativeFiles = (rootDir: string, prefix = ""): string[] => {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkRelativeFiles(full, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
};

/**
 * Inspect an isolated `merge-staging` directory so Parent / Human UI can see
 * which files remain unresolved before calling `promoteStagedMerge`.
 */
export const inspectStagedMerge = (
  stagingRoot: string,
): StagedMergeInspection => {
  const relPaths = walkRelativeFiles(stagingRoot).sort();
  if (relPaths.length === 0) {
    return {
      staged: false,
      stagingRoot,
      files: [],
      unresolvedPaths: [],
    };
  }
  const files: StagedMergeFileStatus[] = [];
  const unresolvedPaths: string[] = [];
  for (const relPath of relPaths) {
    const read = readRegularUtf8Atomic(join(stagingRoot, relPath));
    const unresolved = read._tag !== "Utf8" || hasConflictMarkers(read.text);
    files.push({ path: relPath, hasConflictMarkers: unresolved });
    if (unresolved) unresolvedPaths.push(relPath);
  }
  return {
    staged: true,
    stagingRoot,
    files,
    unresolvedPaths,
  };
};

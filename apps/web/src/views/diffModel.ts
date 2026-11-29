/**
 * F3.2 — Pure multi-file Unified / Split diff & word-diff model built on
 * `diff@9.0.0`, plus safe projection readers for `WorkDetailRes` and
 * `VerificationRes` (zero domain authority inference).
 */
import {
  diffWordsWithSpace,
  parsePatch,
  type StructuredPatchHunk,
  structuredPatch,
} from "diff";

export type DiffFileStatus = "Added" | "Modified" | "Deleted" | "Renamed";
export type DiffViewMode = "unified" | "split";

export interface ProjectedChangedFile {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly status?: DiffFileStatus | undefined;
  readonly oldContent?: string | undefined;
  readonly newContent?: string | undefined;
  readonly patch?: string | undefined;
  readonly language?: string | undefined;
}

export interface ProjectedCommandRun {
  readonly command: string;
  readonly exitCode: number | null;
  readonly durationMs?: number | undefined;
  readonly cwd?: string | undefined;
  readonly logExcerpt?: string | undefined;
}

export interface ProjectedVerifierSummary {
  readonly commands: ReadonlyArray<ProjectedCommandRun>;
  readonly logExcerpt?: string | undefined;
}

export interface WordSegment {
  readonly value: string;
  readonly emphasized: boolean;
}

export type UnifiedDiffRow =
  | {
      readonly key: string;
      readonly kind: "hunk";
      readonly header: string;
    }
  | {
      readonly key: string;
      readonly kind: "context" | "add" | "del";
      readonly oldLine: number | null;
      readonly newLine: number | null;
      readonly content: string;
      readonly segments?: ReadonlyArray<WordSegment> | undefined;
    };

export interface SplitDiffSide {
  readonly kind: "context" | "add" | "del" | "empty";
  readonly lineNumber: number | null;
  readonly content: string;
  readonly segments?: ReadonlyArray<WordSegment> | undefined;
}

export type SplitDiffRow =
  | {
      readonly key: string;
      readonly kind: "hunk";
      readonly header: string;
    }
  | {
      readonly key: string;
      readonly kind: "pair";
      readonly left: SplitDiffSide;
      readonly right: SplitDiffSide;
    };

export interface ComputedDiffFile {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly status: DiffFileStatus;
  readonly language: string;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly unifiedRows: ReadonlyArray<UnifiedDiffRow>;
  readonly splitRows: ReadonlyArray<SplitDiffRow>;
}

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, string>> = {
  ts: "tsx",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  js: "jsx",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  css: "css",
  html: "markup",
  md: "markdown",
  yml: "yaml",
  yaml: "yaml",
  sh: "bash",
  bash: "bash",
  py: "python",
  rs: "rust",
  go: "go",
  sql: "sql",
};

export const inferLanguageFromPath = (filePath: string): string => {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0 || dot === filePath.length - 1) {
    return "plain";
  }
  const ext = filePath.slice(dot + 1).toLowerCase();
  return EXTENSION_LANGUAGE_MAP[ext] ?? "plain";
};

const computeWordPair = (
  removedText: string,
  addedText: string,
): {
  readonly delSegments: ReadonlyArray<WordSegment>;
  readonly addSegments: ReadonlyArray<WordSegment>;
} => {
  const parts = diffWordsWithSpace(removedText, addedText);
  const delSegments: WordSegment[] = [];
  const addSegments: WordSegment[] = [];
  for (const part of parts) {
    if (part.added) {
      addSegments.push({ value: part.value, emphasized: true });
    } else if (part.removed) {
      delSegments.push({ value: part.value, emphasized: true });
    } else {
      delSegments.push({ value: part.value, emphasized: false });
      addSegments.push({ value: part.value, emphasized: false });
    }
  }
  return { delSegments, addSegments };
};

const buildRowsFromHunks = (
  hunks: ReadonlyArray<StructuredPatchHunk>,
): {
  readonly addedLines: number;
  readonly removedLines: number;
  readonly unifiedRows: ReadonlyArray<UnifiedDiffRow>;
  readonly splitRows: ReadonlyArray<SplitDiffRow>;
} => {
  let addedLines = 0;
  let removedLines = 0;
  const unifiedRows: UnifiedDiffRow[] = [];
  const splitRows: SplitDiffRow[] = [];

  hunks.forEach((hunk, hunkIdx) => {
    const header = `@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`;
    unifiedRows.push({
      key: `hunk-${String(hunkIdx)}`,
      kind: "hunk",
      header,
    });
    splitRows.push({
      key: `split-hunk-${String(hunkIdx)}`,
      kind: "hunk",
      header,
    });

    let oldCursor = hunk.oldStart;
    let newCursor = hunk.newStart;
    let idx = 0;

    while (idx < hunk.lines.length) {
      const rawLine = hunk.lines[idx] ?? "";
      const marker = rawLine[0];
      if (marker === "\\") {
        idx += 1;
        continue;
      }

      if (marker === " ") {
        const content = rawLine.slice(1);
        const oldLine = oldCursor++;
        const newLine = newCursor++;
        unifiedRows.push({
          key: `u-${String(hunkIdx)}-${String(idx)}`,
          kind: "context",
          oldLine,
          newLine,
          content,
        });
        splitRows.push({
          key: `s-${String(hunkIdx)}-${String(idx)}`,
          kind: "pair",
          left: { kind: "context", lineNumber: oldLine, content },
          right: { kind: "context", lineNumber: newLine, content },
        });
        idx += 1;
        continue;
      }

      // Collect contiguous block of '-' followed by '+' so we can pair lines
      // for Split view and word-level inline emphasis.
      const dels: Array<{
        readonly oldLine: number;
        readonly content: string;
      }> = [];
      const adds: Array<{
        readonly newLine: number;
        readonly content: string;
      }> = [];

      while (idx < hunk.lines.length && hunk.lines[idx]?.startsWith("-")) {
        const content = (hunk.lines[idx] ?? "").slice(1);
        dels.push({ oldLine: oldCursor++, content });
        removedLines += 1;
        idx += 1;
      }
      while (idx < hunk.lines.length && hunk.lines[idx]?.startsWith("\\")) {
        idx += 1;
      }
      while (idx < hunk.lines.length && hunk.lines[idx]?.startsWith("+")) {
        const content = (hunk.lines[idx] ?? "").slice(1);
        adds.push({ newLine: newCursor++, content });
        addedLines += 1;
        idx += 1;
      }
      while (idx < hunk.lines.length && hunk.lines[idx]?.startsWith("\\")) {
        idx += 1;
      }

      const pairCount = Math.min(dels.length, adds.length);
      const wordPairs = Array.from({ length: pairCount }, (_, pIdx) =>
        computeWordPair(dels[pIdx]?.content ?? "", adds[pIdx]?.content ?? ""),
      );

      dels.forEach((del, dIdx) => {
        unifiedRows.push({
          key: `u-del-${String(hunkIdx)}-${String(del.oldLine)}`,
          kind: "del",
          oldLine: del.oldLine,
          newLine: null,
          content: del.content,
          segments: wordPairs[dIdx]?.delSegments,
        });
      });
      adds.forEach((add, aIdx) => {
        unifiedRows.push({
          key: `u-add-${String(hunkIdx)}-${String(add.newLine)}`,
          kind: "add",
          oldLine: null,
          newLine: add.newLine,
          content: add.content,
          segments: wordPairs[aIdx]?.addSegments,
        });
      });

      const maxRows = Math.max(dels.length, adds.length);
      for (let rIdx = 0; rIdx < maxRows; rIdx += 1) {
        const del = dels[rIdx];
        const add = adds[rIdx];
        splitRows.push({
          key: `s-chg-${String(hunkIdx)}-${String(del?.oldLine ?? "x")}-${String(add?.newLine ?? "x")}-${String(rIdx)}`,
          kind: "pair",
          left:
            del === undefined
              ? { kind: "empty", lineNumber: null, content: "" }
              : {
                  kind: "del",
                  lineNumber: del.oldLine,
                  content: del.content,
                  segments: wordPairs[rIdx]?.delSegments,
                },
          right:
            add === undefined
              ? { kind: "empty", lineNumber: null, content: "" }
              : {
                  kind: "add",
                  lineNumber: add.newLine,
                  content: add.content,
                  segments: wordPairs[rIdx]?.addSegments,
                },
        });
      }
    }
  });

  return { addedLines, removedLines, unifiedRows, splitRows };
};

const stripDiffPrefix = (rawName: string | undefined): string => {
  if (rawName === undefined) {
    return "";
  }
  return rawName.replace(/^(?:a\/|b\/)/, "").trim();
};

const inferStatus = (file: ProjectedChangedFile): DiffFileStatus => {
  if (file.status !== undefined) {
    return file.status;
  }
  if (file.oldPath !== undefined && file.oldPath !== file.path) {
    return "Renamed";
  }
  if ((file.oldContent ?? "") === "" && (file.newContent ?? "") !== "") {
    return "Added";
  }
  if ((file.oldContent ?? "") !== "" && (file.newContent ?? "") === "") {
    return "Deleted";
  }
  return "Modified";
};

export const computeDiffFiles = (
  files: ReadonlyArray<ProjectedChangedFile>,
): ReadonlyArray<ComputedDiffFile> =>
  files.map((file) => {
    let hunks: ReadonlyArray<StructuredPatchHunk> = [];
    if (typeof file.patch === "string" && file.patch.trim().length > 0) {
      try {
        const parsed = parsePatch(file.patch);
        hunks = parsed[0]?.hunks ?? [];
      } catch {
        hunks = [];
      }
    } else {
      const sp = structuredPatch(
        file.oldPath ?? file.path,
        file.path,
        file.oldContent ?? "",
        file.newContent ?? "",
        "",
        "",
        { context: 3 },
      );
      hunks = sp.hunks;
    }
    const built = buildRowsFromHunks(hunks);
    return {
      path: file.path,
      ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
      status: inferStatus(file),
      language: file.language ?? inferLanguageFromPath(file.path),
      ...built,
    };
  });

export const parseMultiFileUnifiedPatch = (
  patchText: string,
): ReadonlyArray<ProjectedChangedFile> => {
  if (patchText.trim().length === 0) {
    return [];
  }
  let parsed: ReturnType<typeof parsePatch>;
  try {
    parsed = parsePatch(patchText);
  } catch {
    return [];
  }
  return parsed
    .map((entry): ProjectedChangedFile | null => {
      const oldClean = stripDiffPrefix(entry.oldFileName);
      const newClean = stripDiffPrefix(entry.newFileName);
      const isAdded = oldClean === "/dev/null" || oldClean === "";
      const isDeleted = newClean === "/dev/null" || newClean === "";
      const path = isDeleted ? oldClean : newClean || oldClean;
      if (path.length === 0) {
        return null;
      }
      const status: DiffFileStatus = isAdded
        ? "Added"
        : isDeleted
          ? "Deleted"
          : oldClean !== newClean && oldClean.length > 0
            ? "Renamed"
            : "Modified";
      const reconstructed = [
        `--- ${entry.oldFileName ?? `a/${path}`}`,
        `+++ ${entry.newFileName ?? `b/${path}`}`,
        ...entry.hunks.flatMap((h) => [
          `@@ -${String(h.oldStart)},${String(h.oldLines)} +${String(h.newStart)},${String(h.newLines)} @@`,
          ...h.lines,
        ]),
      ].join("\n");
      return {
        path,
        ...(status === "Renamed" ? { oldPath: oldClean } : {}),
        status,
        patch: reconstructed,
      };
    })
    .filter((item): item is ProjectedChangedFile => item !== null);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isDiffStatus = (value: unknown): value is DiffFileStatus =>
  value === "Added" ||
  value === "Modified" ||
  value === "Deleted" ||
  value === "Renamed";

export const extractProjectedDiffFiles = (
  work: unknown,
  verification: unknown,
): ReadonlyArray<ProjectedChangedFile> => {
  for (const source of [work, verification]) {
    if (!isRecord(source)) continue;
    const listCandidate = source.changedFiles ?? source.diffFiles;
    if (Array.isArray(listCandidate)) {
      const mapped = listCandidate
        .map((item): ProjectedChangedFile | null => {
          if (!isRecord(item) || typeof item.path !== "string") {
            return null;
          }
          return {
            path: item.path,
            ...(typeof item.oldPath === "string"
              ? { oldPath: item.oldPath }
              : {}),
            ...(isDiffStatus(item.status) ? { status: item.status } : {}),
            ...(typeof item.oldContent === "string"
              ? { oldContent: item.oldContent }
              : {}),
            ...(typeof item.newContent === "string"
              ? { newContent: item.newContent }
              : {}),
            ...(typeof item.patch === "string" ? { patch: item.patch } : {}),
            ...(typeof item.language === "string"
              ? { language: item.language }
              : {}),
          };
        })
        .filter((item): item is ProjectedChangedFile => item !== null);
      if (mapped.length > 0) {
        return mapped;
      }
    }
    const patchCandidate = source.unifiedDiff ?? source.diffPatch;
    if (
      typeof patchCandidate === "string" &&
      patchCandidate.trim().length > 0
    ) {
      return parseMultiFileUnifiedPatch(patchCandidate);
    }
  }
  return [];
};

export const extractProjectedVerifierSummary = (
  verification: unknown,
  work: unknown,
): ProjectedVerifierSummary | null => {
  for (const source of [verification, work]) {
    if (!isRecord(source)) continue;
    const container = isRecord(source.verifierExecution)
      ? source.verifierExecution
      : source;
    const rawCommands =
      container.executedCommands ?? container.commandRuns ?? container.commands;
    const logExcerpt =
      typeof container.logExcerpt === "string"
        ? container.logExcerpt
        : undefined;
    if (Array.isArray(rawCommands)) {
      const commands = rawCommands
        .map((cmd): ProjectedCommandRun | null => {
          if (!isRecord(cmd) || typeof cmd.command !== "string") {
            return null;
          }
          return {
            command: cmd.command,
            exitCode: typeof cmd.exitCode === "number" ? cmd.exitCode : null,
            ...(typeof cmd.durationMs === "number"
              ? { durationMs: cmd.durationMs }
              : {}),
            ...(typeof cmd.cwd === "string" ? { cwd: cmd.cwd } : {}),
            ...(typeof cmd.logExcerpt === "string"
              ? { logExcerpt: cmd.logExcerpt }
              : {}),
          };
        })
        .filter((cmd): cmd is ProjectedCommandRun => cmd !== null);
      if (commands.length > 0 || logExcerpt !== undefined) {
        return {
          commands,
          ...(logExcerpt === undefined ? {} : { logExcerpt }),
        };
      }
    } else if (logExcerpt !== undefined) {
      return { commands: [], logExcerpt };
    }
  }
  return null;
};

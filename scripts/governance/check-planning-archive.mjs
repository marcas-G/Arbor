#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const frozenKnownProblemIds = new Set(
  Array.from({ length: 22 }, (_, idx) => `KP-${String(idx).padStart(3, "0")}`),
);

export function stripHtmlCommentBlocks(text) {
  const visibleLines = [];
  let inComment = false;
  for (const line of String(text).split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!inComment && trimmed.startsWith("<!--")) {
      if (!trimmed.endsWith("-->")) inComment = true;
      continue;
    }
    if (inComment) {
      if (trimmed.endsWith("-->")) inComment = false;
      continue;
    }
    visibleLines.push(line);
  }
  return visibleLines.join("\n");
}

function readUtf8OrNull(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function startsWithOpenStatus(rawValue) {
  const cleaned = rawValue.trim().replace(/^\*+/u, "").trim();
  return /^OPEN\b/iu.test(cleaned);
}

export function findOpenGapStatusInDoc(markdown) {
  const lines = String(markdown).split(/\r?\n/u);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const inlineMatch =
      /^\s*(?:\*\*Status:\*\*|Status:|状态：|\*\*状态：\*\*)\s*(.+)$/iu.exec(
        line,
      );
    if (inlineMatch && startsWithOpenStatus(inlineMatch[1])) {
      return line.trim();
    }
    if (/^\s*##\s*(?:Status|状态)\s*$/iu.test(line)) {
      for (
        let nextIdx = idx + 1;
        nextIdx < Math.min(lines.length, idx + 8);
        nextIdx += 1
      ) {
        const candidate = lines[nextIdx].trim();
        if (!candidate || candidate.startsWith(">")) continue;
        if (startsWithOpenStatus(candidate)) return candidate;
        break;
      }
    }
  }
  return null;
}

export function validateKnownProblemsStub(knownProblemsText) {
  const errors = [];
  const rawLines = String(knownProblemsText).split(/\r?\n/u);
  let inComment = false;

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (/^#{3,6}\s+KP-/u.test(trimmed)) {
      errors.push(
        `docs/KNOWN_PROBLEMS.md contains forbidden ### KP- problem block: ${trimmed}`,
      );
    }

    if (!inComment && trimmed.startsWith("<!--")) {
      if (!trimmed.endsWith("-->")) inComment = true;
      continue;
    }
    if (inComment) {
      const commentHeading = /^##\s+(KP-\d+)\b/u.exec(trimmed);
      if (commentHeading && !frozenKnownProblemIds.has(commentHeading[1])) {
        errors.push(
          `docs/KNOWN_PROBLEMS.md compatibility index contains non-archived ID ${commentHeading[1]}`,
        );
      }
      if (trimmed.endsWith("-->")) inComment = false;
      continue;
    }

    if (/^##\s+KP-/u.test(trimmed)) {
      errors.push(
        `docs/KNOWN_PROBLEMS.md contains forbidden visible ## KP- problem block: ${trimmed}`,
      );
    }
    if (trimmed === "**问题编号**") {
      errors.push(
        "docs/KNOWN_PROBLEMS.md contains legacy inline KP problem-block fields (**问题编号**)",
      );
    }
  }

  return errors;
}

export const parseKnownProblems = (text) =>
  stripHtmlCommentBlocks(text)
    .split(/(?=^#{2,3}\s+KP-)/mu)
    .filter((block) => /^#{2,3}\s+KP-/u.test(block))
    .map((block) => ({
      id: block.match(/^#{2,3}\s+(KP-\d+)/u)?.[1] ?? "unknown",
      priority: block.match(/\*\*优先级\*\*\s*\n([^\n]+)/u)?.[1] ?? "UNSET",
    }));

export const evaluateTrackerArchiveBlockers = (knownProblemsText, rootDir) => {
  const inlineBlocks = parseKnownProblems(knownProblemsText);
  const archive = checkPlanningArchive({ rootDir });
  return [
    ...(inlineBlocks.length > 0
      ? [
          `inline KP blocks in docs/KNOWN_PROBLEMS.md: ${inlineBlocks.map((p) => p.id).join(", ")}`,
        ]
      : []),
    ...archive.errors.map((err) => `planning archive: ${err}`),
  ];
};

export function checkPlanningArchive({ rootDir = defaultRoot } = {}) {
  const errors = [];
  const planningDir = join(rootDir, "planning");

  try {
    const entries = readdirSync(planningDir, { withFileTypes: true });
    errors.push(
      `retired planning/ archive directory must not be reintroduced (${entries.length} entries found; use GitHub Issues and docs/design/ instead)`,
    );
  } catch (error) {
    if (error?.code !== "ENOENT") {
      errors.push(
        `retired planning/ archive path must not exist: ${String(error)}`,
      );
    }
  }

  const knownProblemsText = readUtf8OrNull(
    join(rootDir, "docs", "KNOWN_PROBLEMS.md"),
  );
  if (knownProblemsText === null) {
    errors.push("missing docs/KNOWN_PROBLEMS.md governance stub");
  } else {
    errors.push(...validateKnownProblemsStub(knownProblemsText));
  }

  return {
    ok: errors.length === 0,
    errors,
    gapFileCount: 0,
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkPlanningArchive();
  if (!result.ok) {
    console.error(result.errors.map((err) => `- ${err}`).join("\n"));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}

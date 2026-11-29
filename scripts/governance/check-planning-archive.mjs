#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const FROZEN_PLANNING_GAP_FILES = Object.freeze([
  "AH7-DG-01-settled-tool-observation-replay.md",
  "AH7-DG-02-reconcilable-tool-proof.md",
  "AITSC-DG-01-model-interaction-and-tool-surface.md",
  "BLACKBOX-GAP-01-real-provider-completion-claim-instability.md",
  "CAPA-DG-01-control-action-permission-and-approval.md",
  "CRAC-DG-01-root-conversation-action-capability.md",
  "DG-01-hard-bound-dependency.md",
  "DG-02-expected-deliverable-matcher.md",
  "DG-03-policy-revision-fields.md",
  "DG-04-permissiongrantid-prefix.md",
  "DG-05-workspace-agentbinding-typing.md",
  "DG-06-architecture-test-placement.md",
  "DOGFOOD-DG-01-settled-provider-turn-active-execution.md",
  "DOGFOOD-DG-02-conversation-retry-storm.md",
  "DOGFOOD-DG-03-tool-resource-sandbox-path.md",
  "DPM-DG-01-project-directory-and-lifecycle-management.md",
  "EEB-DG-01-coordination-catch-all.md",
  "FT-DG-01-ui-project-resource-boundary.md",
  "FT-DG-02-completed-work-observability.md",
  "FT-DG-03-external-command-runtime-validation.md",
  "MAC-DG-01-minimal-architecture-convergence.md",
  "P1-DG-01-error-algebra-fencing-persistence.md",
  "P1-DG-02-resolution-receipt-attempt.md",
  "P1-DG-03-idempotency-identity.md",
  "P1-DG-04-fencing-scope-predicate.md",
  "P1-DG-05-createproject-bootstrap.md",
  "P1-DG-06-event-journal-semantics.md",
  "P1-DG-07-schema-precision.md",
  "P1-DG-08-resource-ownership-lifecycle.md",
  "P1-DG-09-retention-and-migration.md",
  "P1-DG-10-port-idgen-scope.md",
  "P1-DG-11-authority-predicate.md",
  "P12-DG-01-d4-durable-progress-owner-conflict.md",
  "P5-DG-01-current-work-selection.md",
  "P7-GAP-01.md",
  "RGI-DG-01-root-conversation-work-initiation.md",
  "S1-blocked-work-episode-recovery-visibility.md",
  "S4-CONTEXT-DG-01-assistant-message-work-context.md",
  "SCRC-DG-01-session-context-runtime-convergence.md",
  "SCRC-DG-02-context-overflow-successor-identity.md",
  "SDO-DG-01-specialist-delegation-orchestration.md",
  "TOOL-AUTH-DG-01-execution-tool-capability-source.md",
  "WSC-DG-01-dependency-satisfaction-wake.md",
  "verification-execution-settlement-gap.md",
]);

const frozenGapSet = new Set(FROZEN_PLANNING_GAP_FILES);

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
  const gapsDir = join(rootDir, "planning", "gaps");

  let dirEntries;
  try {
    dirEntries = readdirSync(gapsDir, { withFileTypes: true });
  } catch {
    return {
      ok: false,
      errors: ["missing planning/gaps directory"],
      gapFileCount: 0,
    };
  }

  const foundGapFiles = [];
  let hasReadme = false;

  for (const entry of dirEntries) {
    if (!entry.isFile()) {
      errors.push(
        `unexpected non-file entry in frozen planning/gaps/ archive: ${entry.name}`,
      );
      continue;
    }
    if (entry.name === "README.md") {
      hasReadme = true;
      continue;
    }
    if (!frozenGapSet.has(entry.name)) {
      errors.push(
        `new file added to frozen planning/gaps/ archive (use GitHub Issues instead): planning/gaps/${entry.name}`,
      );
      continue;
    }
    foundGapFiles.push(entry.name);
  }

  if (!hasReadme) {
    errors.push("missing planning/gaps/README.md archive index");
  } else {
    const readmeText = readUtf8OrNull(join(gapsDir, "README.md"));
    if (readmeText === null) {
      errors.push("unreadable planning/gaps/README.md");
    } else {
      for (const line of readmeText.split(/\r?\n/u)) {
        if (line.startsWith("|") && /\|\s*OPEN\s*\|\s*$/u.test(line)) {
          errors.push(
            `planning/gaps/README.md marks an archived gap OPEN: ${line.trim()}`,
          );
        }
      }
    }
  }

  const foundSet = new Set(foundGapFiles);
  for (const expected of FROZEN_PLANNING_GAP_FILES) {
    if (!foundSet.has(expected)) {
      errors.push(
        `missing expected archived gap file: planning/gaps/${expected}`,
      );
    }
  }

  for (const filename of foundGapFiles.sort()) {
    const content = readUtf8OrNull(join(gapsDir, filename));
    if (content === null) {
      errors.push(`unreadable planning/gaps/${filename}`);
      continue;
    }
    if (!content.includes("Archived Design Gap")) {
      errors.push(
        `planning/gaps/${filename} is missing its Archived Design Gap header`,
      );
    }
    const openStatus = findOpenGapStatusInDoc(content);
    if (openStatus !== null) {
      errors.push(
        `planning/gaps/${filename} declares active OPEN status: ${openStatus}`,
      );
    }
  }

  const releaseMatrixPath = join(
    rootDir,
    "planning",
    "release",
    "full-delivery-gap-and-acceptance-matrix.md",
  );
  const releaseMatrixText = readUtf8OrNull(releaseMatrixPath);
  if (releaseMatrixText !== null) {
    const matrixOpen = findOpenGapStatusInDoc(releaseMatrixText);
    if (matrixOpen !== null) {
      errors.push(
        `planning/release/full-delivery-gap-and-acceptance-matrix.md declares active OPEN status: ${matrixOpen}`,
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
    gapFileCount: foundGapFiles.length,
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

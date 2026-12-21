import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import type { ToolExecutionResult } from "../runtime/types.js";
import { bounded, type ToolExecutor } from "../runtime.js";
import { buildEditDiffPreview } from "./edit-diff.js";
import { executeFilesystemTool } from "./filesystem-result.js";
import {
  readRegularText,
  replaceTextHunk,
  withSandboxParent,
} from "./filesystem-walk.js";
import { assertWritableTargetNotProtected } from "./protected-paths.js";

const MAX_EDIT_BYTES = 5_000_000;
const MAX_EDITS_PER_CALL = 50;

interface SingleHunkEdit {
  readonly oldString: string;
  readonly newString: string;
  readonly replaceAll?: boolean;
}

const applySequentialHunks = (
  initial: string,
  edits: ReadonlyArray<SingleHunkEdit>,
): { readonly content: string; readonly totalReplacements: number } => {
  if (
    !Array.isArray(edits) ||
    edits.length === 0 ||
    edits.length > MAX_EDITS_PER_CALL
  ) {
    throw new Error("multi_edit requires 1..50 edits");
  }
  let current = initial;
  let totalReplacements = 0;
  for (let idx = 0; idx < edits.length; idx += 1) {
    const hunk = edits[idx];
    if (
      hunk === undefined ||
      typeof hunk.oldString !== "string" ||
      typeof hunk.newString !== "string"
    ) {
      throw new Error(`multi_edit hunk #${idx + 1} is invalid`);
    }
    const applied = replaceTextHunk(
      current,
      hunk.oldString,
      hunk.newString,
      hunk.replaceAll === true,
    );
    if (!applied.ok) {
      if (applied.reason === "empty-or-noop") {
        throw new Error(`multi_edit hunk #${idx + 1} is invalid`);
      }
      if (applied.reason === "not-found") {
        const hint =
          applied.nearestCandidate === undefined
            ? ""
            : ` (nearest candidate around line ${applied.nearestCandidate.line}: ${JSON.stringify(applied.nearestCandidate.preview)})`;
        throw new Error(
          `multi_edit hunk #${idx + 1} oldString not found${hint} (all hunks rolled back)`,
        );
      }
      const linesSuffix =
        applied.matchLines !== undefined && applied.matchLines.length > 0
          ? ` at lines ${applied.matchLines.join(", ")}`
          : "";
      throw new Error(
        `multi_edit hunk #${idx + 1} matched ${applied.matchCount} times${linesSuffix} without replaceAll (all hunks rolled back)`,
      );
    }
    current = applied.content;
    totalReplacements += applied.count;
  }
  return { content: current, totalReplacements };
};

export const multiEditExecutor: ToolExecutor = {
  name: "multi_edit",
  write: true,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync(() => {
      let effectPossible = false;
      return executeFilesystemTool(
        () => {
          const args = JSON.parse(intent.argumentsJson) as {
            target: { mount: string; path: string };
            edits: ReadonlyArray<SingleHunkEdit>;
          };
          assertWritableTargetNotProtected(sandbox, args.target, "multi_edit");
          return withSandboxParent(
            sandbox,
            args.target,
            "ReadWrite",
            false,
            (parent, name) => {
              const target = join(parent, name);
              const info = lstatSync(target);
              if (!info.isFile() || info.isSymbolicLink()) {
                throw new Error("multi_edit target must be an ordinary file");
              }
              const content = readRegularText(target, MAX_EDIT_BYTES);
              if (content === undefined) {
                throw new Error("multi_edit target is not text");
              }
              const applied = applySequentialHunks(content, args.edits);
              const temporary = join(
                parent,
                `.arbor-multiedit-${randomUUID()}`,
              );
              let fd: number | undefined;
              let result: ToolExecutionResult | undefined;
              let cleanupError: unknown;
              try {
                fd = openSync(
                  temporary,
                  constants.O_WRONLY |
                    constants.O_CREAT |
                    constants.O_EXCL |
                    constants.O_NOFOLLOW,
                  info.mode & 0o777,
                );
                writeFileSync(fd, applied.content, "utf8");
                fchmodSync(fd, info.mode & 0o777);
                fsyncSync(fd);
                closeSync(fd);
                fd = undefined;
                renameSync(temporary, target);
                effectPossible = true;
                const directoryFd = openSync(
                  parent,
                  constants.O_RDONLY | constants.O_DIRECTORY,
                );
                try {
                  if (!fstatSync(directoryFd).isDirectory()) {
                    throw new Error("multi_edit parent changed");
                  }
                  fsyncSync(directoryFd);
                } finally {
                  closeSync(directoryFd);
                }
                result = {
                  settlement: { _tag: "Success" as const },
                  observation: bounded(
                    JSON.stringify({
                      applied: true,
                      editsApplied: args.edits.length,
                      replacements: applied.totalReplacements,
                      byteSize: Buffer.byteLength(applied.content),
                      diffPreview: buildEditDiffPreview(
                        content,
                        applied.content,
                      ),
                    }),
                  ),
                  resultRef: null,
                };
              } finally {
                if (fd !== undefined) {
                  try {
                    closeSync(fd);
                  } catch (error) {
                    cleanupError = error;
                    effectPossible = true;
                  }
                }
                try {
                  unlinkSync(temporary);
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                    cleanupError = error;
                    effectPossible = true;
                  }
                }
              }
              if (cleanupError !== undefined) throw cleanupError;
              if (result === undefined) {
                throw new Error("multi_edit produced no result");
              }
              return result;
            },
          );
        },
        () =>
          effectPossible
            ? {
                settlement: {
                  _tag: "OutcomeUnknown",
                  reconciliationRefs: [String(intent.invocationId)],
                },
                observation: bounded(
                  "multi_edit may have been applied; inspect the file before retrying",
                ),
                resultRef: null,
              }
            : undefined,
      );
    }),
};

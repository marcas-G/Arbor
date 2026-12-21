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

export const editExecutor: ToolExecutor = {
  name: "edit",
  write: true,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync(() => {
      let effectPossible = false;
      return executeFilesystemTool(
        () => {
          const args = JSON.parse(intent.argumentsJson) as {
            target: { mount: string; path: string };
            oldString: string;
            newString: string;
            replaceAll?: boolean;
          };
          assertWritableTargetNotProtected(sandbox, args.target, "edit");
          return withSandboxParent(
            sandbox,
            args.target,
            "ReadWrite",
            false,
            (parent, name) => {
              const target = join(parent, name);
              const info = lstatSync(target);
              if (!info.isFile() || info.isSymbolicLink())
                throw new Error("edit target must be an ordinary file");
              const content = readRegularText(target, MAX_EDIT_BYTES);
              if (content === undefined)
                throw new Error("edit target is not text");
              const replacement = replaceTextHunk(
                content,
                args.oldString,
                args.newString,
                args.replaceAll === true,
              );
              if (!replacement.ok) {
                if (replacement.reason === "empty-or-noop") {
                  throw new Error(
                    "edit string is missing or ambiguous: oldString is empty or identical to newString",
                  );
                }
                if (replacement.reason === "not-found") {
                  const hint =
                    replacement.nearestCandidate === undefined
                      ? ""
                      : `; nearest candidate around line ${replacement.nearestCandidate.line}: ${JSON.stringify(replacement.nearestCandidate.preview)}`;
                  throw new Error(
                    `edit string is missing or ambiguous: oldString was not found in file${hint}`,
                  );
                }
                const linesSuffix =
                  replacement.matchLines !== undefined &&
                  replacement.matchLines.length > 0
                    ? ` at lines ${replacement.matchLines.join(", ")}`
                    : "";
                throw new Error(
                  `edit string is missing or ambiguous: oldString matched ${replacement.matchCount} times${linesSuffix}; include more surrounding context or pass replaceAll: true`,
                );
              }
              const temporary = join(parent, `.arbor-edit-${randomUUID()}`);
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
                writeFileSync(fd, replacement.content, "utf8");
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
                  if (!fstatSync(directoryFd).isDirectory())
                    throw new Error("edit parent changed");
                  fsyncSync(directoryFd);
                } finally {
                  closeSync(directoryFd);
                }
                result = {
                  settlement: { _tag: "Success" as const },
                  observation: bounded(
                    JSON.stringify({
                      replaced: true,
                      count: replacement.count,
                      ...(replacement.matchMode === "exact"
                        ? {}
                        : { matchMode: replacement.matchMode }),
                      byteSize: Buffer.byteLength(replacement.content),
                      diffPreview: buildEditDiffPreview(
                        content,
                        replacement.content,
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
              if (result === undefined)
                throw new Error("edit produced no result");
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
                  "the edit may have been applied; inspect the file before retrying",
                ),
                resultRef: null,
              }
            : undefined,
      );
    }),
};

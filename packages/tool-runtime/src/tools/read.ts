import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { Effect } from "effect";
import { boundedJsonObservation, truncateHeadTail } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";
import { resolveSandboxTarget } from "../sandbox-target.js";
import { executeFilesystemTool } from "./filesystem-result.js";

/** Same single-file ceiling as the grep walker: a workspace-local file the
 * model asks to read must not be able to exhaust daemon memory. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const formatNumberedLines = (
  text: string,
  startLine: number,
): { readonly numberedText: string; readonly endLine: number } => {
  if (text.length === 0) {
    return { numberedText: "", endLine: startLine };
  }
  const lines = text.split(/\r?\n/u);
  const numbered = lines.map((line, index) => `${startLine + index}: ${line}`);
  return {
    numberedText: numbered.join("\n"),
    endLine: startLine + lines.length - 1,
  };
};

const countLinesBefore = (content: string, offset: number): number => {
  if (offset <= 0) return 1;
  let line = 1;
  const bound = Math.min(offset, content.length);
  for (let index = 0; index < bound; index += 1) {
    if (content.charCodeAt(index) === 10) line += 1;
  }
  return line;
};

/** P4 `08` §2: ReadOnly. */
export const readExecutor: ToolExecutor = {
  name: "read",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync(
      (): ToolExecutionResult =>
        executeFilesystemTool(() => {
          const args = JSON.parse(intent.argumentsJson) as {
            target: { mount: string; path: string };
            offset?: number;
            limit?: number;
          };
          const resolved = resolveSandboxTarget(sandbox, args.target, {
            access: "ReadOnly",
          });
          const descriptor = openSync(
            resolved,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
          );
          let content: string;
          try {
            const stats = fstatSync(descriptor);
            if (stats.isDirectory()) {
              const directoryError = new Error(
                "target path is a directory, expected a file",
              ) as NodeJS.ErrnoException;
              directoryError.code = "EISDIR";
              throw directoryError;
            }
            const size = stats.size;
            if (size > MAX_FILE_BYTES) {
              const errorPayload = {
                error: "file exceeds the read size limit",
                byteSize: size,
                limitBytes: MAX_FILE_BYTES,
              };
              const raw = JSON.stringify(errorPayload);
              return {
                settlement: { _tag: "Success" },
                observation: boundedJsonObservation(
                  () => ({ value: errorPayload, truncated: false }),
                  { fullRawText: raw },
                ),
                resultRef: null,
              };
            }
            content = readFileSync(descriptor, "utf8");
          } finally {
            closeSync(descriptor);
          }
          const offset = args.offset ?? 0;
          const limit = args.limit ?? content.length;
          const slice = content.slice(offset, offset + limit);
          const sliceTruncated = slice.length < content.length - offset;
          const byteSize = Buffer.byteLength(content);
          const totalLines =
            content.length === 0 ? 0 : content.split(/\r?\n/u).length;
          const startLine = countLinesBefore(content, offset);
          const { numberedText, endLine } = formatNumberedLines(
            slice,
            startLine,
          );
          const fullPayload = {
            text: slice,
            numberedText,
            startLine,
            endLine,
            totalLines,
            truncated: sliceTruncated,
            byteSize,
          };
          return {
            settlement: { _tag: "Success" },
            observation: boundedJsonObservation(
              (budget) => {
                const half = Math.floor(budget / 2);
                const boundedText = truncateHeadTail(slice, half, {
                  headRatio: 0.5,
                });
                const boundedNumbered = truncateHeadTail(
                  numberedText,
                  budget - half,
                  { headRatio: 0.5 },
                );
                const truncated =
                  sliceTruncated ||
                  boundedText.truncated ||
                  boundedNumbered.truncated;
                return {
                  value: {
                    text: boundedText.text,
                    numberedText: boundedNumbered.text,
                    startLine,
                    endLine,
                    totalLines,
                    truncated,
                    byteSize,
                  },
                  truncated,
                };
              },
              { fullRawText: JSON.stringify(fullPayload) },
            ),
            resultRef: null,
          };
        }),
    ),
};

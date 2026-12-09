import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { extname } from "node:path";
import { Effect } from "effect";
import { boundedJsonObservation, truncateHeadTail } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";
import { resolveSandboxTarget } from "../sandbox-target.js";
import { executeFilesystemTool } from "./filesystem-result.js";

/** Same single-file ceiling as the grep walker: a workspace-local file the
 * model asks to read must not be able to exhaust daemon memory. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
// Keep inline base64 within the inline observation budget (~24 KiB) so valid
// media payloads are never collapsed by boundedJsonObservation.
const MAX_INLINE_MEDIA_BYTES = 16 * 1024;

const BINARY_MEDIA_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
};

const formatNotebookContent = (rawJson: string): string => {
  try {
    const parsed = JSON.parse(rawJson) as {
      cells?: ReadonlyArray<{
        cell_type?: string;
        source?: string | ReadonlyArray<string>;
        outputs?: ReadonlyArray<{
          text?: string | ReadonlyArray<string>;
          data?: Readonly<Record<string, string | ReadonlyArray<string>>>;
        }>;
      }>;
    };
    if (!Array.isArray(parsed.cells)) return rawJson;
    return parsed.cells
      .map((cell, index) => {
        const src = Array.isArray(cell.source)
          ? cell.source.join("")
          : (cell.source ?? "");
        const header = `### Cell ${index + 1} [${cell.cell_type ?? "code"}]`;
        const outputLines = (cell.outputs ?? [])
          .map(
            (out: {
              text?: string | ReadonlyArray<string>;
              data?: Readonly<Record<string, string | ReadonlyArray<string>>>;
            }): string => {
              if (out.text !== undefined) {
                return typeof out.text === "string"
                  ? out.text
                  : out.text.join("");
              }
              const plain = out.data?.["text/plain"];
              return plain !== undefined
                ? typeof plain === "string"
                  ? plain
                  : plain.join("")
                : "";
            },
          )
          .filter((s: string) => s.length > 0);
        return outputLines.length > 0
          ? `${header}\n${src}\n--- Output ---\n${outputLines.join("\n")}`
          : `${header}\n${src}`;
      })
      .join("\n\n");
  } catch {
    return rawJson;
  }
};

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

const readBoundedDescriptor = (
  descriptor: number,
  maxBytes: number,
): Buffer => {
  const buffer = Buffer.alloc(maxBytes + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(
      descriptor,
      buffer,
      offset,
      buffer.length - offset,
      null,
    );
    if (count === 0) break;
    offset += count;
  }
  if (offset > maxBytes) {
    throw new Error("file exceeds the read size limit");
  }
  return buffer.subarray(0, offset);
};

interface SlicedFileContent {
  readonly slice: string;
  readonly sliceTruncated: boolean;
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines: number;
  readonly byteSize: number;
  readonly lineMode: boolean;
  readonly offset: number;
  readonly nextOffset: number | undefined;
  readonly nextLine: number | undefined;
  readonly numberedText: string;
}

const sliceFileContent = (
  content: string,
  args: {
    readonly startLine?: number | undefined;
    readonly endLine?: number | undefined;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  },
): SlicedFileContent => {
  const byteSize = Buffer.byteLength(content);
  const allLines = content.length === 0 ? [] : content.split(/\r?\n/u);
  const totalLines = allLines.length;
  if (args.startLine !== undefined || args.endLine !== undefined) {
    const reqStart = Math.max(1, args.startLine ?? 1);
    const reqEnd =
      args.endLine === undefined
        ? totalLines
        : Math.min(totalLines, args.endLine);
    if (totalLines === 0 || reqStart > totalLines || reqEnd < reqStart) {
      return {
        slice: "",
        sliceTruncated: false,
        startLine: reqStart,
        endLine: reqStart,
        totalLines,
        byteSize,
        lineMode: true,
        offset: 0,
        nextOffset: undefined,
        nextLine: undefined,
        numberedText: "",
      };
    }
    const selected = allLines.slice(reqStart - 1, reqEnd);
    const slice = selected.join("\n");
    const { numberedText, endLine } = formatNumberedLines(slice, reqStart);
    const sliceTruncated = endLine < totalLines;
    return {
      slice,
      sliceTruncated,
      startLine: reqStart,
      endLine,
      totalLines,
      byteSize,
      lineMode: true,
      offset: 0,
      nextOffset: undefined,
      nextLine: sliceTruncated ? endLine + 1 : undefined,
      numberedText,
    };
  }
  const offset = args.offset ?? 0;
  const limit = args.limit ?? content.length;
  const slice = content.slice(offset, offset + limit);
  const sliceTruncated = slice.length < content.length - offset;
  const startLine = countLinesBefore(content, offset);
  const { numberedText, endLine } = formatNumberedLines(slice, startLine);
  const nextOffset = sliceTruncated ? offset + slice.length : undefined;
  return {
    slice,
    sliceTruncated,
    startLine,
    endLine,
    totalLines,
    byteSize,
    lineMode: false,
    offset,
    nextOffset,
    nextLine: undefined,
    numberedText,
  };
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
            startLine?: number;
            endLine?: number;
            offset?: number;
            limit?: number;
          };
          const resolved = resolveSandboxTarget(sandbox, args.target, {
            access: "ReadOnly",
          });
          const descriptor = openSync(
            resolved,
            constants.O_RDONLY |
              (constants.O_NOFOLLOW ?? 0) |
              (constants.O_NONBLOCK ?? 0),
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
            if (!stats.isFile()) {
              throw new Error("target path is not a regular file");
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
            const ext = extname(resolved).toLowerCase();
            const mediaMime = BINARY_MEDIA_MIME[ext];
            if (mediaMime !== undefined) {
              const rawBytes = readBoundedDescriptor(
                descriptor,
                MAX_FILE_BYTES,
              );
              const digest = createHash("sha256")
                .update(rawBytes)
                .digest("hex");
              const inlineAllowed =
                rawBytes.byteLength <= MAX_INLINE_MEDIA_BYTES;
              const mediaPayload = {
                text: JSON.stringify({
                  mediaType: mediaMime,
                  mediaPath: args.target.path,
                  byteSize: rawBytes.byteLength,
                  sha256: digest,
                  inlineIncluded: inlineAllowed,
                  ...(inlineAllowed
                    ? { base64Data: rawBytes.toString("base64") }
                    : {}),
                }),
                truncated: !inlineAllowed,
                byteSize: rawBytes.byteLength,
              };
              const raw = JSON.stringify(mediaPayload);
              return {
                settlement: { _tag: "Success" },
                observation: boundedJsonObservation(
                  () => ({ value: mediaPayload, truncated: !inlineAllowed }),
                  { fullRawText: raw },
                ),
                resultRef: null,
              };
            }
            const rawText = readBoundedDescriptor(
              descriptor,
              MAX_FILE_BYTES,
            ).toString("utf8");
            content =
              ext === ".ipynb" ? formatNotebookContent(rawText) : rawText;
          } finally {
            closeSync(descriptor);
          }
          const sliced = sliceFileContent(content, args);
          const {
            slice,
            sliceTruncated,
            startLine,
            endLine,
            totalLines,
            byteSize,
            lineMode,
            offset,
            nextOffset,
            nextLine,
            numberedText,
          } = sliced;
          const fullPayload = {
            text: slice,
            numberedText,
            startLine,
            endLine,
            totalLines,
            truncated: sliceTruncated,
            ...(nextLine !== undefined ? { nextLine } : {}),
            ...(nextOffset !== undefined ? { nextOffset } : {}),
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
                const headLines =
                  boundedText.headChars > 0
                    ? slice.slice(0, boundedText.headChars).split(/\r?\n/u)
                        .length
                    : 1;
                const resumeLine = lineMode
                  ? boundedText.truncated || boundedNumbered.truncated
                    ? Math.min(totalLines, startLine + headLines)
                    : nextLine
                  : undefined;
                const resumeOffset = lineMode
                  ? undefined
                  : (nextOffset ??
                    (truncated
                      ? Math.min(
                          content.length,
                          offset + Math.max(1, boundedText.headChars),
                        )
                      : undefined));
                const hintNextLine = Math.min(totalLines, endLine + 1);
                return {
                  value: {
                    text: boundedText.text,
                    numberedText: boundedNumbered.text,
                    startLine,
                    endLine,
                    totalLines,
                    truncated,
                    ...(resumeLine !== undefined && truncated
                      ? {
                          nextLine: resumeLine,
                          paginationHint: `Truncated (lines ${startLine}-${endLine} of ${totalLines}). Pass startLine=${resumeLine} to read further.`,
                        }
                      : resumeOffset !== undefined && truncated
                        ? {
                            nextOffset: resumeOffset,
                            paginationHint: `Truncated (lines ${startLine}-${endLine} of ${totalLines}). Pass startLine=${hintNextLine} or offset=${resumeOffset} to read further.`,
                          }
                        : {}),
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

import { ArtifactId, parse } from "@arbor/domain";
import { Effect } from "effect";
import { boundedJsonObservation } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";

const DEFAULT_READ_ARTIFACT_CHARS = 12_000;
const MAX_READ_ARTIFACT_CHARS = 14_000;
const BINARY_PROBE_BYTES = 8_192;

interface ParsedReadArtifactArgs {
  readonly artifactId: ArtifactId;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly offset?: number;
  readonly limit: number;
}

const isPositiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1;

const parseReadArtifactArgs = (
  argumentsJson: string,
):
  | { readonly ok: true; readonly args: ParsedReadArtifactArgs }
  | { readonly ok: false; readonly reason: string } => {
  let raw: unknown;
  try {
    raw = JSON.parse(argumentsJson);
  } catch {
    return { ok: false, reason: "read_artifact arguments are not valid JSON" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      reason: "read_artifact arguments must be a JSON object",
    };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.artifactId !== "string" || obj.artifactId.trim().length < 5) {
    return {
      ok: false,
      reason: "read_artifact requires a valid artifactId string",
    };
  }
  let artifactId: ArtifactId;
  try {
    artifactId = parse(ArtifactId)(obj.artifactId.trim());
  } catch {
    return {
      ok: false,
      reason: `invalid artifactId format: ${obj.artifactId}`,
    };
  }
  if (obj.startLine !== undefined && !isPositiveInt(obj.startLine)) {
    return { ok: false, reason: "startLine must be a positive integer" };
  }
  if (obj.endLine !== undefined && !isPositiveInt(obj.endLine)) {
    return { ok: false, reason: "endLine must be a positive integer" };
  }
  if (
    obj.startLine !== undefined &&
    obj.endLine !== undefined &&
    (obj.endLine as number) < (obj.startLine as number)
  ) {
    return { ok: false, reason: "endLine must be >= startLine" };
  }
  if (
    obj.offset !== undefined &&
    (typeof obj.offset !== "number" ||
      !Number.isInteger(obj.offset) ||
      obj.offset < 0)
  ) {
    return { ok: false, reason: "offset must be a non-negative integer" };
  }
  if (
    (obj.startLine !== undefined || obj.endLine !== undefined) &&
    obj.offset !== undefined
  ) {
    return {
      ok: false,
      reason: "cannot combine startLine/endLine with character offset",
    };
  }
  if (
    obj.limit !== undefined &&
    (!isPositiveInt(obj.limit) ||
      (obj.limit as number) > MAX_READ_ARTIFACT_CHARS)
  ) {
    return {
      ok: false,
      reason: `limit must be an integer between 1 and ${MAX_READ_ARTIFACT_CHARS}`,
    };
  }
  return {
    ok: true,
    args: {
      artifactId,
      ...(obj.startLine === undefined ? {} : { startLine: obj.startLine }),
      ...(obj.endLine === undefined ? {} : { endLine: obj.endLine }),
      ...(obj.offset === undefined ? {} : { offset: obj.offset }),
      limit: (obj.limit as number | undefined) ?? DEFAULT_READ_ARTIFACT_CHARS,
    },
  };
};

const expectedFailureJson = (
  payload: Record<string, unknown>,
): ToolExecutionResult => {
  const rawText = JSON.stringify(payload);
  return {
    settlement: { _tag: "ExpectedFailure" },
    observation: boundedJsonObservation(
      () => ({ value: payload, truncated: false }),
      { fullRawText: rawText },
    ),
    resultRef: null,
  };
};

const containsNulByte = (bytes: Uint8Array): boolean => {
  const limit = Math.min(bytes.byteLength, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
};

/** Built-in ReadOnly tool `read_artifact@1`: reads bounded UTF-8 slices of a
 * persisted artifact by line range or character offset without widening scope. */
export const readArtifactExecutor: ToolExecutor = {
  name: "read_artifact",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, readArtifact }) =>
    Effect.gen(function* () {
      const parsed = parseReadArtifactArgs(intent.argumentsJson);
      if (!parsed.ok) {
        return expectedFailureJson({ error: parsed.reason });
      }
      if (readArtifact === undefined) {
        return expectedFailureJson({
          artifactId: String(parsed.args.artifactId),
          error: "artifact read service is unavailable in this runtime",
        });
      }
      const outcome = yield* Effect.match(
        readArtifact(parsed.args.artifactId),
        {
          onFailure: () => ({ _tag: "Unavailable" as const }),
          onSuccess: (value) => value,
        },
      );
      if (outcome._tag === "Unavailable") {
        return expectedFailureJson({
          artifactId: String(parsed.args.artifactId),
          error: "artifact read service failed or is unavailable",
        });
      }
      if (outcome._tag === "NotFound") {
        return expectedFailureJson({
          artifactId: String(parsed.args.artifactId),
          error: "artifact not found",
        });
      }
      if (outcome._tag === "AccessDenied") {
        return expectedFailureJson({
          artifactId: String(parsed.args.artifactId),
          error: "artifact belongs to another project boundary",
        });
      }
      const { bytes, kind } = outcome;
      if (containsNulByte(bytes)) {
        return expectedFailureJson({
          artifactId: String(parsed.args.artifactId),
          ...(kind === undefined ? {} : { kind }),
          byteSize: bytes.byteLength,
          error:
            "artifact contains binary data and cannot be decoded as UTF-8 text",
        });
      }
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      const totalChars = decoded.length;
      const allLines = decoded.split("\n");
      const totalLines = decoded.length === 0 ? 0 : allLines.length;
      const limit = parsed.args.limit;

      const useLines =
        parsed.args.startLine !== undefined ||
        parsed.args.endLine !== undefined;

      if (useLines) {
        const startLine = parsed.args.startLine ?? 1;
        const requestedEnd = parsed.args.endLine ?? allLines.length;
        const cappedEnd = Math.min(allLines.length, requestedEnd);
        const sliceText =
          startLine > allLines.length
            ? ""
            : allLines.slice(startLine - 1, cappedEnd).join("\n");
        const charTruncated = sliceText.length > limit;
        const returnedText = charTruncated
          ? sliceText.slice(0, limit)
          : sliceText;
        const hasMore = charTruncated || cappedEnd < allLines.length;
        const payload = {
          artifactId: String(parsed.args.artifactId),
          ...(kind === undefined ? {} : { kind }),
          byteSize: bytes.byteLength,
          totalChars,
          totalLines,
          startLine,
          endLine: cappedEnd < startLine ? startLine - 1 : cappedEnd,
          returnedChars: returnedText.length,
          truncated: charTruncated || hasMore,
          hasMore,
          text: returnedText,
        };
        return {
          settlement: { _tag: "Success" as const },
          observation: boundedJsonObservation(
            (textBudget) => ({
              value: {
                ...payload,
                text:
                  returnedText.length > textBudget
                    ? returnedText.slice(0, textBudget)
                    : returnedText,
                truncated:
                  payload.truncated || returnedText.length > textBudget,
              },
              truncated: payload.truncated || returnedText.length > textBudget,
            }),
            { fullRawText: JSON.stringify(payload) },
          ),
          resultRef: null,
        };
      }

      const offset = Math.min(parsed.args.offset ?? 0, totalChars);
      const endOffset = Math.min(totalChars, offset + limit);
      const returnedText = decoded.slice(offset, endOffset);
      const hasMore = endOffset < totalChars;
      const payload = {
        artifactId: String(parsed.args.artifactId),
        ...(kind === undefined ? {} : { kind }),
        byteSize: bytes.byteLength,
        totalChars,
        totalLines,
        offset,
        nextOffset: endOffset,
        returnedChars: returnedText.length,
        truncated: hasMore,
        hasMore,
        text: returnedText,
      };
      return {
        settlement: { _tag: "Success" as const },
        observation: boundedJsonObservation(
          (textBudget) => ({
            value: {
              ...payload,
              text:
                returnedText.length > textBudget
                  ? returnedText.slice(0, textBudget)
                  : returnedText,
              truncated: payload.truncated || returnedText.length > textBudget,
            },
            truncated: payload.truncated || returnedText.length > textBudget,
          }),
          { fullRawText: JSON.stringify(payload) },
        ),
        resultRef: null,
      };
    }),
};

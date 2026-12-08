import type { ReadableStream } from "node:stream/web";
import { TextDecoder } from "node:util";
import {
  GeminiProtocolError,
  type GeminiSdkChunk,
  GeminiSdkError,
  type GeminiSdkFinishReason,
} from "./sdk.js";

export interface GeminiSseResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly body: ReadableStream<Uint8Array> | null;
}

const KNOWN_BLOCK_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
]);

const CONTENT_FILTER_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
]);

const MALFORMED_FUNCTION_FINISH_REASONS = new Set([
  "MALFORMED_FUNCTION_CALL",
  "UNEXPECTED_TOOL_CALL",
]);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const stringField = (value: unknown, key: string): string | undefined => {
  const field = asRecord(value)?.[key];
  return typeof field === "string" ? field : undefined;
};

const extractDetailReasons = (details: unknown): ReadonlyArray<string> => {
  if (!Array.isArray(details)) return [];
  const reasons: string[] = [];
  for (const item of details) {
    const rec = asRecord(item);
    if (rec === undefined) continue;
    if (typeof rec.reason === "string") reasons.push(rec.reason);
    if (typeof rec["@type"] === "string") reasons.push(rec["@type"]);
  }
  return reasons;
};

export const geminiErrorFromWire = (
  httpStatus: number,
  body: unknown,
): GeminiSdkError => {
  const root = asRecord(body);
  const errObj = asRecord(root?.error) ?? root;
  const rawNumericCode =
    typeof errObj?.code === "number" ? errObj.code : undefined;
  const rawStringCode = stringField(errObj, "code");
  const wireStatus = stringField(errObj, "status");
  const message = stringField(errObj, "message") ?? "";
  const reasons = extractDetailReasons(errObj?.details);

  const effectiveStatus =
    httpStatus !== 502
      ? httpStatus
      : (rawNumericCode ??
        (wireStatus === "UNAUTHENTICATED"
          ? 401
          : wireStatus === "PERMISSION_DENIED"
            ? 403
            : wireStatus === "RESOURCE_EXHAUSTED"
              ? 429
              : wireStatus === "INVALID_ARGUMENT" ||
                  wireStatus === "FAILED_PRECONDITION"
                ? 400
                : wireStatus === "UNAVAILABLE" ||
                    wireStatus === "INTERNAL" ||
                    wireStatus === "DEADLINE_EXCEEDED"
                  ? 503
                  : 502));

  const normalizedWireCode = rawStringCode?.toLowerCase();
  const normalizedWireStatus = wireStatus?.toUpperCase();

  if (
    normalizedWireStatus === "UNAUTHENTICATED" ||
    reasons.some((r) => r === "API_KEY_INVALID") ||
    effectiveStatus === 401
  ) {
    return new GeminiSdkError(401, "unauthenticated");
  }

  if (normalizedWireStatus === "PERMISSION_DENIED" || effectiveStatus === 403) {
    return new GeminiSdkError(403, "permission_denied");
  }

  if (
    normalizedWireStatus === "RESOURCE_EXHAUSTED" ||
    effectiveStatus === 429
  ) {
    const isQuota =
      normalizedWireCode === "insufficient_quota" ||
      normalizedWireCode === "quota_exceeded" ||
      reasons.some(
        (r) =>
          r === "QUOTA_EXCEEDED" ||
          r === "INSUFFICIENT_QUOTA" ||
          r.includes("QuotaFailure"),
      ) ||
      /\binsufficient[_\s]quota\b|\bquota[_\s]exceeded\b|\bbilling\b/iu.test(
        message,
      );
    return new GeminiSdkError(
      429,
      isQuota ? "insufficient_quota" : "resource_exhausted",
    );
  }

  if (
    normalizedWireStatus === "INVALID_ARGUMENT" ||
    normalizedWireStatus === "FAILED_PRECONDITION" ||
    effectiveStatus === 400 ||
    effectiveStatus === 422
  ) {
    const isContextLimit =
      normalizedWireCode === "context_length_exceeded" ||
      reasons.some((r) => r === "CONTEXT_LENGTH_EXCEEDED") ||
      /token\s+count.*exceeds|exceeds\s+(?:the\s+)?maximum\s+(?:number\s+of\s+)?tokens|context[_\s](?:length|window)[_\s]exceeded|input\s+token\s+limit|prompt\s+is\s+too\s+long/iu.test(
        message,
      );
    return new GeminiSdkError(
      effectiveStatus === 422 ? 422 : 400,
      isContextLimit ? "context_length_exceeded" : "invalid_argument",
    );
  }

  if (
    normalizedWireStatus === "UNAVAILABLE" ||
    normalizedWireStatus === "INTERNAL" ||
    normalizedWireStatus === "DEADLINE_EXCEEDED" ||
    effectiveStatus >= 500
  ) {
    return new GeminiSdkError(
      effectiveStatus >= 500 ? effectiveStatus : 503,
      normalizedWireStatus?.toLowerCase() ?? "unavailable",
    );
  }

  return new GeminiSdkError(
    effectiveStatus,
    normalizedWireCode ??
      normalizedWireStatus?.toLowerCase() ??
      "unknown_error",
  );
};

const BENIGN_STOP_FINISH_REASONS = new Set([
  "STOP",
  "OTHER",
  "PAUSE_TURN",
  "NO_IMAGE",
  "FINISH_REASON_UNSPECIFIED",
  "LANGUAGE",
]);

const validateRawFinishReason = (reason: unknown): string => {
  if (typeof reason !== "string" || reason.length === 0) {
    throw new GeminiProtocolError("unsupported-finish-reason");
  }
  if (MALFORMED_FUNCTION_FINISH_REASONS.has(reason)) {
    throw new GeminiProtocolError("malformed-function-call");
  }
  if (
    BENIGN_STOP_FINISH_REASONS.has(reason) ||
    reason === "MAX_TOKENS" ||
    CONTENT_FILTER_FINISH_REASONS.has(reason)
  ) {
    return reason;
  }
  throw new GeminiProtocolError("unsupported-finish-reason");
};

const resolveFinishReason = (
  reason: string,
  sawToolCall: boolean,
): GeminiSdkFinishReason => {
  if (BENIGN_STOP_FINISH_REASONS.has(reason)) {
    return sawToolCall ? "tool_calls" : "stop";
  }
  if (reason === "MAX_TOKENS") {
    return "length";
  }
  if (CONTENT_FILTER_FINISH_REASONS.has(reason)) {
    return "content_filter";
  }
  throw new GeminiProtocolError("unsupported-finish-reason");
};

export const MAX_GEMINI_SSE_BUFFER_CHARS = 8 * 1024 * 1024;

export interface ReadGeminiSseOptions {
  readonly callRefPrefix?: string | undefined;
  readonly maxBufferChars?: number;
  readonly signal?: AbortSignal;
}

const readNextChunk = async (
  reader: {
    readonly read: () => Promise<{
      readonly done: boolean;
      readonly value?: Uint8Array | undefined;
    }>;
  },
  signal: AbortSignal | undefined,
) => {
  if (signal === undefined) {
    return reader.read().catch(() => {
      throw new GeminiSdkError(503, "stream_interrupted");
    });
  }
  if (signal.aborted) {
    throw new GeminiSdkError(503, "stream_interrupted");
  }
  return await new Promise<{
    readonly done: boolean;
    readonly value?: Uint8Array | undefined;
  }>((resolveRead, rejectRead) => {
    const onAbort = () => {
      rejectRead(new GeminiSdkError(503, "stream_interrupted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolveRead(result);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        rejectRead(new GeminiSdkError(503, "stream_interrupted"));
      },
    );
  });
};

export const readGeminiSse = async function* (
  response: GeminiSseResponseLike,
  options?: ReadGeminiSseOptions,
): AsyncGenerator<GeminiSdkChunk> {
  const body = response.body;
  if (body === null) {
    throw new GeminiSdkError(502, "stream_interrupted");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const maxBufferChars = options?.maxBufferChars ?? MAX_GEMINI_SSE_BUFFER_CHARS;
  let buffer = "";
  let dataLines: string[] = [];
  let eventDataChars = 0;
  let rawFinishReason: string | undefined;
  let finishReasonSeen = false;
  let sawToolCall = false;
  let callSeq = 0;
  let streamCompleted = false;
  let lastUsageChunk:
    | Extract<GeminiSdkChunk, { readonly type: "usage" }>
    | undefined;
  const callRefPrefix = options?.callRefPrefix ?? "gemini_call";

  const consumeEvent = (data: string): ReadonlyArray<GeminiSdkChunk> => {
    if (data === "[DONE]") {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data) as unknown;
    } catch {
      throw new GeminiProtocolError("invalid-json-frame");
    }
    const root = asRecord(parsed);
    if (root === undefined) {
      throw new GeminiProtocolError("malformed-response-frame");
    }
    if (root.error !== undefined) {
      throw geminiErrorFromWire(502, root);
    }

    const chunks: GeminiSdkChunk[] = [];
    const candidates = root.candidates;

    if (!Array.isArray(candidates) || candidates.length === 0) {
      const promptFeedback = asRecord(root.promptFeedback);
      if (
        promptFeedback?.blockReason !== undefined &&
        promptFeedback.blockReason !== null
      ) {
        if (
          typeof promptFeedback.blockReason === "string" &&
          KNOWN_BLOCK_REASONS.has(promptFeedback.blockReason)
        ) {
          rawFinishReason = promptFeedback.blockReason;
          finishReasonSeen = true;
        } else {
          throw new GeminiProtocolError("unsupported-block-reason");
        }
      }
    } else {
      const firstCandidate = asRecord(candidates[0]);
      if (firstCandidate === undefined) {
        throw new GeminiProtocolError("malformed-candidate");
      }
      const content = asRecord(firstCandidate.content);
      if (content?.parts !== undefined) {
        if (!Array.isArray(content.parts)) {
          throw new GeminiProtocolError("malformed-parts");
        }
        for (const rawPart of content.parts) {
          const part = asRecord(rawPart);
          if (part === undefined) {
            throw new GeminiProtocolError("malformed-part");
          }
          if (part.thought !== undefined && typeof part.thought !== "boolean") {
            throw new GeminiProtocolError("malformed-thought-part");
          }
          if (part.thought === true) {
            const validText =
              part.text === undefined || typeof part.text === "string";
            const validSig =
              part.thoughtSignature === undefined ||
              (typeof part.thoughtSignature === "string" &&
                part.thoughtSignature.length > 0);
            if (
              !validText ||
              !validSig ||
              (part.text === undefined && part.thoughtSignature === undefined)
            ) {
              throw new GeminiProtocolError("malformed-thought-part");
            }
            chunks.push({
              type: "reasoning",
              text: `${JSON.stringify({
                thought: true,
                ...(typeof part.text === "string" ? { text: part.text } : {}),
                ...(typeof part.thoughtSignature === "string"
                  ? { thoughtSignature: part.thoughtSignature }
                  : {}),
              })}\n`,
            });
            continue;
          }

          if (part.functionCall !== undefined) {
            const fn = asRecord(part.functionCall);
            const rawArgs = fn?.args === undefined ? {} : asRecord(fn.args);
            if (
              fn === undefined ||
              typeof fn.name !== "string" ||
              fn.name.length === 0 ||
              rawArgs === undefined
            ) {
              throw new GeminiProtocolError("malformed-function-call");
            }
            if (
              part.thoughtSignature !== undefined &&
              (typeof part.thoughtSignature !== "string" ||
                part.thoughtSignature.length === 0)
            ) {
              throw new GeminiProtocolError("malformed-thought-signature");
            }
            callSeq += 1;
            const callRef =
              typeof fn.id === "string" && fn.id.length > 0
                ? fn.id
                : `${callRefPrefix}_${callSeq}`;
            sawToolCall = true;
            if (typeof part.thoughtSignature === "string") {
              chunks.push({
                type: "reasoning",
                text: `${JSON.stringify({
                  callRef,
                  thoughtSignature: part.thoughtSignature,
                })}\n`,
              });
            }
            chunks.push({
              type: "tool_call",
              callRef,
              toolName: fn.name,
              argumentsJson: JSON.stringify(rawArgs),
            });
            continue;
          }

          if (part.text !== undefined) {
            if (typeof part.text !== "string") {
              throw new GeminiProtocolError("malformed-text-part");
            }
            if (
              part.thoughtSignature !== undefined &&
              (typeof part.thoughtSignature !== "string" ||
                part.thoughtSignature.length === 0)
            ) {
              throw new GeminiProtocolError("malformed-thought-signature");
            }
            if (part.text.length > 0) {
              chunks.push({ type: "text", text: part.text });
            }
            if (typeof part.thoughtSignature === "string") {
              chunks.push({
                type: "reasoning",
                text: `${JSON.stringify({
                  textSignature: part.thoughtSignature,
                })}\n`,
              });
            }
            continue;
          }

          if (part.thoughtSignature !== undefined) {
            if (
              typeof part.thoughtSignature !== "string" ||
              part.thoughtSignature.length === 0
            ) {
              throw new GeminiProtocolError("malformed-thought-signature");
            }
            chunks.push({
              type: "reasoning",
              text: `${JSON.stringify({
                textSignature: part.thoughtSignature,
              })}\n`,
            });
          }
        }
      }

      if (
        firstCandidate.finishReason !== undefined &&
        firstCandidate.finishReason !== null
      ) {
        rawFinishReason = validateRawFinishReason(firstCandidate.finishReason);
        finishReasonSeen = true;
      }
    }

    const usageMetadata = asRecord(root.usageMetadata);
    if (
      typeof usageMetadata?.promptTokenCount === "number" &&
      typeof usageMetadata.candidatesTokenCount === "number"
    ) {
      const reasoningTokens =
        typeof usageMetadata.thoughtsTokenCount === "number"
          ? usageMetadata.thoughtsTokenCount
          : undefined;
      const cacheReadTokens =
        typeof usageMetadata.cachedContentTokenCount === "number"
          ? usageMetadata.cachedContentTokenCount
          : undefined;
      const uncachedInputTokens =
        cacheReadTokens !== undefined
          ? Math.max(0, usageMetadata.promptTokenCount - cacheReadTokens)
          : Math.max(0, usageMetadata.promptTokenCount);
      lastUsageChunk = {
        type: "usage",
        inputTokens: uncachedInputTokens,
        outputTokens: usageMetadata.candidatesTokenCount,
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      };
    }

    if (chunks.length === 0 && !finishReasonSeen) {
      chunks.push({ type: "activity_heartbeat" });
    }

    return chunks;
  };

  try {
    while (true) {
      const read = await readNextChunk(reader, options?.signal);
      if (
        read.value !== undefined &&
        buffer.length + read.value.byteLength > maxBufferChars * 4
      ) {
        throw new GeminiProtocolError("sse-frame-too-large");
      }
      buffer += decoder.decode(read.value, { stream: !read.done });
      if (buffer.length > maxBufferChars) {
        throw new GeminiProtocolError("sse-frame-too-large");
      }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length === 0) {
          if (dataLines.length > 0) {
            for (const chunk of consumeEvent(dataLines.join("\n"))) {
              yield chunk;
            }
            dataLines = [];
            eventDataChars = 0;
          }
          continue;
        }
        if (line.startsWith("data:")) {
          const dataLine = line.slice(5).trimStart();
          eventDataChars += dataLine.length;
          if (eventDataChars > maxBufferChars) {
            throw new GeminiProtocolError("sse-frame-too-large");
          }
          dataLines.push(dataLine);
        }
      }
      if (read.done) {
        if (buffer.startsWith("data:")) {
          const dataLine = buffer.slice(5).trimStart();
          eventDataChars += dataLine.length;
          if (eventDataChars > maxBufferChars) {
            throw new GeminiProtocolError("sse-frame-too-large");
          }
          dataLines.push(dataLine);
        }
        if (dataLines.length > 0) {
          for (const chunk of consumeEvent(dataLines.join("\n"))) {
            yield chunk;
          }
          dataLines = [];
          eventDataChars = 0;
        }
        streamCompleted = true;
        break;
      }
    }
  } finally {
    if (!streamCompleted) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }

  if (!finishReasonSeen || rawFinishReason === undefined) {
    throw new GeminiProtocolError("stream-termination-incomplete");
  }

  if (lastUsageChunk !== undefined) {
    yield lastUsageChunk;
  }

  yield {
    type: "completed",
    finishReason: resolveFinishReason(rawFinishReason, sawToolCall),
  };
};

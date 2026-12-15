import { TextDecoder } from "node:util";
import {
  type AnthropicFetchResponse,
  AnthropicProtocolError,
  type AnthropicSdkChunk,
  AnthropicSdkError,
  type AnthropicSdkFinishReason,
} from "./sdk.js";

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const stringField = (value: unknown, key: string): string | undefined => {
  const field = asRecord(value)?.[key];
  return typeof field === "string" ? field : undefined;
};

const isPromptTooLong = (
  errorType: string | undefined,
  message: string | undefined,
): boolean =>
  errorType === "prompt_too_long" ||
  errorType === "context_length_exceeded" ||
  (message !== undefined &&
    /prompt is too long|too many tokens|maximum context length|context[_ ]length[_ ]exceeded|input is too long/iu.test(
      message,
    ));

const fallbackCodeForStatus = (status: number): string => {
  if (status === 529) return "overloaded_error";
  if (status === 429) return "rate_limit_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status >= 500) return "api_error";
  if (status === 400 || status === 422) return "invalid_request_error";
  return "unknown_http_error";
};

const defaultStatusForType = (errorType: string): number => {
  switch (errorType) {
    case "overloaded_error":
      return 529;
    case "rate_limit_error":
      return 429;
    case "authentication_error":
      return 401;
    case "permission_error":
      return 403;
    case "invalid_request_error":
      return 400;
    case "not_found_error":
      return 404;
    case "request_too_large":
      return 413;
    case "api_error":
      return 500;
    default:
      return 0;
  }
};

export const anthropicSdkErrorFromPayload = (
  rawType: string | undefined,
  rawMessage: string | undefined,
  fallbackStatus?: number,
): AnthropicSdkError => {
  if (isPromptTooLong(rawType, rawMessage)) {
    return new AnthropicSdkError(
      fallbackStatus ?? 400,
      "prompt_too_long",
      rawMessage,
    );
  }
  if (rawType !== undefined && rawType.length > 0) {
    return new AnthropicSdkError(
      fallbackStatus ?? defaultStatusForType(rawType),
      rawType,
      rawMessage,
    );
  }
  const status = fallbackStatus ?? 500;
  return new AnthropicSdkError(
    status,
    fallbackCodeForStatus(status),
    rawMessage,
  );
};

const VALID_STOP_REASONS = new Set<AnthropicSdkFinishReason>([
  "end_turn",
  "stop_sequence",
  "pause_turn",
  "max_tokens",
  "model_context_window_exceeded",
  "tool_use",
  "refusal",
]);

const isAnthropicStopReason = (
  value: unknown,
): value is AnthropicSdkFinishReason =>
  typeof value === "string" &&
  VALID_STOP_REASONS.has(value as AnthropicSdkFinishReason);

type ActiveBlock =
  | { readonly kind: "text" }
  | { readonly kind: "ignored" }
  | {
      readonly kind: "thinking";
      thinking: string;
      signature: string;
    }
  | { readonly kind: "redacted_thinking"; readonly data: string }
  | {
      readonly kind: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly initialInput: Record<string, unknown> | undefined;
      partialJson: string;
    };

export const MAX_ANTHROPIC_SSE_BUFFER_CHARS = 8 * 1024 * 1024;

export interface ReadAnthropicSseOptions {
  readonly allowUnsignedThinking?: boolean;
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
      throw new AnthropicSdkError(503, "stream_interrupted");
    });
  }
  if (signal.aborted) {
    throw new AnthropicSdkError(503, "stream_interrupted");
  }
  return await new Promise<{
    readonly done: boolean;
    readonly value?: Uint8Array | undefined;
  }>((resolveRead, rejectRead) => {
    const onAbort = () => {
      rejectRead(new AnthropicSdkError(503, "stream_interrupted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolveRead(result);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        rejectRead(new AnthropicSdkError(503, "stream_interrupted"));
      },
    );
  });
};

export const readAnthropicSse = async function* (
  response: AnthropicFetchResponse,
  options?: ReadAnthropicSseOptions,
): AsyncGenerator<AnthropicSdkChunk> {
  const body = response.body;
  if (body === null) {
    throw new AnthropicSdkError(502, "stream_interrupted");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const blocks = new Map<number, ActiveBlock>();
  const maxBufferChars =
    options?.maxBufferChars ?? MAX_ANTHROPIC_SSE_BUFFER_CHARS;

  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];
  let eventDataChars = 0;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let reasoningTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let finishReason: AnthropicSdkFinishReason | undefined;
  let finishReasonSeen = false;
  let messageStopSeen = false;
  let sawInvalidToolArguments = false;
  let streamCompleted = false;

  const isValidJson = (raw: string): boolean => {
    if (raw.length === 0) return false;
    try {
      JSON.parse(raw);
      return true;
    } catch {
      return false;
    }
  };

  const updateUsage = (usage: Record<string, unknown> | undefined): void => {
    if (usage === undefined) return;
    if (typeof usage.input_tokens === "number") {
      inputTokens = Math.max(0, usage.input_tokens);
    }
    if (typeof usage.output_tokens === "number") {
      outputTokens = usage.output_tokens;
    }
    const outputDetails = asRecord(usage.output_tokens_details);
    if (typeof usage.reasoning_tokens === "number") {
      reasoningTokens = usage.reasoning_tokens;
    } else if (typeof outputDetails?.reasoning_tokens === "number") {
      reasoningTokens = outputDetails.reasoning_tokens;
    }
    if (typeof usage.cache_read_input_tokens === "number") {
      cacheReadTokens = usage.cache_read_input_tokens;
    }
    if (typeof usage.cache_creation_input_tokens === "number") {
      cacheWriteTokens = usage.cache_creation_input_tokens;
    }
  };

  const consumeEvent = (
    currentEventName: string,
    data: string,
  ): ReadonlyArray<AnthropicSdkChunk> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data) as unknown;
    } catch {
      throw new AnthropicProtocolError("invalid-sse-json");
    }
    const root = asRecord(parsed);
    if (root === undefined) {
      throw new AnthropicProtocolError("invalid-sse-payload");
    }
    const eventType = stringField(root, "type") ?? currentEventName;

    if (eventType === "ping") {
      return [{ type: "activity_heartbeat" }];
    }

    if (eventType === "error" || currentEventName === "error") {
      const errObj = asRecord(root.error) ?? root;
      const errType =
        stringField(errObj, "type") ?? stringField(errObj, "code");
      const errMessage = stringField(errObj, "message");
      throw anthropicSdkErrorFromPayload(errType, errMessage);
    }

    if (eventType === "message_start") {
      const message = asRecord(root.message);
      updateUsage(asRecord(message?.usage));
      return [];
    }

    if (eventType === "content_block_start") {
      const index = root.index;
      if (
        typeof index !== "number" ||
        !Number.isSafeInteger(index) ||
        index < 0
      ) {
        throw new AnthropicProtocolError("invalid-content-block-index");
      }
      if (blocks.has(index)) {
        throw new AnthropicProtocolError("duplicate-content-block");
      }
      const block = asRecord(root.content_block);
      const blockType = stringField(block, "type");
      switch (blockType) {
        case "text": {
          blocks.set(index, { kind: "text" });
          const initialText = stringField(block, "text");
          return initialText !== undefined && initialText.length > 0
            ? [{ type: "text", text: initialText }]
            : [];
        }
        case "thinking": {
          blocks.set(index, {
            kind: "thinking",
            thinking: stringField(block, "thinking") ?? "",
            signature: stringField(block, "signature") ?? "",
          });
          return [];
        }
        case "redacted_thinking": {
          const dataField = stringField(block, "data");
          if (dataField === undefined || dataField.length === 0) {
            throw new AnthropicProtocolError("redacted-thinking-data-missing");
          }
          blocks.set(index, { kind: "redacted_thinking", data: dataField });
          return [];
        }
        case "tool_use": {
          const id = stringField(block, "id");
          const name = stringField(block, "name");
          if (
            id === undefined ||
            id.length === 0 ||
            name === undefined ||
            name.length === 0
          ) {
            throw new AnthropicProtocolError("tool-call-missing-identity");
          }
          blocks.set(index, {
            kind: "tool_use",
            id,
            name,
            initialInput: asRecord(block?.input),
            partialJson: "",
          });
          return [];
        }
        default:
          blocks.set(index, { kind: "ignored" });
          return [{ type: "activity_heartbeat" }];
      }
    }

    if (eventType === "content_block_delta") {
      const index = root.index;
      if (typeof index !== "number") {
        throw new AnthropicProtocolError("invalid-content-block-index");
      }
      const block = blocks.get(index);
      if (block === undefined) {
        throw new AnthropicProtocolError("unknown-content-block-index");
      }
      const delta = asRecord(root.delta);
      const deltaType = stringField(delta, "type");
      if (block.kind === "ignored") {
        return [{ type: "activity_heartbeat" }];
      }
      switch (deltaType) {
        case "text_delta": {
          if (block.kind !== "text") {
            throw new AnthropicProtocolError("content-block-delta-mismatch");
          }
          const text = stringField(delta, "text");
          return text !== undefined && text.length > 0
            ? [{ type: "text", text }]
            : [];
        }
        case "thinking_delta": {
          if (block.kind !== "thinking") {
            throw new AnthropicProtocolError("content-block-delta-mismatch");
          }
          const thinking = stringField(delta, "thinking");
          if (thinking !== undefined && thinking.length > 0) {
            block.thinking += thinking;
            return [{ type: "reasoning_preview", text: thinking }];
          }
          return [{ type: "activity_heartbeat" }];
        }
        case "signature_delta": {
          if (block.kind !== "thinking") {
            throw new AnthropicProtocolError("content-block-delta-mismatch");
          }
          const signature = stringField(delta, "signature");
          if (signature !== undefined) {
            block.signature += signature;
          }
          return [{ type: "activity_heartbeat" }];
        }
        case "input_json_delta": {
          if (block.kind !== "tool_use") {
            throw new AnthropicProtocolError("content-block-delta-mismatch");
          }
          const partialJson = stringField(delta, "partial_json");
          if (partialJson !== undefined) {
            block.partialJson += partialJson;
          }
          return [{ type: "activity_heartbeat" }];
        }
        default:
          throw new AnthropicProtocolError("unsupported-content-block-delta");
      }
    }

    if (eventType === "content_block_stop") {
      const index = root.index;
      if (typeof index !== "number") {
        throw new AnthropicProtocolError("invalid-content-block-index");
      }
      const block = blocks.get(index);
      if (block === undefined) {
        throw new AnthropicProtocolError("unknown-content-block-index");
      }
      blocks.delete(index);
      switch (block.kind) {
        case "text":
        case "ignored":
          return [];
        case "thinking": {
          const isSigned = block.signature.trim().length > 0;
          if (!isSigned && options?.allowUnsignedThinking !== true) {
            throw new AnthropicProtocolError("thinking-signature-missing");
          }
          return [
            {
              type: "reasoning",
              text: `${JSON.stringify(
                isSigned
                  ? {
                      type: "thinking",
                      thinking: block.thinking,
                      signature: block.signature,
                    }
                  : {
                      type: "unsigned_thinking",
                      thinking: block.thinking,
                    },
              )}\n`,
            },
          ];
        }
        case "redacted_thinking":
          return [
            {
              type: "reasoning",
              text: `${JSON.stringify({
                type: "redacted_thinking",
                data: block.data,
              })}\n`,
            },
          ];
        case "tool_use": {
          // The content_block_stop frame arrived cleanly on the wire; preserve
          // raw model arguments so decodeTurn classifies malformed or
          // max_tokens-truncated JSON as ModelOutputContractViolation for
          // bounded repair instead of aborting the execution as ProtocolViolation.
          const rawJson =
            block.partialJson.length > 0
              ? block.partialJson
              : block.initialInput !== undefined
                ? JSON.stringify(block.initialInput)
                : "";
          if (!isValidJson(rawJson)) {
            sawInvalidToolArguments = true;
          }
          return [
            {
              type: "tool_call",
              callRef: block.id,
              toolName: block.name,
              argumentsJson: rawJson,
            },
          ];
        }
      }
    }

    if (eventType === "message_delta") {
      const delta = asRecord(root.delta);
      const stopReason = delta?.stop_reason;
      if (stopReason !== undefined && stopReason !== null) {
        if (!isAnthropicStopReason(stopReason)) {
          throw new AnthropicProtocolError("unsupported-finish-reason");
        }
        finishReason = stopReason;
        finishReasonSeen = true;
      }
      updateUsage(asRecord(root.usage));
      return [];
    }

    if (eventType === "message_stop") {
      messageStopSeen = true;
      if (blocks.size > 0) {
        throw new AnthropicProtocolError("stream-unclosed-content-block");
      }
      if (!finishReasonSeen || finishReason === undefined) {
        throw new AnthropicProtocolError("stream-termination-incomplete");
      }
      const chunks: AnthropicSdkChunk[] = [];
      if (inputTokens !== undefined && outputTokens !== undefined) {
        chunks.push({
          type: "usage",
          inputTokens,
          outputTokens,
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        });
      }
      chunks.push({ type: "completed", finishReason });
      return chunks;
    }

    return [];
  };

  try {
    while (true) {
      const read = await readNextChunk(reader, options?.signal);
      if (
        read.value !== undefined &&
        buffer.length + read.value.byteLength > maxBufferChars * 4
      ) {
        throw new AnthropicProtocolError("sse-frame-too-large");
      }
      buffer += decoder.decode(read.value, { stream: !read.done });
      if (buffer.length > maxBufferChars) {
        throw new AnthropicProtocolError("sse-frame-too-large");
      }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length === 0) {
          if (dataLines.length > 0) {
            for (const chunk of consumeEvent(eventName, dataLines.join("\n"))) {
              yield chunk;
            }
            eventName = "";
            dataLines = [];
            eventDataChars = 0;
            if (messageStopSeen) break;
          } else {
            eventName = "";
          }
          continue;
        }
        if (line.startsWith(":")) {
          continue;
        }
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
          continue;
        }
        if (line.startsWith("data:")) {
          const dataLine = line.slice(5).trimStart();
          eventDataChars += dataLine.length;
          if (eventDataChars > maxBufferChars) {
            throw new AnthropicProtocolError("sse-frame-too-large");
          }
          dataLines.push(dataLine);
        }
      }
      if (messageStopSeen) break;
      if (read.done) {
        if (buffer.startsWith("event:")) {
          eventName = buffer.slice(6).trim();
        } else if (buffer.startsWith("data:")) {
          const dataLine = buffer.slice(5).trimStart();
          eventDataChars += dataLine.length;
          if (eventDataChars > maxBufferChars) {
            throw new AnthropicProtocolError("sse-frame-too-large");
          }
          dataLines.push(dataLine);
        }
        if (dataLines.length > 0) {
          for (const chunk of consumeEvent(eventName, dataLines.join("\n"))) {
            yield chunk;
          }
          eventName = "";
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

  if (!messageStopSeen || !finishReasonSeen || blocks.size > 0) {
    throw new AnthropicProtocolError(
      sawInvalidToolArguments
        ? "tool_arguments_truncated"
        : "stream-termination-incomplete",
    );
  }
};

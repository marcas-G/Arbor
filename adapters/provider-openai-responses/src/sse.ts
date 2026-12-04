import type { ReadableStream } from "node:stream/web";
import { TextDecoder } from "node:util";
import {
  OpenAIResponsesProtocolError,
  type OpenAIResponsesSdkChunk,
  OpenAIResponsesSdkError,
} from "./sdk.js";

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const stringField = (value: unknown, key: string): string | undefined => {
  const field = asRecord(value)?.[key];
  return typeof field === "string" ? field : undefined;
};

interface PendingFunctionCall {
  readonly outputIndex: number;
  readonly itemId?: string;
  callRef: string;
  toolName: string;
  argumentsJson: string;
}

interface PendingReasoningItem {
  readonly outputIndex: number;
  readonly itemId?: string;
}

const errorStatusForCode = (code: string): number => {
  switch (code) {
    case "insufficient_quota":
    case "quota_exceeded":
    case "rate_limit_exceeded":
      return 429;
    case "invalid_api_key":
    case "authentication_error":
      return 401;
    case "permission_denied":
    case "authorization_error":
      return 403;
    case "context_length_exceeded":
    case "invalid_request_error":
      return 400;
    default:
      return 502;
  }
};

const extractUsageChunk = (
  responseObj: Record<string, unknown> | undefined,
): OpenAIResponsesSdkChunk | undefined => {
  const usage = asRecord(responseObj?.usage);
  if (
    typeof usage?.input_tokens !== "number" ||
    typeof usage.output_tokens !== "number"
  ) {
    return undefined;
  }
  const inputDetails = asRecord(usage.input_tokens_details);
  const outputDetails = asRecord(usage.output_tokens_details);
  return {
    type: "usage",
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    ...(typeof outputDetails?.reasoning_tokens === "number"
      ? { reasoningTokens: outputDetails.reasoning_tokens }
      : {}),
    ...(typeof inputDetails?.cached_tokens === "number"
      ? { cacheReadTokens: inputDetails.cached_tokens }
      : {}),
  };
};

export const readOpenAIResponsesSse = async function* (
  body: ReadableStream<Uint8Array> | null,
): AsyncGenerator<OpenAIResponsesSdkChunk> {
  if (body === null) {
    throw new OpenAIResponsesSdkError(502, "stream_interrupted");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const pendingCallsByIndex = new Map<number, PendingFunctionCall>();
  const pendingCallsByItemId = new Map<string, PendingFunctionCall>();
  const pendingReasoningByIndex = new Map<number, PendingReasoningItem>();
  const streamedTextIndices = new Set<number>();

  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];
  let toolCallEmitted = false;
  let terminalSeen = false;
  let streamCompleted = false;

  const findPendingCall = (
    outputIndex: number | undefined,
    itemId: string | undefined,
  ): PendingFunctionCall | undefined => {
    if (outputIndex !== undefined) {
      const byIndex = pendingCallsByIndex.get(outputIndex);
      if (byIndex !== undefined) return byIndex;
    }
    if (itemId !== undefined) {
      return pendingCallsByItemId.get(itemId);
    }
    return undefined;
  };

  const removePendingCall = (pending: PendingFunctionCall | undefined) => {
    if (pending === undefined) return;
    pendingCallsByIndex.delete(pending.outputIndex);
    if (pending.itemId !== undefined) {
      pendingCallsByItemId.delete(pending.itemId);
    }
  };

  const consumeOutputItemAdded = (
    root: Record<string, unknown>,
  ): ReadonlyArray<OpenAIResponsesSdkChunk> => {
    const item = asRecord(root.item);
    const outputIndex =
      typeof root.output_index === "number"
        ? root.output_index
        : pendingCallsByIndex.size + pendingReasoningByIndex.size;
    const itemId = stringField(item, "id");
    if (item?.type === "function_call") {
      const callRef = stringField(item, "call_id") ?? itemId ?? "";
      const toolName = stringField(item, "name") ?? "";
      const initialArgs =
        typeof item.arguments === "string" ? item.arguments : "";
      const pending: PendingFunctionCall = {
        outputIndex,
        ...(itemId !== undefined ? { itemId } : {}),
        callRef,
        toolName,
        argumentsJson: initialArgs,
      };
      pendingCallsByIndex.set(outputIndex, pending);
      if (itemId !== undefined) {
        pendingCallsByItemId.set(itemId, pending);
      }
    } else if (item?.type === "reasoning") {
      pendingReasoningByIndex.set(outputIndex, {
        outputIndex,
        ...(itemId !== undefined ? { itemId } : {}),
      });
    }
    return [];
  };

  const consumeOutputTextDelta = (
    root: Record<string, unknown>,
  ): ReadonlyArray<OpenAIResponsesSdkChunk> => {
    if (typeof root.output_index === "number") {
      streamedTextIndices.add(root.output_index);
    }
    const delta = root.delta;
    return typeof delta === "string" && delta.length > 0
      ? [{ type: "text", text: delta }]
      : [];
  };

  const consumeFunctionCallArgumentsDelta = (
    root: Record<string, unknown>,
  ): ReadonlyArray<OpenAIResponsesSdkChunk> => {
    const outputIndex =
      typeof root.output_index === "number" ? root.output_index : undefined;
    const itemId = stringField(root, "item_id");
    let pending = findPendingCall(outputIndex, itemId);
    if (pending === undefined) {
      const fallbackIndex = outputIndex ?? pendingCallsByIndex.size;
      pending = {
        outputIndex: fallbackIndex,
        ...(itemId !== undefined ? { itemId } : {}),
        callRef: itemId ?? "",
        toolName: "",
        argumentsJson: "",
      };
      pendingCallsByIndex.set(fallbackIndex, pending);
      if (itemId !== undefined) {
        pendingCallsByItemId.set(itemId, pending);
      }
    }
    if (typeof root.delta === "string") {
      pending.argumentsJson += root.delta;
    }
    return [];
  };

  const consumeFunctionCallArgumentsDone = (
    root: Record<string, unknown>,
  ): ReadonlyArray<OpenAIResponsesSdkChunk> => {
    const outputIndex =
      typeof root.output_index === "number" ? root.output_index : undefined;
    const itemId = stringField(root, "item_id");
    const pending = findPendingCall(outputIndex, itemId);
    if (
      pending !== undefined &&
      pending.argumentsJson.length === 0 &&
      typeof root.arguments === "string"
    ) {
      pending.argumentsJson = root.arguments;
    }
    return [];
  };

  const consumeOutputItemDone = (
    root: Record<string, unknown>,
  ): ReadonlyArray<OpenAIResponsesSdkChunk> => {
    const item = asRecord(root.item);
    const outputIndex =
      typeof root.output_index === "number" ? root.output_index : undefined;
    if (item === undefined) {
      throw new OpenAIResponsesProtocolError("malformed-output-item");
    }
    if (item.type === "function_call") {
      const itemId = stringField(item, "id");
      const pending = findPendingCall(outputIndex, itemId);
      removePendingCall(pending);
      const callRef =
        stringField(item, "call_id") ?? pending?.callRef ?? itemId ?? "";
      const toolName = stringField(item, "name") ?? pending?.toolName ?? "";
      const pendingArgs =
        pending !== undefined && pending.argumentsJson.length > 0
          ? pending.argumentsJson
          : "";
      const doneItemArgs =
        typeof item.arguments === "string" ? item.arguments : "";
      if (callRef.length === 0 || toolName.length === 0) {
        throw new OpenAIResponsesProtocolError("tool-call-missing-identity");
      }
      const isValidJson = (raw: string): boolean => {
        if (raw.length === 0) return false;
        try {
          JSON.parse(raw);
          return true;
        } catch {
          return false;
        }
      };
      let argumentsJson: string;
      if (isValidJson(pendingArgs)) {
        argumentsJson = pendingArgs;
      } else if (isValidJson(doneItemArgs)) {
        argumentsJson = doneItemArgs;
      } else if (
        pendingArgs.length === 0 &&
        doneItemArgs.length === 0 &&
        item.status === "completed"
      ) {
        argumentsJson = "{}";
      } else {
        throw new OpenAIResponsesProtocolError("tool_arguments_truncated");
      }
      toolCallEmitted = true;
      return [
        {
          type: "tool_call",
          callRef,
          toolName,
          argumentsJson,
        },
      ];
    }
    if (item.type === "reasoning") {
      const itemId = stringField(item, "id");
      if (outputIndex !== undefined) {
        pendingReasoningByIndex.delete(outputIndex);
      } else if (itemId !== undefined) {
        for (const [idx, entry] of pendingReasoningByIndex) {
          if (entry.itemId === itemId) {
            pendingReasoningByIndex.delete(idx);
          }
        }
      }
      const id = stringField(item, "id") ?? "";
      const encryptedContent = stringField(item, "encrypted_content");
      const summary = Array.isArray(item.summary) ? item.summary : undefined;
      const content = Array.isArray(item.content) ? item.content : undefined;
      const hasEncrypted =
        encryptedContent !== undefined && encryptedContent.length > 0;
      const hasSummary = summary !== undefined && summary.length > 0;
      const hasContent = content !== undefined && content.length > 0;
      if (id.length === 0) {
        throw new OpenAIResponsesProtocolError("incomplete-reasoning-item");
      }
      if (!hasEncrypted && !hasSummary && !hasContent) {
        if (summary !== undefined) {
          return [];
        }
        throw new OpenAIResponsesProtocolError("incomplete-reasoning-item");
      }
      const normalizedItem = {
        type: "reasoning",
        id,
        ...(hasEncrypted ? { encrypted_content: encryptedContent } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(hasContent ? { content } : {}),
      };
      return [
        {
          type: "reasoning",
          text: `${JSON.stringify(normalizedItem)}\n`,
        },
      ];
    }
    if (
      item.type === "message" &&
      (outputIndex === undefined || !streamedTextIndices.has(outputIndex))
    ) {
      const content = item.content;
      if (Array.isArray(content)) {
        const chunks: OpenAIResponsesSdkChunk[] = [];
        for (const part of content) {
          const partRec = asRecord(part);
          if (
            partRec?.type === "output_text" &&
            typeof partRec.text === "string" &&
            partRec.text.length > 0
          ) {
            chunks.push({ type: "text", text: partRec.text });
          }
        }
        return chunks;
      }
    }
    return [];
  };

  const consumeCompleted = (
    root: Record<string, unknown>,
  ): ReadonlyArray<OpenAIResponsesSdkChunk> => {
    if (pendingCallsByIndex.size > 0) {
      throw new OpenAIResponsesProtocolError("unclosed-tool-call");
    }
    if (pendingReasoningByIndex.size > 0) {
      throw new OpenAIResponsesProtocolError("incomplete-reasoning-item");
    }
    const responseObj = asRecord(root.response) ?? root;
    const chunks: OpenAIResponsesSdkChunk[] = [];
    const usageChunk = extractUsageChunk(responseObj);
    if (usageChunk !== undefined) {
      chunks.push(usageChunk);
    }
    chunks.push({
      type: "completed",
      finishReason: toolCallEmitted ? "tool_calls" : "stop",
    });
    terminalSeen = true;
    return chunks;
  };

  const consumeIncomplete = (
    root: Record<string, unknown>,
  ): ReadonlyArray<OpenAIResponsesSdkChunk> => {
    const responseObj = asRecord(root.response) ?? root;
    const details = asRecord(responseObj.incomplete_details);
    const reason = stringField(details, "reason");
    let finishReason: "max_output_tokens" | "content_filter";
    if (reason === "max_output_tokens") {
      finishReason = "max_output_tokens";
    } else if (reason === "content_filter") {
      finishReason = "content_filter";
    } else {
      throw new OpenAIResponsesProtocolError("unsupported-finish-reason");
    }
    const chunks: OpenAIResponsesSdkChunk[] = [];
    const usageChunk = extractUsageChunk(responseObj);
    if (usageChunk !== undefined) {
      chunks.push(usageChunk);
    }
    chunks.push({ type: "completed", finishReason });
    terminalSeen = true;
    return chunks;
  };

  const consumeError = (
    root: Record<string, unknown>,
  ): ReadonlyArray<OpenAIResponsesSdkChunk> => {
    const responseErr = asRecord(asRecord(root.response)?.error);
    const rootErr = asRecord(root.error);
    const err = responseErr ?? rootErr ?? root;
    const code =
      stringField(err, "code") ?? stringField(err, "type") ?? "server_error";
    const status =
      typeof err.status === "number" ? err.status : errorStatusForCode(code);
    throw new OpenAIResponsesSdkError(status, code);
  };

  const consumeEvent = (
    name: string,
    data: string,
  ): ReadonlyArray<OpenAIResponsesSdkChunk> => {
    if (data === "[DONE]") {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data) as unknown;
    } catch {
      throw new OpenAIResponsesProtocolError("malformed-sse-json");
    }
    const root = asRecord(parsed);
    if (root === undefined) {
      throw new OpenAIResponsesProtocolError("malformed-sse-payload");
    }
    const eventType =
      stringField(root, "type") ?? (name.length > 0 ? name : undefined);
    if (eventType === undefined) {
      throw new OpenAIResponsesProtocolError("missing-event-type");
    }

    switch (eventType) {
      case "response.created":
      case "response.in_progress":
        return [{ type: "response_started" }];
      case "response.output_item.added":
        return consumeOutputItemAdded(root);
      case "response.output_text.delta":
        return consumeOutputTextDelta(root);
      case "response.function_call_arguments.delta":
        return consumeFunctionCallArgumentsDelta(root);
      case "response.function_call_arguments.done":
        return consumeFunctionCallArgumentsDone(root);
      case "response.output_item.done":
        return consumeOutputItemDone(root);
      case "response.completed":
        return consumeCompleted(root);
      case "response.incomplete":
        return consumeIncomplete(root);
      case "response.failed":
      case "error":
        return consumeError(root);

      default:
        return [];
    }
  };

  try {
    while (true) {
      const read = await reader.read().catch(() => {
        throw new OpenAIResponsesSdkError(503, "stream_interrupted");
      });
      buffer += decoder.decode(read.value, { stream: !read.done });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim().length === 0) {
          if (dataLines.length > 0) {
            const chunks = consumeEvent(eventName, dataLines.join("\n"));
            eventName = "";
            dataLines = [];
            for (const chunk of chunks) {
              yield chunk;
            }
            if (terminalSeen) break;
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
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (terminalSeen) break;
      if (read.done) {
        if (buffer.startsWith("event:")) {
          eventName = buffer.slice(6).trim();
        } else if (buffer.startsWith("data:")) {
          dataLines.push(buffer.slice(5).trimStart());
        }
        if (dataLines.length > 0) {
          const chunks = consumeEvent(eventName, dataLines.join("\n"));
          eventName = "";
          dataLines = [];
          for (const chunk of chunks) {
            yield chunk;
          }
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

  if (!terminalSeen) {
    throw new OpenAIResponsesProtocolError("stream-termination-incomplete");
  }
};

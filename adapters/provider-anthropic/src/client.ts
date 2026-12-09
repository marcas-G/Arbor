import { clearTimeout, setTimeout } from "node:timers";
import { TextDecoder } from "node:util";
import { parseRetryAfterHeaderMs } from "@arbor/ports";
import { anthropicRequestBody } from "./request.js";
import {
  type AnthropicFetchResponse,
  type AnthropicMessagesClientConfig,
  type AnthropicSdkClient,
  AnthropicSdkError,
} from "./sdk.js";
import { anthropicSdkErrorFromPayload, readAnthropicSse } from "./sse.js";

const UNSIGNED_THINKING_MODEL_PATTERNS = [
  "deepseek",
  "glm-",
  "qwen",
  "kimi",
  "minimax",
  "doubao",
  "ernie",
] as const;

const UNSIGNED_THINKING_COMPAT_HOSTS = [
  "deepseek.com",
  "bigmodel.cn",
  "zhipuai.cn",
  "dashscope.aliyuncs.com",
  "dashscope-intl.aliyuncs.com",
  "moonshot.cn",
  "moonshot.ai",
  "minimaxi.com",
  "minimax.io",
  "siliconflow.cn",
  "openrouter.ai",
] as const;

const allowsUnsignedThinking = (baseUrl: string, model: string): boolean => {
  const lowerModel = model.toLowerCase();
  if (lowerModel.includes("claude")) {
    return false;
  }
  if (
    UNSIGNED_THINKING_MODEL_PATTERNS.some((pattern) =>
      lowerModel.includes(pattern),
    )
  ) {
    return true;
  }
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return UNSIGNED_THINKING_COMPAT_HOSTS.some(
      (host) => hostname === host || hostname.endsWith(`.${host}`),
    );
  } catch {
    return false;
  }
};

const endpointOf = (baseUrl: string): string => {
  let end = baseUrl.length;
  while (end > 0 && baseUrl.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  const trimmed = baseUrl.slice(0, end);
  if (trimmed.endsWith("/messages")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/messages`;
  }
  return `${trimmed}/v1/messages`;
};

const isLoopbackEndpoint = (endpoint: string): boolean => {
  try {
    const hostname = new URL(endpoint).hostname.toLowerCase();
    return (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      /^127(?:\.\d{1,3}){3}$/u.test(hostname) ||
      hostname === "[::1]"
    );
  } catch {
    return false;
  }
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const stringField = (value: unknown, key: string): string | undefined => {
  const field = asRecord(value)?.[key];
  return typeof field === "string" ? field : undefined;
};

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const readJsonErrorPayload = async (
  response: AnthropicFetchResponse,
): Promise<unknown> => {
  if (typeof response.json === "function") {
    return response.json().catch(() => undefined);
  }
  let text: string | undefined;
  if (typeof response.text === "function") {
    const rawText = await response.text().catch(() => undefined);
    text =
      rawText !== undefined && rawText.length > MAX_ERROR_BODY_BYTES
        ? rawText.slice(0, MAX_ERROR_BODY_BYTES)
        : rawText;
  } else if (response.body !== null && response.body !== undefined) {
    const decoder = new TextDecoder();
    let raw = "";
    let totalBytes = 0;
    try {
      const reader = response.body.getReader();
      try {
        while (true) {
          const read = await reader.read();
          if (read.value !== undefined) {
            totalBytes += read.value.byteLength;
            if (totalBytes > MAX_ERROR_BODY_BYTES) {
              void reader.cancel().catch(() => undefined);
              break;
            }
          }
          raw += decoder.decode(read.value, { stream: !read.done });
          if (read.done) break;
        }
        text = raw;
      } finally {
        reader.releaseLock();
      }
    } catch {
      return undefined;
    }
  }
  if (text === undefined || text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

const errorFromHttpResponse = async (
  response: AnthropicFetchResponse,
): Promise<AnthropicSdkError> => {
  const payload = await readJsonErrorPayload(response);
  const root = asRecord(payload);
  const errObj = asRecord(root?.error) ?? root;
  const errType = stringField(errObj, "type") ?? stringField(errObj, "code");
  const errMessage = stringField(errObj, "message");
  const base = anthropicSdkErrorFromPayload(
    errType,
    errMessage,
    response.status,
  );
  const retryAfterMs =
    response.status === 429 ||
    response.status === 503 ||
    response.status === 529
      ? parseRetryAfterHeaderMs(response.headers?.get("retry-after"))
      : undefined;
  return retryAfterMs === undefined
    ? base
    : new AnthropicSdkError(base.status, base.code, base.message, retryAfterMs);
};

const createAbortController = (): AbortController => {
  if (typeof globalThis.AbortController !== "function") {
    throw new AnthropicSdkError(503, "api_error");
  }
  return new globalThis.AbortController();
};

const fetchWithGlobal = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly signal: AbortSignal;
  },
): Promise<AnthropicFetchResponse> => {
  if (typeof globalThis.fetch !== "function") {
    throw new AnthropicSdkError(503, "api_error");
  }
  return globalThis.fetch(url, init);
};

const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";

const mergeAnthropicBetaHeader = (
  extraHeaders: Readonly<Record<string, string>> | undefined,
  thinkingEnabled: boolean,
): Record<string, string> => {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  if (!thinkingEnabled) return headers;
  const existingKey = Object.keys(headers).find(
    (k) => k.toLowerCase() === "anthropic-beta",
  );
  if (existingKey === undefined) {
    headers["anthropic-beta"] = INTERLEAVED_THINKING_BETA;
    return headers;
  }
  const current = headers[existingKey] ?? "";
  const parts = current
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (!parts.includes(INTERLEAVED_THINKING_BETA)) {
    parts.push(INTERLEAVED_THINKING_BETA);
  }
  headers[existingKey] = parts.join(",");
  return headers;
};

export const AnthropicMessagesFetchClient = (
  config: AnthropicMessagesClientConfig,
): AnthropicSdkClient => ({
  externalEffectPossible: !isLoopbackEndpoint(endpointOf(config.baseUrl)),
  streamChat: async function* ({ modelRef, request, context }) {
    const credential = context.secretMaterial?.reveal();
    if (
      (credential === undefined || credential.length === 0) &&
      config.allowUnauthenticated !== true
    ) {
      throw new AnthropicSdkError(401, "authentication_error");
    }
    const controller = createAbortController();
    const deadlineEpochMs = new Date(context.turnDeadlineAt).getTime();
    if (
      !context.cancellationSignal.aborted &&
      Number.isFinite(deadlineEpochMs) &&
      deadlineEpochMs <= Date.now()
    ) {
      throw new AnthropicSdkError(408, "turn_deadline", "TurnDeadline");
    }
    let deadlineTimedOut = false;
    const timeout = Number.isFinite(deadlineEpochMs)
      ? setTimeout(
          () => {
            deadlineTimedOut = true;
            controller.abort();
          },
          Math.min(
            Math.max(1, deadlineEpochMs - Date.now()),
            MAX_TIMER_DELAY_MS,
          ),
        )
      : undefined;
    timeout?.unref?.();
    const relayAbort = () => controller.abort();
    context.cancellationSignal.addEventListener("abort", relayAbort, {
      once: true,
    });
    if (context.cancellationSignal.aborted) controller.abort();
    const wireModel =
      config.defaultModelRef !== undefined &&
      modelRef.length > 0 &&
      modelRef !== config.defaultModelRef
        ? modelRef
        : (config.model ?? modelRef);
    try {
      let response: AnthropicFetchResponse;
      try {
        const endpoint = endpointOf(config.baseUrl);
        const bodyObject = anthropicRequestBody(
          wireModel,
          request,
          config.reasoning,
        );
        const thinkingObj = asRecord(bodyObject.thinking);
        const thinkingEnabled = thinkingObj?.type === "enabled";
        const requestInit = {
          method: "POST" as const,
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            "anthropic-version": "2023-06-01",
            ...(credential !== undefined && credential.length > 0
              ? { "x-api-key": credential }
              : {}),
            ...mergeAnthropicBetaHeader(config.extraHeaders, thinkingEnabled),
          },
          body: JSON.stringify(bodyObject),
          signal: controller.signal,
        };
        response = await (config.fetch !== undefined
          ? config.fetch(endpoint, requestInit)
          : fetchWithGlobal(endpoint, requestInit));
      } catch (error) {
        if (deadlineTimedOut && !context.cancellationSignal.aborted) {
          throw new AnthropicSdkError(408, "turn_deadline", "TurnDeadline");
        }
        if (
          error instanceof AnthropicSdkError ||
          error instanceof TypeError ||
          (typeof error === "object" &&
            error !== null &&
            typeof (error as { readonly code?: unknown }).code === "string") ||
          controller.signal.aborted
        ) {
          throw error;
        }
        throw new AnthropicSdkError(503, "api_error");
      }
      if (!response.ok) {
        if (response.status !== 429 && response.status < 500) {
          yield { type: "response_started" };
        }
        throw await errorFromHttpResponse(response);
      }
      yield { type: "response_started" };
      try {
        yield* readAnthropicSse(response, {
          allowUnsignedThinking: allowsUnsignedThinking(
            config.baseUrl,
            wireModel,
          ),
          signal: controller.signal,
        });
      } catch (error) {
        if (deadlineTimedOut && !context.cancellationSignal.aborted) {
          throw new AnthropicSdkError(408, "turn_deadline", "TurnDeadline");
        }
        throw error;
      }
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      context.cancellationSignal.removeEventListener("abort", relayAbort);
    }
  },
});

export const anthropicEndpointOf = endpointOf;

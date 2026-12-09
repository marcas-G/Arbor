import type { ReadableStream } from "node:stream/web";
import { clearTimeout, setTimeout } from "node:timers";
import { TextDecoder } from "node:util";
import {
  type ProviderReasoningConfig,
  parseRetryAfterHeaderMs,
} from "@arbor/ports";
import { openAIResponsesRequestBody } from "./request.js";
import {
  type OpenAIResponsesSdkClient,
  OpenAIResponsesSdkError,
} from "./sdk.js";
import { readOpenAIResponsesSse } from "./sse.js";

export interface OpenAIResponsesFetchInit {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: unknown;
}

export interface OpenAIResponsesFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { readonly get: (name: string) => string | null };
  readonly body: ReadableStream<Uint8Array> | null;
  readonly json?: () => Promise<unknown>;
  readonly text?: () => Promise<string>;
}

export type OpenAIResponsesFetch = (
  url: string,
  init: OpenAIResponsesFetchInit,
) => Promise<OpenAIResponsesFetchResponse>;

export interface OpenAIResponsesClientConfig {
  readonly baseUrl: string;
  readonly model?: string;
  readonly defaultModelRef?: string;
  readonly allowUnauthenticated?: boolean;
  readonly fetch?: OpenAIResponsesFetch;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly reasoning?: ProviderReasoningConfig;
}

export const openAIResponsesEndpointOf = (baseUrl: string): string => {
  let end = baseUrl.length;
  while (end > 0 && baseUrl.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  const trimmed = baseUrl.slice(0, end);
  return trimmed.endsWith("/responses") ? trimmed : `${trimmed}/responses`;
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
  return typeof field === "string" && field.length > 0 ? field : undefined;
};

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const readBodyText = async (
  body: ReadableStream<Uint8Array> | null,
): Promise<string | undefined> => {
  if (body === null) return undefined;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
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
      text += decoder.decode(read.value, { stream: !read.done });
      if (read.done) break;
    }
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
};

const CONTEXT_LIMIT_MESSAGE_RE =
  /maximum context length|context[_\s-](?:length|window)[_\s-]exceeded|context\s+length|exceeds\s+(?:the\s+)?(?:context|maximum\s+(?:context|number\s+of\s+tokens)|token\s+limit)|too many tokens|prompt is too long|input is too long|input\s+token\s+limit/iu;

const readErrorFromResponse = async (
  response: OpenAIResponsesFetchResponse,
): Promise<{
  readonly code: string | undefined;
  readonly message: string | undefined;
}> => {
  let payload: unknown;
  if (typeof response.json === "function") {
    payload = await response.json().catch(() => undefined);
  } else {
    const raw =
      typeof response.text === "function"
        ? await response.text().catch(() => undefined)
        : await readBodyText(response.body);
    if (typeof raw === "string" && raw.length > 0) {
      try {
        payload = JSON.parse(raw) as unknown;
      } catch {
        payload = undefined;
      }
    }
  }
  const root = asRecord(payload);
  const err = asRecord(root?.error) ?? root;
  const rawCode = stringField(err, "code") ?? stringField(err, "type");
  const message = stringField(err, "message");
  const code =
    message !== undefined && CONTEXT_LIMIT_MESSAGE_RE.test(message)
      ? "context_length_exceeded"
      : rawCode;
  return { code, message };
};

const fallbackErrorCodeForStatus = (status: number): string =>
  status === 401
    ? "invalid_api_key"
    : status === 403
      ? "permission_denied"
      : status === 429
        ? "rate_limit_exceeded"
        : status >= 500
          ? "server_error"
          : "invalid_request_error";

const createAbortController = (): AbortController => {
  if (typeof globalThis.AbortController !== "function") {
    throw new OpenAIResponsesSdkError(503, "server_error");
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
): Promise<OpenAIResponsesFetchResponse> => {
  if (typeof globalThis.fetch !== "function") {
    throw new OpenAIResponsesSdkError(503, "server_error");
  }
  return globalThis.fetch(url, init);
};

export const OpenAIResponsesFetchClient = (
  config: OpenAIResponsesClientConfig,
): OpenAIResponsesSdkClient => ({
  externalEffectPossible: !isLoopbackEndpoint(
    openAIResponsesEndpointOf(config.baseUrl),
  ),
  streamResponse: async function* ({ modelRef, request, context }) {
    const credential = context.secretMaterial?.reveal();
    if (
      (credential === undefined || credential.length === 0) &&
      config.allowUnauthenticated !== true
    ) {
      throw new OpenAIResponsesSdkError(401, "invalid_api_key");
    }
    const wireModel =
      config.defaultModelRef !== undefined &&
      modelRef.length > 0 &&
      modelRef !== config.defaultModelRef
        ? modelRef
        : (config.model ?? modelRef);
    const serializedBody = JSON.stringify(
      openAIResponsesRequestBody(wireModel, request, config.reasoning),
    );
    const controller = createAbortController();
    const deadlineEpochMs = new Date(context.turnDeadlineAt).getTime();
    if (
      !context.cancellationSignal.aborted &&
      Number.isFinite(deadlineEpochMs) &&
      deadlineEpochMs <= Date.now()
    ) {
      throw new OpenAIResponsesSdkError(408, "turn_deadline", "TurnDeadline");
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
    try {
      let response: OpenAIResponsesFetchResponse;
      try {
        const endpoint = openAIResponsesEndpointOf(config.baseUrl);
        const requestInit = {
          method: "POST" as const,
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...(credential !== undefined && credential.length > 0
              ? { authorization: `Bearer ${credential}` }
              : {}),
            ...config.extraHeaders,
          },
          body: serializedBody,
          signal: controller.signal,
        };
        response = await (config.fetch !== undefined
          ? config.fetch(endpoint, requestInit)
          : fetchWithGlobal(endpoint, requestInit));
      } catch (error) {
        if (deadlineTimedOut && !context.cancellationSignal.aborted) {
          throw new OpenAIResponsesSdkError(
            408,
            "turn_deadline",
            "TurnDeadline",
          );
        }
        if (
          error instanceof OpenAIResponsesSdkError ||
          error instanceof TypeError ||
          (typeof error === "object" &&
            error !== null &&
            typeof (error as { readonly code?: unknown }).code === "string") ||
          controller.signal.aborted
        ) {
          throw error;
        }
        throw new OpenAIResponsesSdkError(503, "server_error");
      }
      if (!response.ok) {
        if (response.status !== 429 && response.status < 500) {
          yield { type: "response_started" };
        }
        const retryAfterMs =
          response.status === 429 || response.status === 503
            ? parseRetryAfterHeaderMs(response.headers?.get("retry-after"))
            : undefined;
        const parsedError = await readErrorFromResponse(response);
        const errorCode =
          parsedError.code ?? fallbackErrorCodeForStatus(response.status);
        throw new OpenAIResponsesSdkError(
          response.status,
          errorCode,
          parsedError.message,
          retryAfterMs,
        );
      }
      yield { type: "response_started" };
      try {
        yield* readOpenAIResponsesSse(response.body, {
          signal: controller.signal,
        });
      } catch (error) {
        if (deadlineTimedOut && !context.cancellationSignal.aborted) {
          throw new OpenAIResponsesSdkError(
            408,
            "turn_deadline",
            "TurnDeadline",
          );
        }
        throw error;
      }
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      context.cancellationSignal.removeEventListener("abort", relayAbort);
    }
  },
});

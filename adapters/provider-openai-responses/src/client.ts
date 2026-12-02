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

const readBodyText = async (
  body: ReadableStream<Uint8Array> | null,
): Promise<string | undefined> => {
  if (body === null) return undefined;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const read = await reader.read();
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

const readErrorCodeFromResponse = async (
  response: OpenAIResponsesFetchResponse,
): Promise<string | undefined> => {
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
  return stringField(err, "code") ?? stringField(err, "type");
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
    const serializedBody = JSON.stringify(
      openAIResponsesRequestBody(
        config.model ?? modelRef,
        request,
        config.reasoning,
      ),
    );
    const controller = createAbortController();
    const deadlineMs = Math.max(
      1,
      new Date(context.turnDeadlineAt).getTime() - Date.now(),
    );
    const timeout = setTimeout(() => controller.abort(), deadlineMs);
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
        const errorCode =
          (await readErrorCodeFromResponse(response)) ??
          fallbackErrorCodeForStatus(response.status);
        throw new OpenAIResponsesSdkError(
          response.status,
          errorCode,
          undefined,
          retryAfterMs,
        );
      }
      yield { type: "response_started" };
      yield* readOpenAIResponsesSse(response.body);
    } finally {
      clearTimeout(timeout);
      context.cancellationSignal.removeEventListener("abort", relayAbort);
    }
  },
});

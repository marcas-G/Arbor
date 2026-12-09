import type { ReadableStream } from "node:stream/web";
import { clearTimeout, setTimeout } from "node:timers";
import { TextDecoder } from "node:util";
import {
  type ProviderReasoningConfig,
  parseRetryAfterHeaderMs,
} from "@arbor/ports";
import { geminiEndpointOf, geminiRequestBody } from "./request.js";
import { type GeminiSdkClient, GeminiSdkError } from "./sdk.js";
import { geminiErrorFromWire, readGeminiSse } from "./sse.js";

export interface GeminiFetchInit {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: unknown;
}

export interface GeminiFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { readonly get: (name: string) => string | null };
  readonly body: ReadableStream<Uint8Array> | null;
  readonly json?: () => Promise<unknown>;
  readonly text?: () => Promise<string>;
}

export type GeminiFetch = (
  url: string,
  init: GeminiFetchInit,
) => Promise<GeminiFetchResponse>;

export interface GeminiClientConfig {
  readonly baseUrl: string;
  readonly model?: string;
  readonly defaultModelRef?: string;
  /** Opt in only for an explicitly configured local endpoint with no auth layer. */
  readonly allowUnauthenticated?: boolean;
  readonly fetch?: GeminiFetch;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly reasoning?: ProviderReasoningConfig;
}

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

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const readErrorBody = async (
  response: GeminiFetchResponse,
): Promise<unknown> => {
  if (typeof response.json === "function") {
    return response.json().catch(() => undefined);
  }
  if (typeof response.text === "function") {
    const raw = await response.text().catch(() => undefined);
    if (
      raw === undefined ||
      raw.length === 0 ||
      raw.length > MAX_ERROR_BODY_BYTES
    ) {
      return undefined;
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }
  if (response.body === null) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  let totalBytes = 0;
  try {
    while (true) {
      const read = await reader.read();
      if (read.value !== undefined) {
        totalBytes += read.value.byteLength;
        if (totalBytes > MAX_ERROR_BODY_BYTES) {
          void reader.cancel().catch(() => undefined);
          return undefined;
        }
      }
      raw += decoder.decode(read.value, { stream: !read.done });
      if (read.done) break;
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }
  if (raw.length === 0) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
};

const createAbortController = (): AbortController => {
  if (typeof globalThis.AbortController !== "function") {
    throw new GeminiSdkError(503, "unavailable");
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
): Promise<GeminiFetchResponse> => {
  if (typeof globalThis.fetch !== "function") {
    throw new GeminiSdkError(503, "unavailable");
  }
  return globalThis.fetch(url, init);
};

export const GeminiGenerateContentFetchClient = (
  config: GeminiClientConfig,
): GeminiSdkClient => ({
  externalEffectPossible: !isLoopbackEndpoint(
    geminiEndpointOf(config.baseUrl, config.model ?? "gemini"),
  ),
  streamChat: async function* ({ modelRef, request, context }) {
    const credential = context.secretMaterial?.reveal();
    if (
      (credential === undefined || credential.length === 0) &&
      config.allowUnauthenticated !== true
    ) {
      throw new GeminiSdkError(401, "unauthenticated");
    }
    const wireModel =
      config.defaultModelRef !== undefined &&
      modelRef.length > 0 &&
      modelRef !== config.defaultModelRef
        ? modelRef
        : (config.model ?? modelRef);
    const endpoint = geminiEndpointOf(config.baseUrl, wireModel);
    const controller = createAbortController();
    const deadlineEpochMs = new Date(context.turnDeadlineAt).getTime();
    if (
      !context.cancellationSignal.aborted &&
      Number.isFinite(deadlineEpochMs) &&
      deadlineEpochMs <= Date.now()
    ) {
      throw new GeminiSdkError(408, "turn_deadline", "TurnDeadline");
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
      let response: GeminiFetchResponse;
      try {
        const requestInit = {
          method: "POST" as const,
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...(credential !== undefined && credential.length > 0
              ? { "x-goog-api-key": credential }
              : {}),
            ...config.extraHeaders,
          },
          body: JSON.stringify(
            geminiRequestBody(wireModel, request, config.reasoning),
          ),
          signal: controller.signal,
        };
        response = await (config.fetch !== undefined
          ? config.fetch(endpoint, requestInit)
          : fetchWithGlobal(endpoint, requestInit));
      } catch (error) {
        if (deadlineTimedOut && !context.cancellationSignal.aborted) {
          throw new GeminiSdkError(408, "turn_deadline", "TurnDeadline");
        }
        if (
          error instanceof GeminiSdkError ||
          error instanceof TypeError ||
          (typeof error === "object" &&
            error !== null &&
            typeof (error as { readonly code?: unknown }).code === "string") ||
          controller.signal.aborted
        ) {
          throw error;
        }
        throw new GeminiSdkError(503, "unavailable");
      }
      if (!response.ok) {
        if (response.status !== 429 && response.status < 500) {
          yield { type: "response_started" };
        }
        const retryAfterMs =
          response.status === 429 || response.status === 503
            ? parseRetryAfterHeaderMs(response.headers?.get("retry-after"))
            : undefined;
        const errorBody = await readErrorBody(response);
        const err = geminiErrorFromWire(response.status, errorBody);
        throw retryAfterMs === undefined
          ? err
          : new GeminiSdkError(err.status, err.code, err.message, retryAfterMs);
      }
      yield { type: "response_started" };
      try {
        yield* readGeminiSse(response, {
          callRefPrefix: `gemini_${context.providerTurnId}`,
          signal: controller.signal,
        });
      } catch (error) {
        if (deadlineTimedOut && !context.cancellationSignal.aborted) {
          throw new GeminiSdkError(408, "turn_deadline", "TurnDeadline");
        }
        throw error;
      }
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      context.cancellationSignal.removeEventListener("abort", relayAbort);
    }
  },
});

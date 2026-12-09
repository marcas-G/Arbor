import type {
  AdapterDeploymentBinding,
  CanonicalProviderEvent,
  PortableModelRequest,
  ProtocolAdapter,
  ProviderExecutionContext,
  ProviderFailure,
  ProviderFailureKind,
  ProviderFinishReason,
  ProviderPortEvent,
} from "@arbor/ports";
import { PROVIDER_FAILURE_KINDS, ProviderPort } from "@arbor/ports";
import { Layer, Stream } from "effect";
import type { GeminiClientConfig, GeminiFetch } from "./client.js";
import { GeminiGenerateContentFetchClient } from "./client.js";
import { GEMINI_PROTOCOL_FAMILY } from "./request.js";
import {
  GeminiProtocolError,
  type GeminiSdkChunk,
  type GeminiSdkClient,
  GeminiSdkError,
  type GeminiSdkFinishReason,
} from "./sdk.js";

export {
  type GeminiClientConfig,
  type GeminiFetch,
  type GeminiFetchInit,
  type GeminiFetchResponse,
  GeminiGenerateContentFetchClient,
} from "./client.js";
export {
  GEMINI_PROTOCOL_FAMILY,
  geminiEndpointOf,
  geminiRequestBody,
} from "./request.js";
export {
  GeminiProtocolError,
  type GeminiSdkChunk,
  type GeminiSdkClient,
  GeminiSdkError,
  type GeminiSdkFinishReason,
} from "./sdk.js";
export {
  type GeminiSseResponseLike,
  geminiErrorFromWire,
  MAX_GEMINI_SSE_BUFFER_CHARS,
  type ReadGeminiSseOptions,
  readGeminiSse,
} from "./sse.js";

const KIND_BY_CODE: Readonly<Record<string, ProviderFailureKind>> = {
  unauthenticated: "AuthenticationFailed",
  invalid_api_key: "AuthenticationFailed",
  permission_denied: "AuthorizationFailed",
  resource_exhausted: "RateLimited",
  rate_limit_exceeded: "RateLimited",
  insufficient_quota: "QuotaExceeded",
  quota_exceeded: "QuotaExceeded",
  invalid_argument: "RequestRejected",
  failed_precondition: "RequestRejected",
  invalid_request_error: "RequestRejected",
  not_found: "RequestRejected",
  not_found_error: "RequestRejected",
  model_not_found: "RequestRejected",
  request_too_large: "RequestRejected",
  payload_too_large: "RequestRejected",
  portable_request_incompatible: "RequestRejected",
  portable_tool_pairing_invalid: "RequestRejected",
  portable_tool_schema_invalid: "RequestRejected",
  portable_tool_call_arguments_invalid: "RequestRejected",
  portable_reasoning_attachment_binding_invalid: "RequestRejected",
  portable_reasoning_attachment_malformed: "RequestRejected",
  portable_reasoning_attachment_orphan: "RequestRejected",
  context_length_exceeded: "ContextLimitExceeded",
  unavailable: "ProviderUnavailable",
  internal: "ProviderUnavailable",
  deadline_exceeded: "ProviderUnavailable",
  stream_interrupted: "StreamInterrupted",
};

const isGeminiSdkError = (error: unknown): error is GeminiSdkError =>
  error instanceof GeminiSdkError ||
  (typeof error === "object" &&
    error !== null &&
    (error as { readonly name?: unknown }).name === "GeminiSdkError" &&
    typeof (error as { readonly status?: unknown }).status === "number" &&
    typeof (error as { readonly code?: unknown }).code === "string");

const rawSafeCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && /^[A-Z0-9_-]{1,64}$/u.test(code)
    ? code
    : undefined;
};

const transportCodes = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
]);

/**
 * Classifies Gemini SDK, protocol, and transport failures into Arbor's
 * phase1-v2 taxonomy. Raw exceptions and secrets are never retained.
 */
export const classifyGeminiFailure = (
  error: unknown,
  responseStarted = false,
): ProviderFailure => {
  const failed = (
    kind: ProviderFailureKind,
    safeDiagnostic?: string,
    retryAfterMs?: number,
  ): ProviderFailure => ({
    _tag: "ProviderFailure",
    kind,
    taxonomyVersion: "phase1-v2",
    ...(safeDiagnostic === undefined ? {} : { safeDiagnostic }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });

  if (error instanceof GeminiProtocolError) {
    return failed("ProtocolViolation", error.safeCode);
  }
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly _tag?: unknown })._tag === "ProviderFailure" &&
    typeof (error as { readonly kind?: unknown }).kind === "string"
  ) {
    const kind = (error as { readonly kind: string }).kind;
    return (PROVIDER_FAILURE_KINDS as ReadonlyArray<string>).includes(kind)
      ? (error as ProviderFailure)
      : failed("UnknownProviderFailure", "unrecognized-provider-failure-kind");
  }
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly name?: unknown }).name === "GeminiProtocolError"
  ) {
    const code = (error as { readonly safeCode?: unknown }).safeCode;
    return failed(
      "ProtocolViolation",
      typeof code === "string" ? code : "malformed-wire-output",
    );
  }
  if (isGeminiSdkError(error)) {
    if (error.code === "turn_deadline") {
      return failed(
        responseStarted ? "StreamInterrupted" : "TransportFailed",
        "TurnDeadline",
      );
    }
    const retryAfterMs = error.retryAfterMs;
    const byCode = KIND_BY_CODE[error.code];
    if (byCode !== undefined) return failed(byCode, error.code, retryAfterMs);
    if (error.status === 429)
      return failed("RateLimited", "http-429", retryAfterMs);
    if (error.status === 401) return failed("AuthenticationFailed", "http-401");
    if (error.status === 403) return failed("AuthorizationFailed", "http-403");
    if (
      error.status === 400 ||
      error.status === 404 ||
      error.status === 413 ||
      error.status === 422
    ) {
      return failed("RequestRejected", `http-${error.status}`);
    }
    if (error.status >= 500) {
      return failed(
        "ProviderUnavailable",
        `http-${error.status}`,
        retryAfterMs,
      );
    }
    return failed("UnknownProviderFailure", error.code);
  }

  const code = rawSafeCode(error);
  const name =
    typeof error === "object" && error !== null
      ? (error as { readonly name?: unknown }).name
      : undefined;
  if (
    (code !== undefined && transportCodes.has(code)) ||
    name === "TypeError"
  ) {
    return failed(
      responseStarted ? "StreamInterrupted" : "TransportFailed",
      code ?? "fetch-transport",
    );
  }
  return failed("UnknownProviderFailure", "unclassified-adapter-error");
};

const cancelledFailure = (): ProviderFailure => ({
  _tag: "ProviderFailure",
  kind: "Cancelled",
  taxonomyVersion: "phase1-v2",
  safeDiagnostic: "provider-call-cancelled",
});

const FINISH_REASON: Record<GeminiSdkFinishReason, ProviderFinishReason> = {
  stop: "Stop",
  length: "MaxOutputTokens",
  tool_calls: "ToolCall",
  content_filter: "ContentFilter",
};

const toCanonical = (
  chunk: Exclude<
    GeminiSdkChunk,
    | { readonly type: "response_started" }
    | { readonly type: "activity_heartbeat" }
  >,
): CanonicalProviderEvent => {
  switch (chunk.type) {
    case "text":
      return { _tag: "TextDelta", text: chunk.text };
    case "reasoning":
      return { _tag: "ReasoningDelta", text: chunk.text };
    case "tool_call":
      return {
        _tag: "ToolCallProposed",
        callRef: chunk.callRef,
        toolName: chunk.toolName,
        argumentsJson: chunk.argumentsJson,
      };
    case "usage":
      return {
        _tag: "UsageReported",
        inputTokens: chunk.inputTokens,
        outputTokens: chunk.outputTokens,
        ...(chunk.reasoningTokens !== undefined
          ? { reasoningTokens: chunk.reasoningTokens }
          : {}),
        ...(chunk.cacheReadTokens !== undefined
          ? { cacheReadTokens: chunk.cacheReadTokens }
          : {}),
        ...(chunk.cacheWriteTokens !== undefined
          ? { cacheWriteTokens: chunk.cacheWriteTokens }
          : {}),
      };
    case "completed":
      return {
        _tag: "TurnCompleted",
        finishReason: FINISH_REASON[chunk.finishReason],
      };
  }
};

const normalizedStream = (
  client: GeminiSdkClient,
  request: PortableModelRequest,
  context: ProviderExecutionContext,
): Stream.Stream<ProviderPortEvent, ProviderFailure> => {
  let responseStarted = false;
  const classifyFailure = (error: unknown): ProviderFailure =>
    context.cancellationSignal.aborted
      ? cancelledFailure()
      : classifyGeminiFailure(error, responseStarted);
  const events = async function* (): AsyncGenerator<ProviderPortEvent> {
    try {
      for await (const chunk of client.streamChat({
        modelRef: request.modelRef,
        request,
        context,
      })) {
        if (context.cancellationSignal.aborted) return;
        if (chunk.type === "response_started") {
          if (!responseStarted) {
            responseStarted = true;
            yield {
              _tag: "Observation",
              delta: { responseStarted: true },
            };
          }
          continue;
        }
        if (!responseStarted) {
          responseStarted = true;
          yield {
            _tag: "Observation",
            delta: { responseStarted: true },
          };
        }
        if (chunk.type === "activity_heartbeat") {
          yield { _tag: "ActivityHeartbeat" };
          continue;
        }
        yield { _tag: "Canonical", event: toCanonical(chunk) };
      }
      if (context.cancellationSignal.aborted) return;
    } catch (error) {
      throw classifyFailure(error);
    }
  };
  return Stream.fromAsyncIterable(events(), (error) => classifyFailure(error));
};

export const GeminiProviderLive = (
  client: GeminiSdkClient,
): Layer.Layer<ProviderPort> =>
  Layer.succeed(
    ProviderPort,
    ProviderPort.of({
      runTurn: ({ request, context }) => {
        const started: ProviderPortEvent = {
          _tag: "Canonical",
          event: {
            _tag: "TurnStarted",
            providerTurnId: context.providerTurnId,
            attemptNo: context.attemptNo,
            modelRef: request.modelRef,
          },
        };
        const preflight: ProviderPortEvent = {
          _tag: "Observation",
          delta: {
            responseStarted: false,
            externalEffectPossible: client.externalEffectPossible,
          },
        };
        return Stream.concat(
          Stream.fromIterable([started, preflight]),
          normalizedStream(client, request, context),
        );
      },
    }),
  );

const isSdkClient = (value: unknown): value is GeminiSdkClient =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as GeminiSdkClient).streamChat === "function";

const isClientConfig = (value: unknown): value is GeminiClientConfig =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as GeminiClientConfig).baseUrl === "string";

const headersOf = (
  extra: ReadonlyArray<Record<string, string>>,
): Record<string, string> => Object.assign({}, ...extra);

export const providerGeminiAdapter: ProtocolAdapter = {
  adapterId: "provider-gemini",
  profile: {
    protocolFamily: GEMINI_PROTOCOL_FAMILY,
    authMode: { _tag: "BearerSecret" },
    capabilityFlags: {
      reportsCacheTokens: true,
      supportsContinuation: false,
      streamsDeltas: true,
    },
    failureTaxonomy: "phase1-v2",
  },
  layerFor: (binding) => {
    const override = binding.transportOverride;
    if (override !== undefined && isSdkClient(override)) {
      return GeminiProviderLive(override);
    }
    const overrides = (override ?? {}) as {
      fetch?: unknown;
      allowUnauthenticated?: boolean;
    };
    return GeminiProviderLive(
      GeminiGenerateContentFetchClient({
        baseUrl: binding.endpoint ?? "",
        ...(binding.defaultModelRef !== undefined
          ? { defaultModelRef: binding.defaultModelRef }
          : {}),
        ...(binding.wireModelName !== undefined
          ? { model: binding.wireModelName }
          : {}),
        ...(binding.extraHeaders !== undefined
          ? { extraHeaders: headersOf(binding.extraHeaders) }
          : {}),
        ...(binding.reasoning !== undefined
          ? { reasoning: binding.reasoning }
          : {}),
        ...(overrides.fetch !== undefined
          ? { fetch: overrides.fetch as GeminiFetch }
          : {}),
        ...(overrides.allowUnauthenticated === true
          ? { allowUnauthenticated: true }
          : {}),
      }),
    );
  },
};

export const makeGeminiProviderLayer = (
  bindingOrClient:
    | AdapterDeploymentBinding
    | GeminiClientConfig
    | GeminiSdkClient,
): Layer.Layer<ProviderPort> => {
  if (isSdkClient(bindingOrClient)) {
    return GeminiProviderLive(bindingOrClient);
  }
  if (isClientConfig(bindingOrClient)) {
    return GeminiProviderLive(
      GeminiGenerateContentFetchClient(bindingOrClient),
    );
  }
  return providerGeminiAdapter.layerFor(bindingOrClient);
};

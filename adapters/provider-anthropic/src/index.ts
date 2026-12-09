import type {
  CanonicalProviderEvent,
  PortableModelRequest,
  ProtocolAdapter,
  ProviderContinuationCheckpoint,
  ProviderExecutionContext,
  ProviderFailure,
  ProviderFailureKind,
  ProviderFinishReason,
  ProviderPortEvent,
} from "@arbor/ports";
import { PROVIDER_FAILURE_KINDS, ProviderPort } from "@arbor/ports";
import { Layer, Stream } from "effect";
import { AnthropicMessagesFetchClient } from "./client.js";
import {
  type AnthropicFetch,
  type AnthropicMessagesClientConfig,
  AnthropicProtocolError,
  type AnthropicSdkChunk,
  type AnthropicSdkClient,
  AnthropicSdkError,
  type AnthropicSdkFinishReason,
} from "./sdk.js";

export {
  AnthropicMessagesFetchClient,
  anthropicEndpointOf,
} from "./client.js";
export { anthropicRequestBody } from "./request.js";
export {
  type AnthropicFetch,
  type AnthropicFetchInit,
  type AnthropicFetchResponse,
  type AnthropicMessagesClientConfig,
  AnthropicProtocolError,
  type AnthropicSdkChunk,
  type AnthropicSdkClient,
  AnthropicSdkError,
  type AnthropicSdkFinishReason,
} from "./sdk.js";
export {
  MAX_ANTHROPIC_SSE_BUFFER_CHARS,
  type ReadAnthropicSseOptions,
  readAnthropicSse,
} from "./sse.js";

const KIND_BY_CODE: Readonly<Record<string, ProviderFailureKind>> = {
  tool_arguments_truncated: "ProtocolViolation",
  overloaded_error: "ProviderUnavailable",
  overloaded: "ProviderUnavailable",
  api_error: "ProviderUnavailable",
  server_error: "ProviderUnavailable",
  rate_limit_error: "RateLimited",
  rate_limit_exceeded: "RateLimited",
  insufficient_quota: "QuotaExceeded",
  insufficient_balance: "QuotaExceeded",
  insufficient_balance_error: "QuotaExceeded",
  quota_exceeded: "QuotaExceeded",
  authentication_error: "AuthenticationFailed",
  invalid_api_key: "AuthenticationFailed",
  permission_error: "AuthorizationFailed",
  permission_denied: "AuthorizationFailed",
  prompt_too_long: "ContextLimitExceeded",
  context_length_exceeded: "ContextLimitExceeded",
  invalid_request_error: "RequestRejected",
  not_found_error: "RequestRejected",
  not_found: "RequestRejected",
  model_not_found: "RequestRejected",
  request_too_large: "RequestRejected",
  payload_too_large: "RequestRejected",
  portable_request_incompatible: "RequestRejected",
  portable_tool_pairing_invalid: "RequestRejected",
  portable_tool_call_grouping_invalid: "RequestRejected",
  portable_tool_call_arguments_invalid: "RequestRejected",
  portable_tool_schema_invalid: "RequestRejected",
  portable_reasoning_attachment_orphan: "RequestRejected",
  portable_reasoning_attachment_binding_invalid: "RequestRejected",
  portable_reasoning_attachment_malformed: "RequestRejected",
  stream_interrupted: "StreamInterrupted",
};

const isAnthropicSdkError = (error: unknown): error is AnthropicSdkError =>
  error instanceof AnthropicSdkError ||
  (typeof error === "object" &&
    error !== null &&
    (error as { readonly name?: unknown }).name === "AnthropicSdkError" &&
    typeof (error as { readonly status?: unknown }).status === "number" &&
    typeof (error as { readonly code?: unknown }).code === "string");

const rawSafeCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && /^[A-Z0-9_-]{1,64}$/u.test(code)
    ? code
    : undefined;
};

const sanitizeCodeDiagnostic = (code: string): string =>
  /^[A-Za-z0-9_.-]{1,64}$/u.test(code) ? code : "provider-error";

const TRANSPORT_CODES = new Set([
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

export const classifyAnthropicFailure = (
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

  if (error instanceof AnthropicProtocolError) {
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
    (error as { readonly name?: unknown }).name === "AnthropicProtocolError"
  ) {
    const code = (error as { readonly safeCode?: unknown }).safeCode;
    return failed(
      "ProtocolViolation",
      typeof code === "string" ? code : "malformed-wire-output",
    );
  }
  if (isAnthropicSdkError(error)) {
    if (error.code === "turn_deadline") {
      return failed(
        responseStarted ? "StreamInterrupted" : "TransportFailed",
        "TurnDeadline",
      );
    }
    const retryAfterMs = error.retryAfterMs;
    const byCode = KIND_BY_CODE[error.code];
    if (byCode !== undefined) {
      return failed(byCode, sanitizeCodeDiagnostic(error.code), retryAfterMs);
    }
    if (error.status === 529) {
      return failed("ProviderUnavailable", "http-529", retryAfterMs);
    }
    if (error.status === 429) {
      return failed("RateLimited", "http-429", retryAfterMs);
    }
    if (error.status === 401) {
      return failed("AuthenticationFailed", "http-401");
    }
    if (error.status === 402) {
      return failed("QuotaExceeded", "http-402");
    }
    if (error.status === 403) {
      return failed("AuthorizationFailed", "http-403");
    }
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
    return failed("UnknownProviderFailure", sanitizeCodeDiagnostic(error.code));
  }

  const code = rawSafeCode(error);
  const name =
    typeof error === "object" && error !== null
      ? (error as { readonly name?: unknown }).name
      : undefined;
  if (
    (code !== undefined && TRANSPORT_CODES.has(code)) ||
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

const FINISH_REASON: Record<AnthropicSdkFinishReason, ProviderFinishReason> = {
  end_turn: "Stop",
  stop_sequence: "Stop",
  pause_turn: "Stop",
  max_tokens: "MaxOutputTokens",
  model_context_window_exceeded: "MaxOutputTokens",
  tool_use: "ToolCall",
  refusal: "ContentFilter",
};

const toCanonical = (
  chunk: Exclude<
    AnthropicSdkChunk,
    | { readonly type: "response_started" }
    | { readonly type: "activity_heartbeat" }
    | { readonly type: "reasoning_preview" }
    | { readonly type: "tool_call_delta" }
    | { readonly type: "tool_call_complete" }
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
    case "continuation":
      return { _tag: "ContinuationState", stateRef: chunk.stateRef };
    case "completed":
      return {
        _tag: "TurnCompleted",
        finishReason: FINISH_REASON[chunk.finishReason],
      };
  }
};

const continuationCheckpoint = (
  chunk: Extract<AnthropicSdkChunk, { readonly type: "continuation" }>,
): ProviderContinuationCheckpoint => ({
  cursor: chunk.stateRef,
  canonicalEventPrefixJson: "[]",
  deliveredPosition: 0,
  resumeGuaranteed: chunk.resumeGuaranteed === true,
});

const normalizedStream = (
  client: AnthropicSdkClient,
  request: PortableModelRequest,
  context: ProviderExecutionContext,
): Stream.Stream<ProviderPortEvent, ProviderFailure> => {
  let responseStarted = false;
  const classifyFailure = (error: unknown): ProviderFailure =>
    context.cancellationSignal.aborted
      ? cancelledFailure()
      : classifyAnthropicFailure(error, responseStarted);
  const events = async function* (): AsyncGenerator<ProviderPortEvent> {
    const pendingCalls = new Map<
      string,
      { toolName: string; argumentsJson: string }
    >();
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
        if (chunk.type === "reasoning_preview") {
          yield { _tag: "ReasoningPreviewDelta", text: chunk.text };
          continue;
        }
        if (chunk.type === "tool_call_delta") {
          const prior = pendingCalls.get(chunk.callRef) ?? {
            toolName: "",
            argumentsJson: "",
          };
          pendingCalls.set(chunk.callRef, {
            toolName: chunk.toolName ?? prior.toolName,
            argumentsJson: prior.argumentsJson + chunk.argumentsDelta,
          });
          continue;
        }
        if (chunk.type === "tool_call_complete") {
          const assembled = pendingCalls.get(chunk.callRef);
          if (assembled === undefined || assembled.toolName.length === 0) {
            throw new AnthropicProtocolError("tool-call-missing-identity");
          }
          pendingCalls.delete(chunk.callRef);
          yield {
            _tag: "Canonical",
            event: {
              _tag: "ToolCallProposed",
              callRef: chunk.callRef,
              toolName: assembled.toolName,
              argumentsJson: assembled.argumentsJson,
            },
          };
          continue;
        }
        if (chunk.type === "continuation") {
          yield {
            _tag: "Observation",
            delta: { continuationAvailable: true },
            continuationCheckpoint: continuationCheckpoint(chunk),
          };
        }
        yield { _tag: "Canonical", event: toCanonical(chunk) };
      }
      if (context.cancellationSignal.aborted) return;
      for (const [callRef, assembled] of pendingCalls) {
        if (assembled.toolName.length === 0) {
          throw new AnthropicProtocolError("tool-call-missing-identity");
        }
        yield {
          _tag: "Canonical",
          event: {
            _tag: "ToolCallProposed",
            callRef,
            toolName: assembled.toolName,
            argumentsJson: assembled.argumentsJson,
          },
        };
      }
    } catch (error) {
      throw classifyFailure(error);
    }
  };
  return Stream.fromAsyncIterable(events(), (error) => classifyFailure(error));
};

export const AnthropicProviderLive = (
  client: AnthropicSdkClient,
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

const isSdkClient = (value: unknown): value is AnthropicSdkClient =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as AnthropicSdkClient).streamChat === "function";

const headersOf = (
  extra: ReadonlyArray<Record<string, string>>,
): Record<string, string> => Object.assign({}, ...extra);

export const makeAnthropicProviderLayer = (
  config: AnthropicMessagesClientConfig | AnthropicSdkClient,
): Layer.Layer<ProviderPort> =>
  isSdkClient(config)
    ? AnthropicProviderLive(config)
    : AnthropicProviderLive(AnthropicMessagesFetchClient(config));

export const providerAnthropicAdapter: ProtocolAdapter = {
  adapterId: "provider-anthropic",
  profile: {
    protocolFamily: "anthropic-messages",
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
      return AnthropicProviderLive(override);
    }
    const overrides = (override ?? {}) as {
      fetch?: unknown;
      allowUnauthenticated?: boolean;
    };
    return makeAnthropicProviderLayer({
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
        ? { fetch: overrides.fetch as AnthropicFetch }
        : {}),
      ...(overrides.allowUnauthenticated === true
        ? { allowUnauthenticated: true }
        : {}),
    });
  },
};

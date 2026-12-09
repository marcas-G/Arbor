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
import type {
  OpenAIResponsesClientConfig,
  OpenAIResponsesFetch,
} from "./client.js";
import { OpenAIResponsesFetchClient } from "./client.js";
import {
  type OpenAIResponsesFinishReason,
  OpenAIResponsesProtocolError,
  type OpenAIResponsesSdkChunk,
  type OpenAIResponsesSdkClient,
  OpenAIResponsesSdkError,
} from "./sdk.js";

export {
  type OpenAIResponsesClientConfig,
  type OpenAIResponsesFetch,
  OpenAIResponsesFetchClient,
  type OpenAIResponsesFetchInit,
  type OpenAIResponsesFetchResponse,
  openAIResponsesEndpointOf,
} from "./client.js";
export {
  openAIResponsesRequestBody,
  parseResponsesReasoningAttachment,
  type ResponsesReasoningWireItem,
} from "./request.js";
export {
  type OpenAIResponsesFinishReason,
  OpenAIResponsesProtocolError,
  type OpenAIResponsesSdkChunk,
  type OpenAIResponsesSdkClient,
  OpenAIResponsesSdkError,
} from "./sdk.js";
export {
  MAX_OPENAI_RESPONSES_SSE_BUFFER_CHARS,
  type ReadOpenAIResponsesSseOptions,
  readOpenAIResponsesSse,
} from "./sse.js";

const CONTEXT_LIMIT_MESSAGE_RE =
  /maximum context length|context[_\s-](?:length|window)[_\s-]exceeded|context\s+length|exceeds\s+(?:the\s+)?(?:context|maximum\s+(?:context|number\s+of\s+tokens)|token\s+limit)|too many tokens|prompt is too long|input is too long|input\s+token\s+limit/iu;

const KIND_BY_CODE: Readonly<Record<string, ProviderFailureKind>> = {
  tool_arguments_truncated: "ProtocolViolation",
  rate_limit_exceeded: "RateLimited",
  insufficient_quota: "QuotaExceeded",
  quota_exceeded: "QuotaExceeded",
  insufficient_balance_error: "QuotaExceeded",
  insufficient_balance: "QuotaExceeded",
  invalid_api_key: "AuthenticationFailed",
  authentication_error: "AuthenticationFailed",
  permission_denied: "AuthorizationFailed",
  authorization_error: "AuthorizationFailed",
  invalid_request_error: "RequestRejected",
  not_found_error: "RequestRejected",
  not_found: "RequestRejected",
  model_not_found: "RequestRejected",
  request_too_large: "RequestRejected",
  payload_too_large: "RequestRejected",
  context_length_exceeded: "ContextLimitExceeded",
  server_error: "ProviderUnavailable",
  overloaded: "ProviderUnavailable",
  overloaded_error: "ProviderUnavailable",
  stream_interrupted: "StreamInterrupted",
  portable_request_incompatible: "RequestRejected",
  portable_tool_pairing_invalid: "RequestRejected",
  portable_reasoning_attachment_binding_invalid: "RequestRejected",
  portable_reasoning_attachment_malformed: "RequestRejected",
  portable_reasoning_attachment_orphan: "RequestRejected",
};

const isOpenAIResponsesSdkError = (
  error: unknown,
): error is OpenAIResponsesSdkError =>
  error instanceof OpenAIResponsesSdkError ||
  (typeof error === "object" &&
    error !== null &&
    (error as { readonly name?: unknown }).name === "OpenAIResponsesSdkError" &&
    typeof (error as { readonly status?: unknown }).status === "number" &&
    typeof (error as { readonly code?: unknown }).code === "string");

const rawSafeCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && /^[A-Z0-9_-]{1,64}$/u.test(code)
    ? code
    : undefined;
};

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

export const classifyOpenAIResponsesFailure = (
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

  if (error instanceof OpenAIResponsesProtocolError) {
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
    (error as { readonly name?: unknown }).name ===
      "OpenAIResponsesProtocolError"
  ) {
    const code = (error as { readonly safeCode?: unknown }).safeCode;
    return failed(
      "ProtocolViolation",
      typeof code === "string" ? code : "malformed-wire-output",
    );
  }
  if (isOpenAIResponsesSdkError(error)) {
    const retryAfterMs = error.retryAfterMs;
    if (error.code === "turn_deadline") {
      return failed(
        responseStarted ? "StreamInterrupted" : "TransportFailed",
        "TurnDeadline",
      );
    }
    if (
      error.code === "context_length_exceeded" ||
      CONTEXT_LIMIT_MESSAGE_RE.test(error.message)
    ) {
      return failed(
        "ContextLimitExceeded",
        "context_length_exceeded",
        retryAfterMs,
      );
    }
    const byCode = KIND_BY_CODE[error.code];
    if (byCode !== undefined) return failed(byCode, error.code, retryAfterMs);
    if (error.status === 429)
      return failed("RateLimited", "http-429", retryAfterMs);
    if (error.status === 402) return failed("QuotaExceeded", "http-402");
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

const FINISH_REASON: Record<OpenAIResponsesFinishReason, ProviderFinishReason> =
  {
    stop: "Stop",
    max_output_tokens: "MaxOutputTokens",
    tool_calls: "ToolCall",
    content_filter: "ContentFilter",
  };

const toCanonical = (
  chunk: Exclude<
    OpenAIResponsesSdkChunk,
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
  chunk: Extract<OpenAIResponsesSdkChunk, { readonly type: "continuation" }>,
): ProviderContinuationCheckpoint => ({
  cursor: chunk.stateRef,
  canonicalEventPrefixJson: "[]",
  deliveredPosition: 0,
  resumeGuaranteed: chunk.resumeGuaranteed === true,
});

const normalizedStream = (
  client: OpenAIResponsesSdkClient,
  request: PortableModelRequest,
  context: ProviderExecutionContext,
): Stream.Stream<ProviderPortEvent, ProviderFailure> => {
  let responseStarted = false;
  const classifyFailure = (error: unknown): ProviderFailure =>
    context.cancellationSignal.aborted
      ? cancelledFailure()
      : classifyOpenAIResponsesFailure(error, responseStarted);
  const events = async function* (): AsyncGenerator<ProviderPortEvent> {
    const pendingCalls = new Map<
      string,
      { toolName: string; argumentsJson: string }
    >();
    try {
      for await (const chunk of client.streamResponse({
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
            throw new OpenAIResponsesProtocolError(
              "tool-call-missing-identity",
            );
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
          throw new OpenAIResponsesProtocolError("tool-call-missing-identity");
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

export const OpenAIResponsesProviderLive = (
  client: OpenAIResponsesSdkClient,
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

export const makeOpenAIResponsesProviderLayer = (
  config: OpenAIResponsesClientConfig,
): Layer.Layer<ProviderPort> =>
  OpenAIResponsesProviderLive(OpenAIResponsesFetchClient(config));

const isSdkClient = (value: unknown): value is OpenAIResponsesSdkClient =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as OpenAIResponsesSdkClient).streamResponse === "function";

const headersOf = (
  extra: ReadonlyArray<Record<string, string>>,
): Record<string, string> => Object.assign({}, ...extra);

export const providerOpenaiResponsesAdapter: ProtocolAdapter = {
  adapterId: "provider-openai-responses",
  profile: {
    protocolFamily: "openai-responses",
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
      return OpenAIResponsesProviderLive(override);
    }
    const overrides = (override ?? {}) as {
      fetch?: unknown;
      allowUnauthenticated?: boolean;
    };
    return makeOpenAIResponsesProviderLayer({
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
        ? { fetch: overrides.fetch as OpenAIResponsesFetch }
        : {}),
      ...(overrides.allowUnauthenticated === true
        ? { allowUnauthenticated: true }
        : {}),
    });
  },
};

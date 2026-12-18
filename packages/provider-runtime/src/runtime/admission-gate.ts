import {
  type ProviderAdmissionAcquireInput,
  type ProviderAdmissionError,
  type ProviderAdmissionOutcome,
  type ProviderAdmissionPermit,
  type ProviderAdmissionService,
  type ProviderCancellationSignal,
  type ProviderFailure,
  type ProviderRunInput,
  portableInputItems,
  type TransactionOperationalFailure,
} from "@arbor/ports";
import { type Effect, Option, Result } from "effect";
import type { AttemptResult } from "./attempt-stream.js";
import type { ProviderRuntimeConfig } from "./config.js";

const CHARS_PER_TOKEN_ESTIMATE = 4;
const MIN_ESTIMATED_TOKENS = 1_000;

export const estimateApproxInputTokens = (input: ProviderRunInput): number => {
  if (
    input.admissionHint?.approxInputTokens !== undefined &&
    Number.isFinite(input.admissionHint.approxInputTokens) &&
    input.admissionHint.approxInputTokens > 0
  ) {
    return Math.round(input.admissionHint.approxInputTokens);
  }

  let chars = 0;
  for (const instruction of input.request.instructions) {
    chars += instruction.text.length;
  }
  for (const tool of input.request.toolDefinitions) {
    chars +=
      tool.name.length + tool.description.length + tool.schemaJson.length;
  }
  for (const item of portableInputItems(input.request)) {
    switch (item._tag) {
      case "Message":
      case "ContextUpdate":
        chars += item.text.length;
        break;
      case "ToolCall":
        chars += item.toolName.length + item.argumentsJson.length;
        break;
      case "ToolResult":
      case "ControlResult":
        chars += item.outputText.length;
        break;
      case "CompactionCheckpoint":
        chars += item.summaryText?.length ?? 0;
        break;
      case "AttachmentRef":
        chars +=
          (item.textExcerpt?.length ?? 0) +
          Math.min(16_000, Math.floor((item.base64Data?.length ?? 0) / 8));
        break;
      case "ReasoningAttachment":
        chars += item.opaquePayload.length;
        break;
    }
  }
  return Math.max(
    MIN_ESTIMATED_TOKENS,
    Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE),
  );
};

const resolveAdmissionAcquireInput = (
  config: ProviderRuntimeConfig,
  input: ProviderRunInput,
  cancellationSignal: ProviderCancellationSignal,
): ProviderAdmissionAcquireInput => ({
  deploymentKey:
    input.admissionHint?.deploymentKey ??
    config.admission?.deploymentKey ??
    config.continuationBinding?.bindingFingerprint ??
    input.modelRef,
  isLocalEndpoint:
    input.admissionHint?.isLocalEndpoint ?? config.admission?.isLocalEndpoint,
  lane: input.admissionHint?.lane ?? "interactive",
  fairKey: input.admissionHint?.fairKey ?? String(input.sessionId),
  cancellationSignal,
  queueWaitTimeoutMs: config.admission?.queueWaitTimeoutMs,
});

export const withAdmissionPermitIfPresent = <A, E, R>(
  admissionOption: Option.Option<ProviderAdmissionService>,
  config: ProviderRuntimeConfig,
  input: ProviderRunInput,
  cancellationSignal: ProviderCancellationSignal,
  use: (session: {
    readonly permit: ProviderAdmissionPermit | null;
    readonly setOutcome: (outcome: ProviderAdmissionOutcome) => void;
  }) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ProviderAdmissionError, R> => {
  if (Option.isNone(admissionOption)) {
    return use({
      permit: null,
      setOutcome: () => undefined,
    });
  }
  return admissionOption.value.withPermit(
    resolveAdmissionAcquireInput(config, input, cancellationSignal),
    use,
  );
};

export const classifyAttemptAdmissionOutcome = (
  consumed: Result.Result<
    AttemptResult,
    ProviderFailure | TransactionOperationalFailure
  >,
  approxInputTokens: number,
): ProviderAdmissionOutcome => {
  if (Result.isFailure(consumed)) {
    return { _tag: "OtherFailure" };
  }
  const attempt = consumed.success;
  switch (attempt._tag) {
    case "Success":
      return {
        _tag: "Healthy",
        ttftMs: attempt.ttftMs,
        approxInputTokens,
      };
    case "Timeout":
      return { _tag: "Timeout" };
    case "Failure":
      switch (attempt.failure.kind) {
        case "RateLimited":
          return {
            _tag: "RateLimited",
            retryAfterMs: attempt.failure.retryAfterMs,
          };
        case "ProviderUnavailable":
          return {
            _tag: "Overloaded",
            retryAfterMs: attempt.failure.retryAfterMs,
          };
        case "Cancelled":
          return { _tag: "Cancelled" };
        default:
          return { _tag: "OtherFailure" };
      }
  }
};

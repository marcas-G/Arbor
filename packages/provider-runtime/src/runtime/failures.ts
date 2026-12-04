import type {
  CanonicalProviderEvent,
  ProviderAttemptObservation,
  ProviderAttemptSettlement,
  ProviderContinuationCheckpoint,
  ProviderExecutionTimeout,
  ProviderFailure,
  ProviderRetryDecision,
  ProviderRetryDecisionRecord,
} from "@arbor/ports";
import { formatProviderFailureDiagnostic } from "./safe-diagnostic.js";

export const timeoutFailure = (
  phase: ProviderExecutionTimeout["phase"],
): ProviderExecutionTimeout => ({ _tag: "ProviderExecutionTimeout", phase });

export const buildTerminalAttemptSettlement = (
  outcome: "Cancelled" | "RetryableFailure" | "TerminalFailure",
  failure: ProviderFailure,
  observation: ProviderAttemptObservation,
  continuationCheckpoint: ProviderContinuationCheckpoint | null,
  events: ReadonlyArray<CanonicalProviderEvent>,
  retryDecision: ProviderRetryDecision,
): ProviderAttemptSettlement => {
  const httpMatch = /^http[-_\s:]?(\d{3})\b/iu.exec(
    failure.safeDiagnostic ?? "",
  );
  const parsedHttpStatus =
    httpMatch?.[1] !== undefined ? Number(httpMatch[1]) : undefined;
  return {
    outcome,
    providerErrorKind: failure.kind,
    ...(failure.safeDiagnostic === undefined
      ? {}
      : { safeDiagnostic: failure.safeDiagnostic }),
    ...(parsedHttpStatus !== undefined &&
    parsedHttpStatus >= 100 &&
    parsedHttpStatus <= 599
      ? { httpStatus: parsedHttpStatus }
      : {}),
    taxonomyVersion: "phase1-v2",
    observation,
    ...(continuationCheckpoint === null ? {} : { continuationCheckpoint }),
    canonicalEventPrefixJson: JSON.stringify(events),
    deliveredPosition: 0,
    retryDecision,
  };
};

export const unknownFailure = (safeDiagnostic: string): ProviderFailure => ({
  _tag: "ProviderFailure",
  kind: "UnknownProviderFailure",
  taxonomyVersion: "phase1-v2",
  safeDiagnostic,
});

export const protocolFailure = (safeDiagnostic: string): ProviderFailure => ({
  _tag: "ProviderFailure",
  kind: "ProtocolViolation",
  taxonomyVersion: "phase1-v2",
  safeDiagnostic,
});

export const cancelledFailure = (): ProviderFailure => ({
  _tag: "ProviderFailure",
  kind: "Cancelled",
  taxonomyVersion: "phase1-v2",
  safeDiagnostic: "provider-call-cancelled",
});

export {
  formatProviderFailureDiagnostic,
  SAFE_DIAGNOSTIC_MAX_LENGTH,
  sanitizeSafeDiagnostic,
} from "./safe-diagnostic.js";

export const buildFailedAttemptSettlement = (input: {
  readonly outcome: "Cancelled" | "RetryableFailure" | "TerminalFailure";
  readonly failure: unknown;
  readonly observation: ProviderAttemptObservation;
  readonly continuationCheckpoint: ProviderContinuationCheckpoint | null;
  readonly events: ReadonlyArray<CanonicalProviderEvent>;
  readonly retryDecision: ProviderRetryDecisionRecord;
}): ProviderAttemptSettlement => {
  const isProviderFailure =
    typeof input.failure === "object" &&
    input.failure !== null &&
    (input.failure as { readonly _tag?: unknown })._tag === "ProviderFailure" &&
    typeof (input.failure as { readonly kind?: unknown }).kind === "string";
  const providerFailure = isProviderFailure
    ? (input.failure as ProviderFailure)
    : undefined;
  const safeDiagnostic =
    providerFailure === undefined
      ? undefined
      : formatProviderFailureDiagnostic(providerFailure);
  const httpMatch = /^http[-_\s:]?(\d{3})\b/iu.exec(
    providerFailure?.safeDiagnostic ?? "",
  );
  const parsedHttpStatus =
    httpMatch?.[1] !== undefined ? Number(httpMatch[1]) : undefined;
  return {
    outcome: input.outcome,
    providerErrorKind: providerFailure?.kind ?? "UnknownProviderFailure",
    taxonomyVersion: "phase1-v2",
    observation: input.observation,
    ...(input.continuationCheckpoint === null
      ? {}
      : { continuationCheckpoint: input.continuationCheckpoint }),
    canonicalEventPrefixJson: JSON.stringify(input.events),
    deliveredPosition: 0,
    retryDecision: input.retryDecision,
    ...(safeDiagnostic === undefined ? {} : { safeDiagnostic }),
    ...(parsedHttpStatus !== undefined &&
    parsedHttpStatus >= 100 &&
    parsedHttpStatus <= 599
      ? { httpStatus: parsedHttpStatus }
      : {}),
  };
};

export const stoppedRecoveryDecision = (reason: string) =>
  ({
    safety: "UnsafeReplay",
    decision: "Stop",
    strategy: null,
    reason,
  }) as const;

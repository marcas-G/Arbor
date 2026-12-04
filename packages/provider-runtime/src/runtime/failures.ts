import type {
  CanonicalProviderEvent,
  ProviderAttemptObservation,
  ProviderAttemptSettlement,
  ProviderContinuationCheckpoint,
  ProviderExecutionTimeout,
  ProviderFailure,
  ProviderRetryDecisionRecord,
} from "@arbor/ports";
import { formatProviderFailureDiagnostic } from "./safe-diagnostic.js";

export const timeoutFailure = (
  phase: ProviderExecutionTimeout["phase"],
): ProviderExecutionTimeout => ({ _tag: "ProviderExecutionTimeout", phase });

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
  };
};

export const stoppedRecoveryDecision = (reason: string) =>
  ({
    safety: "UnsafeReplay",
    decision: "Stop",
    strategy: null,
    reason,
  }) as const;

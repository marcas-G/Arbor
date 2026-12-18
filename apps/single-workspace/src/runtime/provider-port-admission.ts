import type {
  ProviderAdmissionLane,
  ProviderAdmissionOutcome,
  ProviderAdmissionService,
  ProviderCancellationSignal,
  ProviderFailure,
  ProviderPortEvent,
} from "@arbor/ports";
import { Effect, Result, Stream } from "effect";

interface RunProviderPortWithAdmissionInput {
  readonly admission: ProviderAdmissionService | undefined;
  readonly deploymentKey: string;
  readonly isLocalEndpoint: boolean;
  readonly lane: ProviderAdmissionLane;
  readonly fairKey: string;
  readonly cancellationSignal?: ProviderCancellationSignal | undefined;
  readonly queueWaitTimeoutMs?: number | undefined;
  readonly runStream: () => Stream.Stream<ProviderPortEvent, ProviderFailure>;
}

const admissionErrorToProviderFailure = (
  tag: "ProviderAdmissionCancelled" | "ProviderAdmissionQueueTimeout",
): ProviderFailure =>
  tag === "ProviderAdmissionCancelled"
    ? {
        _tag: "ProviderFailure",
        kind: "Cancelled",
        taxonomyVersion: "phase1-v2",
        safeDiagnostic: "provider-admission-cancelled",
      }
    : {
        _tag: "ProviderFailure",
        kind: "ProviderUnavailable",
        taxonomyVersion: "phase1-v2",
        safeDiagnostic: "provider-admission-queue-timeout",
      };

const classifyFailure = (
  failure: ProviderFailure,
): ProviderAdmissionOutcome => {
  switch (failure.kind) {
    case "RateLimited":
      return {
        _tag: "RateLimited",
        retryAfterMs: failure.retryAfterMs,
      };
    case "ProviderUnavailable":
      return {
        _tag: "Overloaded",
        retryAfterMs: failure.retryAfterMs,
      };
    case "Cancelled":
      return { _tag: "Cancelled" };
    default:
      return { _tag: "OtherFailure" };
  }
};

export const collectProviderPortWithAdmission = (
  input: RunProviderPortWithAdmissionInput,
): Effect.Effect<ReadonlyArray<ProviderPortEvent>, ProviderFailure> =>
  Effect.gen(function* () {
    if (input.admission === undefined) {
      return yield* Stream.runCollect(input.runStream());
    }
    return yield* input.admission
      .withPermit(
        {
          deploymentKey: input.deploymentKey,
          isLocalEndpoint: input.isLocalEndpoint,
          lane: input.lane,
          fairKey: input.fairKey,
          ...(input.cancellationSignal === undefined
            ? {}
            : { cancellationSignal: input.cancellationSignal }),
          ...(input.queueWaitTimeoutMs === undefined
            ? {}
            : { queueWaitTimeoutMs: input.queueWaitTimeoutMs }),
        },
        ({ permit, setOutcome }) =>
          Effect.gen(function* () {
            const startedAtMs = Date.now();
            let firstHealthyAtMs: number | null = null;
            const collected = yield* Effect.result(
              Stream.runCollect(
                Stream.tap(input.runStream(), (event) =>
                  Effect.sync(() => {
                    if (
                      event._tag === "ReasoningPreviewDelta" ||
                      event._tag === "ActivityHeartbeat" ||
                      (event._tag === "Canonical" &&
                        event.event._tag !== "TurnStarted")
                    ) {
                      firstHealthyAtMs ??= Date.now();
                      permit.noteHealthyActivity();
                    }
                  }),
                ),
              ),
            );
            if (Result.isFailure(collected)) {
              setOutcome(classifyFailure(collected.failure));
              return yield* Effect.fail(collected.failure);
            }
            setOutcome({
              _tag: "Healthy",
              ttftMs: Math.max(
                0,
                (firstHealthyAtMs ?? Date.now()) - startedAtMs,
              ),
            });
            return collected.success;
          }),
      )
      .pipe(
        Effect.mapError(
          (error): ProviderFailure =>
            error._tag === "ProviderFailure"
              ? error
              : admissionErrorToProviderFailure(error._tag),
        ),
      );
  });

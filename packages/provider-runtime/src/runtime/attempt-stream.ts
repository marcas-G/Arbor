import {
  type CanonicalProviderEvent,
  type CanonicalUsage,
  cacheUsageGateViolation,
  canonicalUsageOfEvent,
  type ProviderAttemptObservation,
  type ProviderCancellationSignal,
  type ProviderContinuationCheckpoint,
  type ProviderExecutionContext,
  type ProviderExecutionTimeout,
  type ProviderFailure,
  type ProviderRunInput,
  type ProviderRuntimeExecutionPolicy,
  type RuntimeClockService,
  type TransactionOperationalFailure,
  UNKNOWN_USAGE,
} from "@arbor/ports";
import { Cause, Effect, Result, Stream } from "effect";
import { mergeAttemptObservation } from "../policy.js";
import type { ProviderRuntimeConfig } from "./config.js";
import {
  decodeContinuationPrefix,
  observationForContinuation,
  semanticOutputVisible,
} from "./continuation-evidence.js";
import {
  cancelledFailure,
  protocolFailure,
  unknownFailure,
} from "./failures.js";

export type AttemptResult =
  | {
      readonly _tag: "Success";
      readonly events: ReadonlyArray<CanonicalProviderEvent>;
      readonly canonicalEventPrefixJson: string;
      readonly finishReason: string;
      readonly usageJson: string;
      readonly ttftMs: number;
    }
  | {
      readonly _tag: "Failure";
      readonly failure: ProviderFailure;
      readonly usage?: CanonicalUsage;
    }
  | {
      readonly _tag: "Timeout";
      readonly phase: ProviderExecutionTimeout["phase"];
      readonly usage?: CanonicalUsage;
    };

export const initialAttemptObservation = (): ProviderAttemptObservation => ({
  responseStarted: false,
  canonicalEventEmitted: false,
  consumerVisibleOutput: false,
  toolCallProposed: false,
  continuationAvailable: false,
  externalEffectPossible: null,
});

export const awaitAbort = (
  signal: ProviderCancellationSignal,
): Effect.Effect<"Cancelled"> =>
  Effect.callback<"Cancelled">((resume) => {
    const onAbort = () => resume(Effect.succeed("Cancelled" as const));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

const DELTA_PERSIST_INTERVAL_MS = 250;

const isBatchableDelta = (event: CanonicalProviderEvent): boolean =>
  event._tag === "TextDelta" || event._tag === "ReasoningDelta";

const observationChanged = (
  previous: ProviderAttemptObservation,
  next: ProviderAttemptObservation,
): boolean =>
  previous.responseStarted !== next.responseStarted ||
  previous.canonicalEventEmitted !== next.canonicalEventEmitted ||
  previous.consumerVisibleOutput !== next.consumerVisibleOutput ||
  previous.toolCallProposed !== next.toolCallProposed ||
  previous.continuationAvailable !== next.continuationAvailable ||
  previous.externalEffectPossible !== next.externalEffectPossible;

const timeoutPhase = (
  responseStarted: boolean,
  firstDataEventSeen: boolean,
): ProviderExecutionTimeout["phase"] =>
  !responseStarted
    ? "ConnectTimeout"
    : firstDataEventSeen
      ? "StreamIdleTimeout"
      : "FirstEventTimeout";

const phaseTimeoutMs = (
  policy: ProviderRuntimeExecutionPolicy,
  phase: ProviderExecutionTimeout["phase"],
): number => {
  switch (phase) {
    case "ConnectTimeout":
      return policy.connectTimeoutMs;
    case "FirstEventTimeout":
      return policy.firstEventTimeoutMs;
    case "StreamIdleTimeout":
      return policy.streamIdleTimeoutMs;
    case "TurnDeadline":
      return policy.turnTimeoutMs;
  }
};

export const consumeAttempt = (
  provider: import("@arbor/ports").ProviderPortService,
  input: ProviderRunInput,
  context: ProviderExecutionContext,
  callerCancellationSignal: ProviderCancellationSignal | undefined,
  policy: ProviderRuntimeExecutionPolicy,
  deadlineAtMs: number,
  runtimeConfig: ProviderRuntimeConfig,
  deps: {
    readonly store: import("@arbor/ports").ProviderTurnStoreService;
    readonly tx: import("@arbor/ports").TransactionPortService;
    readonly clock: import("@arbor/ports").ClockService;
    readonly runtimeClock: RuntimeClockService;
  },
  abortTransport: () => void,
  updateState: (input: {
    readonly observation: ProviderAttemptObservation;
    readonly events: ReadonlyArray<CanonicalProviderEvent>;
    readonly checkpoint: ProviderContinuationCheckpoint | null;
    readonly canonicalEventPrefixJson?: string;
    readonly usage?: CanonicalUsage;
  }) => void,
  onHealthyActivity?: () => void,
): Effect.Effect<
  AttemptResult,
  ProviderFailure | TransactionOperationalFailure
> =>
  Effect.scoped(
    Effect.gen(function* () {
      let checkpoint = context.continuationCheckpoint ?? null;
      const prefix =
        checkpoint === null
          ? []
          : decodeContinuationPrefix(
              checkpoint,
              context.providerTurnId,
              context.attemptNo,
              runtimeConfig.continuationBinding,
            );
      if (prefix === null) {
        return {
          _tag: "Failure",
          failure: unknownFailure("provider-continuation-checkpoint-invalid"),
        } as const;
      }
      const source = provider.runTurn({ request: input.request, context });
      const pull = yield* Stream.toPull(source);
      const events: Array<CanonicalProviderEvent> = [...prefix];
      let cachedPrefixBody = "";
      let cachedSerializedCount = 0;
      let lastPersistedPrefixBytes = 0;
      const getCanonicalEventPrefixJson = (): string => {
        if (cachedSerializedCount > events.length) {
          cachedPrefixBody = events
            .map((event) => JSON.stringify(event))
            .join(",");
          cachedSerializedCount = events.length;
        } else if (cachedSerializedCount < events.length) {
          let added = "";
          for (
            let index = cachedSerializedCount;
            index < events.length;
            index += 1
          ) {
            const serialized = JSON.stringify(events[index]);
            added = added.length === 0 ? serialized : `${added},${serialized}`;
          }
          cachedPrefixBody =
            cachedPrefixBody.length === 0
              ? added
              : `${cachedPrefixBody},${added}`;
          cachedSerializedCount = events.length;
        }
        return `[${cachedPrefixBody}]`;
      };
      let observation =
        checkpoint === null
          ? initialAttemptObservation()
          : observationForContinuation(checkpoint);
      const attemptStartedAtMs = deps.runtimeClock.monotonicMillis();
      let responseStartedAtMs: number | null = null;
      let firstSemanticEventAtMs: number | null = null;
      let lastActivityAtMs: number | null = null;
      let lastPersistedAtMs = attemptStartedAtMs;
      let pendingDeltaPersist = false;
      let streamChunkCount = 0;
      let timeoutTriggeredPhase: ProviderExecutionTimeout["phase"] | null =
        null;
      let finishReason = "Stop";
      let completionSeen = false;
      let usage:
        | Extract<CanonicalProviderEvent, { readonly _tag: "UsageReported" }>
        | undefined;
      const currentUsage = (): CanonicalUsage | undefined =>
        usage === undefined ? undefined : canonicalUsageOfEvent(usage);

      const persist = (nextObservation: ProviderAttemptObservation) =>
        Effect.gen(function* () {
          const prefixJson = getCanonicalEventPrefixJson();
          yield* deps.tx.transact(
            deps.store.updateAttemptObservation(
              input.providerTurnId,
              context.attemptNo,
              nextObservation,
              prefixJson,
              0,
              checkpoint,
              yield* deps.clock.now(),
            ),
          );
          observation = nextObservation;
          lastPersistedAtMs = deps.runtimeClock.monotonicMillis();
          lastPersistedPrefixBytes = prefixJson.length;
          pendingDeltaPersist = false;
          updateState({
            observation,
            events,
            checkpoint,
            canonicalEventPrefixJson: prefixJson,
            ...(usage === undefined
              ? {}
              : { usage: canonicalUsageOfEvent(usage) }),
          });
        });

      const flushPendingDeltasBestEffort = () =>
        pendingDeltaPersist
          ? persist(observation).pipe(Effect.ignore)
          : Effect.void;

      const callerIsCancelled = () =>
        callerCancellationSignal?.aborted === true;

      if (checkpoint !== null) {
        yield* persist(observation);
      }

      while (true) {
        if (callerIsCancelled()) {
          return yield* Effect.interrupt;
        }
        const epochNow = deps.runtimeClock.epochMillis();
        const monotonicNow = deps.runtimeClock.monotonicMillis();
        const remainingTurnMs = deadlineAtMs - epochNow;
        if (remainingTurnMs <= 0) {
          yield* flushPendingDeltasBestEffort();
          const reportedUsage = currentUsage();
          return {
            _tag: "Timeout",
            phase: "TurnDeadline",
            ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
          };
        }

        const phase = timeoutPhase(
          responseStartedAtMs !== null,
          lastActivityAtMs !== null,
        );
        const phaseStart =
          phase === "ConnectTimeout"
            ? attemptStartedAtMs
            : phase === "FirstEventTimeout"
              ? (responseStartedAtMs as number)
              : (lastActivityAtMs as number);
        const remainingPhaseMs =
          phaseTimeoutMs(policy, phase) - (monotonicNow - phaseStart);
        if (remainingPhaseMs <= 0) {
          yield* flushPendingDeltasBestEffort();
          const reportedUsage = currentUsage();
          return {
            _tag: "Timeout",
            phase,
            ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
          };
        }
        const timeoutMs = Math.max(
          1,
          Math.min(remainingPhaseMs, remainingTurnMs),
        );
        const deadlineWins = remainingTurnMs <= remainingPhaseMs;
        const pullEffect = Effect.map(Effect.result(pull), (result) => ({
          _tag: "Pulled" as const,
          result,
        }));
        const timeoutEffect = Effect.sleep(timeoutMs).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              timeoutTriggeredPhase = deadlineWins ? "TurnDeadline" : phase;
              abortTransport();
            }),
          ),
          Effect.as({ _tag: "Timeout" as const }),
        );
        const cancelEffect =
          callerCancellationSignal === undefined
            ? Effect.never.pipe(Effect.as({ _tag: "Cancelled" as const }))
            : awaitAbort(callerCancellationSignal).pipe(
                Effect.as({ _tag: "Cancelled" as const }),
              );
        const pulled = yield* Effect.raceFirst(
          pullEffect,
          Effect.raceFirst(timeoutEffect, cancelEffect),
        );
        if (pulled._tag === "Timeout") {
          yield* flushPendingDeltasBestEffort();
          const reportedUsage = currentUsage();
          return {
            _tag: "Timeout",
            phase: deadlineWins ? "TurnDeadline" : phase,
            ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
          };
        }
        if (pulled._tag === "Cancelled") {
          return yield* Effect.interrupt;
        }
        if (Result.isFailure(pulled.result)) {
          const error = pulled.result.failure;
          if (Cause.isDone(error)) break;
          yield* flushPendingDeltasBestEffort();
          const reportedUsage = currentUsage();
          if (timeoutTriggeredPhase !== null) {
            return {
              _tag: "Timeout",
              phase: timeoutTriggeredPhase,
              ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
            };
          }
          if (callerIsCancelled()) {
            return {
              _tag: "Failure",
              failure: cancelledFailure(),
              ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
            };
          }
          return {
            _tag: "Failure",
            failure: error as ProviderFailure,
            ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
          };
        }

        for (const event of pulled.result.success) {
          if (event._tag === "ActivityHeartbeat") {
            const heartbeatNowMs = deps.runtimeClock.monotonicMillis();
            if (responseStartedAtMs !== null) {
              lastActivityAtMs = heartbeatNowMs;
              onHealthyActivity?.();
            }
            streamChunkCount += 1;
            if (streamChunkCount % 16 === 0) {
              yield* Effect.yieldNow;
            }
            continue;
          }
          if (event._tag === "ReasoningPreviewDelta") {
            const previewNowMs = deps.runtimeClock.monotonicMillis();
            firstSemanticEventAtMs ??= previewNowMs;
            if (responseStartedAtMs !== null) {
              lastActivityAtMs = previewNowMs;
            }
            onHealthyActivity?.();
            try {
              input.onProgress?.({
                _tag: "ReasoningPreview",
                providerTurnId: context.providerTurnId,
                attemptNo: context.attemptNo,
                text: event.text,
              });
            } catch {
              // Presentation-only observer must never alter provider semantics.
            }
            streamChunkCount += 1;
            if (streamChunkCount % 16 === 0) {
              yield* Effect.yieldNow;
            }
            continue;
          }
          if (event._tag === "Observation") {
            let nextObservation: ProviderAttemptObservation;
            try {
              nextObservation = mergeAttemptObservation(
                observation,
                event.delta,
              );
            } catch {
              const reportedUsage = currentUsage();
              return {
                _tag: "Failure",
                failure: unknownFailure("adapter-observation-invalid"),
                ...(reportedUsage === undefined
                  ? {}
                  : { usage: reportedUsage }),
              };
            }
            if (event.continuationCheckpoint !== undefined) {
              checkpoint = {
                ...event.continuationCheckpoint,
                canonicalEventPrefixJson: getCanonicalEventPrefixJson(),
                deliveredPosition: 0,
              };
            }
            yield* persist(nextObservation);
            if (event.delta.responseStarted === true) {
              responseStartedAtMs ??= deps.runtimeClock.monotonicMillis();
            }
            if (lastActivityAtMs !== null) {
              lastActivityAtMs = deps.runtimeClock.monotonicMillis();
            }
            continue;
          }

          const canonical = event.event;
          if (canonical._tag === "TurnStarted" && checkpoint !== null) {
            // TurnStarted is attempt-local transport metadata. The logical
            // output already contains the original start from the durable
            // prefix, so do not return a duplicate start for the resumed call.
            if (canonical.providerTurnId !== context.providerTurnId) {
              const reportedUsage = currentUsage();
              return {
                _tag: "Failure",
                failure: protocolFailure(
                  "resumed-turn-start-identity-mismatch",
                ),
                ...(reportedUsage === undefined
                  ? {}
                  : { usage: reportedUsage }),
              };
            }
            continue;
          }
          if (canonical._tag === "TurnCompleted") {
            if (completionSeen) {
              const reportedUsage = currentUsage();
              return {
                _tag: "Failure",
                failure: protocolFailure("duplicate-turn-completion"),
                ...(reportedUsage === undefined
                  ? {}
                  : { usage: reportedUsage }),
              };
            }
            completionSeen = true;
          }
          try {
            // Process-local presentation observer: isolated from provider
            // success semantics (same guarantee as runTurn-level taps).
            input.onProgress?.({
              _tag: "ProviderEvent",
              providerTurnId: context.providerTurnId,
              attemptNo: context.attemptNo,
              event: canonical,
            });
          } catch {
            // A transient UI observer must never change provider semantics.
          }
          let nextObservation = observation;
          if (canonical._tag !== "TurnStarted") {
            try {
              nextObservation = mergeAttemptObservation(observation, {
                canonicalEventEmitted: true,
                ...(canonical._tag === "ToolCallProposed"
                  ? { toolCallProposed: true }
                  : {}),
                ...(canonical._tag === "ContinuationState"
                  ? { continuationAvailable: true }
                  : {}),
              });
            } catch {
              const reportedUsage = currentUsage();
              return {
                _tag: "Failure",
                failure: unknownFailure("canonical-event-observation-invalid"),
                ...(reportedUsage === undefined
                  ? {}
                  : { usage: reportedUsage }),
              };
            }
          }
          if (canonical._tag === "UsageReported") {
            const violation = cacheUsageGateViolation(
              runtimeConfig.adapterUsageConstraints?.reportsCacheTokens ?? true,
              canonical,
            );
            if (violation !== undefined) {
              const reportedUsage = currentUsage();
              return {
                _tag: "Failure",
                failure: unknownFailure("usage-cache-capability-violation"),
                ...(reportedUsage === undefined
                  ? {}
                  : { usage: reportedUsage }),
              };
            }
            usage = canonical;
          }
          if (canonical._tag === "TurnCompleted") {
            finishReason = canonical.finishReason;
          }
          events.push(canonical);
          if (canonical._tag === "ContinuationState" && checkpoint !== null) {
            checkpoint = {
              ...checkpoint,
              canonicalEventPrefixJson: getCanonicalEventPrefixJson(),
            };
          }
          const eventNowMs = deps.runtimeClock.monotonicMillis();
          const adaptiveDeltaIntervalMs = Math.min(
            5_000,
            Math.max(
              DELTA_PERSIST_INTERVAL_MS,
              Math.floor(lastPersistedPrefixBytes / 128),
            ),
          );
          const shouldBatchDelta =
            isBatchableDelta(canonical) &&
            !observationChanged(observation, nextObservation) &&
            eventNowMs - lastPersistedAtMs < adaptiveDeltaIntervalMs;
          if (shouldBatchDelta) {
            pendingDeltaPersist = true;
            updateState({
              observation,
              events,
              checkpoint,
              ...(usage === undefined
                ? {}
                : { usage: canonicalUsageOfEvent(usage) }),
            });
          } else {
            // Persist the observation and event prefix before accepting the
            // structural event (or periodic delta flush) into durable state.
            try {
              yield* persist(nextObservation);
            } catch (error) {
              events.pop();
              return yield* Effect.fail(error as ProviderFailure);
            }
          }
          // A buffered SSE response can supply thousands of immediately
          // resolved chunks. Periodically yield so the execution's concurrent
          // lease-renewal timer can run during a long turn.
          streamChunkCount += 1;
          if (streamChunkCount % 16 === 0) {
            yield* Effect.yieldNow;
          }
          if (canonical._tag !== "TurnStarted") {
            firstSemanticEventAtMs ??= eventNowMs;
            lastActivityAtMs = eventNowMs;
            onHealthyActivity?.();
          }
        }
      }

      if (!completionSeen) {
        yield* flushPendingDeltasBestEffort();
        const reportedUsage = currentUsage();
        return {
          _tag: "Failure",
          failure: protocolFailure("provider-stream-missing-turn-completion"),
          ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
        };
      }

      const visibleObservation = mergeAttemptObservation(observation, {
        consumerVisibleOutput: semanticOutputVisible(events),
      });
      yield* persist(visibleObservation);
      const ttftEndMs =
        firstSemanticEventAtMs ?? deps.runtimeClock.monotonicMillis();
      return {
        _tag: "Success",
        events,
        canonicalEventPrefixJson: getCanonicalEventPrefixJson(),
        finishReason,
        usageJson: JSON.stringify(
          usage === undefined ? UNKNOWN_USAGE : canonicalUsageOfEvent(usage),
        ),
        ttftMs: Math.max(0, ttftEndMs - attemptStartedAtMs),
      };
    }),
  );

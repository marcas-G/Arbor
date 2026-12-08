import type {
  CanonicalProviderEvent,
  ProviderAttemptObservation,
  ProviderAttemptSettlement,
  ProviderPortEvent,
  ProviderRunInput,
} from "@arbor/ports";
import {
  Clock,
  IdGenerator,
  ProviderPort,
  ProviderRuntime,
  type ProviderRuntimeService,
  ProviderTurnStore,
  RuntimeClock,
  SecretStorePort,
  TransactionPort,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Stream } from "effect";
import { describe, expect, it, vi } from "vitest";
import { ProviderRuntimeLive } from "../src/index.js";

type RunInput = Parameters<ProviderRuntimeService["runTurn"]>[0];

const executionId =
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1" as RunInput["executionId"];
const sessionId =
  "ses_018f2b3c-4d5e-7abc-8def-0123456789a2" as RunInput["sessionId"];
const providerTurnId =
  "ptn_exe_018f2b3c-4d5e-7abc-8def-0123456789a1_0" as RunInput["providerTurnId"];

interface RecordedStore {
  readonly observationCalls: Array<{
    readonly attemptNo: number;
    readonly prefixJson: string;
    readonly observation: ProviderAttemptObservation;
  }>;
  readonly attemptSettlements: Array<{
    readonly attemptNo: number;
    readonly settlement: ProviderAttemptSettlement;
  }>;
  readonly turnSettlements: Array<{
    readonly finishReason: string;
    readonly usageJson: string;
  }>;
  readonly layer: Layer.Layer<ProviderTurnStore>;
}

const makeInMemoryTurnStore = (): RecordedStore => {
  const observationCalls: RecordedStore["observationCalls"] = [];
  const attemptSettlements: RecordedStore["attemptSettlements"] = [];
  const turnSettlements: RecordedStore["turnSettlements"] = [];
  let manifestRecord:
    | {
        readonly manifestId: string;
        readonly manifestJson: string;
        readonly portableRequestJson: string;
      }
    | undefined;

  const layer = Layer.succeed(ProviderTurnStore, {
    startTurnWithManifest: (record, manifestJson, portableRequestJson) =>
      Effect.sync(() => {
        manifestRecord = {
          manifestId: record.manifestId,
          manifestJson,
          portableRequestJson,
        };
        return {
          providerTurnId: record.providerTurnId,
          manifestId: record.manifestId,
        };
      }),
    findManifestByTurn: () => Effect.succeed(manifestRecord ?? null),
    findNativeCompactionsBySessionEpoch: () => Effect.succeed([]),
    startAttempt: () => Effect.void,
    updateAttemptObservation: (
      _turnId,
      attemptNo,
      observation,
      canonicalEventPrefixJson,
    ) =>
      Effect.sync(() => {
        observationCalls.push({
          attemptNo,
          prefixJson: canonicalEventPrefixJson,
          observation,
        });
      }),
    settleAttempt: (_turnId, attemptNo, settlement) =>
      Effect.sync(() => {
        attemptSettlements.push({ attemptNo, settlement });
      }),
    settleSuccessAtomically: () => Effect.void,
    findSettledResult: () => Effect.succeed({ _tag: "NotFound" as const }),
    adoptSettledSuccessEvidence: () => Effect.void,
    startTurn: () => Effect.void,
    recordAttempt: () => Effect.void,
    settleTurn: (_turnId, finishReason, usageJson) =>
      Effect.sync(() => {
        turnSettlements.push({ finishReason, usageJson });
      }),
    findUnsettledByProject: () => Effect.succeed([]),
    findUnsettledByTurn: () => Effect.succeed(null),
    recordRecoveryDecision: () => Effect.void,
    failTurn: () => Effect.void,
    listUsageByProject: () => Effect.succeed([]),
  });

  return {
    observationCalls,
    attemptSettlements,
    turnSettlements,
    layer,
  };
};

const makeBaseInfra = (monotonicFn: () => number) =>
  Layer.mergeAll(
    Layer.succeed(TransactionPort, {
      transact: (body) =>
        Effect.provideService(body, TransactionScope, {
          session: { id: "test" },
        }),
    }),
    Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-12-06T18:00:00.000Z"),
    }),
    Layer.succeed(RuntimeClock, {
      epochMillis: () => 1_700_000_000_000 + monotonicFn(),
      monotonicMillis: monotonicFn,
    }),
    Layer.succeed(IdGenerator, {
      generate: (prefix) =>
        Effect.succeed(
          `${prefix}_018f2b3c-4d5e-7abc-8def-0123456789ff` as never,
        ),
    }),
    Layer.succeed(SecretStorePort, {
      resolve: () => Effect.die("unused"),
    }),
  );

const makeRunInput = (cancellationSignal?: AbortSignal): ProviderRunInput => ({
  providerTurnId,
  executionId,
  sessionId,
  contextEpoch: 0 as RunInput["contextEpoch"],
  modelRef: "test-model",
  outputContractRef: "tool-invocation-v1",
  manifestJson: JSON.stringify({
    providerTurnId,
    executionId,
    sessionId,
    contextEpoch: 0,
    modelRef: "test-model",
    outputContractRef: "tool-invocation-v1",
    compiledRequestHash: "hash-test",
  }),
  request: {
    requestVersion: 2,
    operationKind: "Inference",
    modelRef: "test-model",
    instructions: [],
    inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
    toolDefinitions: [],
    outputContractRef: "tool-invocation-v1",
    budget: { maxOutputTokens: 128 },
    cacheHints: [],
  },
  ...(cancellationSignal === undefined ? {} : { cancellationSignal }),
});

describe("M2C ProviderRuntime attempt-stream remediation", () => {
  it("R2.3: serializes incremental prefix without re-stringifying already-serialized deltas on periodic flushes", async () => {
    let clockMs = 0;
    const store = makeInMemoryTurnStore();
    const deltaCount = 120;
    const events: ProviderPortEvent[] = [
      { _tag: "Observation", delta: { responseStarted: true } },
      {
        _tag: "Canonical",
        event: {
          _tag: "TurnStarted",
          providerTurnId,
          attemptNo: 0,
          modelRef: "test-model",
        },
      },
      ...Array.from({ length: deltaCount }, (_, index) => ({
        _tag: "Canonical" as const,
        event: {
          _tag: "TextDelta" as const,
          text: `chunk-${index}`,
        },
      })),
      {
        _tag: "Canonical",
        event: { _tag: "TurnCompleted", finishReason: "Stop" },
      },
    ];

    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      const providerLayer = Layer.succeed(ProviderPort, {
        runTurn: () =>
          Stream.fromIterable(events).pipe(
            Stream.tap(() =>
              Effect.sync(() => {
                clockMs += 50;
              }),
            ),
          ),
      });
      const runtimeLayer = Layer.provide(
        ProviderRuntimeLive({
          systemDefault: {
            connectTimeoutMs: 5_000,
            firstEventTimeoutMs: 5_000,
            streamIdleTimeoutMs: 5_000,
            turnTimeoutMs: 60_000,
            maxAttempts: 1,
            retryBackoffMs: 0,
          },
        }),
        Layer.mergeAll(
          providerLayer,
          store.layer,
          makeBaseInfra(() => clockMs),
        ),
      );

      const arrayStringifyCallsBefore = stringifySpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg),
      ).length;

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const runtime = yield* ProviderRuntime;
          return yield* runtime.runTurn(makeRunInput());
        }).pipe(Effect.provide(runtimeLayer)),
      );

      const arrayStringifyCallsAfter = stringifySpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg) && arg.length > 5,
      ).length;

      expect(
        result.events.filter((event) => event._tag === "TextDelta"),
      ).toHaveLength(deltaCount);
      // Incremental serializer must never stringify the growing events array on ticks.
      expect(arrayStringifyCallsAfter - arrayStringifyCallsBefore).toBe(0);
      expect(store.observationCalls.length).toBeGreaterThan(2);
      const lastPersisted = JSON.parse(
        store.observationCalls.at(-1)?.prefixJson ?? "[]",
      ) as ReadonlyArray<CanonicalProviderEvent>;
      expect(
        lastPersisted.filter((event) => event._tag === "TextDelta"),
      ).toHaveLength(deltaCount);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("R5.4: ActivityHeartbeat refreshes stream idle timer without adding events or writing DB rows", async () => {
    let clockMs = 0;
    const store = makeInMemoryTurnStore();
    const providerLayer = Layer.succeed(ProviderPort, {
      runTurn: () =>
        Stream.fromAsyncIterable(
          (async function* (): AsyncGenerator<ProviderPortEvent> {
            yield { _tag: "Observation", delta: { responseStarted: true } };
            yield {
              _tag: "Canonical",
              event: {
                _tag: "TurnStarted",
                providerTurnId,
                attemptNo: 0,
                modelRef: "test-model",
              },
            };
            for (let step = 1; step <= 6; step++) {
              await new Promise((resolve) => setTimeout(resolve, 25));
              clockMs += 25;
              yield { _tag: "ActivityHeartbeat" };
            }
            yield {
              _tag: "Canonical",
              event: { _tag: "TextDelta", text: "after-thinking" },
            };
            yield {
              _tag: "Canonical",
              event: { _tag: "TurnCompleted", finishReason: "Stop" },
            };
          })(),
          (cause) => cause as never,
        ),
    });
    const runtimeLayer = Layer.provide(
      ProviderRuntimeLive({
        systemDefault: {
          connectTimeoutMs: 500,
          firstEventTimeoutMs: 60,
          streamIdleTimeoutMs: 60,
          turnTimeoutMs: 5_000,
          maxAttempts: 1,
          retryBackoffMs: 0,
        },
      }),
      Layer.mergeAll(
        providerLayer,
        store.layer,
        makeBaseInfra(() => clockMs),
      ),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runtime = yield* ProviderRuntime;
        return yield* runtime.runTurn(makeRunInput());
      }).pipe(Effect.provide(runtimeLayer)),
    );

    expect(result.events).toEqual([
      {
        _tag: "TurnStarted",
        providerTurnId,
        attemptNo: 0,
        modelRef: "test-model",
      },
      { _tag: "TextDelta", text: "after-thinking" },
      { _tag: "TurnCompleted", finishReason: "Stop" },
    ]);
    // Heartbeats must not write observation rows before TextDelta arrives.
    const preTextWrites = store.observationCalls.filter((call) => {
      const parsed = JSON.parse(call.prefixJson) as CanonicalProviderEvent[];
      return !parsed.some((event) => event._tag === "TextDelta");
    });
    // Only Observation(responseStarted) and TurnStarted should appear before TextDelta.
    expect(preTextWrites.length).toBeLessThanOrEqual(2);
  });

  it("R2.4c: retains UsageReported telemetry on timeout and cancellation", async () => {
    // Case 1: Timeout after UsageReported
    {
      const clockMs = 0;
      const store = makeInMemoryTurnStore();
      const providerLayer = Layer.succeed(ProviderPort, {
        runTurn: () =>
          Stream.fromAsyncIterable(
            (async function* (): AsyncGenerator<ProviderPortEvent> {
              yield {
                _tag: "Observation",
                delta: { responseStarted: true },
              };
              yield {
                _tag: "Canonical",
                event: {
                  _tag: "UsageReported",
                  inputTokens: 120,
                  outputTokens: 45,
                  reasoningTokens: 15,
                  cacheReadTokens: 30,
                },
              };
              // Leave stream idle until StreamIdleTimeout triggers.
              await new Promise((resolve) => setTimeout(resolve, 500));
            })(),
            (cause) => cause as never,
          ),
      });
      const runtimeLayer = Layer.provide(
        ProviderRuntimeLive({
          systemDefault: {
            connectTimeoutMs: 500,
            firstEventTimeoutMs: 500,
            streamIdleTimeoutMs: 40,
            turnTimeoutMs: 5_000,
            maxAttempts: 1,
            retryBackoffMs: 0,
          },
        }),
        Layer.mergeAll(
          providerLayer,
          store.layer,
          makeBaseInfra(() => clockMs),
        ),
      );

      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const runtime = yield* ProviderRuntime;
          return yield* Effect.flip(runtime.runTurn(makeRunInput()));
        }).pipe(Effect.provide(runtimeLayer)),
      );

      expect(err).toMatchObject({
        _tag: "ProviderExecutionTimeout",
        phase: "StreamIdleTimeout",
      });
      expect(store.attemptSettlements).toHaveLength(1);
      const settledEvents = JSON.parse(
        store.attemptSettlements[0]?.settlement.canonicalEventPrefixJson ??
          "[]",
      ) as CanonicalProviderEvent[];
      expect(settledEvents.some((e) => e._tag === "UsageReported")).toBe(true);
      expect(JSON.parse(store.turnSettlements[0]?.usageJson ?? "{}")).toEqual({
        inputTokens: 120,
        outputTokens: 45,
        reasoningTokens: 15,
        cacheReadTokens: 30,
        cacheWriteTokens: null,
      });
    }

    // Case 2: Cancellation after UsageReported
    {
      const clockMs = 0;
      const store = makeInMemoryTurnStore();
      const abortController = new AbortController();
      const providerLayer = Layer.succeed(ProviderPort, {
        runTurn: () =>
          Stream.fromAsyncIterable(
            (async function* (): AsyncGenerator<ProviderPortEvent> {
              yield {
                _tag: "Observation",
                delta: { responseStarted: true },
              };
              yield {
                _tag: "Canonical",
                event: {
                  _tag: "UsageReported",
                  inputTokens: 200,
                  outputTokens: 80,
                  reasoningTokens: 10,
                },
              };
              setTimeout(() => abortController.abort(), 20);
              await new Promise((resolve) => setTimeout(resolve, 500));
            })(),
            (cause) => cause as never,
          ),
      });
      const runtimeLayer = Layer.provide(
        ProviderRuntimeLive({
          systemDefault: {
            connectTimeoutMs: 5_000,
            firstEventTimeoutMs: 5_000,
            streamIdleTimeoutMs: 5_000,
            turnTimeoutMs: 5_000,
            maxAttempts: 1,
            retryBackoffMs: 0,
          },
        }),
        Layer.mergeAll(
          providerLayer,
          store.layer,
          makeBaseInfra(() => clockMs),
        ),
      );

      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const runtime = yield* ProviderRuntime;
          return yield* runtime.runTurn(makeRunInput(abortController.signal));
        }).pipe(Effect.provide(runtimeLayer)),
      );

      expect(exit._tag).toBe("Failure");
      expect(store.attemptSettlements).toHaveLength(1);
      expect(store.attemptSettlements[0]?.settlement.outcome).toBe("Cancelled");
      const cancelledEvents = JSON.parse(
        store.attemptSettlements[0]?.settlement.canonicalEventPrefixJson ??
          "[]",
      ) as CanonicalProviderEvent[];
      expect(cancelledEvents.some((e) => e._tag === "UsageReported")).toBe(
        true,
      );
      expect(JSON.parse(store.turnSettlements[0]?.usageJson ?? "{}")).toEqual({
        inputTokens: 200,
        outputTokens: 80,
        reasoningTokens: 10,
        cacheReadTokens: null,
        cacheWriteTokens: null,
      });
    }
  });
});

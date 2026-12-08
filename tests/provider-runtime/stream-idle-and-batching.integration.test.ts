import { rmSync } from "node:fs";
import { Effect, Layer, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { providerAnthropicAdapter } from "../../adapters/provider-anthropic/src/index.js";
import { providerGeminiAdapter } from "../../adapters/provider-gemini/src/index.js";
import {
  OpenAIResponsesProviderLive,
  providerOpenaiResponsesAdapter,
} from "../../adapters/provider-openai-responses/src/index.js";
import {
  type CanonicalProviderEvent,
  computeRetryBackoffMs,
  type ProviderExecutionTimeout,
  type ProviderFailure,
  ProviderPort,
  type ProviderPortEvent,
  type ProviderRuntimeExecutionPolicy,
  ProviderTurnStore,
  parseRetryAfterHeaderMs,
  SecretStorePort,
} from "../../packages/ports/src/index.js";
import { ProviderRuntimeLive } from "../../packages/provider-runtime/src/index.js";
import {
  initialize,
  makeHarness,
  readAttempt,
  runtimeEffect,
  SEMANTIC_TEST_POLICY,
} from "./support.js";

describe("S-03 & f40d4889 #2: stream idle timeout, delta batching, and Retry-After", () => {
  it("keeps streamIdleTimeoutMs as a true idle timeout rather than a total stream cap", async () => {
    const policy: ProviderRuntimeExecutionPolicy = {
      ...SEMANTIC_TEST_POLICY,
      connectTimeoutMs: 2_000,
      firstEventTimeoutMs: 2_000,
      streamIdleTimeoutMs: 80,
      turnTimeoutMs: 5_000,
      maxAttempts: 1,
      retryBackoffMs: 0,
    };
    const sdk = {
      externalEffectPossible: false,
      streamResponse: async function* () {
        yield { type: "response_started" as const };
        for (let i = 0; i < 6; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          yield { type: "text" as const, text: `chunk-${i} ` };
        }
        yield { type: "completed" as const, finishReason: "stop" as const };
      },
    };
    const harness = makeHarness(sdk, policy);
    try {
      await initialize(harness);
      const result = await harness.run(runtimeEffect(undefined, policy));
      const text = result.events
        .filter(
          (e): e is Extract<CanonicalProviderEvent, { _tag: "TextDelta" }> =>
            e._tag === "TextDelta",
        )
        .map((e) => e.text)
        .join("");
      expect(text).toBe("chunk-0 chunk-1 chunk-2 chunk-3 chunk-4 chunk-5 ");
      expect(
        result.events.some(
          (e) => e._tag === "TurnCompleted" && e.finishReason === "Stop",
        ),
      ).toBe(true);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  it("still triggers StreamIdleTimeout when the stream goes silent past streamIdleTimeoutMs", async () => {
    const policy: ProviderRuntimeExecutionPolicy = {
      ...SEMANTIC_TEST_POLICY,
      connectTimeoutMs: 2_000,
      firstEventTimeoutMs: 2_000,
      streamIdleTimeoutMs: 60,
      turnTimeoutMs: 5_000,
      maxAttempts: 1,
      retryBackoffMs: 0,
    };
    const sdk = {
      externalEffectPossible: false,
      streamResponse: async function* () {
        yield { type: "response_started" as const };
        yield { type: "text" as const, text: "first" };
        await new Promise((resolve) => setTimeout(resolve, 250));
        yield { type: "completed" as const, finishReason: "stop" as const };
      },
    };
    const harness = makeHarness(sdk, policy);
    try {
      await initialize(harness);
      const err = (await harness.run(
        Effect.flip(runtimeEffect(undefined, policy)) as never,
      )) as ProviderExecutionTimeout;
      expect(err).toMatchObject({
        _tag: "ProviderExecutionTimeout",
        phase: "StreamIdleTimeout",
      });
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  it("batches rapid TextDelta SQLite writes while preserving exact final event history", async () => {
    const policy: ProviderRuntimeExecutionPolicy = {
      ...SEMANTIC_TEST_POLICY,
      maxAttempts: 1,
      retryBackoffMs: 0,
    };
    const deltaCount = 60;
    const sdk = {
      externalEffectPossible: false,
      streamResponse: async function* () {
        yield { type: "response_started" as const };
        for (let i = 0; i < deltaCount; i += 1) {
          yield { type: "text" as const, text: `t${i}` };
        }
        yield { type: "completed" as const, finishReason: "stop" as const };
      },
    };
    let observationWrites = 0;
    const harness = makeHarness(sdk, policy);
    const countingLayer = Layer.effect(
      ProviderTurnStore,
      Effect.gen(function* () {
        const inner = yield* ProviderTurnStore;
        return {
          ...inner,
          updateAttemptObservation: (
            ...args: Parameters<typeof inner.updateAttemptObservation>
          ) => {
            observationWrites += 1;
            return inner.updateAttemptObservation(...args);
          },
        };
      }),
    );
    try {
      await initialize(harness);
      const baseWithCountingStore = Layer.mergeAll(
        Layer.provideMerge(countingLayer, harness.app),
        OpenAIResponsesProviderLive(sdk),
        Layer.succeed(SecretStorePort, {
          resolve: () => Effect.die("unused"),
        }),
      );
      const runtimeLayer = Layer.provideMerge(
        ProviderRuntimeLive(),
        baseWithCountingStore,
      );
      const result = (await Effect.runPromise(
        Effect.provide(runtimeEffect(undefined, policy), runtimeLayer) as never,
      )) as { readonly events: ReadonlyArray<CanonicalProviderEvent> };
      const deltas = result.events.filter((e) => e._tag === "TextDelta");
      expect(deltas).toHaveLength(deltaCount);
      // Without batching, 60 deltas would cause >60 DB observation writes.
      expect(observationWrites).toBeGreaterThan(0);
      expect(observationWrites).toBeLessThan(15);
      const attempt = readAttempt(harness.databaseFile, 0);
      const persistedEvents = JSON.parse(
        attempt?.canonical_event_prefix_json ?? "[]",
      ) as ReadonlyArray<CanonicalProviderEvent>;
      expect(
        persistedEvents.filter((e) => e._tag === "TextDelta"),
      ).toHaveLength(deltaCount);
    } finally {
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  it("parses Retry-After seconds and HTTP-date headers and computes bounded backoff", () => {
    const now = Date.parse("2026-12-02T05:00:00Z");
    expect(parseRetryAfterHeaderMs("5", now)).toBe(5_000);
    expect(parseRetryAfterHeaderMs("0", now)).toBe(0);
    expect(parseRetryAfterHeaderMs("99999", now)).toBe(60_000);
    expect(parseRetryAfterHeaderMs("Wed, 02 Dec 2026 05:00:12 GMT", now)).toBe(
      12_000,
    );
    expect(parseRetryAfterHeaderMs("invalid-date", now)).toBeUndefined();
    expect(parseRetryAfterHeaderMs(null, now)).toBeUndefined();

    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 0, undefined, {
        jitterRatio: 0,
      }),
    ).toBe(100);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 2, undefined, {
        jitterRatio: 0,
      }),
    ).toBe(400);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 0, 2_500, {
        jitterRatio: 0,
      }),
    ).toBe(2_500);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 1_000 }, 2, 500, {
        jitterRatio: 0,
      }),
    ).toBe(4_000);

    // Bounded default additive jitter in [base, base + Math.trunc(base * 0.25)].
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 1_000 }, 2, 500, {
        random: () => 0,
      }),
    ).toBe(4_000);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 1_000 }, 2, 500, {
        random: () => 0.5,
      }),
    ).toBe(4_500);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 1_000 }, 2, 500, {
        random: () => 1,
      }),
    ).toBe(5_000);
    const jittered = computeRetryBackoffMs({ retryBackoffMs: 1_000 }, 2, 500);
    expect(jittered).toBeGreaterThanOrEqual(4_000);
    expect(jittered).toBeLessThanOrEqual(4_000 + Math.trunc(4_000 * 0.25));
  });

  it("extracts Retry-After header on 429 and 503 across all 3 native adapters", async () => {
    const cases = [
      {
        name: "provider-openai-responses",
        adapter: providerOpenaiResponsesAdapter,
        endpoint: "https://api.openai.com/v1",
      },
      {
        name: "provider-anthropic",
        adapter: providerAnthropicAdapter,
        endpoint: "https://api.anthropic.com",
      },
      {
        name: "provider-gemini",
        adapter: providerGeminiAdapter,
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
      },
    ] as const;

    for (const c of cases) {
      for (const status of [429, 503] as const) {
        const layer = c.adapter.layerFor({
          endpoint: c.endpoint,
          wireModelName: "test-model",
          transportOverride: {
            allowUnauthenticated: true,
            fetch: async () =>
              new Response(JSON.stringify({ error: { message: "busy" } }), {
                status,
                headers: { "retry-after": "3" },
              }),
          },
        });
        const failure = await Effect.runPromise(
          Effect.gen(function* () {
            const port = yield* ProviderPort;
            return yield* Effect.flip(
              Stream.runCollect(
                port.runTurn({
                  request: {
                    requestVersion: 2,
                    operationKind: "Inference",
                    modelRef: "test-model",
                    instructions: [],
                    inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
                    toolDefinitions: [],
                    outputContractRef: "oc-v1",
                    budget: { maxOutputTokens: 128 },
                    cacheHints: [],
                  },
                  context: {
                    providerTurnId: "ptn_retry_after" as never,
                    attemptNo: 0,
                    cancellationSignal: new AbortController().signal,
                    turnDeadlineAt: new Date(Date.now() + 10_000).toISOString(),
                  },
                }) as Stream.Stream<ProviderPortEvent, ProviderFailure>,
              ),
            );
          }).pipe(Effect.provide(layer)) as Effect.Effect<
            ProviderFailure,
            unknown
          >,
        );
        expect(failure.retryAfterMs, `${c.name} HTTP ${status}`).toBe(3_000);
        expect(failure.kind, `${c.name} HTTP ${status}`).toBe(
          status === 429 ? "RateLimited" : "ProviderUnavailable",
        );
      }
    }
  });
});

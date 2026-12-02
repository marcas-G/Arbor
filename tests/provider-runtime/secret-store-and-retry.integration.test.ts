import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import {
  ClockLive,
  IdGeneratorLive,
  layer,
  ProviderTurnStoreLive,
  RuntimeClockLive,
  runMigrations,
  TransactionPortLive,
  V16_MIGRATIONS,
} from "../../adapters/persistence-sqlite/src/index.js";
import { providerAnthropicAdapter } from "../../adapters/provider-anthropic/src/index.js";
import { providerGeminiAdapter } from "../../adapters/provider-gemini/src/index.js";
import { providerOpenaiAdapter } from "../../adapters/provider-openai/src/index.js";
import { providerOpenaiResponsesAdapter } from "../../adapters/provider-openai-responses/src/index.js";
import { ContextEpochNumber, parse } from "../../packages/domain/src/index.js";
import {
  type ProviderFailure,
  type ProviderPort,
  ProviderRuntime,
  type ProviderRuntimeExecutionPolicy,
  SecretStorePort,
  secretRef,
} from "../../packages/ports/src/index.js";
import { ProviderRuntimeLive } from "../../packages/provider-runtime/src/index.js";
import { decideProviderRetry } from "../../packages/provider-runtime/src/policy.js";
import { FixedSecretStoreLive } from "../../packages/testkit/src/index.js";
import {
  executionId,
  manifestJsonFor,
  providerTurnId,
  readAttempt,
  readTurn,
  request,
  SEMANTIC_TEST_POLICY,
  seed,
  sessionId,
} from "./support.js";

const runWithLayers = async <A, E>(
  providerLayer: unknown,
  secretStoreLayer: unknown,
  policy: ProviderRuntimeExecutionPolicy,
  effect: Effect.Effect<A, E, ProviderRuntime>,
) => {
  const root = mkdtempSync(join(tmpdir(), "arbor-provider-retry-"));
  const databaseFile = join(root, "arbor.sqlite");
  const base = layer({ filename: databaseFile });
  const infra = Layer.mergeAll(
    base,
    ClockLive,
    RuntimeClockLive,
    IdGeneratorLive,
  );
  const tx = Layer.provide(TransactionPortLive, infra);
  const store = Layer.provide(ProviderTurnStoreLive, infra);
  const typedProviderLayer =
    providerLayer as unknown as Layer.Layer<ProviderPort>;
  const typedSecretLayer =
    secretStoreLayer as unknown as Layer.Layer<SecretStorePort>;
  const runtime = Layer.provide(
    ProviderRuntimeLive({ systemDefault: policy }),
    Layer.mergeAll(typedProviderLayer, store, tx, typedSecretLayer, infra),
  );
  const fullLayer = Layer.mergeAll(
    infra,
    tx,
    store,
    typedProviderLayer,
    typedSecretLayer,
    runtime,
  );
  try {
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* runMigrations(V16_MIGRATIONS);
          yield* seed;
        }),
        fullLayer,
      ) as Effect.Effect<void, unknown, never>,
    );
    const value = await Effect.runPromise(
      Effect.provide(effect, fullLayer) as Effect.Effect<A, E, never>,
    );
    return {
      value,
      attempt0: readAttempt(databaseFile, 0),
      attempt1: readAttempt(databaseFile, 1),
      turn: readTurn(databaseFile),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe("BE-P0-08 & BE-P0-10: pre-response 429/5xx retry and SecretStoreError recovery", () => {
  it("classifies remote pre-response HTTP 429, 5xx, and TransportFailed as SafeReplay while keeping post-response StreamInterrupted unsafe", () => {
    const remotePreResponse = {
      responseStarted: false,
      canonicalEventEmitted: false,
      consumerVisibleOutput: false,
      toolCallProposed: false,
      continuationAvailable: false,
      externalEffectPossible: true,
    } as const;

    for (const kind of [
      "RateLimited",
      "ProviderUnavailable",
      "TransportFailed",
    ] as const) {
      expect(
        decideProviderRetry({
          cause: { _tag: "ProviderFailure", kind },
          observation: remotePreResponse,
          attemptNo: 0,
          maxAttempts: 3,
          cancelled: false,
          deadlineExpired: false,
        }),
      ).toMatchObject({
        safety: "SafeReplay",
        decision: "Retry",
        strategy: "Replay",
      });
    }

    expect(
      decideProviderRetry({
        cause: { _tag: "ProviderFailure", kind: "StreamInterrupted" },
        observation: { ...remotePreResponse, responseStarted: true },
        attemptNo: 0,
        maxAttempts: 3,
        cancelled: false,
        deadlineExpired: false,
      }),
    ).toMatchObject({
      safety: "UnsafeReplay",
      decision: "Stop",
      strategy: null,
    });
  });

  it("retries remote HTTP 429 across all 4 native adapters without emitting response_started", async () => {
    const cases = [
      {
        name: "provider-openai",
        adapter: providerOpenaiAdapter,
        endpoint: "https://api.openai.com/v1",
        okBody:
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      },
      {
        name: "provider-openai-responses",
        adapter: providerOpenaiResponsesAdapter,
        endpoint: "https://api.openai.com/v1",
        okBody:
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
      },
      {
        name: "provider-anthropic",
        adapter: providerAnthropicAdapter,
        endpoint: "https://api.anthropic.com",
        okBody:
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      },
      {
        name: "provider-gemini",
        adapter: providerGeminiAdapter,
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        okBody:
          'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
      },
    ] as const;

    const policy: ProviderRuntimeExecutionPolicy = {
      ...SEMANTIC_TEST_POLICY,
      maxAttempts: 3,
      retryBackoffMs: 1,
    };

    for (const c of cases) {
      let calls = 0;
      const customFetch = async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(
            JSON.stringify({ error: { code: "rate_limit_exceeded" } }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(c.okBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const providerLayer = c.adapter.layerFor({
        endpoint: c.endpoint,
        wireModelName: "test-model",
        transportOverride: { fetch: customFetch, allowUnauthenticated: true },
      });

      const { value, attempt0 } = await runWithLayers(
        providerLayer,
        FixedSecretStoreLive("test-key"),
        policy,
        Effect.gen(function* () {
          const rt = yield* ProviderRuntime;
          return yield* rt.runTurn({
            providerTurnId,
            executionId,
            sessionId,
            contextEpoch: parse(ContextEpochNumber)(0),
            modelRef: request.modelRef,
            outputContractRef: request.outputContractRef,
            manifestJson: manifestJsonFor(providerTurnId),
            request,
            executionPolicyOverrides: policy,
          });
        }),
      );

      expect(calls, c.name).toBe(2);
      expect(value.attemptNo, c.name).toBe(1);
      expect(attempt0, c.name).toMatchObject({
        outcome: "RetryableFailure",
        retry_safety: "SafeReplay",
        retry_decision: "Retry",
      });
      expect(
        JSON.parse(attempt0?.observation_json ?? "{}"),
        c.name,
      ).toMatchObject({ responseStarted: false });
    }
  });

  it("catches SecretStoreError, settles the persisted ProviderTurn, and fails with typed ProviderFailure", async () => {
    const missingSecretLayer = Layer.succeed(SecretStorePort, {
      resolve: (ref) =>
        Effect.fail({ _tag: "SecretNotFound" as const, secretRef: ref }),
    });
    const providerLayer = providerOpenaiAdapter.layerFor({
      endpoint: "https://api.openai.com/v1",
      wireModelName: "gpt-4o",
      transportOverride: {
        fetch: async () => {
          throw new Error("should not be called when secret fails");
        },
      },
    });

    const { value: failure, turn } = await runWithLayers(
      providerLayer,
      missingSecretLayer,
      SEMANTIC_TEST_POLICY,
      Effect.flip(
        Effect.gen(function* () {
          const rt = yield* ProviderRuntime;
          return yield* rt.runTurn({
            providerTurnId,
            executionId,
            sessionId,
            contextEpoch: parse(ContextEpochNumber)(0),
            modelRef: request.modelRef,
            outputContractRef: request.outputContractRef,
            manifestJson: manifestJsonFor(providerTurnId),
            request,
            secretRef: secretRef("MISSING_PROVIDER_KEY"),
          });
        }),
      ),
    );

    expect(failure as ProviderFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "AuthenticationFailed",
      safeDiagnostic: "secret-store-SecretNotFound",
    });
    expect(JSON.stringify(failure)).not.toContain("MISSING_PROVIDER_KEY");
    expect(turn?.finish_reason).toBe("Failed");
  });
});

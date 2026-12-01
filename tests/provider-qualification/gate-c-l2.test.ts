import { Effect, Exit, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  ClockLive,
  IdGeneratorLive,
  P16_MIGRATIONS,
  ProviderTurnStoreLive,
  RuntimeClockLive,
  runMigrations,
  layer as sqliteLayer,
  TransactionPortLive,
} from "../../adapters/persistence-sqlite/src/index.js";
import { providerFakeAdapter } from "../../adapters/provider-fake/src/index.js";
import { decodeTurn } from "../../packages/model-context/dist/index.js";
import type {
  CanonicalProviderEvent,
  PortableModelRequestV2,
  ReasoningAttachment,
} from "../../packages/ports/dist/index.js";
import {
  ProviderRuntime,
  reasoningAttachmentAdmissible,
} from "../../packages/ports/dist/index.js";
import { ProviderRuntimeLive } from "../../packages/provider-runtime/dist/index.js";
import { FixedSecretStoreLive } from "../../packages/testkit/src/index.js";
import {
  hangingAbortFetch,
  L2_FINGERPRINT,
  L2_SEED_IDS,
  L2_TURN_1_ID,
  L2_TURN_2_ID,
  NATIVE_L2_SPECS,
  runL2Turn,
  seedL2ForeignKeys,
  sseResponse,
  toolCallOf,
} from "./l2-runtime-helpers.js";

/**
 * Gate C — L2 qualification layer (controlled transport + real
 * ProviderRuntime + SQLite persistence + decodeTurn round-trip).
 */

const makeFakeApp = (
  events: ReadonlyArray<CanonicalProviderEvent>,
  runtimeConfig: Parameters<typeof ProviderRuntimeLive>[0] = {},
) => {
  const base = sqliteLayer({ filename: ":memory:" });
  const infra = Layer.mergeAll(
    base,
    ClockLive,
    RuntimeClockLive,
    IdGeneratorLive,
  );
  const providerLayer = providerFakeAdapter.layerFor({
    transportOverride: { events },
  });
  return Layer.mergeAll(
    infra,
    Layer.provide(
      ProviderRuntimeLive(runtimeConfig),
      Layer.mergeAll(
        providerLayer,
        Layer.provide(ProviderTurnStoreLive, infra),
        Layer.provide(TransactionPortLive, infra),
        FixedSecretStoreLive(),
        infra,
      ),
    ),
    Layer.provide(ProviderTurnStoreLive, infra),
  );
};

const runFakeTurn = (app: ReturnType<typeof makeFakeApp>) =>
  Effect.gen(function* () {
    yield* runMigrations(P16_MIGRATIONS);
    yield* seedL2ForeignKeys;
    const runtime = yield* ProviderRuntime;
    const run = yield* runtime.runTurn({
      providerTurnId: L2_TURN_1_ID,
      executionId: L2_SEED_IDS.executionId as never,
      sessionId: L2_SEED_IDS.sessionId as never,
      contextEpoch: 0 as never,
      modelRef: "model-fake",
      outputContractRef: "completion-claim-v1",
      manifestJson: JSON.stringify({
        providerTurnId: L2_TURN_1_ID,
        executionId: L2_SEED_IDS.executionId,
        sessionId: L2_SEED_IDS.sessionId,
        contextEpoch: 0,
        modelRef: "model-fake",
        outputContractRef: "completion-claim-v1",
        compiledRequestHash: "p16-l2",
      }),
      request: {
        modelRef: "model-fake",
        instructions: [],
        messages: [{ role: "user", text: "q" }],
        toolDefinitions: [],
        outputContractRef: "completion-claim-v1",
        budget: { maxOutputTokens: 64 },
        cacheHints: [],
      },
    });
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ usage_json: string | null }>(
      "SELECT usage_json FROM provider_turns WHERE settled_at IS NOT NULL",
    );
    return {
      events: run.events.length,
      usage: rows[0]?.usage_json ?? null,
    };
  }).pipe((program) =>
    Effect.runPromise(Effect.provide(program as never, app as never) as never),
  );

describe("Gate C L2 — usage aggregation end-to-end", () => {
  it("settleTurn persists the five-field canonical usage with null semantics", {
    timeout: 20_000,
  }, async () => {
    const app = makeFakeApp([
      {
        _tag: "TurnStarted",
        providerTurnId: L2_TURN_1_ID,
        attemptNo: 0,
        modelRef: "model-fake",
      },
      { _tag: "TextDelta", text: "answer" },
      {
        _tag: "UsageReported",
        inputTokens: 21,
        outputTokens: 9,
        reasoningTokens: 4,
      },
      { _tag: "TurnCompleted", finishReason: "Stop" },
    ]);
    const result = (await runFakeTurn(app)) as {
      events: number;
      usage: string | null;
    };
    expect(result.events).toBeGreaterThan(0);
    expect(JSON.parse(result.usage ?? "{}")).toEqual({
      inputTokens: 21,
      outputTokens: 9,
      reasoningTokens: 4,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    });
  });

  it("INV-C1-2: cache emission under reportsCacheTokens=false fails the attempt closed", {
    timeout: 20_000,
  }, async () => {
    const app = makeFakeApp(
      [
        {
          _tag: "TurnStarted",
          providerTurnId: L2_TURN_1_ID,
          attemptNo: 0,
          modelRef: "model-fake",
        },
        { _tag: "TextDelta", text: "answer" },
        {
          _tag: "UsageReported",
          inputTokens: 21,
          outputTokens: 9,
          cacheReadTokens: 5,
        },
        { _tag: "TurnCompleted", finishReason: "Stop" },
      ],
      { adapterUsageConstraints: { reportsCacheTokens: false } },
    );
    const outcome = await runFakeTurn(app).then(
      (v) => v,
      (e) => e,
    );
    expect(
      JSON.stringify(outcome).includes("usage-cache-capability-violation"),
    ).toBe(true);
  });
});

describe.each(NATIVE_L2_SPECS)(
  "Gate C L2 runtime + SQLite — $adapterId",
  (spec) => {
    const turn1Request: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: spec.wireModelName,
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: "inspect a.ts" }],
      toolDefinitions: [
        {
          name: "read",
          description: "Read a file",
          schemaJson:
            '{"type":"object","properties":{"path":{"type":"string"}}}',
        },
      ],
      outputContractRef: "completion-claim-v1",
      budget: { maxOutputTokens: 2048 },
      cacheHints: [],
    };

    it("persists provider_turns/provider_attempts, canonical usage, and decodeTurn -> ReasoningAttachment round-trip", {
      timeout: 20_000,
    }, async () => {
      const turn1Outcome = await runL2Turn({
        adapter: spec.adapter,
        binding: {
          endpoint: spec.endpoint,
          wireModelName: spec.wireModelName,
          reasoning: spec.reasoning,
          transportOverride: {
            allowUnauthenticated: true,
            fetch: async () => sseResponse(spec.turn1Sse),
          },
        },
        request: turn1Request,
        providerTurnId: L2_TURN_1_ID,
      });

      expect(Exit.isSuccess(turn1Outcome.exit)).toBe(true);
      if (!Exit.isSuccess(turn1Outcome.exit)) return;
      expect(turn1Outcome.turns).toHaveLength(1);
      expect(turn1Outcome.turns[0]?.settled_at).not.toBeNull();
      expect(JSON.parse(turn1Outcome.turns[0]?.usage_json ?? "{}")).toEqual(
        spec.expectedUsage,
      );
      expect(turn1Outcome.attempts).toEqual([
        {
          attempt_no: 0,
          outcome: "Success",
          provider_error_kind: null,
          retry_decision: null,
        },
      ]);

      const decoded = decodeTurn(turn1Outcome.exit.value.events);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      expect(decoded.output.reasoningOpaquePayload?.length).toBeGreaterThan(0);

      const attachment: ReasoningAttachment = {
        attachmentType: "provider-reasoning-v1",
        modelRef: spec.wireModelName,
        protocolFamily: spec.adapter.profile.protocolFamily,
        bindingFingerprint: L2_FINGERPRINT,
        opaquePayload: decoded.output.reasoningOpaquePayload ?? "",
        receivedAt: "2026-11-29T00:00:00.000Z",
      };
      expect(
        reasoningAttachmentAdmissible(attachment, {
          modelRef: spec.wireModelName,
          protocolFamily: spec.adapter.profile.protocolFamily,
          bindingFingerprint: L2_FINGERPRINT,
        }),
      ).toBe(true);
      expect(
        reasoningAttachmentAdmissible(attachment, {
          modelRef: spec.wireModelName,
          protocolFamily: "in-process-deterministic",
          bindingFingerprint: L2_FINGERPRINT,
        }),
      ).toBe(false);

      const call = toolCallOf(turn1Outcome.exit.value.events);
      const turn2Request: PortableModelRequestV2 = {
        ...turn1Request,
        inputItems: [
          { _tag: "Message", role: "user", text: "inspect a.ts" },
          { _tag: "Message", role: "assistant", text: decoded.output.text },
          {
            _tag: "ReasoningAttachment",
            providerTurnId: L2_TURN_1_ID,
            modelRef: spec.wireModelName,
            protocolFamily: spec.adapter.profile.protocolFamily,
            bindingFingerprint: L2_FINGERPRINT,
            opaquePayload: attachment.opaquePayload,
          },
          {
            _tag: "ToolCall",
            callRef: call.callRef,
            toolName: call.toolName,
            argumentsJson: call.argumentsJson,
          },
          {
            _tag: "ToolResult",
            callRef: call.callRef,
            toolName: call.toolName,
            status: "Succeeded",
            outputText: "export const a = 1;",
            observationRef: "obs-l2",
            artifactRefs: [],
            truncated: false,
          },
        ],
      };

      let replayBody: Record<string, unknown> = {};
      const turn2Outcome = await runL2Turn({
        adapter: spec.adapter,
        binding: {
          endpoint: spec.endpoint,
          wireModelName: spec.wireModelName,
          reasoning: spec.reasoning,
          transportOverride: {
            allowUnauthenticated: true,
            fetch: async (_url: unknown, init: { readonly body: string }) => {
              replayBody = JSON.parse(init.body) as Record<string, unknown>;
              return sseResponse(spec.turn2Sse);
            },
          },
        },
        request: turn2Request,
        providerTurnId: L2_TURN_2_ID,
      });

      expect(Exit.isSuccess(turn2Outcome.exit)).toBe(true);
      expect(turn2Outcome.turns[0]?.settled_at).not.toBeNull();
      expect(spec.verifyReplayBody(replayBody)).toBe(true);
    });

    it("enforces retry on pre-response TransportFailed and stops without retry on ProtocolViolation", {
      timeout: 20_000,
    }, async () => {
      let attempts = 0;
      const retryOutcome = await runL2Turn({
        adapter: spec.adapter,
        binding: {
          endpoint: spec.endpoint,
          wireModelName: spec.wireModelName,
          transportOverride: {
            allowUnauthenticated: true,
            fetch: async () => {
              attempts += 1;
              if (attempts === 1) throw new TypeError("transient socket reset");
              return sseResponse(spec.turn2Sse);
            },
          },
        },
        request: turn1Request,
        executionPolicyOverrides: { maxAttempts: 2, retryBackoffMs: 0 },
      });
      expect(Exit.isSuccess(retryOutcome.exit)).toBe(true);
      expect(attempts).toBe(2);
      expect(retryOutcome.attempts).toEqual([
        {
          attempt_no: 0,
          outcome: "RetryableFailure",
          provider_error_kind: "TransportFailed",
          retry_decision: "Retry",
        },
        {
          attempt_no: 1,
          outcome: "Success",
          provider_error_kind: null,
          retry_decision: null,
        },
      ]);

      const terminalOutcome = await runL2Turn({
        adapter: spec.adapter,
        binding: {
          endpoint: spec.endpoint,
          wireModelName: spec.wireModelName,
          transportOverride: {
            allowUnauthenticated: true,
            fetch: async () => sseResponse(spec.malformedSse),
          },
        },
        request: turn1Request,
        executionPolicyOverrides: { maxAttempts: 3, retryBackoffMs: 0 },
      });
      expect(Exit.isFailure(terminalOutcome.exit)).toBe(true);
      expect(terminalOutcome.attempts).toEqual([
        {
          attempt_no: 0,
          outcome: "TerminalFailure",
          provider_error_kind: "ProtocolViolation",
          retry_decision: "Stop",
        },
      ]);
    });

    it("persists Cancelled on provider_attempts and provider_turns when cancellationSignal aborts", {
      timeout: 20_000,
    }, async () => {
      const controller = new AbortController();
      const cancelOutcome = await runL2Turn({
        adapter: spec.adapter,
        binding: {
          endpoint: spec.endpoint,
          wireModelName: spec.wireModelName,
          transportOverride: {
            allowUnauthenticated: true,
            fetch: hangingAbortFetch(() => {
              setTimeout(() => controller.abort(), 15);
            }),
          },
        },
        request: turn1Request,
        cancellationSignal: controller.signal,
      });
      expect(Exit.isFailure(cancelOutcome.exit)).toBe(true);
      expect(cancelOutcome.turns[0]?.finish_reason).toBe("Cancelled");
      expect(cancelOutcome.attempts[0]?.outcome).toBe("Cancelled");
    });
  },
);

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { providerAnthropicAdapter } from "../../adapters/provider-anthropic/src/index.js";
import { providerFakeAdapter } from "../../adapters/provider-fake/src/index.js";
import { providerGeminiAdapter } from "../../adapters/provider-gemini/src/index.js";
import { providerOpenaiAdapter } from "../../adapters/provider-openai/src/index.js";
import { providerOpenaiResponsesAdapter } from "../../adapters/provider-openai-responses/src/index.js";
import { providerTestechoAdapter } from "../../adapters/provider-testecho/src/index.js";
import { ProviderTurnId, parse } from "../../packages/domain/dist/index.js";
import type {
  CanonicalProviderEvent,
  ModelDeployment,
  ProtocolAdapter,
} from "../../packages/ports/dist/index.js";
import {
  makeProviderRegistry,
  resolvedModelBindingCanonicalJson,
  resolvedModelBindingFingerprint,
  resolveModelBinding,
  SecretMaterial,
} from "../../packages/ports/dist/index.js";
import {
  ANTHROPIC_THINKING_CACHE_SSE,
  canonicalOf,
  collect,
  collectFailure,
  collectWith,
  fakeBinding,
  fetchOf,
  GEMINI_THINKING_MAX_TOKENS_SSE,
  makeConformanceContext,
  makeResponsesReplayRequest,
  OPENAI_REASONING_SSE,
  RESPONSES_INCOMPLETE_SSE,
  RESPONSES_REASONING_TOOL_SSE,
  runA9PersistenceTurn,
  textOf,
} from "./protocol-conformance-fixtures.js";
import {
  type FetchRequestCapture,
  harnessFor,
} from "./protocol-wire-harnesses.js";

interface ConformanceTarget {
  readonly name: string;
  readonly adapter: ProtocolAdapter;
}

const TARGETS: ReadonlyArray<ConformanceTarget> = [
  { name: "provider-openai", adapter: providerOpenaiAdapter },
  {
    name: "provider-openai-responses",
    adapter: providerOpenaiResponsesAdapter,
  },
  { name: "provider-anthropic", adapter: providerAnthropicAdapter },
  { name: "provider-gemini", adapter: providerGeminiAdapter },
  { name: "provider-fake", adapter: providerFakeAdapter },
  { name: "provider-testecho", adapter: providerTestechoAdapter },
];

const COMPAT_ECHO_TARGET: ConformanceTarget = {
  name: "provider-openai@dep-openai-compat-echo",
  adapter: providerOpenaiAdapter,
};

describe.each([...TARGETS, COMPAT_ECHO_TARGET])(
  "E3 conformance — $name",
  ({ adapter }) => {
    const harness = harnessFor(adapter);

    it("A1 text-delta-order: deltas arrive in order and aggregate exactly", async () => {
      const expected = "Arbor conformance delta stream.";
      const events =
        harness !== undefined
          ? canonicalOf(
              await collect(
                adapter,
                harness.makeBinding(fetchOf(harness.textStreamBody(expected))),
              ),
            )
          : canonicalOf(
              await collect(
                adapter,
                fakeBinding([
                  ...expected.split("").map<CanonicalProviderEvent>((char) => ({
                    _tag: "TextDelta",
                    text: char,
                  })),
                  { _tag: "TurnCompleted", finishReason: "Stop" },
                ]),
              ),
            );
      expect(textOf(events)).toBe(expected);
    });

    it("A2 tool-call-reassembly: sharded/parallel tool calls reassemble with isolated argument streams", async () => {
      const events =
        harness !== undefined
          ? canonicalOf(
              await collect(
                adapter,
                harness.makeBinding(fetchOf(harness.parallelToolCallsBody())),
              ),
            )
          : canonicalOf(
              await collect(
                adapter,
                fakeBinding([
                  {
                    _tag: "ToolCallProposed",
                    callRef: "call-a",
                    toolName: "read",
                    argumentsJson: '{"path":"x"}',
                  },
                  {
                    _tag: "ToolCallProposed",
                    callRef: "call-b",
                    toolName: "list",
                    argumentsJson: '{"q":"z"}',
                  },
                  { _tag: "TurnCompleted", finishReason: "ToolCall" },
                ]),
              ),
            );
      const calls = events.filter(
        (
          event,
        ): event is Extract<
          CanonicalProviderEvent,
          { _tag: "ToolCallProposed" }
        > => event._tag === "ToolCallProposed",
      );
      expect(calls).toHaveLength(2);
      expect(calls[0]?.callRef).toBe("call-a");
      expect(calls[0]?.argumentsJson).toBe('{"path":"x"}');
      expect(calls[1]?.callRef).toBe("call-b");
      expect(calls[1]?.argumentsJson).toBe('{"q":"z"}');
    });

    it("A3 sse-arbitrary-chunking: byte-level chunking is lossless", async () => {
      if (harness === undefined) return;
      const body = harness.textStreamBody(
        "chunked stream must survive arbitrary splits",
      );
      const whole = textOf(
        canonicalOf(await collect(adapter, harness.makeBinding(fetchOf(body)))),
      );
      const split = textOf(
        canonicalOf(
          await collect(
            adapter,
            harness.makeBinding(fetchOf(body, { chunkSize: 7 })),
          ),
        ),
      );
      expect(split).toBe(whole);
      expect(whole).toContain("arbitrary splits");
    });

    it("A4 usage-extraction: prompt/completion tokens surface as UsageReported", async () => {
      const events =
        harness !== undefined
          ? canonicalOf(
              await collect(
                adapter,
                harness.makeBinding(fetchOf(harness.usageStreamBody(11, 13))),
              ),
            )
          : canonicalOf(
              await collect(
                adapter,
                fakeBinding([
                  { _tag: "UsageReported", inputTokens: 11, outputTokens: 13 },
                  { _tag: "TurnCompleted", finishReason: "Stop" },
                ]),
              ),
            );
      const usage = events.find(
        (
          event,
        ): event is Extract<
          CanonicalProviderEvent,
          { _tag: "UsageReported" }
        > => event._tag === "UsageReported",
      );
      expect(usage?.inputTokens).toBe(11);
      expect(usage?.outputTokens).toBe(13);
    });

    it("A5 error-taxonomy-table: failures classify into the closed union; no SDK type leaks", async () => {
      if (harness === undefined) {
        for (const kind of ["RateLimited", "ProviderUnavailable"] as const) {
          const failure = await collectFailure(adapter, {
            transportOverride: {
              turns: [{ _tag: "TextDelta", text: "x" }],
              failures: [kind],
            },
          });
          expect(failure.kind).toBe(kind);
        }
        return;
      }
      for (const testCase of harness.errorCases) {
        const failure = await collectFailure(
          adapter,
          harness.makeBinding(
            fetchOf("", {
              status: testCase.status,
              errorBody: testCase.errorBody,
            }),
          ),
        );
        expect(failure, testCase.label).toMatchObject({
          _tag: "ProviderFailure",
          kind: testCase.expectedKind,
        });
        for (const key of Object.keys(failure)) {
          expect(
            ["_tag", "kind", "safeDiagnostic", "taxonomyVersion"].includes(key),
            `unexpected failure field "${key}"`,
          ).toBe(true);
        }
        expect(JSON.stringify(failure)).not.toContain(
          harness.sdkErrorClassName,
        );
      }
      const transportFailure = await collectFailure(
        adapter,
        harness.makeBinding(() => Promise.reject(new TypeError("fetch reset"))),
      );
      expect(transportFailure.kind).toBe("TransportFailed");
    });

    it("A6 cancellation-propagation: an aborted signal stops production before completion", async () => {
      if (harness === undefined) {
        expect(adapter.profile.protocolFamily).not.toBe(
          "openai-chat-completions-sse",
        );
        return;
      }
      const controller = new AbortController();
      controller.abort();
      let completed = false;
      const outcome = await Effect.runPromiseExit(
        collectWith(
          adapter,
          harness.makeBinding(fetchOf(harness.textStreamBody("x"))),
          makeConformanceContext({ cancellationSignal: controller.signal }),
        ),
      );
      if (outcome._tag === "Success") {
        completed = outcome.value.some(
          (event) =>
            event._tag === "Canonical" && event.event._tag === "TurnCompleted",
        );
      }
      expect(completed).toBe(false);
    });

    it("A7 auth-fail-closed: BearerSecret without a credential refuses; explicit None is the only exemption", async () => {
      if (adapter.profile.authMode._tag !== "BearerSecret") {
        expect(adapter.profile.authMode._tag).toBe("None");
        return;
      }
      if (harness === undefined) throw new Error("network harness expected");
      const failure = await collectFailure(
        adapter,
        harness.makeBinding(fetchOf(""), { authenticated: true }),
      );
      expect(failure).toMatchObject({
        _tag: "ProviderFailure",
        kind: "AuthenticationFailed",
      });
    });

    it("A8 deadline: an expired turnDeadlineAt fails fast instead of streaming", async () => {
      if (harness === undefined) return;
      const failure = await collectFailure(
        adapter,
        harness.makeBinding(
          fetchOf(harness.textStreamBody("x"), { hang: true }),
        ),
        makeConformanceContext({
          turnDeadlineAt: new Date(Date.now() - 1).toISOString(),
        }),
      );
      expect(failure.kind).toBeDefined();
      expect(failure.kind).not.toBe("RequestRejected");
    });

    it("A10 contract-noise-drop: only frozen event tags and observation keys cross the port", async () => {
      const events =
        harness !== undefined
          ? await collect(
              adapter,
              harness.makeBinding(fetchOf(harness.textStreamBody("ok"))),
            )
          : await collect(
              adapter,
              fakeBinding([
                { _tag: "TextDelta", text: "ok" },
                { _tag: "TurnCompleted", finishReason: "Stop" },
              ]),
            );
      const canonicalTags = new Set([
        "TurnStarted",
        "TextDelta",
        "ReasoningDelta",
        "ToolCallProposed",
        "UsageReported",
        "ContinuationState",
        "TurnCompleted",
        "TurnFailed",
      ]);
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) {
        expect(event._tag === "Canonical" || event._tag === "Observation").toBe(
          true,
        );
        if (event._tag === "Canonical") {
          expect(canonicalTags.has(event.event._tag)).toBe(true);
        } else {
          expect(
            Object.keys(event.delta).every((key) =>
              [
                "responseStarted",
                "externalEffectPossible",
                "firstDataEventSeen",
                "consumerVisibleOutput",
                "canonicalEventEmitted",
                "toolCallProposed",
                "continuationAvailable",
              ].includes(key),
            ),
          ).toBe(true);
        }
      }
    });
  },
);

describe("E3 conformance — A9 observation-persistence", () => {
  it.each(TARGETS)(
    "A9 $name: a completed turn persists provider_turns and provider_attempts rows",
    { timeout: 20_000 },
    async ({ adapter }) => {
      const harness = harnessFor(adapter);
      const binding =
        harness !== undefined
          ? harness.makeBinding(fetchOf(harness.usageStreamBody(3, 4)))
          : fakeBinding([
              {
                _tag: "TurnStarted",
                providerTurnId: parse(ProviderTurnId)(
                  "ptn_018f2b3c-4d5e-7abc-8def-0123456789c1",
                ),
                attemptNo: 0,
                modelRef: "model-conformance",
              },
              { _tag: "TextDelta", text: "persisted" },
              { _tag: "TurnCompleted", finishReason: "Stop" },
            ]);
      const outcome = await runA9PersistenceTurn(adapter, binding);
      expect(outcome.turns).toBe(1);
      expect(outcome.attempts).toBeGreaterThanOrEqual(1);
      expect(outcome.events).toBeGreaterThan(0);
    },
  );
});

describe("E3 protocol-specific wire conformance across 4 native adapters", () => {
  it("provider-openai: targets /chat/completions with Bearer auth and extracts delta.reasoning", async () => {
    const captured: FetchRequestCapture[] = [];
    const events = canonicalOf(
      await collect(
        providerOpenaiAdapter,
        {
          endpoint: "https://openai.test/v1",
          wireModelName: "gpt-4o",
          transportOverride: {
            fetch: fetchOf(OPENAI_REASONING_SSE, {
              onRequest: (req) => captured.push(req),
            }),
          },
        },
        makeConformanceContext({
          secretMaterial: SecretMaterial.of("sk-openai-conf"),
        }),
      ),
    );
    expect(captured[0]?.url).toBe("https://openai.test/v1/chat/completions");
    expect(captured[0]?.headers.authorization).toBe("Bearer sk-openai-conf");
    expect(events).toContainEqual({ _tag: "ReasoningDelta", text: "think-1" });
  });

  it("provider-openai-responses: targets /responses, round-trips reasoning items, and handles incomplete", async () => {
    const captured: FetchRequestCapture[] = [];
    const ctx = makeConformanceContext({
      secretMaterial: SecretMaterial.of("sk-resp-conf"),
    });
    const t1Events = canonicalOf(
      await collect(
        providerOpenaiResponsesAdapter,
        {
          endpoint: "https://api.openai.com/v1",
          wireModelName: "gpt-5",
          reasoning: { dialect: "openai", effort: "medium" },
          transportOverride: {
            fetch: fetchOf(RESPONSES_REASONING_TOOL_SSE, {
              onRequest: (req) => captured.push(req),
            }),
          },
        },
        ctx,
      ),
    );
    expect(captured[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(captured[0]?.headers.authorization).toBe("Bearer sk-resp-conf");
    const reasoningPayload = t1Events
      .filter(
        (e): e is Extract<CanonicalProviderEvent, { _tag: "ReasoningDelta" }> =>
          e._tag === "ReasoningDelta",
      )
      .map((e) => e.text)
      .join("");
    const replayReq = makeResponsesReplayRequest(
      ctx.providerTurnId,
      reasoningPayload,
    );
    const t2Events = canonicalOf(
      await collect(
        providerOpenaiResponsesAdapter,
        {
          endpoint: "https://api.openai.com/v1",
          wireModelName: "gpt-5",
          transportOverride: {
            fetch: fetchOf(RESPONSES_INCOMPLETE_SSE, {
              onRequest: (req) => captured.push(req),
            }),
          },
        },
        ctx,
        replayReq,
      ),
    );
    const replayBody = JSON.parse(captured[1]?.body ?? "{}") as {
      input?: Array<Record<string, unknown>>;
    };
    expect(replayBody.input?.[1]?.type).toBe("reasoning");
    expect(replayBody.input?.[3]?.type).toBe("function_call_output");
    expect(t2Events.at(-1)).toEqual({
      _tag: "TurnCompleted",
      finishReason: "MaxOutputTokens",
    });
  });

  it("provider-anthropic: targets /v1/messages with x-api-key, thinking+redacted_thinking, tool_use, and cache tokens", async () => {
    const captured: FetchRequestCapture[] = [];
    const events = canonicalOf(
      await collect(
        providerAnthropicAdapter,
        {
          endpoint: "https://api.anthropic.com",
          wireModelName: "claude-sonnet-4-5",
          transportOverride: {
            fetch: fetchOf(ANTHROPIC_THINKING_CACHE_SSE, {
              onRequest: (req) => captured.push(req),
            }),
          },
        },
        makeConformanceContext({
          secretMaterial: SecretMaterial.of("sk-ant-conf"),
        }),
      ),
    );
    expect(captured[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(captured[0]?.headers["x-api-key"]).toBe("sk-ant-conf");
    expect(captured[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(events).toContainEqual({
      _tag: "UsageReported",
      inputTokens: 30,
      outputTokens: 9,
      cacheReadTokens: 8,
      cacheWriteTokens: 12,
    });
  });

  it("provider-gemini: targets :streamGenerateContent?alt=sse with x-goog-api-key, thought/thoughtSignature, SAFETY/MAX_TOKENS/MALFORMED_FUNCTION_CALL", async () => {
    const captured: FetchRequestCapture[] = [];
    const events = canonicalOf(
      await collect(
        providerGeminiAdapter,
        {
          endpoint: "https://generativelanguage.googleapis.com/v1beta",
          wireModelName: "gemini-2.5-pro",
          transportOverride: {
            fetch: fetchOf(GEMINI_THINKING_MAX_TOKENS_SSE, {
              onRequest: (req) => captured.push(req),
            }),
          },
        },
        makeConformanceContext({
          secretMaterial: SecretMaterial.of("sk-gem-conf"),
        }),
      ),
    );
    expect(captured[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(captured[0]?.headers["x-goog-api-key"]).toBe("sk-gem-conf");
    expect(events.at(-1)).toEqual({
      _tag: "TurnCompleted",
      finishReason: "MaxOutputTokens",
    });

    const safetySse = `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "SAFETY" }] })}\n\n`;
    const safetyEvents = canonicalOf(
      await collect(providerGeminiAdapter, {
        endpoint: "http://conformance.test/v1beta",
        wireModelName: "gemini-2.5-pro",
        transportOverride: {
          fetch: fetchOf(safetySse),
          allowUnauthenticated: true,
        },
      }),
    );
    expect(safetyEvents.at(-1)).toEqual({
      _tag: "TurnCompleted",
      finishReason: "ContentFilter",
    });

    const malformedSse = `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" }] })}\n\n`;
    const malformedFailure = await collectFailure(providerGeminiAdapter, {
      endpoint: "http://conformance.test/v1beta",
      wireModelName: "gemini-2.5-pro",
      transportOverride: {
        fetch: fetchOf(malformedSse),
        allowUnauthenticated: true,
      },
    });
    expect(malformedFailure.kind).toBe("ProtocolViolation");
  });
});

describe("E4a/E5 — dep-openai-compat-echo qualification", () => {
  it("resolves through the unchanged registry/catalog and binds the exact fingerprint", async () => {
    const deployment = JSON.parse(
      readFileSync(
        new URL(
          "../../planning/testing/provider-qualification/dep-openai-compat-echo/deployment.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as ModelDeployment;
    const registry = makeProviderRegistry([
      providerOpenaiAdapter,
      providerFakeAdapter,
    ]);
    const catalog = (
      await import("../../packages/model-context/src/model-catalog.data.js")
    ).DEFAULT_MODEL_CATALOG;
    const resolved = resolveModelBinding(registry, catalog, deployment);
    if ("_tag" in resolved)
      throw new Error(`resolution failed: ${JSON.stringify(resolved)}`);
    expect(resolved.adapter.adapterId).toBe("provider-openai");
    expect(resolved.capability.contextWindow).toBe(64000);
    expect(resolved.executionPolicy.connectTimeoutMs).toBe(10_000);
    const fingerprint = resolvedModelBindingFingerprint(resolved);
    const qualification = JSON.parse(
      readFileSync(
        new URL(
          "../../planning/testing/provider-qualification/dep-openai-compat-echo/qualification.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { bindingFingerprint: string; identity: Record<string, string> };
    expect(qualification.bindingFingerprint).toBe(fingerprint);
    expect(qualification.identity.providerSite).toBe(deployment.endpoint);
    expect(qualification.identity.wireModelName).toBe(deployment.wireModelName);
  });
});

describe("E5 — dep-env qualification", () => {
  it("the production deployment record binds the exact ResolvedModelBinding fingerprint", async () => {
    const deployment = JSON.parse(
      readFileSync(
        new URL(
          "../../planning/testing/provider-qualification/dep-env/deployment.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as ModelDeployment;
    const catalog = (
      await import("../../packages/model-context/src/model-catalog.data.js")
    ).DEFAULT_MODEL_CATALOG;
    const registry = makeProviderRegistry([
      providerOpenaiAdapter,
      providerFakeAdapter,
    ]);
    const resolved = resolveModelBinding(registry, catalog, deployment);
    if ("_tag" in resolved)
      throw new Error(`resolution failed: ${JSON.stringify(resolved)}`);
    const fingerprint = resolvedModelBindingFingerprint(resolved);
    const qualification = JSON.parse(
      readFileSync(
        new URL(
          "../../planning/testing/provider-qualification/dep-env/qualification.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { bindingFingerprint: string; qualificationRunnerVersion: string };
    expect(qualification.bindingFingerprint).toBe(fingerprint);
    expect(qualification.qualificationRunnerVersion).toMatch(/^qrun-/);
  });
});

describe("G-B2 — provider-testecho is a distinct protocol family, not a second adapter in an existing family", () => {
  it("family identity is independent, the registry resolves by that identity, and the adapter implements its own protocol path", () => {
    expect(providerTestechoAdapter.profile.protocolFamily).toBe(
      "testecho-echo-v1",
    );
    expect(providerFakeAdapter.profile.protocolFamily).toBe(
      "in-process-deterministic",
    );
    expect(providerTestechoAdapter.profile.protocolFamily).not.toBe(
      providerFakeAdapter.profile.protocolFamily,
    );
    expect(providerTestechoAdapter.adapterId).toBe("provider-testecho");
    expect(providerTestechoAdapter.layerFor).not.toBe(
      providerFakeAdapter.layerFor,
    );
    const registry = makeProviderRegistry([
      providerOpenaiAdapter,
      providerFakeAdapter,
      providerTestechoAdapter,
    ]);
    const resolved = registry.find("provider-testecho");
    expect(resolved?.profile.protocolFamily).toBe("testecho-echo-v1");
    expect(resolved?.layerFor).toBe(providerTestechoAdapter.layerFor);
  });

  it("a testecho deployment resolves end-to-end through the unchanged resolver (data-only binding)", async () => {
    const catalog = (
      await import("../../packages/model-context/src/model-catalog.data.js")
    ).DEFAULT_MODEL_CATALOG;
    const registry = makeProviderRegistry([
      providerOpenaiAdapter,
      providerFakeAdapter,
      providerTestechoAdapter,
    ]);
    const resolved = resolveModelBinding(registry, catalog, {
      deploymentId: "dep-testecho-probe",
      modelRef: "model-testecho",
      endpoint: "http://testecho.invalid/v1",
    });
    if ("_tag" in resolved)
      throw new Error(`resolution failed: ${JSON.stringify(resolved)}`);
    expect(resolved.adapter.adapterId).toBe("provider-testecho");
    expect(resolved.adapter.profile.protocolFamily).toBe("testecho-echo-v1");
  });

  it("G-B1: the fingerprint equals a reference SHA-256 over the canonical binding JSON", async () => {
    const catalog = (
      await import("../../packages/model-context/src/model-catalog.data.js")
    ).DEFAULT_MODEL_CATALOG;
    const registry = makeProviderRegistry([
      providerOpenaiAdapter,
      providerFakeAdapter,
      providerTestechoAdapter,
    ]);
    const resolved = resolveModelBinding(registry, catalog, {
      deploymentId: "dep-testecho-probe",
      modelRef: "model-testecho",
      endpoint: "http://testecho.invalid/v1",
    });
    if ("_tag" in resolved) throw new Error("resolution failed");
    const canonical = resolvedModelBindingCanonicalJson(resolved);
    const reference = createHash("sha256").update(canonical).digest("hex");
    expect(resolvedModelBindingFingerprint(resolved)).toBe(
      `p16fp_${reference}`,
    );
  });
});

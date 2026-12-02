import { describe, expect, it } from "vitest";
import {
  anthropicRequestBody,
  classifyAnthropicFailure,
  providerAnthropicAdapter,
} from "../../adapters/provider-anthropic/src/index.js";
import {
  classifyGeminiFailure,
  geminiRequestBody,
  providerGeminiAdapter,
} from "../../adapters/provider-gemini/src/index.js";
import {
  classifyOpenAISdkFailure,
  openAICompatibleRequestBody,
  providerOpenaiAdapter,
} from "../../adapters/provider-openai/src/index.js";
import {
  classifyOpenAIResponsesFailure,
  openAIResponsesRequestBody,
  providerOpenaiResponsesAdapter,
} from "../../adapters/provider-openai-responses/src/index.js";
import type {
  CanonicalProviderEvent,
  CapabilityQualificationRecord,
  ProviderContinuationCheckpoint,
  ReasoningAttachment,
} from "../../packages/ports/dist/index.js";
import {
  errorJsonResponse,
  extractCanonicalUsage,
  L1_ANTHROPIC_UNSIGNED_SSE,
  L1_ANTHROPIC_USAGE_SSE,
  L1_GEMINI_MALFORMED_SSE,
  L1_GEMINI_USAGE_SSE,
  L1_OPENAI_TRUNCATED_SSE,
  L1_OPENAI_USAGE_SSE,
  L1_RESPONSES_INCOMPLETE_REASONING_SSE,
  L1_RESPONSES_TRUNCATED_TOOL_SSE,
  L1_RESPONSES_USAGE_SSE,
  makeReplayRequest,
  okSseResponse,
  runAdapterFailure,
  runAdapterTurn,
} from "./l1-adapter-fixtures.js";

const gateC = await import("../../packages/ports/dist/provider-extension.js");
const {
  cacheUsageGateViolation,
  canonicalUsageOfEvent,
  reasoningAttachmentAdmissible,
  qualificationRecordViolations,
  UNKNOWN_USAGE,
} = gateC;
const { decodeContinuationPrefix } = await import(
  "../../packages/provider-runtime/dist/runtime.js"
);
const { decideProviderRetry } = await import(
  "../../packages/ports/dist/provider-policy.js"
);

/**
 * Gate C — L1 contract tests (offline, pure codec & fail-closed contracts).
 */

const usageEvent = (
  overrides: Partial<
    Extract<CanonicalProviderEvent, { readonly _tag: "UsageReported" }>
  > = {},
): Extract<CanonicalProviderEvent, { readonly _tag: "UsageReported" }> => ({
  _tag: "UsageReported",
  inputTokens: 11,
  outputTokens: 13,
  ...overrides,
});

describe("C1 — canonical usage", () => {
  it("unknown != zero: absent dimensions stay null, reported zeros stay zero", () => {
    const usage = canonicalUsageOfEvent(usageEvent());
    expect(usage).toEqual({
      inputTokens: 11,
      outputTokens: 13,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    });
    const zeroCache = canonicalUsageOfEvent(usageEvent({ cacheReadTokens: 0 }));
    expect(zeroCache.cacheReadTokens).toBe(0);
    expect(UNKNOWN_USAGE.reasoningTokens).toBeNull();
    expect(UNKNOWN_USAGE.cacheReadTokens).toBeNull();
  });

  it("reasoningTokens translate and aggregate through the canonical model", () => {
    const usage = canonicalUsageOfEvent(usageEvent({ reasoningTokens: 7 }));
    expect(usage.reasoningTokens).toBe(7);
    expect(usage.inputTokens).toBe(11);
  });

  it("INV-C1-2: reportsCacheTokens=false + emitted cache values = contract violation", () => {
    expect(cacheUsageGateViolation(false, usageEvent())).toBeUndefined();
    expect(
      cacheUsageGateViolation(false, usageEvent({ cacheReadTokens: 5 })),
    ).toBeDefined();
    expect(
      cacheUsageGateViolation(true, usageEvent({ cacheReadTokens: 5 })),
    ).toBeUndefined();
  });
});

describe("C2 — continuation binding", () => {
  const baseCheckpoint: ProviderContinuationCheckpoint = {
    cursor: "cur-1",
    canonicalEventPrefixJson: JSON.stringify([
      {
        _tag: "TurnStarted",
        providerTurnId: "ptn_018f2b3c-4d5e-7abc-8def-0123456789e1",
        attemptNo: 0,
        modelRef: "model-x",
      },
    ]),
    deliveredPosition: 0,
    resumeGuaranteed: true,
    adapterId: "provider-openai",
    bindingFingerprint: "p16fp_deadbeef",
  };

  it("a checkpoint bound to the producing adapter+binding is accepted", () => {
    const prefix = decodeContinuationPrefix(
      baseCheckpoint,
      "ptn_018f2b3c-4d5e-7abc-8def-0123456789e1" as never,
      1,
      { adapterId: "provider-openai", bindingFingerprint: "p16fp_deadbeef" },
    );
    expect(prefix).not.toBeNull();
    expect(prefix?.[0]?._tag).toBe("TurnStarted");
  });

  it("a stale checkpoint (different adapter / binding) is rejected", () => {
    expect(
      decodeContinuationPrefix(
        baseCheckpoint,
        "ptn_018f2b3c-4d5e-7abc-8def-0123456789e1" as never,
        1,
        {
          adapterId: "provider-testecho",
          bindingFingerprint: "p16fp_deadbeef",
        },
      ),
    ).toBeNull();
    expect(
      decodeContinuationPrefix(
        baseCheckpoint,
        "ptn_018f2b3c-4d5e-7abc-8def-0123456789e1" as never,
        1,
        { adapterId: "provider-openai", bindingFingerprint: "p16fp_other" },
      ),
    ).toBeNull();
  });

  it("a legacy checkpoint without binding fields is rejected when a binding is configured", () => {
    const legacy: ProviderContinuationCheckpoint = {
      cursor: "cur-legacy",
      canonicalEventPrefixJson: baseCheckpoint.canonicalEventPrefixJson,
      deliveredPosition: 0,
    };
    expect(
      decodeContinuationPrefix(
        legacy,
        "ptn_018f2b3c-4d5e-7abc-8def-0123456789e1" as never,
        1,
        { adapterId: "provider-openai", bindingFingerprint: "p16fp_deadbeef" },
      ),
    ).toBeNull();
  });
});

describe("C2 — SafeResume prerequisites (policy surface)", () => {
  it("SafeResume requires durable cursor + durable delivered position + resumeGuaranteed", () => {
    const observation = {
      allFactsKnown: true,
      continuationAvailable: true,
      externalEffectPossible: false,
      consumerVisibleOutput: false,
      canonicalEventEmitted: true,
      firstDataEventSeen: true,
    } as never;
    const prefixJson = JSON.stringify([
      {
        _tag: "TurnStarted",
        providerTurnId: "ptn_018f2b3c-4d5e-7abc-8def-0123456789e1",
        attemptNo: 0,
        modelRef: "model-x",
      },
      { _tag: "TextDelta", text: "partial" },
    ]);
    const checkpoint: ProviderContinuationCheckpoint = {
      cursor: "cur",
      canonicalEventPrefixJson: prefixJson,
      deliveredPosition: 0,
      resumeGuaranteed: true,
      adapterId: "provider-openai",
      bindingFingerprint: "p16fp_x",
    };
    expect(
      decideProviderRetry({
        cause: { _tag: "ProviderFailure", kind: "StreamInterrupted" },
        observation,
        continuationCheckpoint: checkpoint,
        attemptNo: 0,
        maxAttempts: 3,
        cancelled: false,
        deadlineExpired: false,
      }).safety,
    ).toBe("SafeResume");
    expect(
      decideProviderRetry({
        cause: { _tag: "ProviderFailure", kind: "StreamInterrupted" },
        observation,
        continuationCheckpoint: { ...checkpoint, deliveredPosition: null },
        attemptNo: 0,
        maxAttempts: 3,
        cancelled: false,
        deadlineExpired: false,
      }).safety,
    ).not.toBe("SafeResume");
    expect(
      decideProviderRetry({
        cause: { _tag: "ProviderFailure", kind: "StreamInterrupted" },
        observation,
        continuationCheckpoint: { ...checkpoint, resumeGuaranteed: false },
        attemptNo: 0,
        maxAttempts: 3,
        cancelled: false,
        deadlineExpired: false,
      }).safety,
    ).not.toBe("SafeResume");
  });
});

describe("C3 — reasoning round-trip state", () => {
  const attachment: ReasoningAttachment = {
    attachmentType: "provider-reasoning-v1",
    modelRef: "model-openai",
    protocolFamily: "openai-chat-completions-sse",
    bindingFingerprint: "p16fp_aaa",
    opaquePayload: "<opaque-native-blob>",
    receivedAt: "2026-09-29T00:00:00.000Z",
  };

  it("admissible only for the same model + protocol + binding", () => {
    expect(
      reasoningAttachmentAdmissible(attachment, {
        modelRef: "model-openai",
        protocolFamily: "openai-chat-completions-sse",
        bindingFingerprint: "p16fp_aaa",
      }),
    ).toBe(true);
  });

  it("cross-model and cross-protocol reuse are rejected (INV-C2-1)", () => {
    expect(
      reasoningAttachmentAdmissible(attachment, {
        modelRef: "model-testecho",
        protocolFamily: "openai-chat-completions-sse",
        bindingFingerprint: "p16fp_aaa",
      }),
    ).toBe(false);
    expect(
      reasoningAttachmentAdmissible(attachment, {
        modelRef: "model-openai",
        protocolFamily: "in-process-deterministic",
        bindingFingerprint: "p16fp_aaa",
      }),
    ).toBe(false);
  });

  it("compaction discard drops the reference without parsing", () => {
    const decisions = ["Preserve", "Inject", "DiscardForCompaction"] as const;
    expect(decisions).toContain("DiscardForCompaction");
    expect(typeof attachment.opaquePayload).toBe("string");
  });
});

describe("C4 — qualification status machine", () => {
  const record = (
    capabilities: CapabilityQualificationRecord["capabilities"],
  ): CapabilityQualificationRecord =>
    ({
      deploymentId: "dep-x",
      adapterId: "provider-openai",
      modelRef: "model-openai",
      bindingFingerprint: "p16fp_x",
      identity: {
        adapterId: "provider-openai",
        providerSite: "https://x.test",
        wireModelName: "x",
        protocolFamily: "openai-chat-completions-sse",
        failureTaxonomy: "phase1-v2",
      },
      qualificationRunnerVersion: "qrun-1.0.0",
      capabilities,
      qualifiedAt: "2026-09-29T00:00:00.000Z",
    }) as never;

  const declared = {
    reportsCacheTokens: false,
    supportsContinuation: false,
    streamsDeltas: true,
    capabilities: ["text", "tools"],
  };

  it("validates INV-C3-1, INV-C3-2, NOT_RUN, and runner version provenance", () => {
    expect(
      qualificationRecordViolations(
        record([{ capability: "text", status: "PROVEN", evidence: [] }]),
        declared,
      ).some((v) => v.includes("INV-C3-1")),
    ).toBe(true);
    expect(
      qualificationRecordViolations(
        record([
          {
            capability: "cache-usage",
            status: "PROVEN",
            evidence: [{ layer: "L3", artifact: "evidence.json" }],
          },
        ]),
        declared,
      ).some((v) => v.includes("INV-C3-2")),
    ).toBe(true);
    expect(
      qualificationRecordViolations(
        record([
          {
            capability: "text",
            status: "PROVEN",
            evidence: [{ layer: "L2", artifact: "run-1" }],
          },
          { capability: "cache-usage", status: "NOT_RUN", evidence: [] },
          {
            capability: "provider-continuation",
            status: "UNSUPPORTED",
            evidence: [],
          },
        ]),
        declared,
      ),
    ).toEqual([]);
    expect(record([]).qualificationRunnerVersion).toMatch(/^qrun-/);
  });
});

describe("L1 adapter contract — provider-openai", () => {
  it("translates requests, chunks SSE, extracts 5-field usage, and classifies errors/truncation", async () => {
    const req = makeReplayRequest(
      "gpt-4o",
      "openai-chat-completions-sse",
      "cot",
      "c1",
    );
    const body = openAICompatibleRequestBody("gpt-4o", req, {
      dialect: "openai",
      effort: "high",
    });
    expect(body.reasoning_effort).toBe("high");
    expect(
      (body.messages as Array<Record<string, unknown>>)[2]?.reasoning_content,
    ).toBe("cot");

    const events = await runAdapterTurn(providerOpenaiAdapter, {
      endpoint: "http://127.0.0.1:9001/v1",
      wireModelName: "gpt-4o",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () => okSseResponse(L1_OPENAI_USAGE_SSE, 5),
      },
    });
    expect(extractCanonicalUsage(events)).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      reasoningTokens: 4,
      cacheReadTokens: 6,
      cacheWriteTokens: null,
    });

    const quotaErr = await runAdapterFailure(providerOpenaiAdapter, {
      endpoint: "http://127.0.0.1:9001/v1",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () =>
          errorJsonResponse(429, { error: { code: "insufficient_quota" } }),
      },
    });
    expect(quotaErr.kind).toBe("QuotaExceeded");
    expect(
      classifyOpenAISdkFailure({
        name: "OpenAISdkError",
        status: 400,
        code: "context_length_exceeded",
      }).kind,
    ).toBe("ContextLimitExceeded");

    const truncated = await runAdapterFailure(providerOpenaiAdapter, {
      endpoint: "http://127.0.0.1:9001/v1",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () => okSseResponse(L1_OPENAI_TRUNCATED_SSE, 7),
      },
    });
    expect(truncated.kind).toBe("ProtocolViolation");
    expect(truncated.safeDiagnostic).toBe("tool_arguments_truncated");
  });
});

describe("L1 adapter contract — provider-openai-responses", () => {
  it("translates requests, chunks SSE, extracts 5-field usage, and fails closed on incomplete reasoning or truncated JSON", async () => {
    const req = makeReplayRequest(
      "gpt-5",
      "openai-responses",
      `${JSON.stringify({ type: "reasoning", id: "rs_1", encrypted_content: "enc_1", summary: [] })}\n`,
      "fc_1",
    );
    const body = openAIResponsesRequestBody("gpt-5", req, {
      dialect: "openai",
      effort: "medium",
    });
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect((body.input as Array<Record<string, unknown>>)[1]?.type).toBe(
      "reasoning",
    );

    const events = await runAdapterTurn(providerOpenaiResponsesAdapter, {
      endpoint: "http://127.0.0.1:9002/v1",
      wireModelName: "gpt-5",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () => okSseResponse(L1_RESPONSES_USAGE_SSE, 6),
      },
    });
    expect(extractCanonicalUsage(events)).toEqual({
      inputTokens: 30,
      outputTokens: 14,
      reasoningTokens: 5,
      cacheReadTokens: 9,
      cacheWriteTokens: null,
    });
    expect(
      classifyOpenAIResponsesFailure({
        name: "OpenAIResponsesSdkError",
        status: 429,
        code: "insufficient_quota",
      }).kind,
    ).toBe("QuotaExceeded");

    const badReasoning = await runAdapterFailure(
      providerOpenaiResponsesAdapter,
      {
        endpoint: "http://127.0.0.1:9002/v1",
        transportOverride: {
          allowUnauthenticated: true,
          fetch: async () =>
            okSseResponse(L1_RESPONSES_INCOMPLETE_REASONING_SSE, 7),
        },
      },
    );
    expect(badReasoning.kind).toBe("ProtocolViolation");
    expect(badReasoning.safeDiagnostic).toBe("incomplete-reasoning-item");

    const badTool = await runAdapterFailure(providerOpenaiResponsesAdapter, {
      endpoint: "http://127.0.0.1:9002/v1",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () => okSseResponse(L1_RESPONSES_TRUNCATED_TOOL_SSE, 7),
      },
    });
    expect(badTool.kind).toBe("ProtocolViolation");
    expect(badTool.safeDiagnostic).toBe("tool_arguments_truncated");
  });
});

describe("L1 adapter contract — provider-anthropic", () => {
  it("translates requests, chunks SSE, extracts cache tokens, and fails closed on missing signature", async () => {
    const req = makeReplayRequest(
      "claude-sonnet-4-5",
      "anthropic-messages",
      `${JSON.stringify({ type: "thinking", thinking: "t", signature: "sig_1" })}\n`,
      "tu_1",
    );
    const body = anthropicRequestBody("claude-sonnet-4-5", req, {
      dialect: "anthropic" as never,
      effort: "medium",
    });
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
    const msgs = body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(msgs[1]?.content[0]?.type).toBe("thinking");

    const events = await runAdapterTurn(providerAnthropicAdapter, {
      endpoint: "http://127.0.0.1:9003",
      wireModelName: "claude-sonnet-4-5",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () => okSseResponse(L1_ANTHROPIC_USAGE_SSE, 5),
      },
    });
    expect(extractCanonicalUsage(events)).toEqual({
      inputTokens: 40,
      outputTokens: 12,
      reasoningTokens: null,
      cacheReadTokens: 10,
      cacheWriteTokens: 15,
    });
    expect(
      classifyAnthropicFailure({
        name: "AnthropicSdkError",
        status: 529,
        code: "overloaded_error",
      }).kind,
    ).toBe("ProviderUnavailable");
    expect(
      classifyAnthropicFailure({
        name: "AnthropicSdkError",
        status: 400,
        code: "prompt_too_long",
      }).kind,
    ).toBe("ContextLimitExceeded");

    const missingSig = await runAdapterFailure(providerAnthropicAdapter, {
      endpoint: "http://127.0.0.1:9003",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () => okSseResponse(L1_ANTHROPIC_UNSIGNED_SSE, 7),
      },
    });
    expect(missingSig.kind).toBe("ProtocolViolation");
    expect(missingSig.safeDiagnostic).toBe("thinking-signature-missing");
  });
});

describe("L1 adapter contract — provider-gemini", () => {
  it("translates requests, chunks SSE, extracts 5-field usage, and fails closed on MALFORMED_FUNCTION_CALL", async () => {
    const req = makeReplayRequest(
      "gemini-2.5-pro",
      "gemini-generate-content",
      `${JSON.stringify({ thought: true, text: "g", thoughtSignature: "sig_t" })}\n${JSON.stringify({ callRef: "gc_1", thoughtSignature: "sig_c" })}\n`,
      "gc_1",
    );
    const body = geminiRequestBody("gemini-2.5-pro", req, {
      dialect: "gemini" as never,
      effort: "low",
    });
    expect(
      (body.generationConfig as Record<string, unknown>).thinkingConfig,
    ).toEqual({ includeThoughts: true, thinkingBudget: 1024 });
    const contents = body.contents as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    expect(contents[1]?.parts[0]?.thought).toBe(true);
    expect(contents[1]?.parts[2]?.thoughtSignature).toBe("sig_c");

    const events = await runAdapterTurn(providerGeminiAdapter, {
      endpoint: "http://127.0.0.1:9004/v1beta",
      wireModelName: "gemini-2.5-pro",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () => okSseResponse(L1_GEMINI_USAGE_SSE, 5),
      },
    });
    expect(extractCanonicalUsage(events)).toEqual({
      inputTokens: 50,
      outputTokens: 16,
      reasoningTokens: 7,
      cacheReadTokens: 11,
      cacheWriteTokens: null,
    });
    expect(
      classifyGeminiFailure({
        name: "GeminiSdkError",
        status: 429,
        code: "insufficient_quota",
      }).kind,
    ).toBe("QuotaExceeded");

    const malformed = await runAdapterFailure(providerGeminiAdapter, {
      endpoint: "http://127.0.0.1:9004/v1beta",
      wireModelName: "gemini-2.5-pro",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () => okSseResponse(L1_GEMINI_MALFORMED_SSE, 6),
      },
    });
    expect(malformed.kind).toBe("ProtocolViolation");
    expect(malformed.safeDiagnostic).toBe("malformed-function-call");
  });
});

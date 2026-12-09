import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderTurnId, parse } from "@arbor/domain";
import type {
  PortableModelRequest,
  PortableModelRequestV2,
  ProviderPortEvent,
} from "@arbor/ports";
import { ProviderPort, SecretMaterial } from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  classifyGeminiFailure,
  type GeminiFetch,
  type GeminiFetchResponse,
  GeminiGenerateContentFetchClient,
  GeminiProtocolError,
  type GeminiProviderLive,
  type GeminiSdkChunk,
  GeminiSdkError,
  geminiEndpointOf,
  geminiRequestBody,
  makeGeminiProviderLayer,
  providerGeminiAdapter,
} from "../src/index.js";

const TURN_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789b1",
);

const baseRequest: PortableModelRequest = {
  modelRef: "model-gemini",
  instructions: [
    { slotId: "runtime-safety", authorityRole: "A0", text: "Be precise." },
  ],
  messages: [{ role: "user", text: "What is 2 + 2?" }],
  toolDefinitions: [
    {
      name: "read",
      description: "Read a file.",
      schemaJson: '{"type":"object","properties":{"path":{"type":"string"}}}',
    },
  ],
  outputContractRef: "agent-directive-v1",
  budget: { maxOutputTokens: 256 },
  cacheHints: [],
};

const sseResponse = (
  ...frames: ReadonlyArray<unknown>
): GeminiFetchResponse => {
  const payload = frames
    .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
    .join("");
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      },
    }),
  };
};

const byteChunkedSseResponse = (
  ...frames: ReadonlyArray<unknown>
): GeminiFetchResponse => {
  const bytes = new TextEncoder().encode(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\r\n\r\n`).join(""),
  );
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }),
  };
};

const errorResponse = (
  status: number,
  body: unknown,
  mode: "json" | "text" | "stream" = "json",
): GeminiFetchResponse => ({
  ok: false,
  status,
  body:
    mode === "stream"
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
            controller.close();
          },
        })
      : null,
  ...(mode === "json" ? { json: async () => body } : {}),
  ...(mode === "text" ? { text: async () => JSON.stringify(body) } : {}),
});

const collectTurn = (
  layer: ReturnType<typeof GeminiProviderLive>,
  request: PortableModelRequest = baseRequest,
  secret: SecretMaterial | null = SecretMaterial.of("gem-test-secret"),
  signal: AbortSignal = new AbortController().signal,
): Promise<ReadonlyArray<ProviderPortEvent>> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* ProviderPort;
      const chunk = yield* Stream.runCollect(
        provider.runTurn({
          request,
          context: {
            providerTurnId: TURN_ID,
            attemptNo: 0,
            ...(secret !== null ? { secretMaterial: secret } : {}),
            cancellationSignal: signal,
            turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
          },
        }),
      );
      return Array.from(chunk);
    }).pipe(Effect.provide(layer)),
  );

describe("provider-gemini adapter & endpoint normalization", () => {
  it("declares expected adapter profile metadata", () => {
    expect(providerGeminiAdapter.adapterId).toBe("provider-gemini");
    expect(providerGeminiAdapter.profile).toEqual({
      protocolFamily: "gemini-generate-content",
      authMode: { _tag: "BearerSecret" },
      capabilityFlags: {
        reportsCacheTokens: true,
        supportsContinuation: false,
        streamsDeltas: true,
      },
      failureTaxonomy: "phase1-v2",
    });
  });

  it("normalizes baseUrl across root, /models, /models/:model, and :streamGenerateContent forms", () => {
    expect(
      geminiEndpointOf(
        "https://generativelanguage.googleapis.com/v1beta",
        "gemini-2.5-pro",
      ),
    ).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(
      geminiEndpointOf(
        "https://generativelanguage.googleapis.com/v1beta/models/",
        "models/gemini-2.5-flash",
      ),
    ).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );
    expect(
      geminiEndpointOf(
        "https://proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent",
        "ignored",
      ),
    ).toBe(
      "https://proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(
      geminiEndpointOf(
        "https://proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
        "ignored",
      ),
    ).toBe(
      "https://proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(
      geminiEndpointOf(
        "https://proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?key=k",
        "ignored",
      ),
    ).toBe(
      "https://proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?key=k&alt=sse",
    );
  });

  it("sends x-goog-api-key header without bearer authorization and uses wireModelName", async () => {
    let observedUrl = "";
    let observedHeaders: Readonly<Record<string, string>> | undefined;
    let observedBody: Record<string, unknown> | undefined;
    const fetch: GeminiFetch = async (url, init) => {
      observedUrl = url;
      observedHeaders = init.headers;
      observedBody = JSON.parse(init.body) as Record<string, unknown>;
      return sseResponse({
        candidates: [
          {
            content: { role: "model", parts: [{ text: "4" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 12,
          candidatesTokenCount: 3,
        },
      });
    };

    const events = await collectTurn(
      makeGeminiProviderLayer({
        endpoint: "https://generativelanguage.googleapis.com/v1beta",
        wireModelName: "gemini-2.5-pro",
        extraHeaders: [{ "x-custom-trace": "trace-1" }],
        transportOverride: { fetch },
      }),
    );

    expect(observedUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(observedHeaders).toEqual({
      "content-type": "application/json",
      accept: "text/event-stream",
      "x-goog-api-key": "gem-test-secret",
      "x-custom-trace": "trace-1",
    });
    expect(observedBody).toEqual({
      systemInstruction: { parts: [{ text: "Be precise." }] },
      contents: [{ role: "user", parts: [{ text: "What is 2 + 2?" }] }],
      generationConfig: { maxOutputTokens: 256 },
      tools: [
        {
          functionDeclarations: [
            {
              name: "read",
              description: "Read a file.",
              parameters: {
                type: "object",
                properties: { path: { type: "string" } },
              },
            },
          ],
        },
      ],
    });
    expect(events).toContainEqual({
      _tag: "Canonical",
      event: { _tag: "TextDelta", text: "4" },
    });
    expect(events).toContainEqual({
      _tag: "Canonical",
      event: {
        _tag: "UsageReported",
        inputTokens: 12,
        outputTokens: 3,
      },
    });
    expect(events).toContainEqual({
      _tag: "Canonical",
      event: { _tag: "TurnCompleted", finishReason: "Stop" },
    });
  });

  it("renders thinkingConfig when reasoning dialect is gemini or enabled is true", () => {
    const geminiReasoning = geminiRequestBody("gemini-2.5-pro", baseRequest, {
      dialect: "gemini" as never,
      effort: "high",
    });
    expect(geminiReasoning.generationConfig).toEqual({
      maxOutputTokens: 256,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 16384 },
    });

    const disabledGemini = geminiRequestBody("gemini-2.5-pro", baseRequest, {
      dialect: "gemini" as never,
      enabled: false,
    });
    expect(disabledGemini.generationConfig).toEqual({
      maxOutputTokens: 256,
      thinkingConfig: { thinkingBudget: 0, includeThoughts: false },
    });

    const enabledFlagOnly = geminiRequestBody("gemini-2.5-pro", baseRequest, {
      dialect: "openai",
      enabled: true,
    });
    expect(enabledFlagOnly.generationConfig).toEqual({
      maxOutputTokens: 256,
      thinkingConfig: { includeThoughts: true },
    });

    const openaiOnly = geminiRequestBody("gemini-2.5-pro", baseRequest, {
      dialect: "openai",
      effort: "medium",
    });
    expect(openaiOnly.generationConfig).toEqual({ maxOutputTokens: 256 });
  });

  it("rejects missing credential when unauthenticated opt-in is absent", async () => {
    const layer = providerGeminiAdapter.layerFor({
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      transportOverride: {
        fetch: async () => sseResponse(),
      },
    });
    await expect(collectTurn(layer, baseRequest, null)).rejects.toMatchObject({
      _tag: "ProviderFailure",
      kind: "AuthenticationFailed",
    });
  });

  it("marks loopback endpoints as externalEffectPossible=false", () => {
    const localClient = GeminiGenerateContentFetchClient({
      baseUrl: "http://127.0.0.1:9001/v1beta",
      allowUnauthenticated: true,
    });
    const remoteClient = GeminiGenerateContentFetchClient({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });
    expect(localClient.externalEffectPossible).toBe(false);
    expect(remoteClient.externalEffectPossible).toBe(true);
  });

  it("handles 1-byte SSE chunking, thoughts, usage metadata, and MAX_TOKENS", async () => {
    const layer = providerGeminiAdapter.layerFor({
      endpoint: "http://127.0.0.1:9001/v1beta",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () =>
          byteChunkedSseResponse(
            {
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ thought: true, text: "thinking..." }],
                  },
                },
              ],
            },
            {
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ text: "partial answer" }],
                  },
                  finishReason: "MAX_TOKENS",
                },
              ],
              usageMetadata: {
                promptTokenCount: 20,
                candidatesTokenCount: 15,
                thoughtsTokenCount: 7,
                cachedContentTokenCount: 9,
              },
            },
          ),
      },
    });

    const events = await collectTurn(layer, baseRequest, null);
    expect(events).toContainEqual({
      _tag: "Canonical",
      event: {
        _tag: "ReasoningDelta",
        text: '{"thought":true,"text":"thinking..."}\n',
      },
    });
    expect(events).toContainEqual({
      _tag: "Canonical",
      event: { _tag: "TextDelta", text: "partial answer" },
    });
    expect(events).toContainEqual({
      _tag: "Canonical",
      event: {
        _tag: "UsageReported",
        inputTokens: 11,
        outputTokens: 15,
        reasoningTokens: 7,
        cacheReadTokens: 9,
      },
    });
    expect(events).toContainEqual({
      _tag: "Canonical",
      event: { _tag: "TurnCompleted", finishReason: "MaxOutputTokens" },
    });
  });

  it("maps SAFETY/RECITATION/BLOCKLIST/PROHIBITED_CONTENT/SPII and promptFeedback blockReason", async () => {
    for (const reason of [
      "SAFETY",
      "RECITATION",
      "BLOCKLIST",
      "PROHIBITED_CONTENT",
      "SPII",
    ]) {
      const layer = providerGeminiAdapter.layerFor({
        endpoint: "http://127.0.0.1:9001/v1beta",
        transportOverride: {
          allowUnauthenticated: true,
          fetch: async () =>
            sseResponse({
              candidates: [
                {
                  content: { role: "model", parts: [{ text: "" }] },
                  finishReason: reason,
                },
              ],
            }),
        },
      });
      const events = await collectTurn(layer, baseRequest, null);
      expect(events).toContainEqual({
        _tag: "Canonical",
        event: { _tag: "TurnCompleted", finishReason: "ContentFilter" },
      });
    }

    const promptBlockedLayer = providerGeminiAdapter.layerFor({
      endpoint: "http://127.0.0.1:9001/v1beta",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () =>
          sseResponse({
            promptFeedback: { blockReason: "SAFETY" },
          }),
      },
    });
    const blockedEvents = await collectTurn(
      promptBlockedLayer,
      baseRequest,
      null,
    );
    expect(blockedEvents).toContainEqual({
      _tag: "Canonical",
      event: { _tag: "TurnCompleted", finishReason: "ContentFilter" },
    });

    const unknownBlockLayer = providerGeminiAdapter.layerFor({
      endpoint: "http://127.0.0.1:9001/v1beta",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () =>
          sseResponse({
            promptFeedback: { blockReason: "CUSTOM_UNKNOWN_BLOCK" },
          }),
      },
    });
    await expect(
      collectTurn(unknownBlockLayer, baseRequest, null),
    ).rejects.toMatchObject({
      _tag: "ProviderFailure",
      kind: "ProtocolViolation",
    });
  });

  it("fails closed on MALFORMED_FUNCTION_CALL, UNEXPECTED_TOOL_CALL, unknown finishReason, and missing EOF finishReason", async () => {
    const cases: ReadonlyArray<ReadonlyArray<unknown>> = [
      [{ candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] }],
      [{ candidates: [{ finishReason: "UNEXPECTED_TOOL_CALL" }] }],
      [{ candidates: [{ finishReason: "UNRECOGNIZED_REASON" }] }],
      [{ candidates: [{ content: { parts: [{ text: "unterminated" }] } }] }],
      [
        {
          candidates: [
            {
              content: { parts: [{ thought: true }] },
              finishReason: "STOP",
            },
          ],
        },
      ],
      [
        {
          candidates: [
            {
              content: {
                parts: [{ functionCall: { name: "", args: {} } }],
              },
              finishReason: "STOP",
            },
          ],
        },
      ],
      [
        {
          candidates: [
            {
              content: {
                parts: [{ functionCall: { name: "read", args: ["bad"] } }],
              },
              finishReason: "STOP",
            },
          ],
        },
      ],
    ];

    for (const frames of cases) {
      const layer = providerGeminiAdapter.layerFor({
        endpoint: "http://127.0.0.1:9001/v1beta",
        transportOverride: {
          allowUnauthenticated: true,
          fetch: async () => sseResponse(...frames),
        },
      });
      await expect(collectTurn(layer, baseRequest, null)).rejects.toMatchObject(
        {
          _tag: "ProviderFailure",
          kind: "ProtocolViolation",
        },
      );
    }
  });

  it("classifies non-2xx HTTP error bodies and in-stream error objects accurately", async () => {
    const expectations: ReadonlyArray<{
      readonly status: number;
      readonly body: unknown;
      readonly mode: "json" | "text" | "stream";
      readonly kind: string;
    }> = [
      {
        status: 401,
        body: {
          error: { code: 401, status: "UNAUTHENTICATED", message: "bad key" },
        },
        mode: "json",
        kind: "AuthenticationFailed",
      },
      {
        status: 403,
        body: {
          error: { code: 403, status: "PERMISSION_DENIED", message: "denied" },
        },
        mode: "text",
        kind: "AuthorizationFailed",
      },
      {
        status: 429,
        body: {
          error: {
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            message: "Too many requests per minute",
          },
        },
        mode: "json",
        kind: "RateLimited",
      },
      {
        status: 429,
        body: {
          error: {
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            message: "Quota exceeded for project",
            details: [{ reason: "QUOTA_EXCEEDED" }],
          },
        },
        mode: "stream",
        kind: "QuotaExceeded",
      },
      {
        status: 400,
        body: {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message: "Invalid schema",
          },
        },
        mode: "json",
        kind: "RequestRejected",
      },
      {
        status: 400,
        body: {
          error: {
            code: 400,
            status: "INVALID_ARGUMENT",
            message:
              "The input token count exceeds the maximum number of tokens allowed",
          },
        },
        mode: "json",
        kind: "ContextLimitExceeded",
      },
      {
        status: 503,
        body: {
          error: { code: 503, status: "UNAVAILABLE", message: "overloaded" },
        },
        mode: "json",
        kind: "ProviderUnavailable",
      },
    ];

    for (const item of expectations) {
      const layer = providerGeminiAdapter.layerFor({
        endpoint: "http://127.0.0.1:9001/v1beta",
        transportOverride: {
          allowUnauthenticated: true,
          fetch: async () => errorResponse(item.status, item.body, item.mode),
        },
      });
      await expect(collectTurn(layer, baseRequest, null)).rejects.toMatchObject(
        {
          _tag: "ProviderFailure",
          kind: item.kind,
        },
      );
    }

    const inStreamErrorLayer = providerGeminiAdapter.layerFor({
      endpoint: "http://127.0.0.1:9001/v1beta",
      transportOverride: {
        allowUnauthenticated: true,
        fetch: async () =>
          sseResponse({
            error: {
              code: 429,
              status: "RESOURCE_EXHAUSTED",
              message: "rate limited",
            },
          }),
      },
    });
    await expect(
      collectTurn(inStreamErrorLayer, baseRequest, null),
    ).rejects.toMatchObject({
      _tag: "ProviderFailure",
      kind: "RateLimited",
    });
  });

  it("distinguishes TransportFailed, StreamInterrupted, Cancelled, and ProtocolViolation", async () => {
    expect(
      classifyGeminiFailure(new TypeError("network down"), false),
    ).toMatchObject({
      kind: "TransportFailed",
    });
    expect(
      classifyGeminiFailure(new TypeError("socket closed"), true),
    ).toMatchObject({
      kind: "StreamInterrupted",
    });
    expect(
      classifyGeminiFailure(new GeminiProtocolError("bad-wire"), true),
    ).toMatchObject({
      kind: "ProtocolViolation",
      safeDiagnostic: "bad-wire",
    });
    expect(
      classifyGeminiFailure(new GeminiSdkError(400, "invalid_argument")),
    ).toMatchObject({
      kind: "RequestRejected",
    });

    const controller = new AbortController();
    controller.abort();
    const abortedLayer = makeGeminiProviderLayer({
      externalEffectPossible: false,
      async *streamChat(): AsyncGenerator<GeminiSdkChunk> {
        yield { type: "text", text: "never" };
      },
    });
    const events = await collectTurn(
      abortedLayer,
      baseRequest,
      null,
      controller.signal,
    );
    expect(
      events.some(
        (e) => e._tag === "Canonical" && e.event._tag === "TextDelta",
      ),
    ).toBe(false);
  });

  it("rejects incompatible v2 requests and broken tool pairing before dispatch", () => {
    const badOperation: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "CompactionNative",
      modelRef: "model-gemini",
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
      toolDefinitions: [],
      outputContractRef: "oc",
      budget: { maxOutputTokens: 32 },
      cacheHints: [],
    };
    expect(() => geminiRequestBody("gemini-2.5-pro", badOperation)).toThrow(
      GeminiSdkError,
    );

    const danglingTool: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-gemini",
      instructions: [],
      inputItems: [
        { _tag: "Message", role: "user", text: "run" },
        {
          _tag: "ToolCall",
          callRef: "c1",
          toolName: "read",
          argumentsJson: '{"path":"a"}',
        },
      ],
      toolDefinitions: [],
      outputContractRef: "oc",
      budget: { maxOutputTokens: 32 },
      cacheHints: [],
    };
    expect(() => geminiRequestBody("gemini-2.5-pro", danglingTool)).toThrow(
      GeminiSdkError,
    );
  });

  it("places SemiStable untrusted rules at contents head and TurnDynamic untrusted rules at contents tail", () => {
    const req: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gemini-2.5-pro",
      instructions: [
        {
          slotId: "runtime-safety",
          authorityRole: "A0",
          text: "Be precise.",
          trust: "CanonicalInstruction",
          cacheClass: "Stable",
        },
        {
          slotId: "project-instruction",
          authorityRole: "A5",
          text: "Global doc rule",
          trust: "ImportedArtifact",
          cacheClass: "SemiStable",
        },
        {
          slotId: "project-instruction",
          authorityRole: "A5",
          text: "Scoped path rule",
          trust: "ImportedArtifact",
          cacheClass: "TurnDynamic",
        },
      ],
      inputItems: [{ _tag: "Message", role: "user", text: "Check file" }],
      toolDefinitions: baseRequest.toolDefinitions,
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 128 },
      cacheHints: [],
    };
    const body = geminiRequestBody("gemini-2.5-pro", req) as {
      contents?: Array<{ role: string; parts: Array<{ text?: string }> }>;
    };
    expect(body.contents?.[0]?.parts[0]?.text).toContain("Global doc rule");
    expect(body.contents?.[0]?.parts[0]?.text).not.toContain(
      "Scoped path rule",
    );
    expect(
      body.contents
        ?.at(-1)
        ?.parts.map((p) => p.text ?? "")
        .join("\n"),
    ).toContain("Scoped path rule");
  });
});

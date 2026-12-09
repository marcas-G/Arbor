import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderTurnId, parse } from "@arbor/domain";
import {
  canonicalUsageOfEvent,
  type PortableModelRequest,
  type PortableModelRequestV2,
  ProviderPort,
  SecretMaterial,
} from "@arbor/ports";
import { Effect, type Layer, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AnthropicFetch,
  type AnthropicFetchResponse,
  AnthropicMessagesFetchClient,
  AnthropicProtocolError,
  AnthropicProviderLive,
  type AnthropicSdkChunk,
  AnthropicSdkError,
  anthropicEndpointOf,
  anthropicRequestBody,
  classifyAnthropicFailure,
  makeAnthropicProviderLayer,
  providerAnthropicAdapter,
} from "../src/index.js";

const TURN_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
);

const baseRequest: PortableModelRequest = {
  modelRef: "claude-sonnet-4-5",
  instructions: [
    { slotId: "runtime-safety", authorityRole: "A0", text: "Be accurate." },
  ],
  messages: [{ role: "user", text: "What is 2 + 2?" }],
  toolDefinitions: [
    {
      name: "read",
      description: "Read a bounded file.",
      schemaJson: '{"type":"object","properties":{"path":{"type":"string"}}}',
    },
  ],
  outputContractRef: "agent-directive-v1",
  budget: { maxOutputTokens: 4096 },
  cacheHints: [],
};

const sseResponse = (
  frames: ReadonlyArray<{ readonly event?: string; readonly data: unknown }>,
  chunkSize = Number.POSITIVE_INFINITY,
): AnthropicFetchResponse => {
  const raw = frames
    .map((frame) => {
      const eventPrefix =
        frame.event === undefined ? "" : `event: ${frame.event}\n`;
      const dataStr =
        typeof frame.data === "string"
          ? frame.data
          : JSON.stringify(frame.data);
      return `${eventPrefix}data: ${dataStr}\n\n`;
    })
    .join("");
  const bytes = new TextEncoder().encode(raw);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(bytes.slice(i, i + chunkSize));
  }
  let pos = 0;
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts[pos++];
        if (part === undefined) controller.close();
        else controller.enqueue(part);
      },
    }),
  };
};

const collectChunks = async (
  client: ReturnType<typeof AnthropicMessagesFetchClient>,
  request: PortableModelRequest = baseRequest,
  secretMaterial: SecretMaterial | null = SecretMaterial.of("sk-ant-test"),
): Promise<ReadonlyArray<AnthropicSdkChunk>> => {
  const result: AnthropicSdkChunk[] = [];
  for await (const chunk of client.streamChat({
    modelRef: request.modelRef,
    request,
    context: {
      providerTurnId: TURN_ID,
      attemptNo: 0,
      ...(secretMaterial !== null ? { secretMaterial } : {}),
      cancellationSignal: new AbortController().signal,
      turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
    },
  })) {
    result.push(chunk);
  }
  return result;
};

const runTurnEvents = (
  layer: Layer.Layer<ProviderPort>,
  secretMaterial?: SecretMaterial,
  signal?: AbortSignal,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const port = yield* ProviderPort;
      return yield* Stream.runCollect(
        port.runTurn({
          request: baseRequest,
          context: {
            providerTurnId: TURN_ID,
            attemptNo: 0,
            ...(secretMaterial !== undefined ? { secretMaterial } : {}),
            cancellationSignal: signal ?? new AbortController().signal,
            turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
          },
        }),
      );
    }).pipe(Effect.provide(layer)),
  );

const runTurnFailure = (
  layer: Layer.Layer<ProviderPort>,
  secretMaterial?: SecretMaterial,
  signal?: AbortSignal,
) =>
  Effect.runPromise(
    Effect.flip(
      Effect.gen(function* () {
        const port = yield* ProviderPort;
        return yield* Stream.runCollect(
          port.runTurn({
            request: baseRequest,
            context: {
              providerTurnId: TURN_ID,
              attemptNo: 0,
              ...(secretMaterial !== undefined ? { secretMaterial } : {}),
              cancellationSignal: signal ?? new AbortController().signal,
              turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
            },
          }),
        );
      }).pipe(Effect.provide(layer)),
    ),
  );

describe("Anthropic Messages endpoint and adapter contract", () => {
  it("normalizes baseUrl across root, /v1, and /v1/messages", () => {
    expect(anthropicEndpointOf("https://api.anthropic.com")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(anthropicEndpointOf("https://api.anthropic.com/")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(anthropicEndpointOf("https://api.anthropic.com/v1")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(anthropicEndpointOf("https://api.anthropic.com/v1/")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
    expect(anthropicEndpointOf("https://api.anthropic.com/v1/messages")).toBe(
      "https://api.anthropic.com/v1/messages",
    );
  });

  it("declares the exact ProtocolAdapter profile for anthropic-messages", () => {
    expect(providerAnthropicAdapter.adapterId).toBe("provider-anthropic");
    expect(providerAnthropicAdapter.profile).toEqual({
      protocolFamily: "anthropic-messages",
      authMode: { _tag: "BearerSecret" },
      capabilityFlags: {
        reportsCacheTokens: true,
        supportsContinuation: false,
        streamsDeltas: true,
      },
      failureTaxonomy: "phase1-v2",
    });
  });

  it("sends x-api-key and anthropic-version headers and omits externalEffectPossible on loopback", async () => {
    let observedUrl = "";
    let observedHeaders: Readonly<Record<string, string>> | undefined;
    const client = AnthropicMessagesFetchClient({
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "claude-sonnet-4-5",
      fetch: async (url, init) => {
        observedUrl = url;
        observedHeaders = init.headers;
        return sseResponse([
          {
            event: "message_start",
            data: {
              type: "message_start",
              message: { usage: { input_tokens: 10, output_tokens: 1 } },
            },
          },
          {
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
          },
          {
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "4" },
            },
          },
          {
            event: "content_block_stop",
            data: { type: "content_block_stop", index: 0 },
          },
          {
            event: "message_delta",
            data: {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 3 },
            },
          },
          { event: "message_stop", data: { type: "message_stop" } },
        ]);
      },
    });
    expect(client.externalEffectPossible).toBe(false);
    const chunks = await collectChunks(client);
    expect(observedUrl).toBe("http://127.0.0.1:8080/v1/messages");
    expect(observedHeaders).toMatchObject({
      "x-api-key": "sk-ant-test",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      accept: "text/event-stream",
    });
    expect(chunks).toEqual([
      { type: "response_started" },
      { type: "text", text: "4" },
      { type: "usage", inputTokens: 10, outputTokens: 3 },
      { type: "completed", finishReason: "end_turn" },
    ]);
  });

  it("fails closed with AuthenticationFailed when credential is absent without allowUnauthenticated", async () => {
    const failure = await runTurnFailure(
      providerAnthropicAdapter.layerFor({
        endpoint: "https://api.anthropic.com",
        transportOverride: {
          fetch: (async () => {
            throw new Error("should not call fetch");
          }) as AnthropicFetch,
        },
      }),
    );
    expect(failure.kind).toBe("AuthenticationFailed");
  });
});

describe("Anthropic request lowering and validation", () => {
  it("coalesces consecutive same-role items and lowers system, tools, and thinking", () => {
    const req: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [
        { slotId: "a", authorityRole: "A0", text: "System A." },
        { slotId: "b", authorityRole: "A1", text: "System B." },
      ],
      inputItems: [
        { _tag: "Message", role: "system", text: "Summary checkpoint." },
        { _tag: "Message", role: "user", text: "First user line" },
        {
          _tag: "ContextUpdate",
          sourceRef: "workspace",
          revision: 3,
          updateKind: "Replace",
          text: "Updated files",
        },
        { _tag: "Message", role: "assistant", text: "Checking now." },
        {
          _tag: "ToolCall",
          callRef: "toolu_1",
          toolName: "read",
          argumentsJson: '{"path":"a.ts"}',
        },
        {
          _tag: "ToolResult",
          callRef: "toolu_1",
          toolName: "read",
          status: "Failed",
          outputText: "not found",
          observationRef: "obs-1",
          artifactRefs: [],
          truncated: false,
        },
        { _tag: "Message", role: "user", text: "Try b.ts instead" },
      ],
      toolDefinitions: baseRequest.toolDefinitions,
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 8192 },
      cacheHints: [],
    };
    const body = anthropicRequestBody("claude-sonnet-4-5", req, {
      dialect: "anthropic" as never,
      effort: "high",
      enabled: true,
    });
    expect(body.system).toEqual([
      {
        type: "text",
        text: "System A.\n\nSystem B.\n\nSummary checkpoint.",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(body.max_tokens).toBe(8192);
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 6144 });
    expect(body.tools).toEqual([
      {
        name: "read",
        description: "Read a bounded file.",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" } },
        },
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "First user line" },
          {
            type: "text",
            text: "[Context Replace workspace@3]\nUpdated files",
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking now." },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "read",
            input: { path: "a.ts" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: "[Failed] not found",
            is_error: true,
          },
          {
            type: "text",
            text: "Try b.ts instead",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  it("supports disabled thinking config and enabled=true fallback without dialect=anthropic", () => {
    const disabled = anthropicRequestBody("claude-sonnet-4-5", baseRequest, {
      dialect: "anthropic" as never,
      enabled: false,
    });
    expect(disabled.thinking).toEqual({ type: "disabled" });

    const enabledOnly = anthropicRequestBody("claude-sonnet-4-5", baseRequest, {
      dialect: "openai",
      enabled: true,
    });
    expect(enabledOnly.thinking).toEqual({
      type: "enabled",
      budget_tokens: 3072,
    });

    const unrelatedDisabled = anthropicRequestBody(
      "claude-sonnet-4-5",
      baseRequest,
      {
        dialect: "qwen",
        enabled: false,
      },
    );
    expect(unrelatedDisabled).not.toHaveProperty("thinking");
  });

  it("rejects dangling tool calls, unpaired tool results, and intervening assistant turns with RequestRejected", () => {
    const dangling: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [],
      inputItems: [
        { _tag: "Message", role: "user", text: "hi" },
        {
          _tag: "ToolCall",
          callRef: "toolu_dangling",
          toolName: "read",
          argumentsJson: '{"path":"a.ts"}',
        },
      ],
      toolDefinitions: [],
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    };
    expect(() =>
      anthropicRequestBody("claude-sonnet-4-5", dangling),
    ).toThrowError(AnthropicSdkError);
    try {
      anthropicRequestBody("claude-sonnet-4-5", dangling);
    } catch (error) {
      expect(classifyAnthropicFailure(error).kind).toBe("RequestRejected");
    }

    const interveningAssistant: PortableModelRequestV2 = {
      ...dangling,
      inputItems: [
        { _tag: "Message", role: "user", text: "hi" },
        {
          _tag: "ToolCall",
          callRef: "toolu_1",
          toolName: "read",
          argumentsJson: '{"path":"a.ts"}',
        },
        { _tag: "Message", role: "user", text: "interrupt" },
        { _tag: "Message", role: "assistant", text: "another turn" },
        {
          _tag: "ToolResult",
          callRef: "toolu_1",
          toolName: "read",
          status: "Succeeded",
          outputText: "ok",
          observationRef: "obs-1",
          artifactRefs: [],
          truncated: false,
        },
      ],
    };
    try {
      anthropicRequestBody("claude-sonnet-4-5", interveningAssistant);
      expect.unreachable("expected pairing failure");
    } catch (error) {
      expect(classifyAnthropicFailure(error).kind).toBe("RequestRejected");
    }
  });
});

describe("Anthropic SSE parsing, usage, and error taxonomy", () => {
  it("handles 1-byte chunking, ping events, cache tokens, and open-ended message_stop cancellation", async () => {
    let cancelled = false;
    const raw =
      'event: ping\ndata: {"type":"ping"}\n\n' +
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":80,"cache_creation_input_tokens":20,"output_tokens":1}}}\n\n' +
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello "}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic"}}\n\n' +
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"pause_turn"},"usage":{"output_tokens":12}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    const bytes = new TextEncoder().encode(raw);
    let idx = 0;
    const client = AnthropicMessagesFetchClient({
      baseUrl: "https://api.anthropic.com",
      fetch: async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (idx < bytes.length) {
              controller.enqueue(Uint8Array.of(bytes[idx++] as number));
            }
          },
          cancel() {
            cancelled = true;
          },
        }),
      }),
    });
    const chunks = await collectChunks(client);
    expect(cancelled).toBe(true);
    expect(chunks).toEqual([
      { type: "response_started" },
      { type: "activity_heartbeat" },
      { type: "text", text: "Hello " },
      { type: "text", text: "Anthropic" },
      {
        type: "usage",
        inputTokens: 100,
        outputTokens: 12,
        cacheReadTokens: 80,
        cacheWriteTokens: 20,
      },
      { type: "completed", finishReason: "pause_turn" },
    ]);
    const usageChunk = chunks.find((c) => c.type === "usage");
    expect(usageChunk).toBeDefined();
    if (usageChunk?.type === "usage") {
      expect(
        canonicalUsageOfEvent({
          _tag: "UsageReported",
          inputTokens: usageChunk.inputTokens,
          outputTokens: usageChunk.outputTokens,
          ...(usageChunk.cacheReadTokens !== undefined
            ? { cacheReadTokens: usageChunk.cacheReadTokens }
            : {}),
          ...(usageChunk.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: usageChunk.cacheWriteTokens }
            : {}),
        }),
      ).toEqual({
        inputTokens: 100,
        outputTokens: 12,
        reasoningTokens: null,
        cacheReadTokens: 80,
        cacheWriteTokens: 20,
      });
    }
  });

  it("maps all stop_reasons and fails closed on protocol violations", async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["end_turn", "Stop"],
      ["stop_sequence", "Stop"],
      ["pause_turn", "Stop"],
      ["max_tokens", "MaxOutputTokens"],
      ["tool_use", "ToolCall"],
      ["refusal", "ContentFilter"],
    ];
    for (const [wireReason, canonicalReason] of cases) {
      const events = await runTurnEvents(
        makeAnthropicProviderLayer({
          baseUrl: "http://127.0.0.1:9000",
          allowUnauthenticated: true,
          fetch: async () =>
            sseResponse([
              {
                event: "message_start",
                data: {
                  type: "message_start",
                  message: { usage: { input_tokens: 1, output_tokens: 1 } },
                },
              },
              {
                event: "content_block_start",
                data: {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                },
              },
              {
                event: "content_block_delta",
                data: {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "ok" },
                },
              },
              {
                event: "content_block_stop",
                data: { type: "content_block_stop", index: 0 },
              },
              {
                event: "message_delta",
                data: {
                  type: "message_delta",
                  delta: { stop_reason: wireReason },
                  usage: { output_tokens: 2 },
                },
              },
              { event: "message_stop", data: { type: "message_stop" } },
            ]),
        }),
      );
      const completed = [...events].find(
        (e) => e._tag === "Canonical" && e.event._tag === "TurnCompleted",
      );
      expect(completed).toEqual({
        _tag: "Canonical",
        event: { _tag: "TurnCompleted", finishReason: canonicalReason },
      });
    }

    const protocolFailures: ReadonlyArray<
      ReadonlyArray<{ readonly event?: string; readonly data: unknown }>
    > = [
      // Unknown content block type
      [
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "server_tool_use", id: "1" },
          },
        },
      ],
      // Thinking block without signature
      [
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "secret" },
          },
        },
        {
          event: "content_block_stop",
          data: { type: "content_block_stop", index: 0 },
        },
      ],
      // Truncated tool_use JSON
      [
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "toolu_1",
              name: "read",
              input: {},
            },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"path":' },
          },
        },
        {
          event: "content_block_stop",
          data: { type: "content_block_stop", index: 0 },
        },
      ],
      // Unknown stop_reason
      [
        {
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "unexpected_reason" },
          },
        },
      ],
      // EOF before message_stop
      [
        {
          event: "message_start",
          data: {
            type: "message_start",
            message: { usage: { input_tokens: 1, output_tokens: 1 } },
          },
        },
        {
          event: "message_delta",
          data: {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
          },
        },
      ],
    ];

    for (const frames of protocolFailures) {
      const client = AnthropicMessagesFetchClient({
        baseUrl: "https://api.anthropic.com",
        fetch: async () => sseResponse(frames),
      });
      await expect(collectChunks(client)).rejects.toThrowError(
        AnthropicProtocolError,
      );
      const failure = await runTurnFailure(
        AnthropicProviderLive(client),
        SecretMaterial.of("sk-ant-test"),
      );
      expect(failure.kind).toBe("ProtocolViolation");
    }
  });

  it("keeps Stable system instructions cached, moves TurnDynamic system text into an uncached trailing system block, and appends TurnDynamic untrusted rules to tail", () => {
    const req: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [
        {
          slotId: "runtime-safety",
          authorityRole: "A0",
          text: "Stable safety",
          trust: "CanonicalInstruction",
          cacheClass: "Stable",
        },
        {
          slotId: "project-instruction",
          authorityRole: "A5",
          text: "Global repo rule",
          trust: "ImportedArtifact",
          cacheClass: "SemiStable",
        },
        {
          slotId: "project-instruction",
          authorityRole: "A5",
          text: "Scoped web rule",
          trust: "ImportedArtifact",
          cacheClass: "TurnDynamic",
        },
        {
          slotId: "dynamic-notice",
          authorityRole: "A3",
          text: "Dynamic warning",
          trust: "CanonicalInstruction",
          cacheClass: "TurnDynamic",
        },
      ],
      inputItems: [{ _tag: "Message", role: "user", text: "Check App.tsx" }],
      toolDefinitions: baseRequest.toolDefinitions,
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    };

    const body = anthropicRequestBody("claude-sonnet-4-5", req) as {
      system?: Array<{ text: string; cache_control?: unknown }>;
      messages?: Array<{ role: string; content: Array<{ text?: string }> }>;
    };
    expect(body.system).toHaveLength(2);
    expect(body.system?.[0]?.text).toBe("Stable safety");
    expect(body.system?.[0]?.cache_control).toEqual({ type: "ephemeral" });
    expect(body.system?.[1]?.text).toBe("Dynamic warning");
    expect(body.system?.[1]?.cache_control).toBeUndefined();
    expect(body.messages?.[0]?.content[0]?.text).toContain("Global repo rule");
    expect(body.messages?.[0]?.content[0]?.text).not.toContain(
      "Scoped web rule",
    );
    const tailText = body.messages
      ?.at(-1)
      ?.content.map((c) => c.text ?? "")
      .join("\n");
    expect(tailText).toContain("Scoped web rule");
  });
});

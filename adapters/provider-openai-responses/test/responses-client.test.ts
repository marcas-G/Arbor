import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { type PortableModelRequestV2, ProviderPort } from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  classifyOpenAIResponsesFailure,
  makeOpenAIResponsesProviderLayer,
  OpenAIResponsesFetchClient,
  OpenAIResponsesProviderLive,
  openAIResponsesEndpointOf,
  openAIResponsesRequestBody,
  providerOpenaiResponsesAdapter,
} from "../src/index.js";
import {
  baseRequest,
  byteChunkedSseResponse,
  collectChunks,
  encodeSse,
  openEndedSseResponse,
  runTurnCanonical,
  runTurnFailure,
  type SseFrame,
  sseResponse,
  TURN_ID,
} from "./responses-test-support.js";

describe("OpenAI Responses adapter", () => {
  it("exposes expected protocol adapter metadata", () => {
    expect(providerOpenaiResponsesAdapter.adapterId).toBe(
      "provider-openai-responses",
    );
    expect(providerOpenaiResponsesAdapter.profile).toEqual({
      protocolFamily: "openai-responses",
      authMode: { _tag: "BearerSecret" },
      capabilityFlags: {
        reportsCacheTokens: true,
        supportsContinuation: false,
        streamsDeltas: true,
      },
      failureTaxonomy: "phase1-v2",
    });
  });

  it("normalizes /responses endpoint URLs without duplicating suffix", () => {
    expect(openAIResponsesEndpointOf("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/responses",
    );
    expect(openAIResponsesEndpointOf("https://api.openai.com/v1/")).toBe(
      "https://api.openai.com/v1/responses",
    );
    expect(
      openAIResponsesEndpointOf("https://api.openai.com/v1/responses"),
    ).toBe("https://api.openai.com/v1/responses");
  });

  it("renders top-level instructions, flat tools, reasoning controls, and input items", () => {
    const req: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gpt-5",
      instructions: baseRequest.instructions,
      inputItems: [
        {
          _tag: "ContextUpdate",
          sourceRef: "workspace",
          revision: 3,
          updateKind: "Replace",
          text: "Updated files",
        },
        { _tag: "Message", role: "user", text: "Inspect main.ts" },
        {
          _tag: "ToolCall",
          callRef: "call_1",
          toolName: "read",
          argumentsJson: '{"path":"main.ts"}',
        },
        {
          _tag: "ToolResult",
          callRef: "call_1",
          toolName: "read",
          status: "Succeeded",
          outputText: "export const x = 1;",
          observationRef: "obs_1",
          artifactRefs: [],
          truncated: false,
        },
      ],
      toolDefinitions: baseRequest.toolDefinitions,
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 512 },
      cacheHints: [],
    };

    const body = openAIResponsesRequestBody("gpt-5", req, {
      dialect: "openai",
      effort: "high",
    });
    expect(body).toEqual({
      model: "gpt-5",
      instructions: "Be accurate.\n\nStay concise.",
      input: [
        {
          type: "message",
          role: "developer",
          content: "[Context Replace workspace@3]\nUpdated files",
        },
        { type: "message", role: "user", content: "Inspect main.ts" },
        {
          type: "function_call",
          call_id: "call_1",
          name: "read",
          arguments: '{"path":"main.ts"}',
        },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: "export const x = 1;",
        },
      ],
      max_output_tokens: 512,
      stream: true,
      tools: [
        {
          type: "function",
          name: "read",
          description: "Read a bounded file.",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ],
      reasoning: { effort: "high", summary: "auto" },
      include: ["reasoning.encrypted_content"],
    });

    const disabled = openAIResponsesRequestBody("gpt-5", req, {
      dialect: "openai",
      effort: "none",
    });
    expect(disabled).not.toHaveProperty("reasoning");
    expect(disabled).not.toHaveProperty("include");
  });

  it("sends Bearer auth, parses text deltas, usage with cached/reasoning tokens, and completes", async () => {
    let observedUrl = "";
    let observedHeaders: Readonly<Record<string, string>> | undefined;
    let observedBody: Record<string, unknown> | undefined;

    const events = await runTurnCanonical(
      async (url, init) => {
        observedUrl = url;
        observedHeaders = init.headers;
        observedBody = JSON.parse(init.body) as Record<string, unknown>;
        return sseResponse([
          { event: "response.created", data: { type: "response.created" } },
          {
            event: "response.output_text.delta",
            data: {
              type: "response.output_text.delta",
              output_index: 0,
              delta: "4",
            },
          },
          {
            event: "response.completed",
            data: {
              type: "response.completed",
              response: {
                usage: {
                  input_tokens: 20,
                  output_tokens: 8,
                  input_tokens_details: { cached_tokens: 12 },
                  output_tokens_details: { reasoning_tokens: 3 },
                },
              },
            },
          },
        ]);
      },
      { reasoning: { dialect: "openai", effort: "medium" } },
    );

    expect(observedUrl).toBe("https://api.openai.com/v1/responses");
    expect(observedHeaders?.authorization).toBe("Bearer test-only-key");
    expect(observedBody?.model).toBe("gpt-5-live");
    expect(observedBody?.include).toEqual(["reasoning.encrypted_content"]);
    expect(events).toEqual([
      {
        _tag: "TurnStarted",
        providerTurnId: TURN_ID,
        attemptNo: 0,
        modelRef: "gpt-5",
      },
      { _tag: "TextDelta", text: "4" },
      {
        _tag: "UsageReported",
        inputTokens: 8,
        outputTokens: 8,
        reasoningTokens: 3,
        cacheReadTokens: 12,
      },
      { _tag: "TurnCompleted", finishReason: "Stop" },
    ]);
  });

  it("handles arbitrary byte-level SSE chunking and settles open-ended HTTP streams", async () => {
    const frames: ReadonlyArray<SseFrame> = [
      { event: "response.created", data: { type: "response.created" } },
      {
        event: "response.output_text.delta",
        data: {
          type: "response.output_text.delta",
          output_index: 0,
          delta: "byte-safe",
        },
      },
      { event: "response.completed", data: { type: "response.completed" } },
    ];
    const byteClient = OpenAIResponsesFetchClient({
      baseUrl: "http://127.0.0.1:8080/v1",
      allowUnauthenticated: true,
      fetch: async () => byteChunkedSseResponse(frames),
    });
    expect(byteClient.externalEffectPossible).toBe(false);
    await expect(collectChunks(byteClient, null)).resolves.toEqual([
      { type: "response_started" },
      { type: "response_started" },
      { type: "text", text: "byte-safe" },
      { type: "completed", finishReason: "stop" },
    ]);

    const openEnded = openEndedSseResponse(frames);
    const openClient = OpenAIResponsesFetchClient({
      baseUrl: "https://api.openai.com/v1",
      fetch: async () => openEnded.response,
    });
    expect(openClient.externalEffectPossible).toBe(true);
    await expect(collectChunks(openClient)).resolves.toEqual([
      { type: "response_started" },
      { type: "response_started" },
      { type: "text", text: "byte-safe" },
      { type: "completed", finishReason: "stop" },
    ]);
    expect(openEnded.wasCancelled()).toBe(true);
  });

  it("reassembles parallel streamed function_call items without cross-talk", async () => {
    const events = await runTurnCanonical(async () =>
      sseResponse([
        {
          event: "response.output_item.added",
          data: {
            type: "response.output_item.added",
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_0",
              call_id: "call_a",
              name: "read",
              arguments: "",
            },
          },
        },
        {
          event: "response.output_item.added",
          data: {
            type: "response.output_item.added",
            output_index: 1,
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_b",
              name: "list",
              arguments: "",
            },
          },
        },
        {
          event: "response.function_call_arguments.delta",
          data: {
            type: "response.function_call_arguments.delta",
            output_index: 0,
            item_id: "fc_0",
            delta: '{"path":',
          },
        },
        {
          event: "response.function_call_arguments.delta",
          data: {
            type: "response.function_call_arguments.delta",
            output_index: 1,
            item_id: "fc_1",
            delta: '{"dir":"src"}',
          },
        },
        {
          event: "response.function_call_arguments.delta",
          data: {
            type: "response.function_call_arguments.delta",
            output_index: 0,
            item_id: "fc_0",
            delta: '"a.ts"}',
          },
        },
        {
          event: "response.output_item.done",
          data: {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_0",
              call_id: "call_a",
              name: "read",
              arguments: '{"path":"a.ts"}',
            },
          },
        },
        {
          event: "response.output_item.done",
          data: {
            type: "response.output_item.done",
            output_index: 1,
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_b",
              name: "list",
              arguments: '{"dir":"src"}',
            },
          },
        },
        { event: "response.completed", data: { type: "response.completed" } },
      ]),
    );

    expect(events.filter((e) => e._tag === "ToolCallProposed")).toEqual([
      {
        _tag: "ToolCallProposed",
        callRef: "call_a",
        toolName: "read",
        argumentsJson: '{"path":"a.ts"}',
      },
      {
        _tag: "ToolCallProposed",
        callRef: "call_b",
        toolName: "list",
        argumentsJson: '{"dir":"src"}',
      },
    ]);
    expect(events.at(-1)).toEqual({
      _tag: "TurnCompleted",
      finishReason: "ToolCall",
    });
  });

  it("maps response.incomplete max_output_tokens and content_filter and fails closed on unknown reasons", async () => {
    const maxTokensEvents = await runTurnCanonical(async () =>
      sseResponse([
        {
          event: "response.incomplete",
          data: {
            type: "response.incomplete",
            response: { incomplete_details: { reason: "max_output_tokens" } },
          },
        },
      ]),
    );
    expect(maxTokensEvents.at(-1)).toEqual({
      _tag: "TurnCompleted",
      finishReason: "MaxOutputTokens",
    });

    const filteredEvents = await runTurnCanonical(async () =>
      sseResponse([
        {
          event: "response.incomplete",
          data: {
            type: "response.incomplete",
            response: { incomplete_details: { reason: "content_filter" } },
          },
        },
      ]),
    );
    expect(filteredEvents.at(-1)).toEqual({
      _tag: "TurnCompleted",
      finishReason: "ContentFilter",
    });

    const unknownReasonFailure = await runTurnFailure(async () =>
      sseResponse([
        {
          event: "response.incomplete",
          data: {
            type: "response.incomplete",
            response: { incomplete_details: { reason: "mystery_reason" } },
          },
        },
      ]),
    );
    expect(unknownReasonFailure.kind).toBe("ProtocolViolation");
  });

  it("fails closed with ProtocolViolation on truncated tool JSON, unclosed calls, incomplete reasoning, malformed SSE, and premature EOF", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly bodyText: string;
    }> = [
      {
        label: "truncated tool JSON",
        bodyText: encodeSse([
          {
            event: "response.output_item.added",
            data: {
              type: "response.output_item.added",
              output_index: 0,
              item: {
                type: "function_call",
                id: "fc_1",
                call_id: "call_1",
                name: "read",
              },
            },
          },
          {
            event: "response.function_call_arguments.delta",
            data: {
              type: "response.function_call_arguments.delta",
              output_index: 0,
              delta: '{"path":',
            },
          },
          {
            event: "response.output_item.done",
            data: {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                type: "function_call",
                id: "fc_1",
                call_id: "call_1",
                name: "read",
                arguments: '{"path":',
              },
            },
          },
          { event: "response.completed", data: { type: "response.completed" } },
        ]),
      },
      {
        label: "unclosed tool call at response.completed",
        bodyText: encodeSse([
          {
            event: "response.output_item.added",
            data: {
              type: "response.output_item.added",
              output_index: 0,
              item: {
                type: "function_call",
                id: "fc_1",
                call_id: "call_1",
                name: "read",
              },
            },
          },
          { event: "response.completed", data: { type: "response.completed" } },
        ]),
      },
      {
        label: "incomplete reasoning item",
        bodyText: encodeSse([
          {
            event: "response.output_item.done",
            data: {
              type: "response.output_item.done",
              output_index: 0,
              item: { type: "reasoning", id: "rs_1" },
            },
          },
          { event: "response.completed", data: { type: "response.completed" } },
        ]),
      },
      {
        label: "malformed SSE JSON",
        bodyText: "event: response.output_text.delta\ndata: {not-json\n\n",
      },
      {
        label: "EOF before terminal event",
        bodyText: encodeSse([
          {
            event: "response.output_text.delta",
            data: {
              type: "response.output_text.delta",
              output_index: 0,
              delta: "hi",
            },
          },
        ]),
      },
    ];

    for (const testCase of cases) {
      const failure = await runTurnFailure(async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(testCase.bodyText));
            controller.close();
          },
        }),
      }));
      expect(failure.kind, testCase.label).toBe("ProtocolViolation");
    }
  });

  it("classifies non-2xx HTTP error JSON codes and status fallbacks accurately", async () => {
    const cases: ReadonlyArray<{
      readonly status: number;
      readonly error?: Record<string, string>;
      readonly expected: string;
    }> = [
      {
        status: 429,
        error: { code: "insufficient_quota", type: "insufficient_quota" },
        expected: "QuotaExceeded",
      },
      {
        status: 429,
        error: { code: "rate_limit_exceeded", type: "rate_limit_exceeded" },
        expected: "RateLimited",
      },
      { status: 429, expected: "RateLimited" },
      {
        status: 400,
        error: {
          code: "context_length_exceeded",
          type: "invalid_request_error",
        },
        expected: "ContextLimitExceeded",
      },
      { status: 400, expected: "RequestRejected" },
      { status: 422, expected: "RequestRejected" },
      { status: 401, expected: "AuthenticationFailed" },
      { status: 403, expected: "AuthorizationFailed" },
      { status: 500, expected: "ProviderUnavailable" },
      { status: 503, expected: "ProviderUnavailable" },
    ];

    for (const testCase of cases) {
      const failure = await runTurnFailure(async () => ({
        ok: false,
        status: testCase.status,
        body: null,
        json: async () =>
          testCase.error !== undefined ? { error: testCase.error } : {},
      }));
      expect(failure.kind).toBe(testCase.expected);
      expect(JSON.stringify(failure)).not.toContain("OpenAIResponsesSdkError");
    }

    const sseFailed = await runTurnFailure(async () =>
      sseResponse([
        {
          event: "response.failed",
          data: {
            type: "response.failed",
            response: {
              error: { code: "context_length_exceeded", message: "too long" },
            },
          },
        },
      ]),
    );
    expect(sseFailed.kind).toBe("ContextLimitExceeded");
  });

  it("fails closed when credential is missing and distinguishes TransportFailed vs StreamInterrupted vs Cancelled", async () => {
    let fetchCalled = false;
    const unauthFailure = await runTurnFailure(
      async () => {
        fetchCalled = true;
        return sseResponse([]);
      },
      { secretMaterial: null },
    );
    expect(unauthFailure.kind).toBe("AuthenticationFailed");
    expect(fetchCalled).toBe(false);

    const transportFailure = await runTurnFailure(async () => {
      throw new TypeError("connect ECONNREFUSED");
    });
    expect(transportFailure.kind).toBe("TransportFailed");

    const streamFailure = await runTurnFailure(async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream<Uint8Array>({
        pull() {
          throw new Error("socket closed");
        },
      }),
    }));
    expect(streamFailure.kind).toBe("StreamInterrupted");

    const controller = new AbortController();
    controller.abort();
    const cancelFailure = await runTurnFailure(
      async (_url, init) => {
        const signal = init.signal as
          | { readonly aborted?: boolean }
          | undefined;
        if (signal?.aborted === true) {
          throw new TypeError("fetch aborted");
        }
        return sseResponse([{ event: "response.completed", data: {} }]);
      },
      { signal: controller.signal },
    );
    expect(cancelFailure.kind).toBe("Cancelled");
  });

  it("supports custom OpenAIResponsesSdkClient transportOverride and makeOpenAIResponsesProviderLayer", async () => {
    const customLayer = providerOpenaiResponsesAdapter.layerFor({
      endpoint: "https://api.openai.com/v1",
      transportOverride: {
        externalEffectPossible: false,
        streamResponse: async function* () {
          yield { type: "response_started" as const };
          yield { type: "text" as const, text: "custom" };
          yield { type: "completed" as const, finishReason: "stop" as const };
        },
      },
    });
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* ProviderPort;
        return yield* Stream.runCollect(
          provider.runTurn({
            request: baseRequest,
            context: {
              providerTurnId: TURN_ID,
              attemptNo: 0,
              cancellationSignal: new AbortController().signal,
              turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
            },
          }),
        );
      }).pipe(Effect.provide(customLayer)),
    );
    expect(Array.from(events)).toContainEqual({
      _tag: "Canonical",
      event: { _tag: "TextDelta", text: "custom" },
    });

    expect(
      makeOpenAIResponsesProviderLayer({
        baseUrl: "http://127.0.0.1:9999/v1",
        allowUnauthenticated: true,
      }),
    ).toBeDefined();
    expect(
      OpenAIResponsesProviderLive({
        externalEffectPossible: false,
        streamResponse: async function* () {
          yield { type: "completed" as const, finishReason: "stop" as const };
        },
      }),
    ).toBeDefined();
    expect(classifyOpenAIResponsesFailure(new Error("boom"), true).kind).toBe(
      "UnknownProviderFailure",
    );
  });

  it("handles DeepSeek/Responses SSE edge cases without spurious ProtocolViolation (authoritative item.arguments, zero-arg completed call, content-only reasoning, whitespace SSE separator)", async () => {
    const rawSse = [
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_ds_1","status":"in_progress","content":[]}} ',
      " ",
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_ds_1","status":"completed","content":[{"type":"reasoning_text","text":"thinking"}]}} ',
      "",
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{\\"path\\":\\"a.ts\\"}"}}',
      "",
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_1","delta":"{\\"path\\":\\"a.ts\\"}"}',
      "",
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","status":"completed","arguments":"{\\"path\\":\\"a.ts\\"}"}}',
      "",
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":2,"item":{"type":"function_call","id":"fc_2","call_id":"call_2","name":"list","arguments":""}}',
      "",
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":2,"item":{"type":"function_call","id":"fc_2","call_id":"call_2","name":"list","status":"completed","arguments":""}}',
      "",
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}',
      "",
      "",
    ].join("\n");

    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* ProviderPort;
        return yield* Stream.runCollect(
          provider.runTurn({
            request: baseRequest,
            context: {
              providerTurnId: TURN_ID,
              attemptNo: 0,
              cancellationSignal: new AbortController().signal,
              turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
            },
          }),
        );
      }).pipe(
        Effect.provide(
          makeOpenAIResponsesProviderLayer({
            baseUrl: "https://api.deepseek.com/v1",
            allowUnauthenticated: true,
            fetch: async () => ({
              ok: true,
              status: 200,
              body: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode(rawSse));
                  controller.close();
                },
              }),
            }),
          }),
        ),
      ),
    );
    const canonical = Array.from(events)
      .filter((event) => event._tag === "Canonical")
      .map((event) => event.event);
    expect(canonical).toContainEqual({
      _tag: "ToolCallProposed",
      callRef: "call_1",
      toolName: "read",
      argumentsJson: '{"path":"a.ts"}',
    });
    expect(canonical).toContainEqual({
      _tag: "ToolCallProposed",
      callRef: "call_2",
      toolName: "list",
      argumentsJson: "{}",
    });
    expect(canonical).toContainEqual({
      _tag: "TurnCompleted",
      finishReason: "ToolCall",
    });
  });

  it("forwards promptCacheKey as prompt_cache_key and places TurnDynamic untrusted rules at input tail", () => {
    const req: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gpt-5",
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
          text: "Global AGENTS rule",
          trust: "ImportedArtifact",
          cacheClass: "SemiStable",
        },
        {
          slotId: "project-instruction",
          authorityRole: "A5",
          text: "Dynamic path rule",
          trust: "ImportedArtifact",
          cacheClass: "TurnDynamic",
        },
      ],
      inputItems: [{ _tag: "Message", role: "user", text: "Edit file" }],
      toolDefinitions: baseRequest.toolDefinitions,
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 256 },
      cacheHints: [],
      promptCacheKey: "arbor:ses_test:e0",
    };

    const body = openAIResponsesRequestBody("gpt-5", req) as {
      prompt_cache_key?: string;
      input?: Array<{ role?: string; content?: string }>;
    };
    expect(body.prompt_cache_key).toBe("arbor:ses_test:e0");
    expect(body.input?.[0]?.content).toContain("Global AGENTS rule");
    expect(body.input?.[0]?.content).not.toContain("Dynamic path rule");
    expect(body.input?.at(-1)?.content).toContain("Dynamic path rule");
  });
});

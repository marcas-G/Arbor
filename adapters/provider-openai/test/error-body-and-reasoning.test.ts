import { ReadableStream } from "node:stream/web";
import { ProviderTurnId, parse } from "@arbor/domain";
import {
  type CanonicalProviderEvent,
  type PortableModelRequestV2,
  type ProviderFailure,
  ProviderPort,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  type OpenAICompatibleFetch,
  type OpenAICompatibleFetchResponse,
  providerOpenaiAdapter,
} from "../src/index.js";
import { eventStream, request } from "./provider-client-support.js";

const makeContext = () => ({
  providerTurnId: parse(ProviderTurnId)(
    "ptn_018f2b3c-4d5e-7abc-8def-0123456789d1",
  ),
  attemptNo: 0,
  cancellationSignal: new AbortController().signal,
  turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
});

const runTurnEvents = (
  fetch: OpenAICompatibleFetch,
  portableRequest: typeof request | PortableModelRequestV2 = request,
): Promise<ReadonlyArray<CanonicalProviderEvent>> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* ProviderPort;
      const collected = yield* Stream.runCollect(
        provider.runTurn({
          request: portableRequest,
          context: makeContext(),
        }),
      );
      return Array.from(collected)
        .filter(
          (event): event is Extract<typeof event, { _tag: "Canonical" }> =>
            event._tag === "Canonical",
        )
        .map((event) => event.event);
    }).pipe(
      Effect.provide(
        providerOpenaiAdapter.layerFor({
          endpoint: "http://provider.test/v1",
          wireModelName: "model-live",
          transportOverride: {
            allowUnauthenticated: true,
            fetch,
          },
        }),
      ),
    ),
  );

const runTurnFailure = (
  fetch: OpenAICompatibleFetch,
  portableRequest: typeof request | PortableModelRequestV2 = request,
): Promise<ProviderFailure> =>
  Effect.runPromise(
    Effect.flip(
      Effect.gen(function* () {
        const provider = yield* ProviderPort;
        return yield* Stream.runCollect(
          provider.runTurn({
            request: portableRequest,
            context: makeContext(),
          }),
        );
      }).pipe(
        Effect.provide(
          providerOpenaiAdapter.layerFor({
            endpoint: "http://provider.test/v1",
            wireModelName: "model-live",
            transportOverride: {
              allowUnauthenticated: true,
              fetch,
            },
          }),
        ),
      ),
    ) as Effect.Effect<ProviderFailure>,
  );

describe("OpenAI-compatible error body classification and reasoning parity", () => {
  it("preserves openai-chat-completions-sse protocolFamily for binding fingerprints", () => {
    expect(providerOpenaiAdapter.profile.protocolFamily).toBe(
      "openai-chat-completions-sse",
    );
  });

  it("maps 429 insufficient_quota via json() or text() to QuotaExceeded and falls back on plain 429", async () => {
    const jsonQuotaFailure = await runTurnFailure(async () => ({
      ok: false,
      status: 429,
      body: null,
      json: async () => ({
        error: {
          message: "You exceeded your current quota.",
          type: "rate_limit_error",
          code: "insufficient_quota",
        },
      }),
    }));
    expect(jsonQuotaFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "QuotaExceeded",
      safeDiagnostic: "insufficient_quota",
    });

    const textQuotaFailure = await runTurnFailure(async () => ({
      ok: false,
      status: 429,
      body: null,
      text: async () =>
        JSON.stringify({
          error: {
            message: "Quota exhausted",
            code: null,
            type: "insufficient_quota",
          },
        }),
    }));
    expect(textQuotaFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "QuotaExceeded",
      safeDiagnostic: "insufficient_quota",
    });

    const plainRateLimitFailure = await runTurnFailure(async () => ({
      ok: false,
      status: 429,
      body: null,
    }));
    expect(plainRateLimitFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "RateLimited",
      safeDiagnostic: "rate_limit_exceeded",
    });

    const streamQuotaFailure = await runTurnFailure(async () => {
      const payload = new TextEncoder().encode(
        JSON.stringify({
          error: {
            message: "Quota exhausted via stream",
            code: "insufficient_quota",
          },
        }),
      );
      const midpoint = Math.floor(payload.length / 2);
      return {
        ok: false,
        status: 429,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload.slice(0, midpoint));
            controller.enqueue(payload.slice(midpoint));
            controller.close();
          },
        }),
      };
    });
    expect(streamQuotaFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "QuotaExceeded",
      safeDiagnostic: "insufficient_quota",
    });

    const malformedStreamFailure = await runTurnFailure(async () => ({
      ok: false,
      status: 400,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("not-json"));
          controller.close();
        },
      }),
    }));
    expect(malformedStreamFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "RequestRejected",
      safeDiagnostic: "invalid_request_error",
    });
  });

  it("maps 400 context_length_exceeded to ContextLimitExceeded while falling back for generic 400", async () => {
    const contextFailure = await runTurnFailure(async () => ({
      ok: false,
      status: 400,
      body: null,
      json: async () => ({
        error: {
          message: "This model's maximum context length is 128000 tokens.",
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      }),
    }));
    expect(contextFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "ContextLimitExceeded",
      safeDiagnostic: "context_length_exceeded",
    });

    const genericBadRequest = await runTurnFailure(async () => ({
      ok: false,
      status: 400,
      body: null,
      text: async () => "not-json-body",
    }));
    expect(genericBadRequest).toMatchObject({
      _tag: "ProviderFailure",
      kind: "RequestRejected",
      safeDiagnostic: "invalid_request_error",
    });
  });

  it("maps 529 and overloaded error codes/types to ProviderUnavailable", async () => {
    const status529Failure = await runTurnFailure(async () => ({
      ok: false,
      status: 529,
      body: null,
    }));
    expect(status529Failure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "ProviderUnavailable",
    });

    const overloadedCodeFailure = await runTurnFailure(async () => ({
      ok: false,
      status: 503,
      body: null,
      json: async () => ({
        error: {
          message: "Service overloaded",
          code: "overloaded",
        },
      }),
    }));
    expect(overloadedCodeFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "ProviderUnavailable",
      safeDiagnostic: "overloaded",
    });

    const overloadedTypeFailure = await runTurnFailure(async () => ({
      ok: false,
      status: 529,
      body: null,
      text: async () =>
        JSON.stringify({
          error: {
            message: "Overloaded",
            type: "overloaded_error",
          },
        }),
    }));
    expect(overloadedTypeFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "ProviderUnavailable",
      safeDiagnostic: "overloaded_error",
    });
  });

  it("supports delta.reasoning fallback while giving delta.reasoning_content strict precedence", async () => {
    const events = await runTurnEvents(async () =>
      eventStream(
        {
          choices: [
            {
              delta: { reasoning: "openrouter-part-1 " },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                reasoning_content: "canonical-part-2",
                reasoning: "ignored-duplicate",
              },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                reasoning_content: "",
                reasoning: " fallback-when-empty",
              },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                reasoning_content: null,
                reasoning: " fallback-when-null",
                content: "final answer",
              },
              finish_reason: "stop",
            },
          ],
        },
      ),
    );

    const reasoningDeltas = events
      .filter(
        (
          event,
        ): event is Extract<
          CanonicalProviderEvent,
          { _tag: "ReasoningDelta" }
        > => event._tag === "ReasoningDelta",
      )
      .map((event) => event.text);

    expect(reasoningDeltas).toEqual([
      "openrouter-part-1 ",
      "canonical-part-2",
      " fallback-when-empty",
      " fallback-when-null",
    ]);
    expect(reasoningDeltas.join("")).toBe(
      "openrouter-part-1 canonical-part-2 fallback-when-empty fallback-when-null",
    );
  });

  it("does not let empty delta.reasoning_content shadow delta.reasoning and avoids double emission when both are non-empty", async () => {
    const collectReasoning = async (
      delta: Record<string, unknown>,
    ): Promise<ReadonlyArray<string>> => {
      const events = await runTurnEvents(async () =>
        eventStream({
          choices: [
            {
              delta: { ...delta, content: "ok" },
              finish_reason: "stop",
            },
          ],
        }),
      );
      return events
        .filter(
          (
            event,
          ): event is Extract<
            CanonicalProviderEvent,
            { _tag: "ReasoningDelta" }
          > => event._tag === "ReasoningDelta",
        )
        .map((event) => event.text);
    };

    expect(
      await collectReasoning({ reasoning_content: "", reasoning: "B" }),
    ).toEqual(["B"]);
    expect(
      await collectReasoning({ reasoning_content: "A", reasoning: "B" }),
    ).toEqual(["A"]);
  });

  it("round-trips recorded SSE reasoning and tool calls and rejects cross-protocol ReasoningAttachment", async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    let callCount = 0;

    const fetch: OpenAICompatibleFetch = async (_url, init) => {
      observedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      callCount += 1;
      if (callCount === 1) {
        return eventStream(
          {
            choices: [
              {
                delta: { reasoning: "step-1 " },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  reasoning: "step-2",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_rec_1",
                      type: "function",
                      function: { name: "read", arguments: '{"path":' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: '"a.ts"}' } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 18,
              prompt_cache_hit_tokens: 12,
              completion_tokens_details: { reasoning_tokens: 9 },
            },
          },
        ) as OpenAICompatibleFetchResponse;
      }
      return eventStream({
        choices: [{ delta: { content: "done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 60, completion_tokens: 5 },
      });
    };

    const initialRequest: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-live",
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: "inspect a.ts" }],
      toolDefinitions: [],
      outputContractRef: "tool-invocation-v1",
      budget: { maxOutputTokens: 128 },
      cacheHints: [],
    };

    const firstTurnEvents = await runTurnEvents(fetch, initialRequest);
    const reasoningPayload = firstTurnEvents
      .filter(
        (
          event,
        ): event is Extract<
          CanonicalProviderEvent,
          { _tag: "ReasoningDelta" }
        > => event._tag === "ReasoningDelta",
      )
      .map((event) => event.text)
      .join("");
    const toolCall = firstTurnEvents.find(
      (
        event,
      ): event is Extract<
        CanonicalProviderEvent,
        { _tag: "ToolCallProposed" }
      > => event._tag === "ToolCallProposed",
    );
    const usage = firstTurnEvents.find(
      (
        event,
      ): event is Extract<CanonicalProviderEvent, { _tag: "UsageReported" }> =>
        event._tag === "UsageReported",
    );

    expect(reasoningPayload).toBe("step-1 step-2");
    expect(toolCall).toEqual({
      _tag: "ToolCallProposed",
      callRef: "call_rec_1",
      toolName: "read",
      argumentsJson: '{"path":"a.ts"}',
    });
    if (toolCall === undefined) throw new Error("stream omitted tool call");
    expect(usage).toEqual({
      _tag: "UsageReported",
      inputTokens: 40,
      outputTokens: 18,
      reasoningTokens: 9,
      cacheReadTokens: 12,
    });

    const followupRequest: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-live",
      instructions: [],
      inputItems: [
        { _tag: "Message", role: "user", text: "inspect a.ts" },
        { _tag: "Message", role: "assistant", text: "" },
        {
          _tag: "ReasoningAttachment",
          providerTurnId: parse(ProviderTurnId)(
            "ptn_018f2b3c-4d5e-7abc-8def-0123456789d2",
          ),
          modelRef: "model-live",
          protocolFamily: "openai-chat-completions-sse",
          bindingFingerprint: `p16fp_${"c".repeat(64)}`,
          opaquePayload: reasoningPayload,
        },
        {
          _tag: "ToolCall",
          callRef: toolCall.callRef,
          toolName: toolCall.toolName,
          argumentsJson: toolCall.argumentsJson,
        },
        {
          _tag: "ToolResult",
          callRef: toolCall.callRef,
          toolName: toolCall.toolName,
          status: "Succeeded",
          outputText: "export const a = 1;",
          observationRef: "obs-1",
          artifactRefs: [],
          truncated: false,
        },
      ],
      toolDefinitions: [],
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 128 },
      cacheHints: [],
    };

    const secondTurnEvents = await runTurnEvents(fetch, followupRequest);
    expect(secondTurnEvents.at(-1)).toEqual({
      _tag: "TurnCompleted",
      finishReason: "Stop",
    });
    expect(observedBodies[1]?.messages).toEqual([
      { role: "user", content: "inspect a.ts" },
      {
        role: "assistant",
        content: null,
        reasoning_content: "step-1 step-2",
        tool_calls: [
          {
            id: "call_rec_1",
            type: "function",
            function: { name: "read", arguments: '{"path":"a.ts"}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_rec_1",
        content: "export const a = 1;",
      },
    ]);

    let crossProtocolFetchCalls = 0;
    const crossProtocolFailure = await runTurnFailure(
      async () => {
        crossProtocolFetchCalls += 1;
        return eventStream();
      },
      {
        ...followupRequest,
        inputItems: [
          { _tag: "Message", role: "user", text: "inspect a.ts" },
          { _tag: "Message", role: "assistant", text: "" },
          {
            _tag: "ReasoningAttachment",
            providerTurnId: parse(ProviderTurnId)(
              "ptn_018f2b3c-4d5e-7abc-8def-0123456789d3",
            ),
            modelRef: "model-live",
            protocolFamily: "anthropic-messages",
            bindingFingerprint: `p16fp_${"d".repeat(64)}`,
            opaquePayload: '{"type":"thinking","thinking":"x","signature":"s"}',
          },
        ],
      },
    );

    expect(crossProtocolFetchCalls).toBe(0);
    expect(crossProtocolFailure).toMatchObject({
      _tag: "ProviderFailure",
      kind: "RequestRejected",
    });
  });
});

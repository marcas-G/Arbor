import { ProviderTurnId, parse } from "@arbor/domain";
import {
  type CanonicalProviderEvent,
  type PortableModelRequestV2,
  ProviderPort,
  type ProviderPortEvent,
  SecretMaterial,
  sha256Hex,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AnthropicFetchResponse,
  anthropicRequestBody,
  classifyAnthropicFailure,
  providerAnthropicAdapter,
} from "../src/index.js";

const TURN_1 = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789b1",
);
const TURN_2 = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789b2",
);
const VALID_FINGERPRINT = `p16fp_${sha256Hex("anthropic-roundtrip-binding")}`;

const sseBody = (
  frames: ReadonlyArray<{ readonly event: string; readonly data: unknown }>,
): AnthropicFetchResponse => {
  const raw = frames
    .map(
      (frame) =>
        `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`,
    )
    .join("");
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(raw));
        controller.close();
      },
    }),
  };
};

describe("Anthropic thinking, redacted_thinking, and tool_use round-trip", () => {
  it("streams thinking+signature, redacted_thinking, and fragmented tool_use, then replays them first in assistant content", async () => {
    const turn1Frames = [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            usage: {
              input_tokens: 120,
              cache_creation_input_tokens: 40,
              cache_read_input_tokens: 15,
              output_tokens: 1,
            },
          },
        },
      },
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
          delta: { type: "thinking_delta", thinking: "Step 1: " },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "inspect README.md." },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig_part_1_" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig_part_2" },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 0 },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "redacted_thinking",
            data: "opaque_encrypted_blob_v1",
          },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 1 },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 2,
          content_block: { type: "text", text: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 2,
          delta: { type: "text_delta", text: "Reading README.md now." },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 2 },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 3,
          content_block: {
            type: "tool_use",
            id: "toolu_01",
            name: "read",
            input: {},
          },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 3,
          delta: { type: "input_json_delta", partial_json: '{"path":' },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 3,
          delta: { type: "input_json_delta", partial_json: '"README.md"}' },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 3 },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 4,
          content_block: {
            type: "tool_use",
            id: "toolu_02",
            name: "ping",
            input: {},
          },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: 4 },
      },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 65 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ];

    const observedBodies: Array<Record<string, unknown>> = [];
    let callCount = 0;

    const runWithRequest = async (
      request: PortableModelRequestV2,
      turnId: ProviderTurnId,
    ): Promise<ReadonlyArray<CanonicalProviderEvent>> => {
      const portEvents = await Effect.runPromise(
        Effect.gen(function* () {
          const port = yield* ProviderPort;
          return yield* Stream.runCollect(
            port.runTurn({
              request,
              context: {
                providerTurnId: turnId,
                attemptNo: 0,
                secretMaterial: SecretMaterial.of("sk-ant-roundtrip"),
                cancellationSignal: new AbortController().signal,
                turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
              },
            }),
          );
        }).pipe(
          Effect.provide(
            providerAnthropicAdapter.layerFor({
              endpoint: "https://api.anthropic.com",
              wireModelName: "claude-sonnet-4-5",
              reasoning: {
                dialect: "anthropic" as never,
                effort: "medium",
                enabled: true,
              },
              transportOverride: {
                fetch: async (
                  _url: string,
                  init: { readonly body: string },
                ) => {
                  observedBodies.push(
                    JSON.parse(init.body) as Record<string, unknown>,
                  );
                  callCount += 1;
                  if (callCount === 1) {
                    return sseBody(turn1Frames);
                  }
                  return sseBody([
                    {
                      event: "message_start",
                      data: {
                        type: "message_start",
                        message: {
                          usage: { input_tokens: 210, output_tokens: 1 },
                        },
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
                        delta: { type: "text_delta", text: "Done." },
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
                        usage: { output_tokens: 5 },
                      },
                    },
                    { event: "message_stop", data: { type: "message_stop" } },
                  ]);
                },
              },
            }),
          ),
        ),
      );
      return [...portEvents]
        .filter(
          (e): e is Extract<ProviderPortEvent, { _tag: "Canonical" }> =>
            e._tag === "Canonical",
        )
        .map((e) => e.event);
    };

    const turn1Request: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [{ slotId: "sys", authorityRole: "A0", text: "Be terse." }],
      inputItems: [{ _tag: "Message", role: "user", text: "Read README.md" }],
      toolDefinitions: [
        {
          name: "read",
          description: "Read a file",
          schemaJson:
            '{"type":"object","properties":{"path":{"type":"string"}}}',
        },
        {
          name: "ping",
          description: "Ping",
          schemaJson: '{"type":"object","properties":{}}',
        },
      ],
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 8192 },
      cacheHints: [],
    };

    const turn1Events = await runWithRequest(turn1Request, TURN_1);
    const opaquePayload = turn1Events
      .filter(
        (e): e is Extract<CanonicalProviderEvent, { _tag: "ReasoningDelta" }> =>
          e._tag === "ReasoningDelta",
      )
      .map((e) => e.text)
      .join("");
    const assistantText = turn1Events
      .filter(
        (e): e is Extract<CanonicalProviderEvent, { _tag: "TextDelta" }> =>
          e._tag === "TextDelta",
      )
      .map((e) => e.text)
      .join("");
    const toolCalls = turn1Events.filter(
      (e): e is Extract<CanonicalProviderEvent, { _tag: "ToolCallProposed" }> =>
        e._tag === "ToolCallProposed",
    );

    expect(assistantText).toBe("Reading README.md now.");
    expect(toolCalls).toEqual([
      {
        _tag: "ToolCallProposed",
        callRef: "toolu_01",
        toolName: "read",
        argumentsJson: '{"path":"README.md"}',
      },
      {
        _tag: "ToolCallProposed",
        callRef: "toolu_02",
        toolName: "ping",
        argumentsJson: "{}",
      },
    ]);
    expect(turn1Events.find((e) => e._tag === "UsageReported")).toEqual({
      _tag: "UsageReported",
      inputTokens: 120,
      outputTokens: 65,
      cacheReadTokens: 15,
      cacheWriteTokens: 40,
    });
    expect(turn1Events.find((e) => e._tag === "TurnCompleted")).toEqual({
      _tag: "TurnCompleted",
      finishReason: "ToolCall",
    });

    const turn2Request: PortableModelRequestV2 = {
      ...turn1Request,
      inputItems: [
        ...turn1Request.inputItems,
        { _tag: "Message", role: "assistant", text: assistantText },
        {
          _tag: "ReasoningAttachment",
          providerTurnId: TURN_1,
          modelRef: "claude-sonnet-4-5",
          protocolFamily: "anthropic-messages",
          bindingFingerprint: VALID_FINGERPRINT,
          opaquePayload,
        },
        ...toolCalls.map((call) => ({
          _tag: "ToolCall" as const,
          callRef: call.callRef,
          toolName: call.toolName,
          argumentsJson: call.argumentsJson,
        })),
        {
          _tag: "ToolResult",
          callRef: "toolu_02",
          toolName: "ping",
          status: "Succeeded",
          outputText: "pong",
          observationRef: "obs-2",
          artifactRefs: [],
          truncated: false,
        },
        {
          _tag: "ToolResult",
          callRef: "toolu_01",
          toolName: "read",
          status: "Succeeded",
          outputText: "# Arbor",
          observationRef: "obs-1",
          artifactRefs: [],
          truncated: false,
        },
      ],
    };

    const turn2Events = await runWithRequest(turn2Request, TURN_2);
    expect(turn2Events.find((e) => e._tag === "TurnCompleted")).toEqual({
      _tag: "TurnCompleted",
      finishReason: "Stop",
    });

    expect(observedBodies[1]?.messages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "Read README.md" }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "Step 1: inspect README.md.",
            signature: "sig_part_1_sig_part_2",
          },
          {
            type: "redacted_thinking",
            data: "opaque_encrypted_blob_v1",
          },
          { type: "text", text: "Reading README.md now." },
          {
            type: "tool_use",
            id: "toolu_01",
            name: "read",
            input: { path: "README.md" },
          },
          {
            type: "tool_use",
            id: "toolu_02",
            name: "ping",
            input: {},
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_02",
            content: "pong",
          },
          {
            type: "tool_result",
            tool_use_id: "toolu_01",
            content: "# Arbor",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  it("rejects unsigned, malformed, orphan, and cross-protocol ReasoningAttachments with RequestRejected", () => {
    const makeAttachmentReq = (
      protocolFamily: string,
      opaquePayload: string,
      orphan = false,
    ): PortableModelRequestV2 => ({
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [],
      inputItems: [
        { _tag: "Message", role: "user", text: "hi" },
        ...(orphan
          ? []
          : [
              {
                _tag: "Message" as const,
                role: "assistant" as const,
                text: "ok",
              },
            ]),
        {
          _tag: "ReasoningAttachment",
          providerTurnId: TURN_1,
          modelRef: "claude-sonnet-4-5",
          protocolFamily,
          bindingFingerprint: VALID_FINGERPRINT,
          opaquePayload,
        },
        { _tag: "Message", role: "user", text: "next" },
      ],
      toolDefinitions: [],
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 2048 },
      cacheHints: [],
    });

    const invalidRequests = [
      // Cross-protocol attachment
      makeAttachmentReq(
        "openai-responses",
        `${JSON.stringify({ type: "thinking", thinking: "t", signature: "s" })}\n`,
      ),
      // Unsigned thinking block
      makeAttachmentReq(
        "anthropic-messages",
        `${JSON.stringify({ type: "thinking", thinking: "t", signature: "" })}\n`,
      ),
      // Non-string thinking text
      makeAttachmentReq(
        "anthropic-messages",
        `${JSON.stringify({ type: "thinking", thinking: 42, signature: "sig" })}\n`,
      ),
      // Whitespace-only signature
      makeAttachmentReq(
        "anthropic-messages",
        `${JSON.stringify({ type: "thinking", thinking: "", signature: "   " })}\n`,
      ),
      // Empty redacted_thinking data
      makeAttachmentReq(
        "anthropic-messages",
        `${JSON.stringify({ type: "redacted_thinking", data: "" })}\n`,
      ),
      // Non-JSON payload
      makeAttachmentReq("anthropic-messages", "not-json"),
      // Unknown block type
      makeAttachmentReq(
        "anthropic-messages",
        `${JSON.stringify({ type: "reasoning", id: "r1" })}\n`,
      ),
      // Orphan ReasoningAttachment
      makeAttachmentReq(
        "anthropic-messages",
        `${JSON.stringify({ type: "thinking", thinking: "t", signature: "s" })}\n`,
        true,
      ),
    ];

    for (const badReq of invalidRequests) {
      try {
        anthropicRequestBody("claude-sonnet-4-5", badReq);
        expect.unreachable("expected RequestRejected error");
      } catch (error) {
        expect(classifyAnthropicFailure(error).kind).toBe("RequestRejected");
      }
    }
  });
});

describe("Anthropic failure taxonomy and error body classification", () => {
  const runFailure = (
    fetchFn: (
      url: string,
      init: { readonly body: string },
    ) => Promise<AnthropicFetchResponse>,
    signal?: AbortSignal,
  ) =>
    Effect.runPromise(
      Effect.flip(
        Effect.gen(function* () {
          const port = yield* ProviderPort;
          return yield* Stream.runCollect(
            port.runTurn({
              request: {
                modelRef: "claude-sonnet-4-5",
                instructions: [],
                messages: [{ role: "user", text: "hi" }],
                toolDefinitions: [],
                outputContractRef: "agent-directive-v1",
                budget: { maxOutputTokens: 1024 },
                cacheHints: [],
              },
              context: {
                providerTurnId: TURN_1,
                attemptNo: 0,
                cancellationSignal: signal ?? new AbortController().signal,
                turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
              },
            }),
          );
        }).pipe(
          Effect.provide(
            providerAnthropicAdapter.layerFor({
              endpoint: "https://api.anthropic.com",
              transportOverride: {
                allowUnauthenticated: true,
                fetch: fetchFn,
              },
            }),
          ),
        ),
      ),
    );

  it("classifies HTTP, SSE, transport, and cancellation failures into phase1-v2 taxonomy", async () => {
    const httpCases: ReadonlyArray<{
      readonly status: number;
      readonly body?: unknown;
      readonly expectedKind: string;
    }> = [
      {
        status: 529,
        body: {
          type: "error",
          error: { type: "overloaded_error", message: "Overloaded" },
        },
        expectedKind: "ProviderUnavailable",
      },
      { status: 529, expectedKind: "ProviderUnavailable" },
      {
        status: 429,
        body: {
          type: "error",
          error: { type: "rate_limit_error", message: "Slow down" },
        },
        expectedKind: "RateLimited",
      },
      {
        status: 401,
        body: {
          type: "error",
          error: { type: "authentication_error", message: "bad key sk-secret" },
        },
        expectedKind: "AuthenticationFailed",
      },
      {
        status: 403,
        body: {
          type: "error",
          error: { type: "permission_error", message: "forbidden" },
        },
        expectedKind: "AuthorizationFailed",
      },
      {
        status: 400,
        body: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "prompt is too long: 210000 tokens > 200000 maximum",
          },
        },
        expectedKind: "ContextLimitExceeded",
      },
      {
        status: 400,
        body: {
          type: "error",
          error: { type: "invalid_request_error", message: "bad param" },
        },
        expectedKind: "RequestRejected",
      },
      { status: 422, expectedKind: "RequestRejected" },
      {
        status: 500,
        body: { type: "error", error: { type: "api_error", message: "boom" } },
        expectedKind: "ProviderUnavailable",
      },
    ];

    for (const testCase of httpCases) {
      const failure = await runFailure(async () => ({
        ok: false,
        status: testCase.status,
        body: null,
        ...(testCase.body !== undefined
          ? { json: async () => testCase.body }
          : {}),
      }));
      expect(failure.kind).toBe(testCase.expectedKind);
      expect(JSON.stringify(failure)).not.toContain("sk-secret");
      expect(JSON.stringify(failure)).not.toContain("AnthropicSdkError");
    }

    const sseOverloaded = await runFailure(async () =>
      sseBody([
        {
          event: "error",
          data: {
            type: "error",
            error: { type: "overloaded_error", message: "Overloaded" },
          },
        },
      ]),
    );
    expect(sseOverloaded.kind).toBe("ProviderUnavailable");

    const preResponseTransport = await runFailure(async () => {
      throw new TypeError("fetch failed");
    });
    expect(preResponseTransport.kind).toBe("TransportFailed");

    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await runFailure(async () => {
      throw new TypeError("aborted");
    }, aborted.signal);
    expect(cancelled.kind).toBe("Cancelled");
  });
});

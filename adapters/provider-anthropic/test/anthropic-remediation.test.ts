import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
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
  type AnthropicFetch,
  type AnthropicFetchResponse,
  AnthropicSdkError,
  anthropicRequestBody,
  classifyAnthropicFailure,
  providerAnthropicAdapter,
} from "../src/index.js";

const TURN_1 = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const VALID_FINGERPRINT = `p16fp_${sha256Hex("anthropic-remediation-binding")}`;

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

describe("Anthropic remediation regressions", () => {
  it("rejects intervening assistant or user messages between ToolCall and ToolResult before fetch", async () => {
    const baseInvalid: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [],
      inputItems: [
        { _tag: "Message", role: "user", text: "hi" },
        { _tag: "Message", role: "assistant", text: "calling tool" },
        {
          _tag: "ToolCall",
          callRef: "tu_1",
          toolName: "read",
          argumentsJson: '{"path":"a.ts"}',
        },
        { _tag: "Message", role: "assistant", text: "intervening assistant" },
        {
          _tag: "ToolResult",
          callRef: "tu_1",
          toolName: "read",
          status: "Succeeded",
          outputText: "ok",
          observationRef: "obs-1",
          artifactRefs: [],
          truncated: false,
        },
      ],
      toolDefinitions: [],
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    };

    expect(() =>
      anthropicRequestBody("claude-sonnet-4-5", baseInvalid),
    ).toThrowError(AnthropicSdkError);

    const interveningUser: PortableModelRequestV2 = {
      ...baseInvalid,
      inputItems: [
        { _tag: "Message", role: "user", text: "hi" },
        {
          _tag: "ToolCall",
          callRef: "tu_1",
          toolName: "read",
          argumentsJson: '{"path":"a.ts"}',
        },
        { _tag: "Message", role: "user", text: "intervening user" },
        {
          _tag: "ToolResult",
          callRef: "tu_1",
          toolName: "read",
          status: "Succeeded",
          outputText: "ok",
          observationRef: "obs-1",
          artifactRefs: [],
          truncated: false,
        },
      ],
    };
    expect(() =>
      anthropicRequestBody("claude-sonnet-4-5", interveningUser),
    ).toThrowError(AnthropicSdkError);

    const interveningBetweenResults: PortableModelRequestV2 = {
      ...baseInvalid,
      inputItems: [
        { _tag: "Message", role: "user", text: "hi" },
        {
          _tag: "ToolCall",
          callRef: "tu_1",
          toolName: "read",
          argumentsJson: '{"path":"a.ts"}',
        },
        {
          _tag: "ToolCall",
          callRef: "tu_2",
          toolName: "read",
          argumentsJson: '{"path":"b.ts"}',
        },
        {
          _tag: "ToolResult",
          callRef: "tu_1",
          toolName: "read",
          status: "Succeeded",
          outputText: "ok",
          observationRef: "obs-1",
          artifactRefs: [],
          truncated: false,
        },
        { _tag: "Message", role: "user", text: "intervening mid-results" },
        {
          _tag: "ToolResult",
          callRef: "tu_2",
          toolName: "read",
          status: "Succeeded",
          outputText: "ok",
          observationRef: "obs-2",
          artifactRefs: [],
          truncated: false,
        },
      ],
    };
    try {
      anthropicRequestBody("claude-sonnet-4-5", interveningBetweenResults);
      expect.unreachable("expected pairing failure");
    } catch (error) {
      expect(classifyAnthropicFailure(error).kind).toBe("RequestRejected");
    }

    let fetchCalled = false;
    const failure = await Effect.runPromise(
      Effect.flip(
        Effect.gen(function* () {
          const port = yield* ProviderPort;
          return yield* Stream.runCollect(
            port.runTurn({
              request: baseInvalid,
              context: {
                providerTurnId: TURN_1,
                attemptNo: 0,
                secretMaterial: SecretMaterial.of("sk-ant-test"),
                cancellationSignal: new AbortController().signal,
                turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
              },
            }),
          );
        }).pipe(
          Effect.provide(
            providerAnthropicAdapter.layerFor({
              endpoint: "https://api.anthropic.com",
              transportOverride: {
                fetch: (async () => {
                  fetchCalled = true;
                  throw new Error("should not reach fetch");
                }) as AnthropicFetch,
              },
            }),
          ),
        ),
      ),
    );
    expect(fetchCalled).toBe(false);
    expect(failure.kind).toBe("RequestRejected");
  });

  it("round-trips empty-text signed thinking block from SSE through anthropicRequestBody", async () => {
    const portEvents = await Effect.runPromise(
      Effect.gen(function* () {
        const port = yield* ProviderPort;
        return yield* Stream.runCollect(
          port.runTurn({
            request: {
              requestVersion: 2,
              operationKind: "Inference",
              modelRef: "claude-sonnet-4-5",
              instructions: [],
              inputItems: [{ _tag: "Message", role: "user", text: "Think" }],
              toolDefinitions: [],
              outputContractRef: "agent-directive-v1",
              budget: { maxOutputTokens: 2048 },
              cacheHints: [],
            },
            context: {
              providerTurnId: TURN_1,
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
            transportOverride: {
              fetch: async () =>
                sseBody([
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
                      delta: { type: "signature_delta", signature: "sig_abc" },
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
                      content_block: { type: "text", text: "Answer" },
                    },
                  },
                  {
                    event: "content_block_stop",
                    data: { type: "content_block_stop", index: 1 },
                  },
                  {
                    event: "message_delta",
                    data: {
                      type: "message_delta",
                      delta: { stop_reason: "end_turn" },
                    },
                  },
                  { event: "message_stop", data: { type: "message_stop" } },
                ]),
            },
          }),
        ),
      ),
    );

    const opaquePayload = [...portEvents]
      .filter(
        (
          e,
        ): e is Extract<ProviderPortEvent, { _tag: "Canonical" }> & {
          event: Extract<CanonicalProviderEvent, { _tag: "ReasoningDelta" }>;
        } => e._tag === "Canonical" && e.event._tag === "ReasoningDelta",
      )
      .map((e) => e.event.text)
      .join("");
    expect(opaquePayload).toBe(
      '{"type":"thinking","thinking":"","signature":"sig_abc"}\n',
    );

    const body = anthropicRequestBody("claude-sonnet-4-5", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [],
      inputItems: [
        { _tag: "Message", role: "user", text: "Think" },
        { _tag: "Message", role: "assistant", text: "Answer" },
        {
          _tag: "ReasoningAttachment",
          providerTurnId: TURN_1,
          modelRef: "claude-sonnet-4-5",
          protocolFamily: "anthropic-messages",
          bindingFingerprint: VALID_FINGERPRINT,
          opaquePayload,
        },
        { _tag: "Message", role: "user", text: "Follow up" },
      ],
      toolDefinitions: [],
      outputContractRef: "agent-directive-v1",
      budget: { maxOutputTokens: 2048 },
      cacheHints: [],
    });
    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Think" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "", signature: "sig_abc" },
          { type: "text", text: "Answer" },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Follow up",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ]);
  });

  it("parses ReadableStream error response body when json() and text() are absent", async () => {
    const streamResponse = (
      status: number,
      rawText: string,
    ): AnthropicFetchResponse => ({
      ok: false,
      status,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(rawText));
          controller.close();
        },
      }),
    });

    const runStreamError = (status: number, rawText: string) =>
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
                  cancellationSignal: new AbortController().signal,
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
                  fetch: async () => streamResponse(status, rawText),
                },
              }),
            ),
          ),
        ),
      );

    const contextOverflow = await runStreamError(
      400,
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "prompt is too long: 210000 tokens > 200000 maximum",
        },
      }),
    );
    expect(contextOverflow.kind).toBe("ContextLimitExceeded");

    const overloaded = await runStreamError(
      500,
      JSON.stringify({
        type: "error",
        error: { type: "overloaded_error", message: "Overloaded" },
      }),
    );
    expect(overloaded.kind).toBe("ProviderUnavailable");

    const malformedFallback = await runStreamError(429, "not-json");
    expect(malformedFallback.kind).toBe("RateLimited");
  });
});

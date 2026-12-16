import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderTurnId, parse } from "@arbor/domain";
import {
  type PortableModelRequest,
  ProviderPort,
  SecretMaterial,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AnthropicFetchResponse,
  AnthropicMessagesFetchClient,
  AnthropicProviderLive,
} from "../src/index.js";

const TURN_ID = parse(ProviderTurnId)(
  "ptn_018f2b3c-4d5e-7abc-8def-0123456789a1",
);

const baseRequest: PortableModelRequest = {
  modelRef: "claude-sonnet-4-5",
  instructions: [
    { slotId: "runtime-safety", authorityRole: "A0", text: "Be accurate." },
  ],
  messages: [{ role: "user", text: "Edit file" }],
  toolDefinitions: [
    {
      name: "edit",
      description: "Edit a file.",
      schemaJson: '{"type":"object","properties":{"path":{"type":"string"}}}',
    },
  ],
  outputContractRef: "agent-directive-v1",
  budget: { maxOutputTokens: 4096 },
  cacheHints: [],
};

const sseResponse = (
  frames: ReadonlyArray<{ readonly event?: string; readonly data: unknown }>,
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
  let sent = false;
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(bytes);
        } else {
          controller.close();
        }
      },
    }),
  };
};

describe("Anthropic SSE tool argument boundary", () => {
  it("passes truncated or malformed tool_use JSON through cleanly when message_stop completes the stream", async () => {
    const frames = [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: { usage: { input_tokens: 10, output_tokens: 5 } },
        },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_trunc",
            name: "edit",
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
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "max_tokens" },
          usage: { output_tokens: 20 },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ];
    const client = AnthropicMessagesFetchClient({
      baseUrl: "https://api.anthropic.com",
      fetch: async () => sseResponse(frames),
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
              secretMaterial: SecretMaterial.of("sk-ant-test"),
            },
          }),
        );
      }).pipe(Effect.provide(AnthropicProviderLive(client))),
    );
    const canonical = Array.from(events)
      .filter((event) => event._tag === "Canonical")
      .map((event) => event.event);
    expect(canonical).toContainEqual({
      _tag: "ToolCallProposed",
      callRef: "toolu_trunc",
      toolName: "edit",
      argumentsJson: '{"path":',
    });
    expect(canonical).toContainEqual({
      _tag: "TurnCompleted",
      finishReason: "MaxOutputTokens",
    });
  });

  it("fails closed with ProtocolViolation(tool_arguments_truncated) when SSE terminates prematurely after invalid tool JSON", async () => {
    const frames = [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: { usage: { input_tokens: 10, output_tokens: 5 } },
        },
      },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_eof",
            name: "edit",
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
    ];
    const client = AnthropicMessagesFetchClient({
      baseUrl: "https://api.anthropic.com",
      fetch: async () => sseResponse(frames),
    });
    const failure = await Effect.runPromise(
      Effect.flip(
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
                secretMaterial: SecretMaterial.of("sk-ant-test"),
              },
            }),
          );
        }).pipe(Effect.provide(AnthropicProviderLive(client))),
      ),
    );
    expect(failure.kind).toBe("ProtocolViolation");
    expect(failure.safeDiagnostic).toBe("tool_arguments_truncated");
  });
});

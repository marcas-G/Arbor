import { ProviderTurnId, parse } from "@arbor/domain";
import {
  type PortableModelRequest,
  ProviderPort,
  type ProviderPortEvent,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { makeAnthropicProviderLayer, readAnthropicSse } from "../src/index.js";

const streamOf = (sse: string): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse));
      controller.close();
    },
  });

const request: PortableModelRequest = {
  requestVersion: 2,
  operationKind: "Inference",
  modelRef: "claude-sonnet-4-5",
  instructions: [],
  inputItems: [{ _tag: "Message", role: "user", text: "Explain" }],
  toolDefinitions: [],
  outputContractRef: "oc-v1",
  budget: { maxOutputTokens: 2048 },
  cacheHints: [],
};

describe("Wave 2A: Anthropic live reasoning preview deltas", () => {
  it("emits reasoning_preview on thinking_delta while preserving signed canonical thinking on content_block_stop", async () => {
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":10}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1: "}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"check invariant"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Done."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");

    const chunks = [];
    for await (const chunk of readAnthropicSse({
      ok: true,
      status: 200,
      body: streamOf(sse),
    })) {
      chunks.push(chunk);
    }

    expect(
      chunks.filter((c) => c.type === "reasoning_preview").map((c) => c.text),
    ).toEqual(["Step 1: ", "check invariant"]);

    const canonicalReasoning = chunks.find((c) => c.type === "reasoning");
    expect(canonicalReasoning).toBeDefined();
    expect(
      JSON.parse((canonicalReasoning as { readonly text: string }).text),
    ).toEqual({
      type: "thinking",
      thinking: "Step 1: check invariant",
      signature: "sig_abc",
    });
  });

  it("maps reasoning_preview to non-canonical ReasoningPreviewDelta in ProviderPort", async () => {
    const layer = makeAnthropicProviderLayer({
      externalEffectPossible: false,
      streamChat: async function* () {
        yield { type: "response_started" };
        yield { type: "reasoning_preview", text: "Thinking live..." };
        yield {
          type: "reasoning",
          text: `${JSON.stringify({ type: "thinking", thinking: "Thinking live...", signature: "sig_1" })}\n`,
        };
        yield { type: "text", text: "Answer" };
        yield { type: "usage", inputTokens: 10, outputTokens: 2 };
        yield { type: "completed", finishReason: "end_turn" };
      },
    });

    const controller = new AbortController();
    const collected = await Effect.runPromise(
      Effect.gen(function* () {
        const port = yield* ProviderPort;
        return yield* Stream.runCollect(
          port.runTurn({
            request,
            context: {
              providerTurnId: parse(ProviderTurnId)(
                "ptn_01950000-0000-7000-8000-000000000401",
              ),
              attemptNo: 0,
              cancellationSignal: controller.signal,
              turnDeadlineAt: "2999-01-01T00:00:00.000Z",
            },
          }),
        );
      }).pipe(Effect.provide(layer)),
    );
    const events: ReadonlyArray<ProviderPortEvent> = [...collected];
    expect(events.some((e) => e._tag === "ReasoningPreviewDelta")).toBe(true);
    expect(
      events.some(
        (e) => e._tag === "Canonical" && e.event._tag === "ReasoningDelta",
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e._tag === "Canonical" && e.event._tag === "TextDelta",
      ),
    ).toBe(true);
  });
});

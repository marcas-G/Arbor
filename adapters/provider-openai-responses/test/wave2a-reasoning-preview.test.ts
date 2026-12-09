import { ProviderTurnId, parse } from "@arbor/domain";
import {
  type PortableModelRequest,
  ProviderPort,
  type ProviderPortEvent,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import {
  OpenAIResponsesProviderLive,
  readOpenAIResponsesSse,
} from "../src/index.js";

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
  modelRef: "gpt-5",
  instructions: [],
  inputItems: [{ _tag: "Message", role: "user", text: "Explain" }],
  toolDefinitions: [],
  outputContractRef: "oc-v1",
  budget: { maxOutputTokens: 2048 },
  cacheHints: [],
};

describe("Wave 2A: OpenAI Responses live reasoning preview deltas", () => {
  it("emits reasoning_preview on reasoning deltas while keeping final output_item.done canonical reasoning", async () => {
    const sse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1"}}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_1","summary":[]}}\n\n',
      'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","output_index":0,"delta":"Inspecting "}\n\n',
      'event: response.reasoning_text.delta\ndata: {"type":"response.reasoning_text.delta","output_index":0,"delta":"codebase"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"Inspecting codebase"}]}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":1,"delta":"OK"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":5,"output_tokens":2}}}\n\n',
    ].join("");

    const chunks = [];
    for await (const chunk of readOpenAIResponsesSse(streamOf(sse))) {
      chunks.push(chunk);
    }

    expect(
      chunks.filter((c) => c.type === "reasoning_preview").map((c) => c.text),
    ).toEqual(["Inspecting ", "codebase"]);
    expect(chunks.some((c) => c.type === "reasoning")).toBe(true);
  });

  it("maps reasoning_preview to non-canonical ReasoningPreviewDelta in ProviderPort", async () => {
    const layer = OpenAIResponsesProviderLive({
      externalEffectPossible: false,
      streamResponse: async function* () {
        yield { type: "response_started" };
        yield { type: "reasoning_preview", text: "Inspecting codebase" };
        yield {
          type: "reasoning",
          text: `${JSON.stringify({ type: "reasoning", id: "rs_1", content: [{ type: "reasoning_text", text: "Inspecting codebase" }] })}\n`,
        };
        yield { type: "text", text: "OK" };
        yield { type: "usage", inputTokens: 5, outputTokens: 2 };
        yield { type: "completed", finishReason: "stop" };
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
                "ptn_01950000-0000-7000-8000-000000000411",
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
  });
});

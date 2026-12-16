import { ReadableStream } from "node:stream/web";
import { TextEncoder } from "node:util";
import { ProviderPort } from "@arbor/ports";
import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { makeOpenAIResponsesProviderLayer } from "../src/index.js";
import { baseRequest, encodeSse, TURN_ID } from "./responses-test-support.js";

const runResponsesSse = (bodyText: string, baseUrl: string) =>
  Effect.runPromise(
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
          baseUrl,
          allowUnauthenticated: true,
          fetch: async () => ({
            ok: true,
            status: 200,
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(bodyText));
                controller.close();
              },
            }),
          }),
        }),
      ),
    ),
  );

describe("OpenAI Responses SSE tool argument boundary", () => {
  it("adopts authoritative valid arguments from function_call_arguments.done when streamed delta is corrupted", async () => {
    const bodyText = encodeSse([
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
          item_id: "fc_1",
          delta: '{"path":',
        },
      },
      {
        event: "response.function_call_arguments.done",
        data: {
          type: "response.function_call_arguments.done",
          output_index: 0,
          item_id: "fc_1",
          arguments: '{"path":"a.ts"}',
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
            status: "completed",
          },
        },
      },
      { event: "response.completed", data: { type: "response.completed" } },
    ]);

    const events = await runResponsesSse(
      bodyText,
      "https://api.deepseek.com/v1",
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
  });

  it("passes malformed or max_output_tokens-truncated tool JSON through cleanly to decodeTurn when SSE terminates cleanly", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly bodyText: string;
      readonly expectedFinishReason: "ToolCall" | "MaxOutputTokens";
    }> = [
      {
        label: "malformed tool JSON on completed response",
        expectedFinishReason: "ToolCall",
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
                status: "completed",
                arguments: '{"path":',
              },
            },
          },
          { event: "response.completed", data: { type: "response.completed" } },
        ]),
      },
      {
        label: "truncated tool JSON on max_output_tokens incomplete response",
        expectedFinishReason: "MaxOutputTokens",
        bodyText: encodeSse([
          {
            event: "response.output_item.added",
            data: {
              type: "response.output_item.added",
              output_index: 0,
              item: {
                type: "function_call",
                id: "fc_2",
                call_id: "call_2",
                name: "edit",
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
                id: "fc_2",
                call_id: "call_2",
                name: "edit",
                status: "incomplete",
                arguments: '{"path":',
              },
            },
          },
          {
            event: "response.incomplete",
            data: {
              type: "response.incomplete",
              response: {
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
              },
            },
          },
        ]),
      },
    ];

    for (const testCase of cases) {
      const events = await runResponsesSse(
        testCase.bodyText,
        "https://api.openai.com/v1",
      );
      const canonical = Array.from(events)
        .filter((event) => event._tag === "Canonical")
        .map((event) => event.event);
      expect(
        canonical.some(
          (event) =>
            event._tag === "ToolCallProposed" &&
            event.argumentsJson === '{"path":',
        ),
        testCase.label,
      ).toBe(true);
      expect(canonical, testCase.label).toContainEqual({
        _tag: "TurnCompleted",
        finishReason: testCase.expectedFinishReason,
      });
    }
  });
});

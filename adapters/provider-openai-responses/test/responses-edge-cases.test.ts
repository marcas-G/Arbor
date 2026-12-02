import { describe, expect, it } from "vitest";
import {
  classifyOpenAIResponsesFailure,
  OpenAIResponsesSdkError,
  readOpenAIResponsesSse,
} from "../src/index.js";

const streamOf = (sse: string): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse));
      controller.close();
    },
  });

describe("BE-P1-13 OpenAI Responses adapter edge cases", () => {
  it("tolerates empty reasoning summary arrays without throwing incomplete-reasoning-item", async () => {
    const sse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1"}}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"rs_empty","summary":[]}}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"reasoning","id":"rs_empty","summary":[]}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":1,"delta":"hello"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":5,"output_tokens":2}}}\n\n',
    ].join("");
    const chunks = [];
    for await (const chunk of readOpenAIResponsesSse(streamOf(sse))) {
      chunks.push(chunk);
    }
    expect(chunks.some((c) => c.type === "text" && c.text === "hello")).toBe(
      true,
    );
    expect(chunks.some((c) => c.type === "completed")).toBe(true);
  });

  it("maps HTTP 404 and 413 to RequestRejected", () => {
    expect(
      classifyOpenAIResponsesFailure(
        new OpenAIResponsesSdkError(404, "unknown_404"),
      ).kind,
    ).toBe("RequestRejected");
    expect(
      classifyOpenAIResponsesFailure(
        new OpenAIResponsesSdkError(413, "unknown_413"),
      ).kind,
    ).toBe("RequestRejected");
  });
});

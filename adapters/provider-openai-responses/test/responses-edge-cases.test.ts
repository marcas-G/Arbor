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

  it("normalizes top-level oneOf/anyOf/allOf tool schemas for OpenAI Responses", async () => {
    const { openAIResponsesRequestBody } = await import("../src/request.js");
    const body = openAIResponsesRequestBody("gpt-5", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gpt-5",
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: "wait" }],
      toolDefinitions: [
        {
          name: "wait",
          description: "Wait tool",
          schemaJson: JSON.stringify({
            type: "object",
            oneOf: [
              { properties: { until: { type: "string" } } },
              { properties: { workId: { type: "string" } } },
            ],
          }),
        },
      ],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 256 },
      cacheHints: [],
    });
    const tools = body.tools as Array<{ parameters: Record<string, unknown> }>;
    expect(tools[0]?.parameters).toEqual({
      type: "object",
      properties: {
        until: { type: "string" },
        workId: { type: "string" },
      },
    });
  });

  it("emits a non-empty user input item when WorkEpisode or Verifier turn 0 has instructions only", async () => {
    const { openAIResponsesRequestBody } = await import("../src/request.js");
    const body = openAIResponsesRequestBody("deepseek-flash", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-openai-responses",
      instructions: [
        {
          slotId: "sys",
          authorityRole: "A0",
          text: "Execute the assigned software task.",
        },
      ],
      inputItems: [],
      toolDefinitions: [],
      outputContractRef: "work-turn",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    });
    const input = body.input as Array<{
      readonly type: string;
      readonly role: string;
      readonly content: string;
    }>;
    expect(Array.isArray(input)).toBe(true);
    expect(input.length).toBeGreaterThan(0);
    expect(input[0]).toMatchObject({
      type: "message",
      role: "user",
    });
    expect(input[0]?.content.length).toBeGreaterThan(0);
  });

  it("maps HTTP 402 and insufficient_balance_error to QuotaExceeded", () => {
    expect(
      classifyOpenAIResponsesFailure(
        new OpenAIResponsesSdkError(402, "insufficient_balance_error"),
      ).kind,
    ).toBe("QuotaExceeded");
    expect(
      classifyOpenAIResponsesFailure(
        new OpenAIResponsesSdkError(402, "payment_required"),
      ).kind,
    ).toBe("QuotaExceeded");
  });

  it("places trusted TurnDynamic instructions at input tail as developer message without mutating cached instructions prefix", async () => {
    const { openAIResponsesRequestBody } = await import("../src/request.js");
    const baseInput = [
      { _tag: "Message" as const, role: "user" as const, text: "Fix bug" },
    ];
    const stableInstructions = [
      {
        slotId: "runtime-safety",
        authorityRole: "A0" as const,
        text: "Stable system prefix.",
        trust: "CanonicalInstruction" as const,
        cacheClass: "Stable" as const,
      },
    ];
    const bodyBefore = openAIResponsesRequestBody("qwen3.8-flash-next", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-openai-responses",
      instructions: stableInstructions,
      inputItems: baseInput,
      toolDefinitions: [],
      outputContractRef: "tool-invocation-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    });
    const bodyWithRepair = openAIResponsesRequestBody("qwen3.8-flash-next", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-openai-responses",
      instructions: [
        ...stableInstructions,
        {
          slotId: "output-contract-repair",
          authorityRole: "A4" as const,
          text: "Repair tool-invocation-v1: keep reasoning brief",
          trust: "CanonicalInstruction" as const,
          cacheClass: "TurnDynamic" as const,
        },
      ],
      inputItems: baseInput,
      toolDefinitions: [],
      outputContractRef: "tool-invocation-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    });

    expect(bodyWithRepair.instructions).toBe(bodyBefore.instructions);
    const input = bodyWithRepair.input as Array<{
      readonly type?: string;
      readonly role?: string;
      readonly content?: string;
    }>;
    expect(input.at(-1)).toEqual({
      type: "message",
      role: "developer",
      content: "Repair tool-invocation-v1: keep reasoning brief",
    });
  });
});

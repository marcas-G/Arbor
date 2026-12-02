import type { PortableModelRequest } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import {
  classifyOpenAISdkFailure,
  OpenAICompatibleFetchClient,
  OpenAISdkError,
  openAICompatibleEndpointOf,
  openAICompatibleRequestBody,
} from "../src/index.js";

const minimalRequest: PortableModelRequest = {
  requestVersion: 2,
  operationKind: "Inference",
  modelRef: "gpt-4o",
  instructions: [],
  inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
  toolDefinitions: [],
  outputContractRef: "oc-v1",
  budget: { maxOutputTokens: 128 },
  cacheHints: [],
};

const sseResponse = (sse: string) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
        controller.close();
      },
    }),
    { status: 200 },
  );

describe("BE-P1-13 OpenAI Chat Completions adapter edge cases", () => {
  it("appends /v1/chat/completions for bare origins and /chat/completions when a path is present", () => {
    expect(openAICompatibleEndpointOf("https://api.openai.com")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(openAICompatibleEndpointOf("https://api.openai.com/")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(openAICompatibleEndpointOf("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(
      openAICompatibleEndpointOf("https://api.openai.com/v1/chat/completions"),
    ).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("handles missing call.index on streamed tool call deltas and empty tool arguments", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"\\"a.txt\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_2","function":{"name":"list","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const client = OpenAICompatibleFetchClient({
      baseUrl: "http://127.0.0.1:8080",
      allowUnauthenticated: true,
      fetch: async () => sseResponse(sse) as never,
    });
    const toolCalls = [];
    for await (const chunk of client.streamChat({
      modelRef: "gpt-4o",
      request: minimalRequest,
      context: {
        providerTurnId: "ptn_test_1" as never,
        attemptNo: 0,
        cancellationSignal: new AbortController().signal,
        turnDeadlineAt: new Date(Date.now() + 10_000).toISOString(),
      },
    })) {
      if (chunk.type === "tool_call") toolCalls.push(chunk);
    }
    expect(toolCalls).toEqual([
      {
        type: "tool_call",
        callRef: "call_1",
        toolName: "read",
        argumentsJson: '{"path":"a.txt"}',
      },
      {
        type: "tool_call",
        callRef: "call_2",
        toolName: "list",
        argumentsJson: "{}",
      },
    ]);
  });

  it("throws typed portable_tool_schema_invalid on malformed tool schemaJson", () => {
    expect(() =>
      openAICompatibleRequestBody("gpt-4o", {
        ...minimalRequest,
        toolDefinitions: [
          { name: "broken", description: "bad", schemaJson: "{not-json" },
        ],
      }),
    ).toThrow(OpenAISdkError);
  });

  it("maps HTTP 404 and 413 to RequestRejected", () => {
    expect(
      classifyOpenAISdkFailure(new OpenAISdkError(404, "unknown_404")).kind,
    ).toBe("RequestRejected");
    expect(
      classifyOpenAISdkFailure(new OpenAISdkError(413, "unknown_413")).kind,
    ).toBe("RequestRejected");
  });

  it("uses max_completion_tokens for OpenAI reasoning models and max_tokens for standard models", () => {
    for (const model of [
      "o1",
      "o3-mini",
      "o4-mini",
      "gpt-5",
      "openai/gpt-5.2",
    ]) {
      const body = openAICompatibleRequestBody(model, minimalRequest);
      expect(body.max_completion_tokens, model).toBe(128);
      expect(body.max_tokens, model).toBeUndefined();
    }
    for (const model of ["gpt-4o", "deepseek-chat", "qwen-plus"]) {
      const body = openAICompatibleRequestBody(model, minimalRequest);
      expect(body.max_tokens, model).toBe(128);
      expect(body.max_completion_tokens, model).toBeUndefined();
    }
  });

  it("normalizes top-level oneOf/anyOf/allOf tool schemas for OpenAI Chat", () => {
    const body = openAICompatibleRequestBody("gpt-4o", {
      ...minimalRequest,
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
    });
    const tools = body.tools as Array<{
      function: { parameters: Record<string, unknown> };
    }>;
    expect(tools[0]?.function.parameters).toEqual({
      type: "object",
      properties: {
        until: { type: "string" },
        workId: { type: "string" },
      },
    });
  });
});

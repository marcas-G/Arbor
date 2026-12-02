import type { PortableModelRequest } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import {
  AnthropicSdkError,
  anthropicRequestBody,
  classifyAnthropicFailure,
} from "../src/index.js";

const baseRequest = (maxOutputTokens: number): PortableModelRequest => ({
  requestVersion: 2,
  operationKind: "Inference",
  modelRef: "claude-sonnet-4-5",
  instructions: [],
  inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
  toolDefinitions: [],
  outputContractRef: "oc-v1",
  budget: { maxOutputTokens },
  cacheHints: [],
});

describe("BE-P1-13 Anthropic adapter edge cases", () => {
  it("omits thinking when maxOutputTokens <= 1024 and keeps budget_tokens < max_tokens otherwise", () => {
    const low = anthropicRequestBody("claude-sonnet-4-5", baseRequest(1024), {
      dialect: "openai",
      enabled: true,
      effort: "high",
    });
    expect(low.thinking).toBeUndefined();

    const tiny = anthropicRequestBody("claude-sonnet-4-5", baseRequest(512), {
      dialect: "openai",
      enabled: true,
      effort: "low",
    });
    expect(tiny.thinking).toBeUndefined();

    const ok = anthropicRequestBody("claude-sonnet-4-5", baseRequest(2048), {
      dialect: "openai",
      enabled: true,
      effort: "high",
    });
    expect(ok.thinking).toEqual({ type: "enabled", budget_tokens: 1024 });
  });

  it("maps HTTP 404 and 413 to RequestRejected", () => {
    expect(
      classifyAnthropicFailure(new AnthropicSdkError(404, "unknown_404")).kind,
    ).toBe("RequestRejected");
    expect(
      classifyAnthropicFailure(new AnthropicSdkError(413, "unknown_413")).kind,
    ).toBe("RequestRejected");
  });

  it("leaves generous output room on xhigh thinking, normalizes top-level oneOf, and marks last tool with cache_control", () => {
    const req: PortableModelRequest = {
      ...baseRequest(16384),
      instructions: [
        { slotId: "sys", authorityRole: "A0", text: "System prompt" },
      ],
      toolDefinitions: [
        {
          name: "read",
          description: "Read file",
          schemaJson:
            '{"type":"object","properties":{"path":{"type":"string"}}}',
        },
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
    };
    const body = anthropicRequestBody("claude-sonnet-4-5", req, {
      dialect: "anthropic" as never,
      effort: "xhigh",
      enabled: true,
    });
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 12288 });
    expect(body.system).toEqual([
      {
        type: "text",
        text: "System prompt",
        cache_control: { type: "ephemeral" },
      },
    ]);
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[0]?.cache_control).toBeUndefined();
    expect(tools[1]?.cache_control).toEqual({ type: "ephemeral" });
    expect(tools[1]?.input_schema).toEqual({
      type: "object",
      properties: {
        until: { type: "string" },
        workId: { type: "string" },
      },
    });
  });

  it("sends interleaved-thinking-2025-05-14 beta header only when thinking is enabled", async () => {
    const { AnthropicMessagesFetchClient } = await import("../src/index.js");
    const capturedHeaders: Array<Record<string, string>> = [];
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");
    const makeFetch =
      () => async (_url: string, init: { headers: Record<string, string> }) => {
        capturedHeaders.push(init.headers);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sse));
              controller.close();
            },
          }),
          { status: 200 },
        );
      };

    const enabledClient = AnthropicMessagesFetchClient({
      baseUrl: "http://127.0.0.1:8080",
      allowUnauthenticated: true,
      reasoning: {
        dialect: "anthropic" as never,
        effort: "medium",
        enabled: true,
      },
      extraHeaders: { "anthropic-beta": "prompt-caching-2024-07-31" },
      fetch: makeFetch() as never,
    });
    for await (const _chunk of enabledClient.streamChat({
      modelRef: "claude-sonnet-4-5",
      request: baseRequest(4096),
      context: {
        providerTurnId: "ptn_beta_1" as never,
        attemptNo: 0,
        cancellationSignal: new AbortController().signal,
        turnDeadlineAt: new Date(Date.now() + 10_000).toISOString(),
      },
    })) {
      // drain
    }
    expect(capturedHeaders[0]?.["anthropic-beta"]).toBe(
      "prompt-caching-2024-07-31,interleaved-thinking-2025-05-14",
    );

    const disabledClient = AnthropicMessagesFetchClient({
      baseUrl: "http://127.0.0.1:8080",
      allowUnauthenticated: true,
      reasoning: { dialect: "anthropic" as never, enabled: false },
      fetch: makeFetch() as never,
    });
    for await (const _chunk of disabledClient.streamChat({
      modelRef: "claude-sonnet-4-5",
      request: baseRequest(4096),
      context: {
        providerTurnId: "ptn_beta_2" as never,
        attemptNo: 0,
        cancellationSignal: new AbortController().signal,
        turnDeadlineAt: new Date(Date.now() + 10_000).toISOString(),
      },
    })) {
      // drain
    }
    expect(capturedHeaders[1]?.["anthropic-beta"]).toBeUndefined();
  });
});

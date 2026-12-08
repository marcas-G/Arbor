import type { PortableModelRequest } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import {
  AnthropicSdkError,
  anthropicRequestBody,
  classifyAnthropicFailure,
} from "../src/index.js";

const baseRequest = (
  maxOutputTokens: number,
): Extract<PortableModelRequest, { readonly requestVersion: 2 }> => ({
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

  it("synthesizes Turn-0 user message, maps HTTP 402 to QuotaExceeded, accepts unsigned thinking blocks, and recognizes model_context_window_exceeded", async () => {
    const turn0 = anthropicRequestBody("claude-sonnet-4-5", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-anthropic",
      instructions: [
        { slotId: "sys", authorityRole: "A0", text: "Verify project." },
      ],
      inputItems: [],
      toolDefinitions: [],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    });
    expect(Array.isArray(turn0.messages)).toBe(true);
    expect((turn0.messages as unknown[]).length).toBe(1);
    expect(
      classifyAnthropicFailure(
        new AnthropicSdkError(402, "insufficient_balance"),
      ).kind,
    ).toBe("QuotaExceeded");

    const { readAnthropicSse } = await import("../src/sse.js");
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"reasoning step"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"model_context_window_exceeded"},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");
    const chunks: Array<{
      type: string;
      text?: string;
      finishReason?: string;
    }> = [];
    const makeUnsignedResponse = () => ({
      ok: true,
      status: 200,
      body: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(sse));
          c.close();
        },
      }),
    });
    const strictIter = readAnthropicSse(makeUnsignedResponse());
    await expect(
      (async () => {
        for await (const _chunk of strictIter) {
          // drain heartbeats until content_block_stop enforces signature
        }
      })(),
    ).rejects.toMatchObject({
      safeCode: "thinking-signature-missing",
    });
    for await (const chunk of readAnthropicSse(makeUnsignedResponse(), {
      allowUnsignedThinking: true,
    })) {
      chunks.push(
        chunk as { type: string; text?: string; finishReason?: string },
      );
    }
    const reasoning = chunks.find((c) => c.type === "reasoning");
    expect(reasoning?.text).toContain("unsigned_thinking");
    const replayed = anthropicRequestBody("deepseek-reasoner", {
      ...baseRequest(4096),
      inputItems: [
        { _tag: "Message" as const, role: "user" as const, text: "hi" },
        {
          _tag: "Message" as const,
          role: "assistant" as const,
          text: "answer",
        },
        {
          _tag: "ReasoningAttachment" as const,
          providerTurnId: "ptn_1" as never,
          modelRef: "model-anthropic",
          protocolFamily: "anthropic-messages" as const,
          bindingFingerprint: `p16fp_${"a".repeat(64)}`,
          opaquePayload: reasoning?.text ?? "",
        },
      ],
    });
    expect((replayed.messages as Array<{ role: string }>).length).toBe(2);
    expect(chunks.at(-1)).toEqual({
      type: "completed",
      finishReason: "model_context_window_exceeded",
    });
  });

  it("ignores unknown server/future content_block_start types and deltas gracefully", async () => {
    const { readAnthropicSse } = await import("../src/sse.js");
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":2,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srv_1"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"server_tool_delta","text":"ignore"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":"hello"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");
    const chunks: Array<{
      type: string;
      text?: string;
      finishReason?: string;
    }> = [];
    for await (const chunk of readAnthropicSse({
      ok: true,
      status: 200,
      body: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(sse));
          c.close();
        },
      }),
    })) {
      chunks.push(
        chunk as { type: string; text?: string; finishReason?: string },
      );
    }
    expect(chunks.some((c) => c.type === "text" && c.text === "hello")).toBe(
      true,
    );
    expect(chunks.at(-1)).toEqual({
      type: "completed",
      finishReason: "end_turn",
    });
  });
});

import { describe, expect, it } from "vitest";
import { classifyGeminiFailure, GeminiSdkError } from "../src/index.js";
import { geminiRequestBody, sanitizeGeminiToolSchema } from "../src/request.js";

describe("BE-P1-13 Gemini adapter edge cases", () => {
  it("maps HTTP 404 and 413 to RequestRejected", () => {
    expect(
      classifyGeminiFailure(new GeminiSdkError(404, "unknown_404")).kind,
    ).toBe("RequestRejected");
    expect(
      classifyGeminiFailure(new GeminiSdkError(413, "unknown_413")).kind,
    ).toBe("RequestRejected");
  });

  it("sanitizes additionalProperties, const, contains, nullable type arrays, and top-level oneOf for Gemini", () => {
    const waitLikeSchema = {
      type: "object",
      additionalProperties: false,
      oneOf: [
        {
          properties: {
            kind: { const: "TimeReached" },
            until: { type: ["string", "null"] },
          },
          required: ["kind", "until"],
        },
        {
          properties: {
            kind: { const: "WorkCompleted" },
            workIds: {
              type: "array",
              items: { type: "string" },
              contains: { type: "string" },
            },
            mode: { enum: ["any", "all"] },
          },
          required: ["kind", "workIds"],
        },
      ],
    };
    const sanitized = sanitizeGeminiToolSchema(waitLikeSchema);
    expect(sanitized.additionalProperties).toBeUndefined();
    expect(sanitized.oneOf).toBeUndefined();
    expect(sanitized.type).toBe("object");
    const props = sanitized.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(props.kind).toEqual({ type: "string", enum: ["TimeReached"] });
    expect(props.until).toEqual({ type: "string", nullable: true });
    expect(props.workIds).toEqual({
      type: "array",
      items: { type: "string" },
    });
    expect(props.mode).toEqual({ type: "string", enum: ["any", "all"] });

    const body = geminiRequestBody("gemini-2.5-pro", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gemini-2.5-pro",
      instructions: [],
      inputItems: [{ _tag: "Message", role: "user", text: "wait" }],
      toolDefinitions: [
        {
          name: "wait",
          description: "Wait for condition.",
          schemaJson: JSON.stringify(waitLikeSchema),
        },
      ],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    });
    const tools = body.tools as Array<{
      functionDeclarations: Array<{ parameters: Record<string, unknown> }>;
    }>;
    expect(tools[0]?.functionDeclarations[0]?.parameters).toEqual(sanitized);
  });

  it("handles Turn-0 empty inputItems, omits empty object properties, accepts zero-arg functionCall, and emits turn-unique callRefs", async () => {
    const turn0 = geminiRequestBody("gemini-2.5-pro", {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "model-gemini",
      instructions: [
        { slotId: "sys", authorityRole: "A0", text: "Run verification." },
      ],
      inputItems: [],
      toolDefinitions: [
        {
          name: "zero_arg_tool",
          description: "No params",
          schemaJson: '{"type":"object","properties":{}}',
        },
      ],
      outputContractRef: "oc-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [],
    });
    expect(Array.isArray(turn0.contents)).toBe(true);
    expect((turn0.contents as unknown[]).length).toBe(1);
    const decls = (
      turn0.tools as Array<{
        functionDeclarations: Array<{ parameters: Record<string, unknown> }>;
      }>
    )[0]?.functionDeclarations;
    expect(decls?.[0]?.parameters).toEqual({ type: "object" });

    const { readGeminiSse } = await import("../src/sse.js");
    const sseText =
      'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"zero_arg_tool"}}]},"finishReason":"STOP"}]}\n\n';
    const makeStream = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(sseText));
            c.close();
          },
        }),
      );
    const turn1Chunks: Array<{ type: string; callRef?: string }> = [];
    for await (const chunk of readGeminiSse(makeStream(), {
      callRefPrefix: "gemini_turn_a",
    })) {
      turn1Chunks.push(chunk as { type: string; callRef?: string });
    }
    const turn2Chunks: Array<{ type: string; callRef?: string }> = [];
    for await (const chunk of readGeminiSse(makeStream(), {
      callRefPrefix: "gemini_turn_b",
    })) {
      turn2Chunks.push(chunk as { type: string; callRef?: string });
    }
    expect(turn1Chunks[0]?.callRef).toBe("gemini_turn_a_1");
    expect(turn2Chunks[0]?.callRef).toBe("gemini_turn_b_1");
    expect(turn1Chunks[0]?.callRef).not.toBe(turn2Chunks[0]?.callRef);
  });

  it("handles extended Gemini finishReason values without throwing protocol errors", async () => {
    const { readGeminiSse } = await import("../src/sse.js");
    for (const [wireReason, expected] of [
      ["OTHER", "stop"],
      ["PAUSE_TURN", "stop"],
      ["PROHIBITED_CONTENT", "content_filter"],
    ] as const) {
      const sseText = `data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]},"finishReason":"${wireReason}"}]}\n\n`;
      const chunks: Array<{ type: string; finishReason?: string }> = [];
      for await (const chunk of readGeminiSse(
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode(sseText));
              c.close();
            },
          }),
        ),
      )) {
        chunks.push(chunk as { type: string; finishReason?: string });
      }
      expect(chunks.at(-1)).toEqual({
        type: "completed",
        finishReason: expected,
      });
    }
  });
});

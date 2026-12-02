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
});

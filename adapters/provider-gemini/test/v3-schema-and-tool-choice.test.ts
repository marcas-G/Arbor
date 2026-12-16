import type { PortableModelRequestV2 } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import { geminiRequestBody } from "../src/request.js";

describe("Gemini v3.0 responseSchemaJson & toolChoice: none", () => {
  it("maps responseSchemaJson to generationConfig.responseSchema and toolChoice: 'none' to NONE", () => {
    const request: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gemini-2.5-pro",
      instructions: [
        {
          slotId: "sys",
          authorityRole: "A0",
          text: "PureExtract",
        },
      ],
      toolDefinitions: [
        {
          name: "read",
          description: "Read",
          schemaJson: '{"type":"object","properties":{}}',
        },
      ],
      inputItems: [{ _tag: "Message", role: "user", text: "Extract JSON" }],
      outputContractRef: "pure-extract-json-v1",
      budget: { maxOutputTokens: 512 },
      cacheHints: [],
      toolChoice: "none",
      responseSchemaJson: JSON.stringify({
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      }),
    };

    const body = geminiRequestBody("gemini-2.5-pro", request);
    expect(body.generationConfig).toMatchObject({
      responseMimeType: "application/json",
      responseSchema: {
        type: "object",
        required: ["ok"],
      },
    });
    expect(body.toolConfig).toEqual({
      functionCallingConfig: { mode: "NONE" },
    });
  });
});

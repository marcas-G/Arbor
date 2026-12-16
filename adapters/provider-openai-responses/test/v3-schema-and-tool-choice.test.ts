import type { PortableModelRequestV2 } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import { openAIResponsesRequestBody } from "../src/request.js";

describe("OpenAI Responses v3.0 responseSchemaJson & toolChoice: none", () => {
  it("maps responseSchemaJson to text.format json_schema and toolChoice: 'none' to 'none'", () => {
    const request: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "deepseek-v4-flash",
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
        properties: { status: { type: "string" } },
        required: ["status"],
        additionalProperties: false,
      }),
    };

    const body = openAIResponsesRequestBody("deepseek-v4-flash", request);
    expect(body.tool_choice).toBe("none");
    expect(body.text).toMatchObject({
      format: {
        type: "json_schema",
        name: "structured_output",
      },
    });
  });
});

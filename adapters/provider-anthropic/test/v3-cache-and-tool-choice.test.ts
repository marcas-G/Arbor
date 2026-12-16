import type { PortableModelRequestV2 } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import { anthropicRequestBody } from "../src/request.js";

describe("Anthropic v3.0 cacheBreakpoint allocator (<= 4) & toolChoice: none", () => {
  it("caps total cache_control breakpoints at <= 4 even with Seg 2 cacheBreakpoint + tools + messages", () => {
    const request: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [
        {
          slotId: "sys-canonical",
          authorityRole: "A0",
          text: "System rules",
          trust: "CanonicalInstruction",
          cacheClass: "Stable",
        },
        {
          slotId: "semantic-cpu-seg2-epoch-frozen",
          authorityRole: "A5",
          text: "MEMORY.md index + WorkingNotes snapshot",
          trust: "ImportedArtifact",
          cacheClass: "Stable",
          cacheBreakpoint: true,
        },
      ],
      toolDefinitions: [
        {
          name: "dispatch_executor",
          description: "Dispatch executor",
          schemaJson: '{"type":"object","properties":{}}',
        },
      ],
      inputItems: [
        { _tag: "Message", role: "user", text: "Hello" },
        { _tag: "Message", role: "assistant", text: "Hi" },
        { _tag: "Message", role: "user", text: "Fix bug" },
      ],
      outputContractRef: "tool-invocation-v1",
      budget: { maxOutputTokens: 1024 },
      cacheHints: [{ cacheClass: "Stable" }],
    };

    const body = anthropicRequestBody("claude-sonnet-4-5", request);

    const countCacheControls = (node: unknown): number => {
      if (node === null || typeof node !== "object") return 0;
      if (Array.isArray(node)) {
        return node.reduce((acc, item) => acc + countCacheControls(item), 0);
      }
      const obj = node as Record<string, unknown>;
      let total =
        "cache_control" in obj && obj.cache_control !== undefined ? 1 : 0;
      for (const val of Object.values(obj)) {
        total += countCacheControls(val);
      }
      return total;
    };

    const totalBreakpoints = countCacheControls(body);
    expect(totalBreakpoints).toBeGreaterThanOrEqual(1);
    expect(totalBreakpoints).toBeLessThanOrEqual(4);
  });

  it("maps toolChoice: 'none' to Anthropic { type: 'none' } for PureExtract mode", () => {
    const request: PortableModelRequestV2 = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "claude-sonnet-4-5",
      instructions: [
        {
          slotId: "sys",
          authorityRole: "A0",
          text: "Extract JSON",
        },
      ],
      toolDefinitions: [
        {
          name: "read",
          description: "Read",
          schemaJson: '{"type":"object","properties":{}}',
        },
      ],
      inputItems: [{ _tag: "Message", role: "user", text: "Extract now" }],
      outputContractRef: "pure-extract-json-v1",
      budget: { maxOutputTokens: 512 },
      cacheHints: [],
      toolChoice: "none",
    };

    const body = anthropicRequestBody("claude-sonnet-4-5", request);
    expect(body.tool_choice).toEqual({ type: "none" });
  });
});

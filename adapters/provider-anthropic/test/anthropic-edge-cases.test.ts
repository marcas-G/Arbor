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
    expect(ok.thinking).toEqual({ type: "enabled", budget_tokens: 2047 });
  });

  it("maps HTTP 404 and 413 to RequestRejected", () => {
    expect(
      classifyAnthropicFailure(new AnthropicSdkError(404, "unknown_404")).kind,
    ).toBe("RequestRejected");
    expect(
      classifyAnthropicFailure(new AnthropicSdkError(413, "unknown_413")).kind,
    ).toBe("RequestRejected");
  });
});

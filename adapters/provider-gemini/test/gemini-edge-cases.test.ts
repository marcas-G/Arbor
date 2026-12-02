import { describe, expect, it } from "vitest";
import { classifyGeminiFailure, GeminiSdkError } from "../src/index.js";

describe("BE-P1-13 Gemini adapter edge cases", () => {
  it("maps HTTP 404 and 413 to RequestRejected", () => {
    expect(
      classifyGeminiFailure(new GeminiSdkError(404, "unknown_404")).kind,
    ).toBe("RequestRejected");
    expect(
      classifyGeminiFailure(new GeminiSdkError(413, "unknown_413")).kind,
    ).toBe("RequestRejected");
  });
});

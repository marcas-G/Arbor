import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_CATALOG } from "../src/model-catalog.data.js";
import { resolveModelCatalogEntry } from "../src/model-catalog.js";

describe("default provider model catalog", () => {
  it.each([
    ["model-deepseek-compatible", "deepseek-anthropic"],
    ["model-qwen-compatible", "qwen-anthropic"],
    ["model-openrouter-compatible", "openrouter-anthropic"],
  ])(
    "%s is an explicit Anthropic Messages deployment profile",
    (modelRef, family) => {
      const entry = resolveModelCatalogEntry(DEFAULT_MODEL_CATALOG, modelRef);
      expect(entry).toMatchObject({
        modelRef,
        adapterId: "provider-anthropic",
        capability: {
          family,
          capabilities: ["text", "tools"],
        },
      });
      expect(entry?.capability.capabilities).not.toContain("reasoning");
    },
  );
});

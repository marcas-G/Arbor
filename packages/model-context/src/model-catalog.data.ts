import type { ModelCatalog } from "@arbor/ports";

/**
 * P16 `01` §4 — the declarative default model catalog (Whitelisted data
 * file, P16 `02` §0 WL). Entries are pure data; adding a compatible-provider
 * model under an existing protocol family happens here without touching any
 * core or adapter code (E4a).
 */
export const DEFAULT_MODEL_CATALOG: ModelCatalog = {
  defaultModelRef: "model-openai",
  entries: [
    {
      modelRef: "model-openai",
      adapterId: "provider-openai",
      capability: {
        modelRef: "model-openai",
        family: "openai",
        contextWindow: 128000,
        outputCeiling: 4096,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
      priceSheetVersion: "openai-2026-01",
    },
    {
      modelRef: "model-openai-responses",
      adapterId: "provider-openai-responses",
      capability: {
        modelRef: "model-openai-responses",
        family: "openai-responses",
        contextWindow: 200000,
        outputCeiling: 16384,
        toolProtocol: "json",
        portableRequestCompatibility: {
          operationKinds: ["Inference", "CompactionSummary"],
          inputItemKinds: [
            "Message",
            "ToolCall",
            "ToolResult",
            "ControlResult",
            "ContextUpdate",
            "ReasoningAttachment",
          ],
        },
        capabilities: ["text", "tools", "reasoning"],
      },
    },
    {
      modelRef: "model-anthropic",
      adapterId: "provider-anthropic",
      capability: {
        modelRef: "model-anthropic",
        family: "anthropic",
        contextWindow: 200000,
        outputCeiling: 16384,
        toolProtocol: "json",
        portableRequestCompatibility: {
          operationKinds: ["Inference", "CompactionSummary"],
          inputItemKinds: [
            "Message",
            "ToolCall",
            "ToolResult",
            "ControlResult",
            "ContextUpdate",
            "ReasoningAttachment",
          ],
        },
        capabilities: ["text", "tools", "reasoning"],
      },
    },
    {
      modelRef: "model-gemini",
      adapterId: "provider-gemini",
      capability: {
        modelRef: "model-gemini",
        family: "gemini",
        contextWindow: 1000000,
        outputCeiling: 16384,
        toolProtocol: "json",
        portableRequestCompatibility: {
          operationKinds: ["Inference", "CompactionSummary"],
          inputItemKinds: [
            "Message",
            "ToolCall",
            "ToolResult",
            "ControlResult",
            "ContextUpdate",
            "ReasoningAttachment",
          ],
        },
        capabilities: ["text", "tools", "reasoning"],
      },
    },
    {
      // Local DeepSeek Flash deployment profile (2026-09-30). A distinct
      // modelRef preserves the qualified model-openai binding fingerprint.
      modelRef: "model-deepseek-v4-flash",
      adapterId: "provider-openai",
      capability: {
        modelRef: "model-deepseek-v4-flash",
        family: "deepseek",
        contextWindow: 128000,
        outputCeiling: 8192,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
      knownDeployments: ["dep-agicto-deepseek-flash"],
    },
    {
      // Named compatible-provider profiles keep deployment identity explicit.
      // Capability qualification remains deployment-specific.
      modelRef: "model-deepseek-compatible",
      adapterId: "provider-openai",
      capability: {
        modelRef: "model-deepseek-compatible",
        family: "deepseek-compatible",
        contextWindow: 128000,
        outputCeiling: 8192,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
    },
    {
      modelRef: "model-qwen-compatible",
      adapterId: "provider-openai",
      capability: {
        modelRef: "model-qwen-compatible",
        family: "qwen-compatible",
        contextWindow: 128000,
        outputCeiling: 8192,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
    },
    {
      modelRef: "model-openrouter-compatible",
      adapterId: "provider-openai",
      capability: {
        modelRef: "model-openrouter-compatible",
        family: "openrouter-compatible",
        contextWindow: 128000,
        outputCeiling: 8192,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
    },
    {
      // P16 E4a proof-of-construction: a compatible provider under the
      // EXISTING openai-chat-completions-sse family is pure catalog data +
      // a deployment fixture + qualification evidence — zero core/adapter
      // code (verify-provider-extension.mjs --mode compatible proves it).
      modelRef: "model-openai-compat-echo",
      adapterId: "provider-openai",
      capability: {
        modelRef: "model-openai-compat-echo",
        family: "openai-compat",
        contextWindow: 64000,
        outputCeiling: 2048,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
      knownDeployments: ["dep-openai-compat-echo"],
    },
  ],
};

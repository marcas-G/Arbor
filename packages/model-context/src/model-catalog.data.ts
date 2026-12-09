import type { ModelCatalog } from "@arbor/ports";

/**
 * P16 `01` §4 — the declarative default model catalog (Whitelisted data
 * file, P16 `02` §0 WL). Entries are pure data; adding a compatible-provider
 * model under an existing protocol family happens here without touching any
 * core or adapter code (E4a).
 */
export const DEFAULT_MODEL_CATALOG: ModelCatalog = {
  defaultModelRef: "model-openai-responses",
  entries: [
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
            "AttachmentRef",
          ],
        },
        capabilities: ["text", "tools", "reasoning"],
      },
    },
    {
      modelRef: "model-openai",
      adapterId: "provider-openai-responses",
      capability: {
        modelRef: "model-openai",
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
            "AttachmentRef",
          ],
        },
        capabilities: ["text", "tools", "reasoning"],
      },
      priceSheetVersion: "openai-2026-01",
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
            "AttachmentRef",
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
            "AttachmentRef",
          ],
        },
        capabilities: ["text", "tools", "reasoning"],
      },
    },
    {
      // DeepSeek deployment profile using Anthropic Messages protocol.
      modelRef: "model-deepseek-v4-flash",
      adapterId: "provider-anthropic",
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
      // Named vendor profiles keep deployment identity explicit.
      // Capability qualification remains deployment-specific.
      modelRef: "model-deepseek-compatible",
      adapterId: "provider-anthropic",
      capability: {
        modelRef: "model-deepseek-compatible",
        family: "deepseek-anthropic",
        contextWindow: 128000,
        outputCeiling: 8192,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
    },
    {
      modelRef: "model-qwen-compatible",
      adapterId: "provider-anthropic",
      capability: {
        modelRef: "model-qwen-compatible",
        family: "qwen-anthropic",
        contextWindow: 128000,
        outputCeiling: 8192,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
    },
    {
      modelRef: "model-openrouter-compatible",
      adapterId: "provider-anthropic",
      capability: {
        modelRef: "model-openrouter-compatible",
        family: "openrouter-anthropic",
        contextWindow: 128000,
        outputCeiling: 8192,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
    },
    {
      // P16 E4a proof-of-construction: a compatible provider under the
      // EXISTING openai-responses family is pure catalog data +
      // a deployment fixture + qualification evidence — zero core/adapter
      // code (verify-provider-extension.mjs --mode compatible proves it).
      modelRef: "model-openai-compat-echo",
      adapterId: "provider-openai-responses",
      capability: {
        modelRef: "model-openai-compat-echo",
        family: "openai-responses-compat",
        contextWindow: 64000,
        outputCeiling: 2048,
        toolProtocol: "json",
        capabilities: ["text", "tools"],
      },
      knownDeployments: ["dep-openai-compat-echo"],
    },
  ],
};

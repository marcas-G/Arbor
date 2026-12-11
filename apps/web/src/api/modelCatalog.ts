export type ModelProtocolFamily =
  | "openai-responses"
  | "anthropic-messages"
  | "google-gemini";

export type ProviderPresetId =
  | "openai"
  | "xai"
  | "volcengine"
  | "azure-foundry"
  | "vllm"
  | "anthropic"
  | "deepseek"
  | "qwen"
  | "zhipu"
  | "kimi"
  | "minimax"
  | "openrouter"
  | "custom";

export type ModelQualificationTier = "Verified" | "Experimental";

export const MODEL_PROTOCOL_FAMILIES = [
  "openai-responses",
  "anthropic-messages",
  "google-gemini",
] as const;

export const PROTOCOL_DEFAULTS: Readonly<
  Record<
    ModelProtocolFamily,
    { readonly endpoint: string; readonly placeholderModel: string }
  >
> = {
  "openai-responses": {
    endpoint: "https://api.openai.com/v1",
    placeholderModel: "gpt-4.1",
  },
  "anthropic-messages": {
    endpoint: "https://api.anthropic.com/v1",
    placeholderModel: "claude-sonnet-4-20250514",
  },
  "google-gemini": {
    endpoint: "https://generativelanguage.googleapis.com/v1beta",
    placeholderModel: "gemini-2.5-pro",
  },
};

export interface ProviderPresetSpec {
  readonly id: ProviderPresetId;
  readonly endpoint: string;
  readonly defaultModel: string;
}

export const PROTOCOL_PRESETS: Readonly<
  Record<ModelProtocolFamily, ReadonlyArray<ProviderPresetSpec>>
> = {
  "openai-responses": [
    {
      id: "openai",
      endpoint: "https://api.openai.com/v1",
      defaultModel: "gpt-4.1",
    },
    {
      id: "xai",
      endpoint: "https://api.x.ai/v1",
      defaultModel: "grok-3",
    },
    {
      id: "volcengine",
      endpoint: "https://ark.cn-beijing.volces.com/api/v3",
      defaultModel: "",
    },
    {
      id: "azure-foundry",
      endpoint: "https://<resource>.openai.azure.com/openai/v1",
      defaultModel: "gpt-4.1",
    },
    {
      id: "vllm",
      endpoint: "http://127.0.0.1:8000/v1",
      defaultModel: "",
    },
    {
      id: "custom",
      endpoint: "",
      defaultModel: "",
    },
  ],
  "anthropic-messages": [
    {
      id: "anthropic",
      endpoint: "https://api.anthropic.com/v1",
      defaultModel: "claude-sonnet-4-20250514",
    },
    {
      id: "deepseek",
      endpoint: "https://api.deepseek.com/anthropic",
      defaultModel: "deepseek-chat",
    },
    {
      id: "qwen",
      endpoint: "https://dashscope.aliyuncs.com/apps/anthropic",
      defaultModel: "qwen-max",
    },
    {
      id: "zhipu",
      endpoint: "https://open.bigmodel.cn/api/anthropic",
      defaultModel: "glm-4.5",
    },
    {
      id: "kimi",
      endpoint: "https://api.moonshot.cn/anthropic",
      defaultModel: "kimi-k2-0905-preview",
    },
    {
      id: "minimax",
      endpoint: "https://api.minimaxi.com/anthropic",
      defaultModel: "MiniMax-M2",
    },
    {
      id: "openrouter",
      endpoint: "https://openrouter.ai/api",
      defaultModel: "anthropic/claude-sonnet-4",
    },
    {
      id: "custom",
      endpoint: "",
      defaultModel: "",
    },
  ],
  "google-gemini": [],
};

interface OfficialQualificationRule {
  readonly protocol: ModelProtocolFamily;
  readonly endpoints: ReadonlyArray<string>;
  readonly models: ReadonlyArray<string>;
}

const OFFICIAL_L3_RULES: ReadonlyArray<OfficialQualificationRule> = [
  {
    protocol: "openai-responses",
    endpoints: ["https://api.openai.com/v1", "https://api.openai.com"],
    models: ["gpt-5", "gpt-5-mini", "gpt-4.1", "gpt-4.1-mini", "o4-mini", "o3"],
  },
  {
    protocol: "anthropic-messages",
    endpoints: ["https://api.anthropic.com/v1", "https://api.anthropic.com"],
    models: [
      "claude-sonnet-4-20250514",
      "claude-opus-4-20250514",
      "claude-3-7-sonnet-latest",
      "claude-3-5-sonnet-latest",
    ],
  },
  {
    protocol: "anthropic-messages",
    endpoints: [
      "https://api.deepseek.com/anthropic",
      "https://api.deepseek.com/anthropic/v1",
    ],
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    protocol: "anthropic-messages",
    endpoints: [
      "https://dashscope.aliyuncs.com/apps/anthropic",
      "https://dashscope.aliyuncs.com/apps/anthropic/v1",
    ],
    models: ["qwen-max", "qwen-plus", "qwen3-coder-plus"],
  },
  {
    protocol: "google-gemini",
    endpoints: [
      "https://generativelanguage.googleapis.com/v1beta",
      "https://generativelanguage.googleapis.com",
    ],
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
];

export const normalizeEndpointForMatch = (raw: string): string => {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${cleanPath}`;
  } catch {
    return trimmed.toLowerCase();
  }
};

export const isModelProtocolFamily = (
  value: unknown,
): value is ModelProtocolFamily =>
  typeof value === "string" &&
  (MODEL_PROTOCOL_FAMILIES as ReadonlyArray<string>).includes(value);

const STANDARD_OPENAI_MODEL_PATTERN = /^(gpt-\d|o[134](?:-|$)|chatgpt-)/iu;
const STANDARD_ANTHROPIC_MODEL_PATTERN = /^claude-/iu;
const STANDARD_HOSTED_MODEL_PATTERN =
  /^(?:gpt-\d|o[134](?:-|$)|chatgpt-|claude-|deepseek-|gemini-|grok-|qwen(?:-|\d)|glm-|kimi-|minimax-)/iu;

const isHostedHttpsEndpoint = (raw: string): boolean => {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" && !isLoopbackEndpoint(raw);
  } catch {
    return false;
  }
};

export const isStandardOpenAiOrAnthropicModel = (
  protocol: ModelProtocolFamily,
  model: string,
  endpoint?: string | null,
): boolean => {
  const cleanModel = model.trim();
  if (cleanModel === "") return false;
  if (endpoint !== undefined && endpoint !== null && endpoint.trim() !== "") {
    if (!isHostedHttpsEndpoint(endpoint)) {
      return false;
    }
    return (
      isModelProtocolFamily(protocol) &&
      STANDARD_HOSTED_MODEL_PATTERN.test(cleanModel)
    );
  }
  if (protocol === "openai-responses") {
    return STANDARD_OPENAI_MODEL_PATTERN.test(cleanModel);
  }
  if (protocol === "anthropic-messages") {
    return STANDARD_ANTHROPIC_MODEL_PATTERN.test(cleanModel);
  }
  return false;
};

export const isStandardOpenAiOrAnthropicModelName = (
  model: string,
  endpoint?: string | null,
): boolean => {
  const cleanModel = model.trim();
  if (cleanModel === "") return false;
  if (endpoint !== undefined && endpoint !== null && endpoint.trim() !== "") {
    if (!isHostedHttpsEndpoint(endpoint)) {
      return false;
    }
    return STANDARD_HOSTED_MODEL_PATTERN.test(cleanModel);
  }
  return (
    STANDARD_OPENAI_MODEL_PATTERN.test(cleanModel) ||
    STANDARD_ANTHROPIC_MODEL_PATTERN.test(cleanModel)
  );
};

export const classifyModelQualification = (
  protocol: ModelProtocolFamily,
  endpoint: string,
  model: string,
): ModelQualificationTier | null => {
  const cleanModel = model.trim();
  if (cleanModel === "") {
    return null;
  }
  const normalizedEndpoint = normalizeEndpointForMatch(endpoint);
  if (
    protocol === "openai-responses" &&
    (normalizedEndpoint === "https://api.openai.com/v1" ||
      normalizedEndpoint === "https://api.openai.com") &&
    STANDARD_OPENAI_MODEL_PATTERN.test(cleanModel)
  ) {
    return "Verified";
  }
  if (
    protocol === "anthropic-messages" &&
    (normalizedEndpoint === "https://api.anthropic.com/v1" ||
      normalizedEndpoint === "https://api.anthropic.com") &&
    STANDARD_ANTHROPIC_MODEL_PATTERN.test(cleanModel)
  ) {
    return "Verified";
  }
  const matched = OFFICIAL_L3_RULES.some(
    (rule) =>
      rule.protocol === protocol &&
      rule.endpoints.includes(normalizedEndpoint) &&
      rule.models.includes(cleanModel),
  );
  return matched ? "Verified" : "Experimental";
};

export const suggestedVerifiedModels = (
  protocol: ModelProtocolFamily,
  endpoint: string,
): ReadonlyArray<string> => {
  const normalizedEndpoint = normalizeEndpointForMatch(endpoint);
  const exactRule = OFFICIAL_L3_RULES.find(
    (rule) =>
      rule.protocol === protocol && rule.endpoints.includes(normalizedEndpoint),
  );
  if (exactRule !== undefined) {
    return exactRule.models;
  }
  const protocolRule = OFFICIAL_L3_RULES.find(
    (rule) => rule.protocol === protocol,
  );
  return protocolRule?.models ?? [];
};

export const defaultPresetForProtocol = (
  protocol: ModelProtocolFamily,
): ProviderPresetId => PROTOCOL_PRESETS[protocol][0]?.id ?? "custom";

export const inferProtocolPreset = (
  protocol: ModelProtocolFamily,
  endpoint: string,
): ProviderPresetId => {
  const presets = PROTOCOL_PRESETS[protocol];
  const normalized = normalizeEndpointForMatch(endpoint);
  for (const preset of presets) {
    if (
      preset.id !== "custom" &&
      normalizeEndpointForMatch(preset.endpoint) === normalized
    ) {
      return preset.id;
    }
  }
  return "custom";
};

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const CHARS_PER_TOKEN_ESTIMATE = 4;

export const resolveModelContextWindow = (
  modelName: string | null | undefined,
  protocol?: ModelProtocolFamily | null,
  explicitContextWindow?: number | undefined,
): number => {
  if (
    explicitContextWindow !== undefined &&
    Number.isFinite(explicitContextWindow) &&
    explicitContextWindow > 0
  ) {
    return Math.round(explicitContextWindow);
  }
  const normalized = (modelName ?? "").trim().toLowerCase();
  if (normalized.length > 0) {
    if (normalized.includes("gemini")) return 1_000_000;
    if (normalized.includes("claude")) return 200_000;
    if (
      normalized.startsWith("gpt-5") ||
      normalized.startsWith("gpt-4.1") ||
      normalized.startsWith("o3") ||
      normalized.startsWith("o4")
    ) {
      return 200_000;
    }
    if (normalized === "gpt-4" || normalized.startsWith("gpt-4-0")) {
      return 8_192;
    }
    if (normalized.startsWith("gpt-4-32k")) {
      return 32_768;
    }
    if (normalized.startsWith("gpt-3.5")) {
      return 16_385;
    }
    if (normalized.includes("openai-compat-echo")) {
      return 64_000;
    }
    if (
      normalized.includes("gpt-4o") ||
      normalized.includes("gpt-4-turbo") ||
      normalized.includes("deepseek") ||
      normalized.includes("qwen") ||
      normalized.includes("glm-") ||
      normalized.includes("kimi") ||
      normalized.includes("minimax")
    ) {
      return 128_000;
    }
  }
  if (protocol === "google-gemini") return 1_000_000;
  if (protocol === "anthropic-messages") return 200_000;
  if (protocol === "openai-responses") return 200_000;
  return DEFAULT_CONTEXT_WINDOW_TOKENS;
};

export const isLoopbackEndpoint = (raw: string): boolean => {
  try {
    const host = new URL(raw.trim()).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  } catch {
    return false;
  }
};

export const estimateContextPercent = (input: {
  readonly conversationChars: number;
  readonly draftChars: number;
  readonly contextWindowTokens: number;
}): number => {
  if (
    !Number.isFinite(input.contextWindowTokens) ||
    input.contextWindowTokens <= 0
  ) {
    return 0;
  }
  const totalChars =
    Math.max(0, input.conversationChars) + Math.max(0, input.draftChars);
  if (totalChars === 0) return 0;
  const estimatedTokens = Math.ceil(totalChars / CHARS_PER_TOKEN_ESTIMATE);
  return Math.min(
    100,
    Math.max(
      0,
      Math.round((estimatedTokens / input.contextWindowTokens) * 100),
    ),
  );
};

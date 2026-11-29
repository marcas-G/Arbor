export type ModelProtocolFamily =
  | "openai-responses"
  | "openai-compatible"
  | "anthropic-messages"
  | "google-gemini";

export type OpenAICompatiblePresetId =
  | "openai"
  | "deepseek"
  | "qwen"
  | "openrouter"
  | "local-loopback"
  | "custom";

export type ModelQualificationTier = "Verified" | "Experimental";

export const MODEL_PROTOCOL_FAMILIES: ReadonlyArray<ModelProtocolFamily> = [
  "openai-responses",
  "openai-compatible",
  "anthropic-messages",
  "google-gemini",
];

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
  "openai-compatible": {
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

export interface CompatiblePresetSpec {
  readonly id: OpenAICompatiblePresetId;
  readonly endpoint: string;
  readonly defaultModel: string;
}

export const OPENAI_COMPATIBLE_PRESETS: ReadonlyArray<CompatiblePresetSpec> = [
  {
    id: "openai",
    endpoint: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
  },
  {
    id: "deepseek",
    endpoint: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
  },
  {
    id: "qwen",
    endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-max",
  },
  {
    id: "openrouter",
    endpoint: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-4.1-mini",
  },
  {
    id: "local-loopback",
    endpoint: "http://127.0.0.1:11434/v1",
    defaultModel: "",
  },
  {
    id: "custom",
    endpoint: "",
    defaultModel: "",
  },
];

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
    protocol: "openai-compatible",
    endpoints: ["https://api.openai.com/v1", "https://api.openai.com"],
    models: ["gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini"],
  },
  {
    protocol: "openai-compatible",
    endpoints: ["https://api.deepseek.com/v1", "https://api.deepseek.com"],
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    protocol: "openai-compatible",
    endpoints: ["https://dashscope.aliyuncs.com/compatible-mode/v1"],
    models: ["qwen-max", "qwen-plus", "qwen3-coder-plus"],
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

export const inferCompatiblePreset = (
  endpoint: string,
): OpenAICompatiblePresetId => {
  const normalized = normalizeEndpointForMatch(endpoint);
  for (const preset of OPENAI_COMPATIBLE_PRESETS) {
    if (
      preset.id !== "custom" &&
      normalizeEndpointForMatch(preset.endpoint) === normalized
    ) {
      return preset.id;
    }
  }
  return "custom";
};

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { secretRef } from "../../packages/ports/dist/provider.js";

const INLINE_SECRET_REF = "arbor:inline-secret";

const isDeepSeekEndpoint = (endpoint) => {
  try {
    const hostname = new URL(endpoint).hostname.toLowerCase();
    return hostname === "deepseek.com" || hostname.endsWith(".deepseek.com");
  } catch {
    return false;
  }
};

const readTrimmedKeyFile = (filePath) => {
  if (!filePath || !existsSync(filePath)) return undefined;
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return undefined;
  const match = raw.match(
    /^(?:export\s+)?[A-Z0-9_]+\s*=\s*["']?([^\s"']+)["']?/m,
  );
  return match ? match[1] : raw;
};

/**
 * Resolve evaluation provider settings from environment variables or defaults.
 *
 * Supported protocols (matching V1_NATIVE_MODEL_CATALOG in v3.1.0):
 * - "openai-responses" (default: OpenAI Responses API)
 * - "anthropic-messages" (Anthropic Claude or Anthropic-compatible endpoints such as DeepSeek /api/deepseek/anthropic)
 * - "gemini-generate-content" (Google Gemini API)
 *
 * Never prints or serializes raw API keys.
 */
export const resolveEvalProviderConfig = (overrides = {}) => {
  const protocolFamily =
    overrides.protocolFamily ??
    process.env.ARBOR_EVAL_PROTOCOL?.trim() ??
    "openai-responses";

  if (
    protocolFamily !== "openai-responses" &&
    protocolFamily !== "anthropic-messages" &&
    protocolFamily !== "gemini-generate-content"
  ) {
    throw new Error(
      `Unsupported ARBOR_EVAL_PROTOCOL "${protocolFamily}". Use "openai-responses", "anthropic-messages", or "gemini-generate-content".`,
    );
  }

  const modelRef =
    protocolFamily === "openai-responses"
      ? "model-openai-responses"
      : protocolFamily === "anthropic-messages"
        ? "model-anthropic"
        : "model-gemini";
  const defaultEndpoint =
    protocolFamily === "anthropic-messages"
      ? "https://api.deepseek.com/anthropic"
      : protocolFamily === "gemini-generate-content"
        ? "https://generativelanguage.googleapis.com"
        : "https://api.openai.com/v1";
  const defaultWireModel =
    protocolFamily === "anthropic-messages"
      ? "deepseek-chat"
      : protocolFamily === "gemini-generate-content"
        ? "gemini-2.5-pro"
        : "gpt-5";
  const endpoint =
    overrides.endpoint ??
    process.env.ARBOR_EVAL_BASE_URL?.trim() ??
    defaultEndpoint;
  const wireModelName =
    overrides.wireModelName ??
    process.env.ARBOR_EVAL_MODEL?.trim() ??
    defaultWireModel;

  const isDeepSeek = isDeepSeekEndpoint(endpoint);
  const explicitKeyEnv = process.env.ARBOR_EVAL_API_KEY_ENV?.trim();
  const explicitKeyFile = process.env.ARBOR_EVAL_API_KEY_FILE?.trim();
  const defaultKeyFile = isDeepSeek
    ? join(homedir(), "deepseek_key.txt")
    : join(homedir(), ".config/arbor/codex-provider.key");

  const apiKey =
    overrides.apiKey ??
    (explicitKeyEnv ? process.env[explicitKeyEnv]?.trim() : undefined) ??
    readTrimmedKeyFile(explicitKeyFile) ??
    (isDeepSeek
      ? process.env.DEEPSEEK_API_KEY?.trim()
      : protocolFamily === "anthropic-messages"
        ? process.env.ANTHROPIC_API_KEY?.trim()
        : protocolFamily === "gemini-generate-content"
          ? process.env.GEMINI_API_KEY?.trim()
          : process.env.OPENAI_API_KEY?.trim() ||
            process.env.CPA_API_KEY?.trim()) ??
    readTrimmedKeyFile(defaultKeyFile);

  if (!apiKey) {
    throw new Error(
      `Missing API key for ${protocolFamily} (${wireModelName}). Set OPENAI_API_KEY / ANTHROPIC_API_KEY / DEEPSEEK_API_KEY / GEMINI_API_KEY or ARBOR_EVAL_API_KEY_FILE.`,
    );
  }

  return {
    protocolFamily,
    modelRef,
    endpoint,
    wireModelName,
    deployment: {
      deploymentId: `eval-${protocolFamily}-${wireModelName}`,
      modelRef,
      endpoint,
      wireModelName,
      secretRef: secretRef(INLINE_SECRET_REF),
      executionPolicyOverrides: {
        connectTimeoutMs: 60_000,
        firstEventTimeoutMs: 180_000,
        streamIdleTimeoutMs: 90_000,
      },
    },
    secretStore: {
      _tag: "Inline",
      material: apiKey,
    },
    publicSummary: {
      protocolFamily,
      modelRef,
      endpoint,
      wireModelName,
    },
  };
};

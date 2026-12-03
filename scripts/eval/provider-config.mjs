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
 * Supported protocols:
 * - "openai-chat-completions" (default: DeepSeek API, model "deepseek-chat")
 * - "openai-responses" (e.g. GPT-6.1-sol via Responses API)
 *
 * Never prints or serializes raw API keys.
 */
export const resolveEvalProviderConfig = (overrides = {}) => {
  const protocolFamily =
    overrides.protocolFamily ??
    process.env.ARBOR_EVAL_PROTOCOL?.trim() ??
    "openai-responses";

  if (
    protocolFamily !== "openai-chat-completions" &&
    protocolFamily !== "openai-responses"
  ) {
    throw new Error(
      `Unsupported ARBOR_EVAL_PROTOCOL "${protocolFamily}". Use "openai-chat-completions" or "openai-responses".`,
    );
  }

  const isResponses = protocolFamily === "openai-responses";
  const modelRef = isResponses ? "model-openai-responses" : "model-openai";
  const endpoint =
    overrides.endpoint ??
    process.env.ARBOR_EVAL_BASE_URL?.trim() ??
    "https://api.deepseek.com/v1";
  const wireModelName =
    overrides.wireModelName ??
    process.env.ARBOR_EVAL_MODEL?.trim() ??
    "deepseek-flash";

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
      : process.env.OPENAI_API_KEY?.trim() ||
        process.env.CPA_API_KEY?.trim()) ??
    readTrimmedKeyFile(defaultKeyFile);

  if (!apiKey) {
    throw new Error(
      `Missing API key for ${protocolFamily} (${wireModelName}). Set DEEPSEEK_API_KEY / OPENAI_API_KEY or ARBOR_EVAL_API_KEY_FILE.`,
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

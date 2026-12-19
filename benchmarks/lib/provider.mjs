import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const trimTrailingSlashes = (url) => url.replace(/\/+$/u, "");

const isDeepSeekApiUrl = (rawUrl) => {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === "api.deepseek.com" ||
      host === "deepseek.com" ||
      host.endsWith(".deepseek.com")
    );
  } catch {
    return false;
  }
};

/**
 * Derive OpenAI Responses, OpenAI Chat Completions, and Anthropic Messages
 * base URLs from a single provider endpoint so all four agents can hit the
 * exact same underlying model without hand-editing multiple configs.
 */
const deriveEndpoints = (rawEndpoint, overrides = {}) => {
  const clean = trimTrailingSlashes(rawEndpoint);
  let responsesUrl = overrides.responsesUrl;
  let openaiBaseUrl = overrides.openaiBaseUrl;
  let anthropicBaseUrl = overrides.anthropicBaseUrl;

  if (isDeepSeekApiUrl(clean)) {
    responsesUrl ??= "https://api.deepseek.com/responses";
    openaiBaseUrl ??= "https://api.deepseek.com/v1";
    anthropicBaseUrl ??= "https://api.deepseek.com/anthropic";
  } else if (clean.endsWith("/responses")) {
    const root = clean.slice(0, -"/responses".length);
    responsesUrl ??= clean;
    openaiBaseUrl ??= root.endsWith("/v1") ? root : `${root}/v1`;
    anthropicBaseUrl ??= root.endsWith("/v1")
      ? root.slice(0, -"/v1".length)
      : root;
  } else if (clean.endsWith("/v1")) {
    responsesUrl ??= clean;
    openaiBaseUrl ??= clean;
    anthropicBaseUrl ??= clean.slice(0, -"/v1".length);
  } else {
    responsesUrl ??= clean;
    openaiBaseUrl ??= `${clean}/v1`;
    anthropicBaseUrl ??= clean;
  }

  return {
    responsesUrl: trimTrailingSlashes(responsesUrl),
    openaiBaseUrl: trimTrailingSlashes(openaiBaseUrl),
    anthropicBaseUrl: trimTrailingSlashes(anthropicBaseUrl),
  };
};

const readSecretFromArborConfig = (secretConfig, configPath) => {
  if (!secretConfig || typeof secretConfig !== "object") return undefined;
  if (secretConfig.kind === "env" && typeof secretConfig.ref === "string") {
    return process.env[secretConfig.ref]?.trim() || undefined;
  }
  if (
    secretConfig.kind === "inline" &&
    typeof secretConfig.value === "string"
  ) {
    return secretConfig.value.trim() || undefined;
  }
  if (secretConfig.kind === "file" && typeof secretConfig.ref === "string") {
    const baseDir =
      typeof secretConfig.root === "string" && secretConfig.root.length > 0
        ? secretConfig.root
        : dirname(configPath);
    const keyFile = isAbsolute(secretConfig.ref)
      ? secretConfig.ref
      : join(baseDir, secretConfig.ref);
    if (!existsSync(keyFile)) {
      throw new Error(`Provider secret file not found: ${keyFile}`);
    }
    return readFileSync(keyFile, "utf8").trim() || undefined;
  }
  return undefined;
};

/**
 * Resolve unified benchmark provider settings.
 * Precedence: explicit CLI flags -> BENCH_* env vars -> Arbor config file.
 * Secret values are kept only in memory (or mode 0600 ephemeral files) and
 * never serialized into logs or benchmark reports.
 */
export const resolveProviderConfig = (options = {}) => {
  const arborConfigPath = resolve(
    options.arborConfig ??
      process.env.BENCH_ARBOR_CONFIG ??
      process.env.ARBOR_CONFIG ??
      join(homedir(), ".config/arbor/arbor.config.json"),
  );

  let arborFile = null;
  if (existsSync(arborConfigPath)) {
    arborFile = JSON.parse(readFileSync(arborConfigPath, "utf8"));
  }

  const providerBlock = arborFile?.provider ?? {};
  const model =
    options.model ??
    process.env.BENCH_MODEL ??
    providerBlock.wireModelName ??
    providerBlock.modelRef;
  if (!model) {
    throw new Error(
      `No benchmark model resolved. Pass --model or configure ${arborConfigPath}.`,
    );
  }

  const protocolFamily =
    options.protocolFamily ??
    process.env.BENCH_PROTOCOL_FAMILY ??
    providerBlock.protocolFamily ??
    "openai-responses";

  const rawEndpoint =
    options.endpoint ??
    process.env.BENCH_ENDPOINT ??
    providerBlock.endpoint ??
    "https://api.openai.com/v1";

  const endpoints = deriveEndpoints(rawEndpoint, {
    responsesUrl:
      options.responsesUrl ?? process.env.BENCH_RESPONSES_URL ?? undefined,
    openaiBaseUrl:
      options.openaiBaseUrl ?? process.env.BENCH_OPENAI_BASE_URL ?? undefined,
    anthropicBaseUrl:
      options.anthropicBaseUrl ??
      process.env.BENCH_ANTHROPIC_BASE_URL ??
      undefined,
  });

  const apiKey =
    process.env.BENCH_API_KEY?.trim() ||
    (options.apiKeyFile
      ? readFileSync(resolve(options.apiKeyFile), "utf8").trim()
      : undefined) ||
    readSecretFromArborConfig(providerBlock.secret, arborConfigPath) ||
    process.env.OPENAI_API_KEY?.trim() ||
    process.env.ANTHROPIC_API_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim();

  if (!apiKey) {
    throw new Error(
      "No API key resolved. Set BENCH_API_KEY, pass --api-key-file, or configure secret in ~/.config/arbor/arbor.config.json.",
    );
  }

  const reasoningEffort =
    options.reasoningEffort ?? process.env.BENCH_REASONING_EFFORT ?? "medium";

  const codexBaseUrl = endpoints.responsesUrl.endsWith("/responses")
    ? endpoints.responsesUrl.slice(0, -"/responses".length)
    : endpoints.responsesUrl;

  return {
    model,
    protocolFamily,
    rawEndpoint,
    responsesUrl: endpoints.responsesUrl,
    codexBaseUrl,
    openaiBaseUrl: endpoints.openaiBaseUrl,
    anthropicBaseUrl: endpoints.anthropicBaseUrl,
    geminiBaseUrl:
      options.geminiBaseUrl ??
      process.env.BENCH_GEMINI_BASE_URL ??
      (protocolFamily === "gemini-generate-content"
        ? trimTrailingSlashes(rawEndpoint)
        : "https://generativelanguage.googleapis.com/v1beta"),
    reasoningEffort,
    apiKey,
    /** Safe summary without secrets for reports and manifests. */
    safeSummary: {
      model,
      protocolFamily,
      responsesUrl: endpoints.responsesUrl,
      codexBaseUrl,
      openaiBaseUrl: endpoints.openaiBaseUrl,
      anthropicBaseUrl: endpoints.anthropicBaseUrl,
      reasoningEffort,
    },
  };
};

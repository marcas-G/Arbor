import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { anthropicEndpointOf } from "@arbor/provider-anthropic";
import { geminiEndpointOf } from "@arbor/provider-gemini";
import { openAIResponsesEndpointOf } from "@arbor/provider-openai-responses";
import { makeExternalServiceSettings } from "./external-service-settings.js";
import {
  isSafeServiceEndpoint,
  type V1ProviderProtocolFamily,
} from "./provider-adapters-v1.js";
import {
  type ArborConfigFileResult,
  defaultArborConfigPath,
} from "./provider-config.js";

export interface ModelSetup {
  readonly configured: boolean;
  readonly configPath?: string;
  readonly firstRunProcessExecutionMode?: FirstRunProcessExecutionMode;
  readonly status: () => {
    readonly configured: boolean;
    readonly model: string | null;
  };
  readonly save: (input: unknown) => Promise<void>;
  readonly requestRestart: () => void;
  readonly notifyConfiguredChange?: (configured: boolean) => void;
  readonly waitUntilConfigured?: () => Promise<void>;
}

export type FirstRunProcessExecutionMode = "Disabled" | "NativeOsSupportedOnly";

const MODEL_SETUP_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  "authentication-failed":
    "Model provider rejected the API key (401/403). Please verify your credentials.",
  "provider-rate-limited":
    "Upstream model provider rate-limited the connection check (429). Please retry shortly.",
  "provider-unavailable":
    "Upstream model provider is temporarily unavailable or overloaded (5xx). Please retry shortly or switch endpoints.",
  "provider-rejected":
    "Model provider rejected the request (4xx). Please verify the endpoint URL and model name.",
  "connection-failed":
    "Could not reach the model provider endpoint. Please check the URL and network connectivity.",
  "invalid-provider-response":
    "Model provider returned an unexpected response format.",
};

export class ModelSetupError extends Error {
  readonly httpStatus: number;
  readonly userMessage: string;

  constructor(
    readonly code: string,
    httpStatus = 400,
    userMessage?: string,
  ) {
    const resolvedMessage =
      userMessage ?? MODEL_SETUP_ERROR_MESSAGES[code] ?? code;
    super(resolvedMessage);
    this.httpStatus = httpStatus;
    this.userMessage = resolvedMessage;
  }
}

export const DEFAULT_MODEL_SETUP_CONNECT_TIMEOUT_MS = 45_000;

const isLocal = (hostname: string) =>
  hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";

const decodeProtocolFamily = (raw: unknown): V1ProviderProtocolFamily => {
  if (raw === undefined) return "openai-responses";
  if (raw === "openai-responses") return "openai-responses";
  if (raw === "anthropic-messages") return "anthropic-messages";
  if (raw === "google-gemini" || raw === "gemini-generate-content") {
    return "gemini-generate-content";
  }
  throw new ModelSetupError("invalid-input");
};

const decode = (input: unknown) => {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw new ModelSetupError("invalid-input");
  const data = input as Record<string, unknown>;
  if (
    typeof data.endpoint !== "string" ||
    typeof data.model !== "string" ||
    (data.apiKey !== undefined && typeof data.apiKey !== "string")
  )
    throw new ModelSetupError("invalid-input");
  const protocolFamily = decodeProtocolFamily(data.protocol);
  const model = data.model.trim();
  const apiKey = typeof data.apiKey === "string" ? data.apiKey.trim() : "";
  if (
    !model ||
    model.length > 200 ||
    apiKey.length > 16384 ||
    /[\r\n\0]/u.test(apiKey)
  )
    throw new ModelSetupError("invalid-input");
  let endpoint: URL;
  try {
    endpoint = new URL(data.endpoint.trim());
  } catch {
    throw new ModelSetupError("invalid-endpoint");
  }
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !(
      endpoint.protocol === "https:" ||
      (endpoint.protocol === "http:" && isLocal(endpoint.hostname))
    )
  )
    throw new ModelSetupError("invalid-endpoint");
  if (!apiKey && !isLocal(endpoint.hostname))
    throw new ModelSetupError("invalid-input");
  endpoint.pathname = endpoint.pathname.replace(/\/+$/u, "");
  return {
    protocolFamily,
    endpoint: endpoint.href.replace(/\/+$/u, ""),
    model,
    apiKey,
  };
};

const checkConnection = async (
  input: ReturnType<typeof decode>,
): Promise<void> => {
  try {
    const url =
      input.protocolFamily === "anthropic-messages"
        ? anthropicEndpointOf(input.endpoint)
        : input.protocolFamily === "gemini-generate-content"
          ? geminiEndpointOf(input.endpoint, input.model).replace(
              ":streamGenerateContent?alt=sse",
              ":generateContent",
            )
          : openAIResponsesEndpointOf(input.endpoint);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(input.protocolFamily === "anthropic-messages"
        ? {
            "anthropic-version": "2023-06-01",
            ...(input.apiKey.length > 0 ? { "x-api-key": input.apiKey } : {}),
          }
        : input.protocolFamily === "gemini-generate-content"
          ? input.apiKey.length > 0
            ? { "x-goog-api-key": input.apiKey }
            : {}
          : input.apiKey.length > 0
            ? { authorization: `Bearer ${input.apiKey}` }
            : {}),
    };
    const payload =
      input.protocolFamily === "anthropic-messages"
        ? {
            model: input.model,
            max_tokens: 16,
            messages: [{ role: "user", content: "Reply with OK." }],
            stream: false,
          }
        : input.protocolFamily === "gemini-generate-content"
          ? {
              contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }],
              generationConfig: { maxOutputTokens: 16 },
            }
          : {
              model: input.model,
              input: "Reply with OK.",
              max_output_tokens: 16,
              stream: false,
            };
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DEFAULT_MODEL_SETUP_CONNECT_TIMEOUT_MS),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        throw new ModelSetupError("authentication-failed", 400);
      }
      if (response.status === 429) {
        throw new ModelSetupError("provider-rate-limited", 429);
      }
      if (response.status >= 500) {
        throw new ModelSetupError("provider-unavailable", 503);
      }
      throw new ModelSetupError("provider-rejected", 400);
    }
    let parsedBody: unknown;
    try {
      parsedBody = await response.json();
    } catch {
      throw new ModelSetupError("invalid-provider-response");
    }
    if (
      typeof parsedBody !== "object" ||
      parsedBody === null ||
      Array.isArray(parsedBody)
    ) {
      throw new ModelSetupError("invalid-provider-response");
    }
    const body = parsedBody as {
      id?: unknown;
      output?: unknown;
      output_text?: unknown;
      type?: unknown;
      content?: unknown;
      candidates?: unknown;
      error?: unknown;
    };
    if (body.error !== undefined && body.error !== null) {
      throw new ModelSetupError("invalid-provider-response");
    }
    const valid =
      input.protocolFamily === "anthropic-messages"
        ? body.type === "message" || Array.isArray(body.content)
        : input.protocolFamily === "gemini-generate-content"
          ? Array.isArray(body.candidates)
          : typeof body.id === "string" ||
            Array.isArray(body.output) ||
            typeof body.output_text === "string";
    if (!valid) {
      throw new ModelSetupError("invalid-provider-response");
    }
  } catch (error) {
    // Never return the provider body, headers, key or fetch exception to the UI.
    if (error instanceof ModelSetupError) throw error;
    throw new ModelSetupError("connection-failed");
  }
};

/** Host configuration, outside the domain command/event ledger. The credential
 * is private file material; the config keeps a SecretRef. */
export const makeModelSetup = (options: {
  readonly loaded: ArborConfigFileResult | undefined;
  readonly configured: boolean;
  /** The launcher supplies the current host qualification result. This is
   * only used when creating a brand-new config; an existing runtime setting
   * remains the user's immutable startup snapshot. */
  readonly firstRunProcessExecutionMode?: FirstRunProcessExecutionMode;
  readonly configPath?: string;
  readonly requestRestart: () => void;
  readonly checkConnection?: (input: {
    readonly protocolFamily?: V1ProviderProtocolFamily;
    readonly endpoint: string;
    readonly model: string;
    readonly apiKey: string;
  }) => Promise<void>;
}): ModelSetup => {
  const configPath = resolve(
    options.configPath ??
      (options.loaded?.ok === true
        ? options.loaded.path
        : defaultArborConfigPath()),
  );
  const settings = makeExternalServiceSettings({
    configPath,
    ...(options.firstRunProcessExecutionMode !== undefined
      ? { firstRunProcessExecutionMode: options.firstRunProcessExecutionMode }
      : {}),
  });
  let configuredState = options.configured;
  let resolveConfigured: (() => void) | undefined;
  const configuredPromise = configuredState
    ? Promise.resolve()
    : new Promise<void>((res) => {
        resolveConfigured = res;
      });
  const notifyConfiguredChange = (next: boolean): void => {
    configuredState = next;
    if (next) {
      resolveConfigured?.();
      resolveConfigured = undefined;
    }
  };
  let saving = false;
  return {
    get configured() {
      return configuredState;
    },
    configPath,
    ...(options.firstRunProcessExecutionMode !== undefined
      ? { firstRunProcessExecutionMode: options.firstRunProcessExecutionMode }
      : {}),
    notifyConfiguredChange,
    waitUntilConfigured: () => configuredPromise,
    status: () => {
      if (!configuredState) {
        return { configured: false, model: null };
      }
      try {
        const listed = settings.listModelDeployments();
        const def =
          listed.deployments.find((d) => d.isDefault) ?? listed.deployments[0];
        if (def !== undefined) {
          return {
            configured: true,
            model: def.wireModelName ?? def.modelRef ?? null,
          };
        }
      } catch {
        // Fall back to startup snapshot below when config file cannot be read.
      }
      if (options.loaded?.ok === true) {
        return {
          configured: true,
          model:
            options.loaded.config.provider.wireModelName ??
            options.loaded.config.provider.modelRef ??
            null,
        };
      }
      return { configured: true, model: null };
    },
    requestRestart: options.requestRestart,
    save: async (value) => {
      if (saving) throw new ModelSetupError("save-in-progress");
      const input = decode(value);
      saving = true;
      try {
        await (options.checkConnection ?? checkConnection)(input);
        settings.saveLegacyFirstRunSetup({
          protocolFamily: input.protocolFamily,
          endpoint: input.endpoint,
          model: input.model,
          apiKey: input.apiKey,
          ...(options.firstRunProcessExecutionMode !== undefined
            ? {
                firstRunProcessExecutionMode:
                  options.firstRunProcessExecutionMode,
              }
            : {}),
        });
      } catch (error) {
        if (error instanceof ModelSetupError) throw error;
        throw new ModelSetupError("configuration-write-failed");
      } finally {
        saving = false;
      }
    },
  };
};

const isLoopbackEndpointUrl = (endpoint: string | undefined): boolean => {
  if (!endpoint || !isSafeServiceEndpoint(endpoint)) return false;
  try {
    const parsed = new URL(endpoint);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLocal(parsed.hostname)
    );
  } catch {
    return false;
  }
};

/** Existing file/env/inline deployments remain valid. This tests material
 * availability only; a network probe occurs on setup save. */
export const hasConfiguredModel = (
  loaded: ArborConfigFileResult | undefined,
): boolean => {
  if (loaded?.ok !== true) {
    const baseUrl = process.env.ARBOR_MODEL_BASE_URL;
    const modelName = process.env.ARBOR_MODEL_NAME;
    const key =
      process.env[process.env.ARBOR_MODEL_API_KEY_VAR ?? "ARBOR_MODEL_API_KEY"];
    return Boolean(
      baseUrl &&
        modelName &&
        isSafeServiceEndpoint(baseUrl) &&
        (key || isLoopbackEndpointUrl(baseUrl)),
    );
  }
  const provider = loaded.config.provider;
  if (
    provider.modelRef === "model-fake" ||
    provider.modelRef === "model-testecho"
  )
    return false;
  if (
    !provider.endpoint ||
    !isSafeServiceEndpoint(provider.endpoint) ||
    (!provider.wireModelName && !provider.modelRef)
  )
    return false;
  const secret = provider.secret;
  if (!secret) {
    return isLoopbackEndpointUrl(provider.endpoint);
  }
  try {
    if (secret.kind === "inline") return Boolean(secret.value?.trim());
    if (secret.kind === "env")
      return Boolean(process.env[secret.ref ?? ""]?.trim());
    if (!secret.ref || (!isAbsolute(secret.ref) && !secret.root)) return false;
    return (
      readFileSync(
        resolve(secret.root ?? process.cwd(), secret.ref),
        "utf8",
      ).trim().length > 0
    );
  } catch {
    return false;
  }
};

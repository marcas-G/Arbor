import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { makeExternalServiceSettings } from "./external-service-settings.js";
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

export class ModelSetupError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const isLocal = (hostname: string) =>
  hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";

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
  return { endpoint: endpoint.href.replace(/\/+$/u, ""), model, apiKey };
};

const checkConnection = async (
  input: ReturnType<typeof decode>,
): Promise<void> => {
  try {
    const response = await fetch(`${input.endpoint}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(input.apiKey.length > 0
          ? { authorization: `Bearer ${input.apiKey}` }
          : {}),
      },
      body: JSON.stringify({
        model: input.model,
        messages: [{ role: "user", content: "Reply with OK." }],
        max_tokens: 16,
        stream: false,
      }),
      signal: AbortSignal.timeout(60000),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ModelSetupError(
        response.status === 401 || response.status === 403
          ? "authentication-failed"
          : "provider-rejected",
      );
    }
    const body = (await response.json()) as {
      choices?: { message?: { content?: unknown } }[];
    };
    if (
      !Array.isArray(body.choices) ||
      !body.choices.some(
        (choice) =>
          typeof choice.message?.content === "string" &&
          choice.message.content.length > 0,
      )
    )
      throw new ModelSetupError("invalid-provider-response");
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
      if (options.loaded?.ok === true) {
        return {
          configured: true,
          model:
            options.loaded.config.provider.wireModelName ??
            options.loaded.config.provider.modelRef ??
            null,
        };
      }
      try {
        const listed = settings.listModelDeployments();
        const def =
          listed.deployments.find((d) => d.isDefault) ?? listed.deployments[0];
        return {
          configured: true,
          model: def?.wireModelName ?? def?.modelRef ?? null,
        };
      } catch {
        return { configured: true, model: null };
      }
    },
    requestRestart: options.requestRestart,
    save: async (value) => {
      if (saving) throw new ModelSetupError("save-in-progress");
      const input = decode(value);
      saving = true;
      try {
        await (options.checkConnection ?? checkConnection)(input);
        settings.saveLegacyFirstRunSetup({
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
        notifyConfiguredChange(true);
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
  if (!endpoint) return false;
  try {
    return isLocal(new URL(endpoint).hostname);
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
      baseUrl && modelName && (key || isLoopbackEndpointUrl(baseUrl)),
    );
  }
  const provider = loaded.config.provider;
  if (
    provider.modelRef === "model-fake" ||
    provider.modelRef === "model-testecho"
  )
    return false;
  if (!provider.endpoint || (!provider.wireModelName && !provider.modelRef))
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

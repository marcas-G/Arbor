import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type {
  ModelDeployment,
  ProviderExecutionPolicyOverrides,
  ProviderReasoningConfig,
} from "@arbor/ports";
import { secretRef } from "@arbor/ports";

/**
 * Standard Arbor configuration file (`arbor.config.json`).
 *
 * The provider section is the ModelDeployment source of truth (P16 `01`
 * §5): pure data, SecretRef only — the raw credential NEVER lives in this
 * file. Resolution precedence: config file → legacy env vars → the
 * deterministic fake provider (CI never needs network).
 *
 * Lookup order for the file itself: $ARBOR_CONFIG, then ./arbor.config.json,
 * then ~/.config/arbor/arbor.config.json.
 */

export interface ArborProviderSecretConfig {
  /** "env": `ref` names the environment variable holding the key.
   *  "file": `ref` is a path (relative to `root` when given) to a file whose
   *  trimmed content is the key.
   *  "inline": the key value lives in this config file itself. The deployment
   *  still carries only a sentinel SecretRef — the value is materialized into
   *  a process-local SecretStore at composition, so no-leak invariants
   *  (logs/journal/diagnostics) are unchanged. Keep the file out of VCS. */
  readonly kind: "env" | "file" | "inline";
  readonly ref?: string;
  readonly root?: string;
  readonly value?: string;
}

export interface ArborProviderConfigFile {
  readonly runtime?: {
    readonly overrideMode?: "Disabled";
    readonly processExecutionMode?: {
      readonly version: 1;
      readonly processExecutionMode: ProcessExecutionMode;
    };
  };
  readonly provider: {
    readonly deploymentId: string;
    readonly protocolFamily?:
      | "openai-responses"
      | "anthropic-messages"
      | "gemini-generate-content";
    readonly modelRef: string;
    readonly endpoint?: string;
    readonly wireModelName?: string;
    readonly secret?: ArborProviderSecretConfig;
    readonly executionPolicyOverrides?: ProviderExecutionPolicyOverrides;
    readonly extraHeaders?: ReadonlyArray<Record<string, string>>;
    readonly reasoning?: ProviderReasoningConfig;
  };
}

export type ProcessExecutionMode = "Disabled" | "NativeOsSupportedOnly";

/** Closed, fail-closed decoder for the optional P12 startup process mode. */
export const processExecutionModeOfConfig = (
  value: unknown,
): ProcessExecutionMode => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "Disabled";
  }
  const root = value as Record<string, unknown>;
  if (!("runtime" in root)) return "Disabled";
  const runtime = root.runtime;
  if (
    typeof runtime !== "object" ||
    runtime === null ||
    Array.isArray(runtime) ||
    Object.keys(runtime).some((key) => key !== "processExecutionMode")
  ) {
    return "Disabled";
  }
  const setting = (runtime as Record<string, unknown>).processExecutionMode;
  if (setting === undefined) return "Disabled";
  if (
    typeof setting !== "object" ||
    setting === null ||
    Array.isArray(setting)
  ) {
    return "Disabled";
  }
  const record = setting as Record<string, unknown>;
  if (
    Object.keys(record).length !== 2 ||
    record.version !== 1 ||
    (record.processExecutionMode !== "Disabled" &&
      record.processExecutionMode !== "NativeOsSupportedOnly")
  ) {
    return "Disabled";
  }
  return record.processExecutionMode;
};

/** The config-file snapshot owns process mode; programmatic composition
 * overrides cannot widen the production process surface. */
export const bindProcessExecutionModeSnapshot = <A extends object>(
  config: unknown,
  overrides: A,
): A & { readonly processExecutionMode: ProcessExecutionMode } => ({
  ...overrides,
  processExecutionMode: processExecutionModeOfConfig(config),
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const hasValidRuntimeShape = (value: unknown): boolean => {
  if (value === undefined) return true;
  if (!isPlainRecord(value)) return false;
  if (!("runtime" in value) || value.runtime === undefined) return true;
  const runtime = value.runtime;
  if (!isPlainRecord(runtime)) return false;
  for (const key of Object.keys(runtime)) {
    if (key !== "processExecutionMode" && key !== "overrideMode") {
      return false;
    }
  }
  if (
    "overrideMode" in runtime &&
    runtime.overrideMode !== undefined &&
    runtime.overrideMode !== "Disabled"
  ) {
    return false;
  }
  if (
    "processExecutionMode" in runtime &&
    runtime.processExecutionMode !== undefined
  ) {
    const setting = runtime.processExecutionMode;
    if (!isPlainRecord(setting)) return false;
    if (
      Object.keys(setting).length !== 2 ||
      setting.version !== 1 ||
      (setting.processExecutionMode !== "Disabled" &&
        setting.processExecutionMode !== "NativeOsSupportedOnly")
    ) {
      return false;
    }
  }
  return true;
};

export const isExplicitlyDisabledOverride = (value: unknown): boolean => {
  if (!isPlainRecord(value)) return false;
  const runtime = value.runtime;
  return isPlainRecord(runtime) && runtime.overrideMode === "Disabled";
};

export const resolveProcessExecutionMode = (input: {
  readonly config: unknown;
  readonly linuxWorkspaceWriteEnabledQualified: boolean;
}): ProcessExecutionMode => {
  if (input.config !== undefined && !hasValidRuntimeShape(input.config)) {
    return "Disabled";
  }
  if (isExplicitlyDisabledOverride(input.config)) {
    return "Disabled";
  }
  if (input.linuxWorkspaceWriteEnabledQualified) {
    return "NativeOsSupportedOnly";
  }
  return "Disabled";
};

/** Sentinel SecretRef for inline credentials (value never enters the
 * deployment object — INV-P16-8 shape preserved). */
export const INLINE_SECRET_REF = "arbor:inline-secret";

export interface LoadedProviderConfig {
  readonly deployment: ModelDeployment;
  readonly protocolFamily?:
    | "openai-responses"
    | "anthropic-messages"
    | "gemini-generate-content";
  /** Which secret adapter must back the SecretStorePort for this ref kind. */
  readonly secretStore:
    | { readonly _tag: "Env" }
    | { readonly _tag: "File"; readonly root: string }
    | { readonly _tag: "Inline"; readonly material: string };
}

export type ProviderConfigError = {
  readonly _tag: "ProviderConfigInvalid";
  readonly path: string;
  readonly reason: string;
};

const PRIMARY_CONFIG_FILENAME = "config.json";
const LEGACY_CONFIG_FILENAME = "arbor.config.json";

const pathExists = (targetPath: string): boolean => {
  try {
    statSync(targetPath);
    return true;
  } catch {
    return false;
  }
};

const pickConfigInDir = (configDir: string): string => {
  const primary = resolve(configDir, PRIMARY_CONFIG_FILENAME);
  if (pathExists(primary)) return primary;
  const legacy = resolve(configDir, LEGACY_CONFIG_FILENAME);
  if (pathExists(legacy)) return legacy;
  return primary;
};

const nonEmptyEnv = (value: string | undefined): string | undefined =>
  value !== undefined && value.length > 0 ? value : undefined;

const isFileDatabaseEnv = (value: string | undefined): value is string =>
  value !== undefined &&
  value.length > 0 &&
  value !== ":memory:" &&
  !value.startsWith("file::memory:");

export const defaultArborConfigPath = (
  overrideDatabaseFile?: string,
  explicitConfigPath?: string,
): string => {
  const explicitOverride = nonEmptyEnv(explicitConfigPath);
  if (explicitOverride !== undefined) {
    return resolve(explicitOverride);
  }
  const explicit = nonEmptyEnv(process.env.ARBOR_CONFIG);
  if (explicit !== undefined) {
    return resolve(explicit);
  }
  if (isFileDatabaseEnv(overrideDatabaseFile)) {
    return pickConfigInDir(dirname(resolve(overrideDatabaseFile)));
  }
  const dataDir = nonEmptyEnv(process.env.ARBOR_DATA_DIR);
  if (dataDir !== undefined) {
    return pickConfigInDir(resolve(dataDir));
  }
  const dbPath = process.env.ARBOR_DB;
  if (isFileDatabaseEnv(dbPath)) {
    return pickConfigInDir(dirname(resolve(dbPath)));
  }
  const xdgConfigHome = nonEmptyEnv(process.env.XDG_CONFIG_HOME);
  const home = nonEmptyEnv(process.env.HOME) ?? homedir();
  return pickConfigInDir(
    resolve(xdgConfigHome ?? join(home, ".config"), "arbor"),
  );
};

const candidatePaths = (
  overrideDatabaseFile?: string,
  explicitConfigPath?: string,
): ReadonlyArray<string> => {
  const explicitOverride = nonEmptyEnv(explicitConfigPath);
  if (explicitOverride !== undefined) {
    return [resolve(explicitOverride)];
  }
  const explicit = nonEmptyEnv(process.env.ARBOR_CONFIG);
  if (explicit !== undefined) {
    // An explicit installation/configuration location must not borrow a model
    // or runtime mode from an unrelated user's default configuration.
    return [resolve(explicit)];
  }
  if (isFileDatabaseEnv(overrideDatabaseFile)) {
    const dir = dirname(resolve(overrideDatabaseFile));
    return [
      resolve(dir, PRIMARY_CONFIG_FILENAME),
      resolve(dir, LEGACY_CONFIG_FILENAME),
    ];
  }
  const dataDir = nonEmptyEnv(process.env.ARBOR_DATA_DIR);
  if (dataDir !== undefined) {
    return [
      resolve(dataDir, PRIMARY_CONFIG_FILENAME),
      resolve(dataDir, LEGACY_CONFIG_FILENAME),
    ];
  }
  const dbPath = process.env.ARBOR_DB;
  if (isFileDatabaseEnv(dbPath)) {
    const dir = dirname(resolve(dbPath));
    return [
      resolve(dir, PRIMARY_CONFIG_FILENAME),
      resolve(dir, LEGACY_CONFIG_FILENAME),
    ];
  }
  // R1.5b: Do NOT prioritize untrusted cwd/arbor.config.json ahead of
  // ~/.config/arbor/config.json; only explicit --config / ARBOR_CONFIG overrides.
  const paths: string[] = [];
  const xdgConfigHome = nonEmptyEnv(process.env.XDG_CONFIG_HOME);
  const home = nonEmptyEnv(process.env.HOME);
  const configRoot =
    xdgConfigHome ?? (home !== undefined ? join(home, ".config") : undefined);
  if (configRoot !== undefined) {
    paths.push(
      resolve(configRoot, "arbor", PRIMARY_CONFIG_FILENAME),
      resolve(configRoot, "arbor", LEGACY_CONFIG_FILENAME),
    );
  }
  return paths;
};

/** Find and parse the standard config file; undefined = no config present. */
export type ArborConfigFileResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly config: ArborProviderConfigFile;
    }
  | { readonly ok: false; readonly error: ProviderConfigError };

export const findArborConfigFile = (
  overrideDatabaseFile?: string,
  explicitConfigPath?: string,
): ArborConfigFileResult | undefined => {
  for (const path of candidatePaths(overrideDatabaseFile, explicitConfigPath)) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        continue;
      }
      return {
        ok: false,
        error: {
          _tag: "ProviderConfigInvalid",
          path,
          reason: "Config file could not be read",
        },
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        ok: false,
        error: {
          _tag: "ProviderConfigInvalid",
          path,
          reason: "JSON parse failed",
        },
      };
    }
    const config = parsed as ArborProviderConfigFile;
    if (
      typeof config !== "object" ||
      config === null ||
      typeof config.provider !== "object" ||
      config.provider === null ||
      typeof config.provider.deploymentId !== "string" ||
      config.provider.deploymentId.length === 0 ||
      typeof config.provider.modelRef !== "string" ||
      config.provider.modelRef.length === 0
    ) {
      return {
        ok: false,
        error: {
          _tag: "ProviderConfigInvalid",
          path,
          reason:
            "provider.deploymentId and provider.modelRef are required strings",
        },
      };
    }
    const protocolFamily: unknown = config.provider.protocolFamily;
    if (protocolFamily !== undefined) {
      if (
        protocolFamily === "openai-chat-completions" ||
        protocolFamily === "openai-chat-completions-sse" ||
        protocolFamily === "openai-compatible"
      ) {
        return {
          ok: false,
          error: {
            _tag: "ProviderConfigInvalid",
            path,
            reason: `Legacy protocolFamily "${protocolFamily}" is no longer supported. Reconfigure with "openai-responses", "anthropic-messages", or "gemini-generate-content".`,
          },
        };
      }
      if (
        protocolFamily !== "openai-responses" &&
        protocolFamily !== "anthropic-messages" &&
        protocolFamily !== "gemini-generate-content"
      ) {
        return {
          ok: false,
          error: {
            _tag: "ProviderConfigInvalid",
            path,
            reason:
              'provider.protocolFamily must be "openai-responses", "anthropic-messages", or "gemini-generate-content"',
          },
        };
      }
    }
    const secret = config.provider.secret;
    if (secret !== undefined) {
      const shapeOk =
        (secret.kind === "env" &&
          typeof secret.ref === "string" &&
          secret.ref.length > 0) ||
        (secret.kind === "file" &&
          typeof secret.ref === "string" &&
          secret.ref.length > 0 &&
          (isAbsolute(secret.ref) || secret.root !== undefined)) ||
        (secret.kind === "inline" &&
          typeof secret.value === "string" &&
          secret.value.length > 0);
      if (!shapeOk) {
        return {
          ok: false,
          error: {
            _tag: "ProviderConfigInvalid",
            path,
            reason:
              "provider.secret must be { kind: 'env', ref } | { kind: 'file', ref, root? } | { kind: 'inline', value }",
          },
        };
      }
    }
    return { ok: true, path, config };
  }
  return undefined;
};

/** Build the deployment + secret-store selection from a parsed config file. */
export const providerDeploymentOfConfig = (
  config: ArborProviderConfigFile,
): LoadedProviderConfig => {
  const provider = config.provider;
  const secret = provider.secret;
  return {
    ...(provider.protocolFamily !== undefined
      ? { protocolFamily: provider.protocolFamily }
      : {}),
    deployment: {
      deploymentId: provider.deploymentId,
      modelRef: provider.modelRef,
      ...(provider.endpoint !== undefined && provider.endpoint.length > 0
        ? { endpoint: provider.endpoint }
        : {}),
      ...(provider.wireModelName !== undefined &&
      provider.wireModelName.length > 0
        ? { wireModelName: provider.wireModelName }
        : {}),
      ...(secret !== undefined
        ? {
            secretRef: secretRef(
              secret.kind === "inline"
                ? INLINE_SECRET_REF
                : (secret.ref as string),
            ),
          }
        : {}),
      ...(provider.executionPolicyOverrides !== undefined
        ? { executionPolicyOverrides: provider.executionPolicyOverrides }
        : {}),
      ...(provider.extraHeaders !== undefined
        ? { extraHeaders: provider.extraHeaders }
        : {}),
      ...(provider.reasoning !== undefined
        ? { reasoning: provider.reasoning }
        : {}),
    },
    secretStore:
      secret?.kind === "inline"
        ? { _tag: "Inline", material: secret.value as string }
        : secret?.kind === "file"
          ? {
              _tag: "File",
              root:
                secret.root ??
                (typeof secret.ref === "string" && isAbsolute(secret.ref)
                  ? dirname(secret.ref)
                  : resolve(process.cwd())),
            }
          : { _tag: "Env" },
  };
};

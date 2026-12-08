import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  type ModelDeployment,
  type ProviderExecutionPolicyOverrides,
  secretRef,
} from "@arbor/ports";

const nonEmpty = (value: string | undefined): string | undefined =>
  value !== undefined && value.length > 0 ? value : undefined;

const pathExists = (targetPath: string): boolean => {
  try {
    statSync(targetPath);
    return true;
  } catch {
    return false;
  }
};

const pickWithLegacyFallback = (
  primaryPath: string,
  legacyPath: string,
): string =>
  pathExists(primaryPath)
    ? primaryPath
    : pathExists(legacyPath)
      ? legacyPath
      : primaryPath;

const pickFirstExistingPath = (
  fallback: string,
  ...candidates: ReadonlyArray<string>
): string => candidates.find((candidate) => pathExists(candidate)) ?? fallback;

const isFileDatabase = (value: string | undefined): value is string =>
  value !== undefined &&
  value.length > 0 &&
  value !== ":memory:" &&
  !value.startsWith("file::memory:");

export interface DaemonRuntimePaths {
  readonly databaseFile: string;
  readonly dataDir: string;
  readonly blobRoot?: string;
}

/**
 * Resolve coherent daemon persistence paths from `ARBOR_DATA_DIR`, `ARBOR_DB`,
 * and `ARBOR_BLOB_DIR`. Fails closed if both `ARBOR_DATA_DIR` and `ARBOR_DB`
 * are explicitly set to different directories.
 */
export const resolveDaemonRuntimePaths = (
  overrideDatabaseFile?: string,
): DaemonRuntimePaths => {
  const envDataDir = nonEmpty(process.env.ARBOR_DATA_DIR);
  const envDatabaseFile = nonEmpty(process.env.ARBOR_DB);
  if (
    overrideDatabaseFile === undefined &&
    envDataDir !== undefined &&
    isFileDatabase(envDatabaseFile) &&
    dirname(resolve(envDatabaseFile)) !== resolve(envDataDir)
  ) {
    throw new Error(
      `Runtime context mismatch: ARBOR_DATA_DIR (${resolve(envDataDir)}) does not match dirname(ARBOR_DB) (${dirname(resolve(envDatabaseFile))})`,
    );
  }
  const databaseFile =
    overrideDatabaseFile ??
    envDatabaseFile ??
    (envDataDir !== undefined
      ? resolve(envDataDir, "arbor.db")
      : "./arbor-slice.db");
  const dataDir = isFileDatabase(databaseFile)
    ? dirname(resolve(databaseFile))
    : envDataDir !== undefined
      ? resolve(envDataDir)
      : process.cwd();
  const explicitBlobDir = nonEmpty(process.env.ARBOR_BLOB_DIR);
  const primaryBlobDir = resolve(dataDir, "blobs");
  const blobRoot =
    explicitBlobDir !== undefined
      ? resolve(explicitBlobDir)
      : isFileDatabase(databaseFile) || envDataDir !== undefined
        ? pickFirstExistingPath(
            primaryBlobDir,
            primaryBlobDir,
            ...(isFileDatabase(databaseFile)
              ? [`${resolve(databaseFile)}.blobs`]
              : []),
            resolve(dataDir, ".blobs"),
          )
        : undefined;
  return {
    databaseFile,
    dataDir,
    ...(blobRoot !== undefined ? { blobRoot } : {}),
  };
};

/**
 * Resolve the user Arbor configuration directory honoring `XDG_CONFIG_HOME`
 * before falling back to `$HOME/.config/arbor`.
 */
export const resolveArborConfigDir = (): string => {
  const xdgConfigHome = nonEmpty(process.env.XDG_CONFIG_HOME);
  const home = nonEmpty(process.env.HOME) ?? homedir();
  return resolve(xdgConfigHome ?? join(home, ".config"), "arbor");
};

/**
 * Resolve the volatile runtime state directory honoring `ARBOR_STATE_DIR`,
 * explicit `dataDir` isolation, then `XDG_STATE_HOME` / `$HOME/.local/state/arbor`.
 */
export const resolveArborStateDir = (dataDir?: string): string => {
  const explicitStateDir = nonEmpty(process.env.ARBOR_STATE_DIR);
  if (explicitStateDir !== undefined) {
    return resolve(explicitStateDir);
  }
  if (dataDir !== undefined && dataDir.length > 0) {
    return resolve(dataDir, "state");
  }
  const xdgStateHome = nonEmpty(process.env.XDG_STATE_HOME);
  const home = nonEmpty(process.env.HOME) ?? homedir();
  return resolve(xdgStateHome ?? join(home, ".local", "state"), "arbor");
};

/**
 * Resolve the independent verifier runtime directory inside the user data
 * directory (never `/tmp` in production).
 */
export const resolveVerificationRuntimeDirectory = (
  databaseFile?: string,
): string => {
  const explicitVerifyDir = nonEmpty(
    process.env.ARBOR_VERIFICATION_RUNTIME_DIR,
  );
  if (explicitVerifyDir !== undefined) {
    return resolve(explicitVerifyDir);
  }
  const envDataDir = nonEmpty(process.env.ARBOR_DATA_DIR);
  if (envDataDir !== undefined) {
    return resolve(envDataDir, "verification-runs");
  }
  if (isFileDatabase(databaseFile)) {
    return resolve(dirname(resolve(databaseFile)), "verification-runs");
  }
  const envDatabaseFile = process.env.ARBOR_DB;
  if (isFileDatabase(envDatabaseFile)) {
    return resolve(dirname(resolve(envDatabaseFile)), "verification-runs");
  }
  const xdgDataHome = nonEmpty(process.env.XDG_DATA_HOME);
  const baseDataHome = xdgDataHome ?? join(homedir(), ".local", "share");
  return pickWithLegacyFallback(
    resolve(baseDataHome, "arbor", "verification-runs"),
    resolve(baseDataHome, "Arbor", "verification-runs"),
  );
};

const isLoopbackBaseUrl = (raw: string): boolean => {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  } catch {
    return false;
  }
};

export const deploymentFromEnv = (): ModelDeployment | undefined => {
  const baseUrl = process.env.ARBOR_MODEL_BASE_URL;
  const modelName = process.env.ARBOR_MODEL_NAME;
  if (baseUrl === undefined || baseUrl.length === 0) {
    return undefined;
  }
  const keyVar = process.env.ARBOR_MODEL_API_KEY_VAR ?? "ARBOR_MODEL_API_KEY";
  const hasKey =
    keyVar in process.env && (process.env[keyVar] ?? "").length > 0;
  if (!hasKey && !isLoopbackBaseUrl(baseUrl)) {
    return undefined;
  }
  const policyJson = process.env.ARBOR_MODEL_POLICY_JSON;
  let executionPolicyOverrides: ProviderExecutionPolicyOverrides | undefined;
  if (policyJson !== undefined && policyJson.length > 0) {
    const parsed = JSON.parse(policyJson) as ProviderExecutionPolicyOverrides;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("ARBOR_MODEL_POLICY_JSON must be a JSON object");
    }
    executionPolicyOverrides = parsed;
  }
  return {
    deploymentId: process.env.ARBOR_PROVIDER_DEPLOYMENT_ID ?? "dep-env",
    modelRef: "model-openai-responses",
    endpoint: baseUrl,
    ...(modelName !== undefined && modelName.length > 0
      ? { wireModelName: modelName }
      : {}),
    ...(hasKey ? { secretRef: secretRef(keyVar) } : {}),
    ...(executionPolicyOverrides !== undefined
      ? { executionPolicyOverrides }
      : {}),
  };
};

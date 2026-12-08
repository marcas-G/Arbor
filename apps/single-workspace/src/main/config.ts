import { Principal, parse } from "@arbor/domain";
import {
  buildSingleWorkspaceLayer,
  type SingleWorkspaceConfig,
} from "../composition.js";
import { defaultSandboxAuthoritySource } from "../sandbox/sandbox-authority-default.js";
import { hasLinuxWorkspaceWriteEnabledQualificationSync } from "../sandbox/sandbox-linux-qualification.js";
import { hasConfiguredModel } from "../settings/model-setup.js";
import {
  findArborConfigFile,
  providerDeploymentOfConfig,
  resolveProcessExecutionMode,
} from "../settings/provider-config.js";
import {
  deploymentFromEnv,
  resolveDaemonRuntimePaths,
} from "../settings/runtime-context.js";
import {
  makeBasicAuthenticator,
  makeStaticAuthenticator,
} from "../transport/auth.js";
import {
  isTransientSqliteLock,
  type ProductionDaemonRunConfig,
  reportStartupPhase,
  type SchedulerQualificationEvent,
  schedulerWorkspaceTargets,
} from "./daemon-helpers.js";

export {
  isTransientSqliteLock,
  type ProductionDaemonRunConfig,
  reportStartupPhase,
  type SchedulerQualificationEvent,
  schedulerWorkspaceTargets,
};

const authenticatorFromEnv = () => {
  const serverPassword = process.env.ARBOR_SERVER_PASSWORD;
  if (serverPassword !== undefined && serverPassword.length > 0) {
    return makeBasicAuthenticator({
      username: process.env.ARBOR_SERVER_USERNAME ?? "arbor",
      password: serverPassword,
      ...(process.env.ARBOR_SERVER_PRINCIPAL !== undefined
        ? { principal: parse(Principal)(process.env.ARBOR_SERVER_PRINCIPAL) }
        : {}),
    });
  }
  const raw = process.env.ARBOR_AUTH_TOKENS;
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  const map: Record<string, Principal> = {};
  for (const pair of raw.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const token = pair.slice(0, eq).trim();
    const principal = pair.slice(eq + 1).trim();
    if (token.length > 0 && principal.length > 0) {
      map[token] = parse(Principal)(principal);
    }
  }
  return Object.keys(map).length === 0
    ? undefined
    : makeStaticAuthenticator(map);
};

/** The production composition entry: build the single-workspace slice layer
 * with every frozen production capability assembled. */
export const productionSingleWorkspaceConfig = (
  overrides: Partial<SingleWorkspaceConfig> & {
    readonly explicitConfigPath?: string;
  } = {},
): SingleWorkspaceConfig => {
  const authenticator = authenticatorFromEnv();
  const configFile = findArborConfigFile(
    overrides.databaseFile,
    overrides.explicitConfigPath,
  );
  if (configFile !== undefined && configFile.ok === false) {
    throw new Error(
      `invalid provider config ${configFile.error.path}: ${configFile.error.reason}`,
    );
  }
  const fromConfig =
    configFile !== undefined && configFile.ok === true
      ? providerDeploymentOfConfig(configFile.config)
      : undefined;
  const deployment = hasConfiguredModel(configFile)
    ? (fromConfig?.deployment ?? deploymentFromEnv())
    : undefined;
  const runtimePaths = resolveDaemonRuntimePaths(overrides.databaseFile);
  const trustedHostConfigurationSource =
    overrides.trustedHostConfigurationSource ?? defaultSandboxAuthoritySource();
  const resolvedMode = resolveProcessExecutionMode({
    config: configFile?.ok === true ? configFile.config : undefined,
    linuxWorkspaceWriteEnabledQualified:
      hasLinuxWorkspaceWriteEnabledQualificationSync(
        trustedHostConfigurationSource,
      ),
  });
  const processExecutionMode =
    overrides.processExecutionMode === "Disabled" ? "Disabled" : resolvedMode;
  return {
    databaseFile: runtimePaths.databaseFile,
    ...(runtimePaths.blobRoot !== undefined
      ? { blobRoot: runtimePaths.blobRoot }
      : {}),
    ...(process.env.ARBOR_PROJECT_ID !== undefined
      ? { projectId: process.env.ARBOR_PROJECT_ID as never }
      : {}),
    ...(authenticator !== undefined ? { authenticator } : {}),
    ...(deployment !== undefined
      ? {
          deployment,
          modelRef: deployment.modelRef,
          ...(fromConfig?.protocolFamily !== undefined
            ? { providerProtocolFamily: fromConfig.protocolFamily }
            : {}),
          secretRef: deployment.secretRef,
          ...(fromConfig?.secretStore !== undefined
            ? { secretStore: fromConfig.secretStore }
            : {}),
        }
      : {}),
    ...(trustedHostConfigurationSource === undefined
      ? {}
      : { trustedHostConfigurationSource }),
    ...overrides,
    processExecutionMode,
    requireRealProvider: true,
  };
};

export const main = (
  overrides: Partial<SingleWorkspaceConfig> & {
    readonly explicitConfigPath?: string;
  } = {},
): ReturnType<typeof buildSingleWorkspaceLayer> =>
  buildSingleWorkspaceLayer(productionSingleWorkspaceConfig(overrides));

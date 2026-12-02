import { Principal, parse, WorkspaceId } from "@arbor/domain";
import {
  buildSingleWorkspaceLayer,
  type SingleWorkspaceConfig,
} from "../composition.js";
import { defaultSandboxAuthoritySource } from "../sandbox/sandbox-authority-default.js";
import { hasLinuxWorkspaceWriteEnabledQualificationSync } from "../sandbox/sandbox-linux-qualification.js";
import {
  hasConfiguredModel,
  type ModelSetup,
} from "../settings/model-setup.js";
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
import type { WorkspacePreviewLifecycle } from "../transport/v1-runtime-preview-handlers.js";

export interface SchedulerQualificationEvent {
  readonly boundary:
    | "SchedulerTickEnter"
    | "WorkspaceScanComplete"
    | "ActiveCandidateSummary"
    | "ActiveExecutionSelected"
    | "PreDispatchLeaseCheck";
  readonly tickSequence: number;
  readonly workspaceId?: string;
  readonly workspaceIds?: ReadonlyArray<string>;
  readonly executionId?: string;
  readonly lease?: {
    readonly workerId: string;
    readonly workerIncarnationId: string;
    readonly generation: number;
    readonly expiresAt: string;
  };
  readonly dispatchable?: boolean;
  readonly candidate?: {
    readonly executionId: string;
    readonly workspaceId: string;
    readonly episodeType: string;
    readonly episodeRef?: string;
    readonly episodeRevision?: number;
    readonly executionStatus: string;
    readonly workId?: string;
    readonly workLifecycle?: string;
    readonly workRevision?: number;
    readonly currentWorkId?: string | null;
    readonly currentWorkMatchesEpisode?: boolean;
  };
  readonly selectionRejectionReason?: "NoActiveMainExecution";
}

export interface ProductionDaemonRunConfig
  extends Partial<SingleWorkspaceConfig> {
  readonly modelSetup?: ModelSetup;
  /** The workspace whose scheduler/loop is evaluated each tick. Absent means
   * only the recovery/consumer daemons run. */
  readonly workspaceId?: WorkspaceId;
  readonly principalRef?: string;
  readonly tickIntervalMs?: number;
  /** When set, the daemon serves the web transport same-origin. */
  readonly webTransport?: {
    readonly staticRoot?: string | undefined;
    readonly port?: number | undefined;
    readonly host?: string | undefined;
  };
  /** Optional process-local observer for the successful Web transport bind. */
  readonly onWebTransportListening?: (port: number) => void;
  /** Optional preview gateway + bridge lifecycle cleaned up on daemon exit. */
  readonly previewLifecycle?: WorkspacePreviewLifecycle;
  /** Test-only scheduler trace; absent in ordinary production composition. */
  readonly schedulerQualificationProbe?: (
    event: SchedulerQualificationEvent,
  ) => void;
}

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
  overrides: Partial<SingleWorkspaceConfig> = {},
): SingleWorkspaceConfig => {
  const authenticator = authenticatorFromEnv();
  const configFile = findArborConfigFile(overrides.databaseFile);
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
  overrides: Partial<SingleWorkspaceConfig> = {},
): ReturnType<typeof buildSingleWorkspaceLayer> =>
  buildSingleWorkspaceLayer(productionSingleWorkspaceConfig(overrides));

export const reportStartupPhase = (
  probe: ((phase: string) => void) | undefined,
  phase: string,
): void => {
  try {
    probe?.(phase);
  } catch {
    // Test-only startup diagnostics are non-authoritative.
  }
};

export const isTransientSqliteLock = (cause: unknown): boolean => {
  let current: unknown = cause;
  for (let depth = 0; depth < 10; depth += 1) {
    if (
      typeof current === "object" &&
      current !== null &&
      "_tag" in current &&
      current._tag === "LockTimeoutError"
    ) {
      return true;
    }
    if (
      typeof current !== "object" ||
      current === null ||
      !("cause" in current)
    ) {
      return false;
    }
    current = current.cause;
  }
  return false;
};

const isWorkspaceId = (value: string): boolean =>
  /^ws_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
    value,
  );

/** The default daemon re-discovers durable Open-work targets on every tick.
 * A configured workspace intentionally narrows scheduling authority to that
 * workspace; Parent Inbox rows are processed only by their owning/global
 * scheduler, never by a child-scoped daemon. */
export const schedulerWorkspaceTargets = (
  rows: ReadonlyArray<{ readonly workspace_id: string }>,
  configuredWorkspaceId?: WorkspaceId,
): ReadonlyArray<WorkspaceId> => {
  if (configuredWorkspaceId !== undefined) return [configuredWorkspaceId];
  return [...new Set(rows.map((row) => row.workspace_id))]
    .filter(isWorkspaceId)
    .map((id) => parse(WorkspaceId)(id));
};

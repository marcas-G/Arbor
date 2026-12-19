import { dirname, resolve } from "node:path";
import { CommandGateway } from "@arbor/application";
import { Principal, parse, WorkspaceId } from "@arbor/domain";
import { startupRecovery } from "@arbor/execution-runtime";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  BlobStorePort,
  Clock,
  ExecutableApprovalStore,
  HealthPort,
  PersistenceHealthProbe,
  ProjectDirectory,
  ProjectResourceProfilePort,
  ProviderAdmission,
  SandboxProcessPort,
  type SecretRef,
  TransactionPort,
  VerificationRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { CURRENT_MIGRATIONS, runMigrations } from "../composition.js";
import { evaluateAndSelect } from "../loop.js";
import { makeMaintenanceService } from "../maintenance/maintenance-service.js";
import {
  ProductionDaemonService,
  type ProductionDaemonServices,
  TransportBoundary,
} from "../production.js";
import {
  startCronScheduleRunner,
  startNotificationWebhookDispatcher,
} from "../runtime/daemon-automation-runners.js";
import { LifecycleHooksRuntimeService } from "../runtime/lifecycle-hooks-runtime.js";
import { McpToolBridgeService } from "../runtime/mcp-tool-bridge.js";
import { RuntimeIdentity } from "../runtime/runtime-info.js";
import { WorkspaceCheckpointService } from "../runtime/step-checkpoints.js";
import {
  makeDaemonWorkDiffProvider,
  makeDaemonWorkspaceDiffProvider,
} from "../runtime/work-diff-provider.js";
import { WorkspaceDreamingService } from "../runtime/workspace-dreaming-service.js";
import { makeWorkspaceTerminalRunnerFactory } from "../runtime/workspace-terminal-runner.js";
import { makeAdmissionAwareDeploymentProbe } from "../settings/admission-aware-probe.js";
import { makeExternalServiceSettings } from "../settings/external-service-settings.js";
import { hasConfiguredModel } from "../settings/model-setup.js";
import {
  isLoopbackHost,
  probeV1DeploymentConnection,
} from "../settings/provider-adapters-v1.js";
import {
  defaultArborConfigPath,
  findArborConfigFile,
  providerDeploymentOfConfig,
} from "../settings/provider-config.js";
import {
  deploymentFromEnv,
  resolveDaemonRuntimePaths,
  resolveVerificationRuntimeDirectory,
} from "../settings/runtime-context.js";
import { startWebTransport } from "../transport/server.js";
import { makeV1Wave4Handlers } from "../transport/v1-external-service-handlers.js";
import {
  createEnvironmentRecheckService,
  createWorkspacePreviewLifecycle,
} from "../transport/v1-runtime-preview-handlers.js";
import {
  type ProductionDaemonRunConfig,
  reportStartupPhase,
} from "./daemon-helpers.js";
import { makeSchedulerTick } from "./scheduler.js";
import { withRuntimeWriterPermit } from "./writer-permit.js";

export const resolveBootVerifyProviderSelection = (input: {
  readonly databaseFile?: string | undefined;
  readonly explicitConfigPath?: string | undefined;
}): {
  readonly modelRef: string;
  readonly secretRef?: SecretRef | undefined;
} => {
  const skipHostConfig =
    input.databaseFile === ":memory:" && input.explicitConfigPath === undefined;
  const loaded = skipHostConfig
    ? undefined
    : findArborConfigFile(input.databaseFile, input.explicitConfigPath);
  const fromConfig =
    loaded !== undefined && loaded.ok === true && hasConfiguredModel(loaded)
      ? providerDeploymentOfConfig(loaded.config)
      : undefined;
  const deployment = fromConfig?.deployment ?? deploymentFromEnv();
  if (deployment === undefined) {
    return { modelRef: "default" };
  }
  let keylessLoopback = false;
  if (deployment.secretRef === undefined && deployment.endpoint !== undefined) {
    try {
      keylessLoopback = isLoopbackHost(new URL(deployment.endpoint).hostname);
    } catch {
      keylessLoopback = false;
    }
  }
  return {
    modelRef: deployment.modelRef,
    ...(!keylessLoopback && deployment.secretRef !== undefined
      ? { secretRef: deployment.secretRef }
      : {}),
  };
};

export const makeDaemonPreviewAuthorizer =
  (
    sql: import("effect/unstable/sql/SqlClient").SqlClient,
  ): ((workspaceId: WorkspaceId) => Promise<boolean>) =>
  async (workspaceId) => {
    try {
      const rows = await Effect.runPromise(
        withSerializedSqliteRead(
          sql,
          sql.unsafe<{ readonly workspace_id: string }>(
            "SELECT workspace_id FROM workspaces WHERE workspace_id = ? LIMIT 1",
            [workspaceId],
          ),
        ),
      );
      return rows.length > 0;
    } catch {
      return false;
    }
  };

/** Migrate, then run one scheduler loop step for a workspace. */
export const runOnce = (workspaceId: string, principalRef = "runtime:system") =>
  Effect.gen(function* () {
    yield* runMigrations(CURRENT_MIGRATIONS);
    const tx = yield* TransactionPort;
    const clock = yield* Clock;
    const executableApprovals = yield* ExecutableApprovalStore;
    const now = yield* clock.now();
    yield* tx.transact(
      executableApprovals.expireDue({
        now,
        expiredBy: parse(Principal)(principalRef),
      }),
    );
    yield* startupRecovery(parse(Principal)(principalRef));
    return yield* evaluateAndSelect(
      parse(WorkspaceId)(workspaceId),
      parse(Principal)(principalRef),
      { _tag: "Recovery" },
    );
  });

/**
 * The runnable production daemon lifecycle.
 *
 * `start` = canonical migrations, then the startup recovery pass (exactly
 * once, before any new dispatch/admission). `tick` = one scheduler/loop
 * evaluation plus one offset-driven poll per consumer and a recovery sweep.
 */
export interface RunProductionDaemonOptions {
  readonly concurrentExecutions?: boolean;
}

export const runProductionDaemon = (
  config: ProductionDaemonRunConfig = {},
  options?: RunProductionDaemonOptions,
) =>
  Effect.gen(function* () {
    const deployment = yield* ProductionDaemonService;
    reportStartupPhase(
      config.startupDiagnosticProbe,
      "production-daemon-service.acquired",
    );
    const principal = parse(Principal)(config.principalRef ?? "runtime:system");
    const executionScope =
      options?.concurrentExecutions === true ? yield* Effect.scope : undefined;
    const schedulerTick = makeSchedulerTick(
      config,
      principal,
      executionScope === undefined ? undefined : { executionScope },
    );

    reportStartupPhase(config.startupDiagnosticProbe, "daemon.start.before");
    if (config.modelSetup?.configured !== false) yield* deployment.daemon.start;
    reportStartupPhase(config.startupDiagnosticProbe, "daemon.start.after");
    const webTransportSql =
      config.webTransport !== undefined ? yield* SqlClient : undefined;
    const previewLifecycle =
      config.previewLifecycle ??
      (config.webTransport !== undefined && webTransportSql !== undefined
        ? createWorkspacePreviewLifecycle({
            isWorkspaceAuthorized: makeDaemonPreviewAuthorizer(webTransportSql),
          })
        : undefined);
    if (previewLifecycle !== undefined) {
      if (config.previewBridgeRef !== undefined) {
        config.previewBridgeRef.current = previewLifecycle.bridgeRegistry;
      }
      if (config.previewGatewayRef !== undefined) {
        config.previewGatewayRef.current = previewLifecycle.previewGateway;
      }
      yield* Effect.addFinalizer(() => {
        if (config.previewBridgeRef !== undefined) {
          config.previewBridgeRef.current = undefined;
        }
        if (config.previewGatewayRef !== undefined) {
          config.previewGatewayRef.current = undefined;
        }
        return Effect.promise(previewLifecycle.closeAll);
      });
    }
    let webTransportHandle:
      | Awaited<ReturnType<typeof startWebTransport>>
      | undefined;
    if (config.webTransport !== undefined && webTransportSql !== undefined) {
      const boundary = yield* TransportBoundary;
      const sql = webTransportSql;
      const tx = yield* TransactionPort;
      const daemonContext = yield* Effect.context<ProductionDaemonServices>();
      const projectDirectory = yield* ProjectDirectory;
      const projectResourceProfiles = yield* ProjectResourceProfilePort;
      const runtimeInfo = yield* RuntimeIdentity;
      const providerAdmissionOpt =
        yield* Effect.serviceOption(ProviderAdmission);
      const settingsConfigPath =
        config.modelSetup?.configPath ??
        defaultArborConfigPath(config.databaseFile, config.explicitConfigPath);
      const externalServiceSettings = makeExternalServiceSettings({
        configPath: settingsConfigPath,
        ...(config.modelSetup?.firstRunProcessExecutionMode !== undefined
          ? {
              firstRunProcessExecutionMode:
                config.modelSetup.firstRunProcessExecutionMode,
            }
          : {}),
        probeConnection: Option.isSome(providerAdmissionOpt)
          ? makeAdmissionAwareDeploymentProbe(providerAdmissionOpt.value)
          : probeV1DeploymentConnection,
        onConfiguredChange: (configured) => {
          // R7.3: Always reload (including configured=false when last model is deleted)
          // so provider hot-reload transitions fail-closed instead of reusing cached state.
          config.providerHotReload?.reloadFromConfigPath(settingsConfigPath);
          config.modelSetup?.notifyConfiguredChange?.(configured);
        },
        onDefaultDeploymentChange: () => {
          config.providerHotReload?.reloadFromConfigPath(settingsConfigPath);
        },
        onDeploymentConfigChange: () => {
          config.providerHotReload?.reloadFromConfigPath(settingsConfigPath);
        },
      });
      const sandboxProcessPortOpt =
        yield* Effect.serviceOption(SandboxProcessPort);
      const workspacesOpt = yield* Effect.serviceOption(WorkspaceRepository);
      const verificationsOpt = yield* Effect.serviceOption(
        VerificationRepository,
      );
      const gatewayOpt = yield* Effect.serviceOption(CommandGateway);
      const blobsOpt = yield* Effect.serviceOption(BlobStorePort);
      const workspaceDreamingOpt = yield* Effect.serviceOption(
        WorkspaceDreamingService,
      );
      const mcpToolBridgeOpt =
        yield* Effect.serviceOption(McpToolBridgeService);
      const checkpointManagerOpt = yield* Effect.serviceOption(
        WorkspaceCheckpointService,
      );
      const lifecycleHooksRuntimeOpt = yield* Effect.serviceOption(
        LifecycleHooksRuntimeService,
      );
      const healthOpt = yield* Effect.serviceOption(HealthPort);
      const healthProbeOpt = yield* Effect.serviceOption(
        PersistenceHealthProbe,
      );
      const wave4Handlers = makeV1Wave4Handlers(externalServiceSettings);
      const environmentService = createEnvironmentRecheckService();
      const workDiffProvider = makeDaemonWorkDiffProvider(sql);
      const workspaceDiffProvider = makeDaemonWorkspaceDiffProvider(sql);
      const terminalRunnerForWorkspace = Option.isSome(sandboxProcessPortOpt)
        ? makeWorkspaceTerminalRunnerFactory({
            sql,
            sandboxProcessPort: sandboxProcessPortOpt.value,
            environmentService,
          })
        : undefined;
      reportStartupPhase(
        config.startupDiagnosticProbe,
        "web-transport.bind.before",
      );
      const resolvedRuntimePaths = resolveDaemonRuntimePaths(
        config.databaseFile,
      );
      const databaseFile =
        config.databaseFile ?? resolvedRuntimePaths.databaseFile;
      const blobRoot = config.blobRoot ?? resolvedRuntimePaths.blobRoot;
      const isTestEnv =
        process.env.VITEST !== undefined || process.env.NODE_ENV === "test";
      const defaultReleaseManifestUrl = isTestEnv
        ? undefined
        : (process.env.ARBOR_RELEASE_MANIFEST_URL ??
          "https://api.github.com/repos/marcas-G/Arbor/releases/latest");
      const maintenance = makeMaintenanceService({
        databaseFile,
        ...(blobRoot !== undefined ? { blobRoot } : {}),
        sql,
        tx,
        ...(config.projectDirectories !== undefined
          ? { projectDirectories: config.projectDirectories }
          : {}),
        ...(runtimeInfo.buildId !== null
          ? { commitSha: runtimeInfo.buildId }
          : {}),
        sandboxQualification:
          config.processExecutionMode ?? "NativeOsSupportedOnly",
        ...(defaultReleaseManifestUrl !== undefined
          ? { releaseManifestUrl: defaultReleaseManifestUrl }
          : {}),
      });
      const handle = yield* Effect.promise(() =>
        startWebTransport({
          http: boundary.http,
          webSocket: boundary.webSocket,
          authenticator: boundary.authenticator,
          authenticatorConfigured: boundary.authenticatorConfigured,
          runtimeInfo,
          ...(Option.isSome(healthOpt) ? { health: healthOpt.value } : {}),
          ...(Option.isSome(healthProbeOpt)
            ? { healthProbe: healthProbeOpt.value }
            : {}),
          modelSetup: config.modelSetup,
          environmentService,
          probeEnvironment: async () => ({
            ...(await environmentService.probeEnvironment()),
          }),
          workDiffProvider,
          workspaceDiffProvider,
          ...(Option.isSome(workspacesOpt)
            ? { workspaces: workspacesOpt.value }
            : {}),
          ...(Option.isSome(verificationsOpt)
            ? { verifications: verificationsOpt.value }
            : {}),
          ...(Option.isSome(gatewayOpt) ? { gateway: gatewayOpt.value } : {}),
          principal,
          triggerVerifySpawn: async () => {
            await Effect.runPromise(
              Effect.provide(deployment.daemon.pollConsumers, daemonContext),
            ).catch(() => undefined);
          },
          tx,
          ...(Option.isSome(blobsOpt) ? { blobs: blobsOpt.value } : {}),
          ...(Option.isSome(workspaceDreamingOpt)
            ? { workspaceDreaming: workspaceDreamingOpt.value }
            : {}),
          ...(Option.isSome(sandboxProcessPortOpt)
            ? { sandboxProcessPort: sandboxProcessPortOpt.value }
            : {}),
          verificationRuntimeDirectory:
            resolveVerificationRuntimeDirectory(databaseFile),
          ...(terminalRunnerForWorkspace !== undefined
            ? { terminalRunnerForWorkspace }
            : {}),
          ...(Option.isSome(mcpToolBridgeOpt)
            ? { mcpToolBridge: mcpToolBridgeOpt.value }
            : {}),
          ...(Option.isSome(checkpointManagerOpt)
            ? { checkpointManager: checkpointManagerOpt.value }
            : {}),
          ...(Option.isSome(lifecycleHooksRuntimeOpt)
            ? { lifecycleHooksRuntime: lifecycleHooksRuntimeOpt.value }
            : {}),
          maintenance,
          sql,
          projectDirectory,
          projectResourceProfiles,
          projectDirectories: config.projectDirectories,
          trustedProjectDirectories: config.trustedProjectDirectories,
          trustRegistryPath:
            config.trustedProjectDirectories?.registryPath ??
            config.trustRegistryPath,
          runRecoverySweep: async () => {
            await Effect.runPromise(
              Effect.provide(deployment.daemon.recoveryTick, daemonContext),
            );
            if (webTransportHandle !== undefined) {
              await webTransportHandle.pollNow();
            }
          },
          databaseFile,
          blobRoot,
          previewLifecycle,
          externalServiceSettings,
          wave4Handlers,
          staticRoot: config.webTransport?.staticRoot,
          port: config.webTransport?.port,
          host: config.webTransport?.host,
        }),
      );
      webTransportHandle = handle;
      try {
        config.onWebTransportListening?.(handle.port);
      } catch {
        // Lifecycle observation is non-authoritative and cannot fail startup.
      }
      reportStartupPhase(
        config.startupDiagnosticProbe,
        "web-transport.bind.after",
      );
      yield* Effect.addFinalizer(() => Effect.promise(handle.close));
    }
    const skipHostCronConfig =
      config.databaseFile === ":memory:" &&
      config.explicitConfigPath === undefined &&
      config.modelSetup?.configPath === undefined;
    const cronSettingsConfigPath =
      config.modelSetup?.configPath ??
      defaultArborConfigPath(config.databaseFile, config.explicitConfigPath);
    const hostConfigDirForCron = skipHostCronConfig
      ? undefined
      : dirname(cronSettingsConfigPath);
    const cronSqlOpt = yield* Effect.serviceOption(SqlClient);
    const cronGatewayOpt = yield* Effect.serviceOption(CommandGateway);
    const cronClockOpt = yield* Effect.serviceOption(Clock);
    const webhookBoundaryOpt = yield* Effect.serviceOption(TransportBoundary);
    const webhookDataDir = (() => {
      const dbFile =
        config.databaseFile ??
        resolveDaemonRuntimePaths(config.databaseFile).databaseFile;
      if (
        dbFile === ":memory:" ||
        dbFile.startsWith("file::memory:") ||
        dbFile.length === 0
      ) {
        return undefined;
      }
      return dirname(resolve(dbFile));
    })();
    const webhookDispatcher =
      webhookDataDir !== undefined &&
      Option.isSome(cronSqlOpt) &&
      Option.isSome(webhookBoundaryOpt)
        ? startNotificationWebhookDispatcher(
            {
              dataDir: webhookDataDir,
              sql: cronSqlOpt.value,
              core: webhookBoundaryOpt.value.core,
            },
            { enableTimer: config.webTransport !== undefined },
          )
        : undefined;
    if (webhookDispatcher !== undefined) {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          webhookDispatcher.stop();
        }),
      );
    }
    const webhookTick =
      webhookDispatcher !== undefined
        ? Effect.promise(() => webhookDispatcher.pollNow())
        : Effect.void;
    const cronDaemonContext = yield* Effect.context<ProductionDaemonServices>();
    const isModelConfiguredForCron = (): boolean =>
      config.modelSetup === undefined
        ? true
        : config.modelSetup.configured && config.modelSetup.status().configured;
    const cronRunner =
      hostConfigDirForCron !== undefined &&
      Option.isSome(cronSqlOpt) &&
      Option.isSome(cronGatewayOpt)
        ? startCronScheduleRunner(
            {
              hostConfigDir: hostConfigDirForCron,
              sql: cronSqlOpt.value,
              gateway: cronGatewayOpt.value,
              isModelConfigured: isModelConfiguredForCron,
              onDispatched: async () => {
                await Effect.runPromise(
                  Effect.provide(
                    deployment.daemon.pollConsumers,
                    cronDaemonContext,
                  ),
                ).catch(() => undefined);
                if (webTransportHandle !== undefined) {
                  await webTransportHandle.pollNow().catch(() => undefined);
                }
              },
            },
            { enableTimer: config.webTransport !== undefined },
          )
        : undefined;
    if (cronRunner !== undefined) {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          cronRunner.stop();
        }),
      );
    }
    const cronTick = Effect.gen(function* () {
      if (cronRunner === undefined) return;
      const now = Option.isSome(cronClockOpt)
        ? new Date(yield* cronClockOpt.value.now())
        : new Date();
      yield* Effect.promise(() => cronRunner.tickNow(now));
    });
    let lastBroadcastWatermark: number | undefined;
    let lastBroadcastConversationAt: string | undefined;
    let lastBroadcastProjectionSig: string | undefined;
    const inFlightConversationExecutions = new Set<string>();
    const conversationTickWithRefresh = Effect.gen(function* () {
      yield* executionScope !== undefined &&
      deployment.runConversationTick !== undefined
        ? deployment.runConversationTick({
            executionScope,
            inFlightExecutions: inFlightConversationExecutions,
          })
        : deployment.daemon.conversationTick;
      if (webTransportHandle !== undefined) {
        const sql = yield* SqlClient;
        const rows = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<{
            watermark: number;
            conversationAt: string | null;
            projectionSig: string | null;
          }>(
            `SELECT
               (SELECT COALESCE(MAX(sequence), 0) FROM domain_events) AS watermark,
               (SELECT MAX(updated_at) FROM conversation_response_jobs) AS conversationAt,
               (COALESCE((SELECT MAX(updated_at) FROM inbox_entries), '') || ':' ||
                CAST((SELECT COUNT(*) FROM inbox_entries WHERE consumed_at IS NULL) AS TEXT) || ':' ||
                CAST((SELECT COUNT(*) FROM session_entries) AS TEXT)) AS projectionSig`,
          ),
        );
        const watermark = Number(rows[0]?.watermark ?? 0);
        const conversationAt = rows[0]?.conversationAt ?? undefined;
        const projectionSig = rows[0]?.projectionSig ?? undefined;
        if (
          watermark !== lastBroadcastWatermark ||
          conversationAt !== lastBroadcastConversationAt ||
          projectionSig !== lastBroadcastProjectionSig
        ) {
          lastBroadcastWatermark = watermark;
          lastBroadcastConversationAt = conversationAt;
          lastBroadcastProjectionSig = projectionSig;
          webTransportHandle.fanout.publishWatermark(watermark);
        }
      }
    });
    return {
      deployment,
      schedulerTick,
      cronTick,
      webhookTick,
      conversationTick: conversationTickWithRefresh,
      ...(previewLifecycle !== undefined ? { previewLifecycle } : {}),
    };
  });

/** One bounded daemon cycle: start -> cron -> scheduler/loop -> consumer polls ->
 * recovery sweep. Used by the smoke test and `--once`. */
export const runDaemonOnce = (config: ProductionDaemonRunConfig = {}) =>
  withRuntimeWriterPermit(
    resolveDaemonRuntimePaths(config.databaseFile).databaseFile,
    config.startupDiagnosticProbe,
    Effect.gen(function* () {
      const {
        deployment,
        schedulerTick,
        cronTick,
        webhookTick,
        conversationTick,
      } = yield* runProductionDaemon(config);
      if (config.modelSetup?.configured === false) return;
      yield* cronTick;
      yield* schedulerTick;
      yield* deployment.daemon.pollConsumers;
      yield* deployment.daemon.recoveryTick;
      yield* conversationTick;
      yield* webhookTick;
    }),
  );

import type { WorkDiffFileEntry, WorkDiffRes } from "@arbor/api-contracts";
import { Principal, parse, WorkspaceId } from "@arbor/domain";
import { startupRecovery } from "@arbor/execution-runtime";
import {
  Clock,
  ExecutableApprovalStore,
  ProjectDirectory,
  ProjectResourceProfilePort,
  TransactionPort,
} from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { CURRENT_MIGRATIONS, runMigrations } from "../composition.js";
import { evaluateAndSelect } from "../loop.js";
import {
  ProductionDaemonService,
  type ProductionDaemonServices,
  TransportBoundary,
} from "../production.js";
import { RuntimeIdentity } from "../runtime/runtime-info.js";
import { makeExternalServiceSettings } from "../settings/external-service-settings.js";
import { probeV1DeploymentConnection } from "../settings/provider-adapters-v1.js";
import { defaultArborConfigPath } from "../settings/provider-config.js";
import { resolveDaemonRuntimePaths } from "../settings/runtime-context.js";
import { startWebTransport } from "../transport/server.js";
import { makeV1Wave4Handlers } from "../transport/v1-external-service-handlers.js";
import type { WorkDiffProvider } from "../transport/v1-permission-diff-handlers.js";
import {
  createEnvironmentRecheckService,
  createWorkspacePreviewLifecycle,
} from "../transport/v1-runtime-preview-handlers.js";
import {
  type ProductionDaemonRunConfig,
  reportStartupPhase,
} from "./config.js";
import { makeSchedulerTick } from "./scheduler.js";
import { withRuntimeWriterPermit } from "./writer-permit.js";

const MAX_DIFF_FILES = 200;

const makeDaemonWorkDiffProvider = (
  sql: import("effect/unstable/sql/SqlClient").SqlClient,
): WorkDiffProvider => {
  return async (workId): Promise<WorkDiffRes | null> => {
    const workRows = await Effect.runPromise(
      sql.unsafe<{
        readonly work_id: string;
        readonly project_id: string;
        readonly workspace_id: string;
        readonly revision: number;
      }>(
        "SELECT work_id, project_id, workspace_id, revision FROM works WHERE work_id = ?",
        [workId],
      ),
    );
    const work = workRows[0];
    if (work === undefined) return null;
    const seen = new Map<string, WorkDiffFileEntry>();
    let truncated = false;
    try {
      const changeRows = await Effect.runPromise(
        sql.unsafe<{ readonly changed_regions_json: string }>(
          `SELECT changed_regions_json FROM environment_changes
           WHERE project_id = ? ORDER BY recorded_at DESC LIMIT 25`,
          [work.project_id],
        ),
      );
      for (const row of changeRows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.changed_regions_json);
        } catch {
          continue;
        }
        if (!Array.isArray(parsed)) continue;
        for (const item of parsed) {
          if (seen.size >= MAX_DIFF_FILES) {
            truncated = true;
            break;
          }
          const rec =
            typeof item === "object" && item !== null
              ? (item as Record<string, unknown>)
              : null;
          const pathVal =
            typeof rec?.path === "string" ? rec.path.trim() : undefined;
          if (pathVal && !seen.has(pathVal)) {
            seen.set(pathVal, {
              path: pathVal,
              status: "Modified",
              unifiedDiff: "",
              truncated: false,
            });
          }
        }
      }
    } catch {
      // Ignore missing environment_changes rows.
    }
    return {
      workId: work.work_id,
      baseRevision: Number(work.revision),
      files: [...seen.values()],
      truncated,
    };
  };
};

export const makeDaemonPreviewAuthorizer =
  (
    sql: import("effect/unstable/sql/SqlClient").SqlClient,
  ): ((workspaceId: WorkspaceId) => Promise<boolean>) =>
  async (workspaceId) => {
    try {
      const rows = await Effect.runPromise(
        sql.unsafe<{ readonly workspace_id: string }>(
          "SELECT workspace_id FROM workspaces WHERE workspace_id = ? LIMIT 1",
          [workspaceId],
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
      yield* Effect.addFinalizer(() =>
        Effect.promise(previewLifecycle.closeAll),
      );
    }
    let webTransportHandle:
      | Awaited<ReturnType<typeof startWebTransport>>
      | undefined;
    if (config.webTransport !== undefined && webTransportSql !== undefined) {
      const boundary = yield* TransportBoundary;
      const sql = webTransportSql;
      const daemonContext = yield* Effect.context<ProductionDaemonServices>();
      const projectDirectory = yield* ProjectDirectory;
      const projectResourceProfiles = yield* ProjectResourceProfilePort;
      const runtimeInfo = yield* RuntimeIdentity;
      const settingsConfigPath =
        config.modelSetup?.configPath ?? defaultArborConfigPath();
      const externalServiceSettings = makeExternalServiceSettings({
        configPath: settingsConfigPath,
        ...(config.modelSetup?.firstRunProcessExecutionMode !== undefined
          ? {
              firstRunProcessExecutionMode:
                config.modelSetup.firstRunProcessExecutionMode,
            }
          : {}),
        probeConnection: probeV1DeploymentConnection,
        onConfiguredChange: (configured) => {
          if (configured) {
            config.providerHotReload?.reloadFromConfigPath(settingsConfigPath);
          }
          config.modelSetup?.notifyConfiguredChange?.(configured);
        },
        onDefaultDeploymentChange: () => {
          config.providerHotReload?.reloadFromConfigPath(settingsConfigPath);
        },
        onDeploymentConfigChange: () => {
          config.providerHotReload?.reloadFromConfigPath(settingsConfigPath);
        },
      });
      const wave4Handlers = makeV1Wave4Handlers(externalServiceSettings);
      const environmentService = createEnvironmentRecheckService();
      const workDiffProvider = makeDaemonWorkDiffProvider(sql);
      reportStartupPhase(
        config.startupDiagnosticProbe,
        "web-transport.bind.before",
      );
      const resolvedRuntimePaths = resolveDaemonRuntimePaths(
        config.databaseFile,
      );
      const handle = yield* Effect.promise(() =>
        startWebTransport({
          http: boundary.http,
          webSocket: boundary.webSocket,
          authenticator: boundary.authenticator,
          authenticatorConfigured: boundary.authenticatorConfigured,
          runtimeInfo,
          modelSetup: config.modelSetup,
          environmentService,
          probeEnvironment: async () => ({
            ...(await environmentService.probeEnvironment()),
          }),
          workDiffProvider,
          sql,
          projectDirectory,
          projectResourceProfiles,
          projectDirectories: config.projectDirectories,
          runRecoverySweep: async () => {
            await Effect.runPromise(
              Effect.provide(deployment.daemon.recoveryTick, daemonContext),
            );
            if (webTransportHandle !== undefined) {
              await webTransportHandle.pollNow();
            }
          },
          databaseFile:
            config.databaseFile ?? resolvedRuntimePaths.databaseFile,
          blobRoot: config.blobRoot ?? resolvedRuntimePaths.blobRoot,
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
    let lastBroadcastWatermark: number | undefined;
    let lastBroadcastConversationAt: string | undefined;
    const conversationTickWithRefresh = Effect.gen(function* () {
      yield* deployment.daemon.conversationTick;
      if (webTransportHandle !== undefined) {
        const sql = yield* SqlClient;
        const rows = yield* sql.unsafe<{
          watermark: number;
          conversationAt: string | null;
        }>(
          "SELECT (SELECT COALESCE(MAX(sequence), 0) FROM domain_events) AS watermark, (SELECT MAX(updated_at) FROM conversation_response_jobs) AS conversationAt",
        );
        const watermark = Number(rows[0]?.watermark ?? 0);
        const conversationAt = rows[0]?.conversationAt ?? undefined;
        if (
          watermark !== lastBroadcastWatermark ||
          conversationAt !== lastBroadcastConversationAt
        ) {
          lastBroadcastWatermark = watermark;
          lastBroadcastConversationAt = conversationAt;
          webTransportHandle.fanout.publishWatermark(watermark);
        }
      }
    });
    return {
      deployment,
      schedulerTick,
      conversationTick: conversationTickWithRefresh,
      ...(previewLifecycle !== undefined ? { previewLifecycle } : {}),
    };
  });

/** One bounded daemon cycle: start -> scheduler/loop -> consumer polls ->
 * recovery sweep. Used by the smoke test and `--once`. */
export const runDaemonOnce = (config: ProductionDaemonRunConfig = {}) =>
  withRuntimeWriterPermit(
    resolveDaemonRuntimePaths(config.databaseFile).databaseFile,
    config.startupDiagnosticProbe,
    Effect.gen(function* () {
      const { deployment, schedulerTick, conversationTick } =
        yield* runProductionDaemon(config);
      if (config.modelSetup?.configured === false) return;
      yield* schedulerTick;
      yield* deployment.daemon.pollConsumers;
      yield* deployment.daemon.recoveryTick;
      yield* conversationTick;
    }),
  );

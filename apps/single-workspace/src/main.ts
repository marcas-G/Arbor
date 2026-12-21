import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { Principal, parse, WorkspaceId } from "@arbor/domain";
import { Duration, Effect } from "effect";
import { makeProviderHotReloadController } from "./composition/provider-and-repos.js";
import type { SingleWorkspaceServices } from "./composition.js";
import {
  isTransientSqliteLock,
  main,
  type ProductionDaemonRunConfig,
} from "./main/config.js";
import { runDaemonOnce, runProductionDaemon } from "./main/daemon.js";
import {
  issueEphemeralDaemonToken,
  removeStaleDaemonTokenFile,
} from "./main/daemon-token.js";
import { evaluateControlPlaneStartupSecurity } from "./main/startup-security.js";
import { withRuntimeWriterPermit } from "./main/writer-permit.js";
import { makeScheduledAutoBackupController } from "./maintenance/scheduled-auto-backup.js";
import { defaultSandboxAuthoritySource } from "./sandbox/sandbox-authority-default.js";
import { hasLinuxWorkspaceWriteEnabledQualificationSync } from "./sandbox/sandbox-linux-qualification.js";
import { hasConfiguredModel, makeModelSetup } from "./settings/model-setup.js";
import { makeHostProjectDirectories } from "./settings/project-directories.js";
import { projectResourceProfilesFromEnvironment } from "./settings/project-resource-profiles.js";
import { findArborConfigFile } from "./settings/provider-config.js";
import { resolveDaemonRuntimePaths } from "./settings/runtime-context.js";
import {
  makeTrustedProjectDirectories,
  resolveTrustedProjectDirectoriesPath,
} from "./settings/trusted-project-directories.js";
import { LOCAL_PRINCIPAL, makeStaticAuthenticator } from "./transport/auth.js";
import { ensureInternalLinuxSandboxReady } from "./transport/linux-environment-install.js";
import type {
  WorkspacePreviewBridgeRegistry,
  WorkspacePreviewGateway,
} from "./transport/workspace-preview-gateway.js";

export {
  main,
  type ProductionDaemonRunConfig,
  productionSingleWorkspaceConfig,
  schedulerWorkspaceTargets,
} from "./main/config.js";
export {
  runDaemonOnce,
  runOnce,
  runProductionDaemon,
} from "./main/daemon.js";
export {
  detectProductionBundleRoot,
  evaluateControlPlaneStartupSecurity,
} from "./main/startup-security.js";
export type { SingleWorkspaceServices };

const hasTestQualificationProbe = (
  config: ProductionDaemonRunConfig,
): boolean =>
  config.qualificationProbe !== undefined ||
  config.assignWorkAuthorizedBeforeCommandProbe !== undefined ||
  config.executionSettlementQualificationProbe !== undefined ||
  config.executionLeaseQualificationProbe !== undefined ||
  config.schedulerQualificationProbe !== undefined ||
  config.submittedDecisionRecoveryQualificationProbe !== undefined;

/** The long-running production daemon: start, then tick forever until
 * interrupted (the stop signal). */
export const runDaemonForever = (config: ProductionDaemonRunConfig = {}) => {
  const runtimePaths = resolveDaemonRuntimePaths(config.databaseFile);
  return withRuntimeWriterPermit(
    runtimePaths.databaseFile,
    config.startupDiagnosticProbe,
    Effect.gen(function* () {
      const hasQualificationProbe = hasTestQualificationProbe(config);
      const {
        deployment,
        schedulerTick,
        cronTick,
        webhookTick,
        conversationTick,
      } = yield* runProductionDaemon(config, {
        concurrentExecutions: !hasQualificationProbe,
      });
      const autoBackupController = makeScheduledAutoBackupController({
        databaseFile: runtimePaths.databaseFile,
        ...(config.blobRoot !== undefined
          ? { blobDir: config.blobRoot }
          : runtimePaths.blobRoot !== undefined
            ? { blobDir: runtimePaths.blobRoot }
            : {}),
        ...config.autoBackup,
        ...(config.autoBackup?.enabled === undefined && hasQualificationProbe
          ? { enabled: false }
          : {}),
      });
      if (config.modelSetup?.configured === false) {
        if (config.modelSetup.waitUntilConfigured !== undefined) {
          const waitUntilConfigured = config.modelSetup.waitUntilConfigured;
          yield* Effect.promise(() => waitUntilConfigured());
          yield* deployment.daemon.start;
        } else {
          yield* Effect.never;
        }
      }
      yield* Effect.forever(
        Effect.gen(function* () {
          yield* cronTick;
          yield* schedulerTick;
          yield* deployment.daemon.pollConsumers;
          yield* deployment.daemon.recoveryTick;
          yield* conversationTick;
          yield* webhookTick;
          yield* Effect.promise(() => autoBackupController.poll());
          yield* Effect.sleep(Duration.millis(config.tickIntervalMs ?? 1000));
        }).pipe(
          Effect.catch((cause) =>
            isTransientSqliteLock(cause)
              ? Effect.sleep(Duration.millis(100))
              : Effect.fail(cause),
          ),
        ),
      );
    }),
  );
};

/** Parse and validate `ARBOR_HTTP_PORT` (integer in 0..65535; 0 = ephemeral). */
export const parseArborHttpPort = (
  raw: string | undefined,
): number | undefined => {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/u.test(trimmed)) {
    throw new Error(
      `Invalid ARBOR_HTTP_PORT "${raw}": expected an integer port in 0..65535`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(
      `Invalid ARBOR_HTTP_PORT "${raw}": expected an integer port in 0..65535`,
    );
  }
  return parsed;
};

export const parseExplicitConfigArg = (
  argv: ReadonlyArray<string>,
): string | undefined => {
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config") {
      const next = argv[i + 1];
      return next !== undefined && next.length > 0 ? next : undefined;
    }
    if (arg?.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
};

export const installDaemonSafetyHandlers = (
  onFatal: (error: unknown) => void,
  target: NodeJS.EventEmitter & {
    exitCode?: number | string | null | undefined;
  } = process,
  writeError: (line: string) => void = (line) => {
    process.stderr.write(line);
  },
): (() => void) => {
  let triggered = false;
  const handle = (kind: string, error: unknown): void => {
    try {
      writeError(
        `arbor daemon ${kind}: ${inspect(error, { depth: 6, breakLength: 120 })}\n`,
      );
    } catch {
      // Never throw from safety handler logging.
    }
    target.exitCode = 1;
    if (!triggered) {
      triggered = true;
      try {
        onFatal(error);
      } catch {
        // Never throw from safety handler shutdown.
      }
    }
  };
  const onUncaughtException = (error: unknown) => {
    handle("uncaughtException", error);
  };
  const onUnhandledRejection = (reason: unknown) => {
    handle("unhandledRejection", reason);
  };
  target.on("uncaughtException", onUncaughtException);
  target.on("unhandledRejection", onUnhandledRejection);
  return () => {
    target.off("uncaughtException", onUncaughtException);
    target.off("unhandledRejection", onUnhandledRejection);
  };
};

const entrypoint = process.argv[1];

if (
  entrypoint !== undefined &&
  import.meta.url === pathToFileURL(entrypoint).href
) {
  void (async () => {
    const startupSecurity = evaluateControlPlaneStartupSecurity({
      env: process.env,
      entryFilePath: entrypoint,
    });
    if (!startupSecurity.ok) {
      process.stderr.write(`${startupSecurity.message}\n`);
      process.exitCode = startupSecurity.exitCode;
      return;
    }

    const explicitConfigPath =
      process.env.ARBOR_CONFIG && process.env.ARBOR_CONFIG.length > 0
        ? process.env.ARBOR_CONFIG
        : parseExplicitConfigArg(process.argv);
    const workspaceId = process.env.ARBOR_WORKSPACE_ID;
    const parsedWebPort = parseArborHttpPort(process.env.ARBOR_HTTP_PORT);
    const webHost = process.env.ARBOR_HTTP_HOST;
    const runtimePaths = resolveDaemonRuntimePaths();

    // Internal Linux sandbox gate: fast-path when already valid, transparent
    // ~12s self-heal on first run or after upgrades, strict fail-closed block
    // (no fallback to Disabled) when the host cannot provide OS isolation.
    const sandboxGate = await ensureInternalLinuxSandboxReady({
      databaseFile: runtimePaths.databaseFile,
      ...(explicitConfigPath !== undefined ? { explicitConfigPath } : {}),
      onNotice: (line) => {
        process.stderr.write(`${line}\n`);
      },
    });
    if (sandboxGate.status === "blocked") {
      process.stderr.write(
        `arbor daemon blocked: Linux sandbox is unavailable (${sandboxGate.reason}). Refusing to start without OS isolation.\n`,
      );
      process.exitCode = 3;
      return;
    }

    let resolveStop: () => void = () => {};
    const stopSignal = new Promise<void>((resolvePromise) => {
      resolveStop = resolvePromise;
    });
    let restartRequested = false;
    let shutdownRequested = false;
    const requestGracefulShutdown = (): void => {
      if (shutdownRequested) return;
      shutdownRequested = true;
      resolveStop();
    };
    process.once("SIGTERM", requestGracefulShutdown);
    process.once("SIGINT", requestGracefulShutdown);
    const removeSafetyHandlers = installDaemonSafetyHandlers(() => {
      requestGracefulShutdown();
    });
    const loadedConfig = findArborConfigFile(undefined, explicitConfigPath);
    const firstRunProcessExecutionMode =
      process.platform === "linux" &&
      hasLinuxWorkspaceWriteEnabledQualificationSync(
        defaultSandboxAuthoritySource(),
      )
        ? ("NativeOsSupportedOnly" as const)
        : ("Disabled" as const);
    const modelSetup = makeModelSetup({
      loaded: loadedConfig,
      configured: hasConfiguredModel(loadedConfig),
      firstRunProcessExecutionMode,
      ...(explicitConfigPath !== undefined
        ? { configPath: explicitConfigPath }
        : {}),
      requestRestart: () => {
        restartRequested = true;
        resolveStop();
      },
    });
    const dataDirectory = dirname(resolve(runtimePaths.databaseFile));
    const hasExplicitAuthEnv =
      (process.env.ARBOR_SERVER_PASSWORD !== undefined &&
        process.env.ARBOR_SERVER_PASSWORD.length > 0) ||
      (process.env.ARBOR_AUTH_TOKENS !== undefined &&
        process.env.ARBOR_AUTH_TOKENS.trim().length > 0);
    const allowUnauthenticatedLoopback =
      startupSecurity.allowUnauthenticatedLoopback;
    const ephemeralDaemonToken =
      !hasExplicitAuthEnv && !allowUnauthenticatedLoopback
        ? issueEphemeralDaemonToken(
            runtimePaths.databaseFile,
            process.env.ARBOR_DAEMON_TOKEN,
          )
        : (() => {
            removeStaleDaemonTokenFile(runtimePaths.databaseFile);
            return undefined;
          })();
    const trustRegistryPath = resolveTrustedProjectDirectoriesPath(
      runtimePaths.databaseFile,
    );
    const trustedProjectDirectories =
      trustRegistryPath !== undefined
        ? makeTrustedProjectDirectories({
            registryPath: trustRegistryPath,
            deniedRoots: [dataDirectory],
          })
        : undefined;
    const projectDirectories = makeHostProjectDirectories({
      registryDirectory: `${resolve(runtimePaths.databaseFile)}.project-directories`,
      startupProfiles: projectResourceProfilesFromEnvironment(),
      deniedRoots: [dataDirectory],
    });
    const providerHotReload =
      makeProviderHotReloadController(explicitConfigPath);
    if (loadedConfig?.ok === true && hasConfiguredModel(loadedConfig)) {
      providerHotReload.reloadFromConfigPath(loadedConfig.path);
    }
    const previewBridgeRef: {
      current: WorkspacePreviewBridgeRegistry | undefined;
    } = { current: undefined };
    const previewGatewayRef: {
      current: WorkspacePreviewGateway | undefined;
    } = { current: undefined };
    const config: ProductionDaemonRunConfig = {
      previewBridgeRef,
      previewGatewayRef,
      resolvePreviewBridge: () => previewBridgeRef.current,
      resolvePreviewGateway: () => previewGatewayRef.current,
      databaseFile: runtimePaths.databaseFile,
      ...(runtimePaths.blobRoot !== undefined
        ? { blobRoot: runtimePaths.blobRoot }
        : {}),
      ...(explicitConfigPath !== undefined ? { explicitConfigPath } : {}),
      ...(ephemeralDaemonToken !== undefined
        ? {
            authenticator: makeStaticAuthenticator({
              [ephemeralDaemonToken.token]: parse(Principal)(LOCAL_PRINCIPAL),
            }),
            governance: {
              authenticatedHumans: [parse(Principal)(LOCAL_PRINCIPAL)],
              directParentOf: [],
            },
          }
        : {}),
      modelSetup,
      providerHotReload,
      projectResourceProfiles: projectDirectories.profiles,
      projectDirectories,
      ...(trustedProjectDirectories !== undefined
        ? {
            trustedProjectDirectories,
            trustRegistryPath: trustedProjectDirectories.registryPath,
          }
        : {}),
      ...(workspaceId !== undefined
        ? { workspaceId: parse(WorkspaceId)(workspaceId) }
        : {}),
      ...(process.env.ARBOR_WEB_DIST !== undefined ||
      parsedWebPort !== undefined
        ? {
            webTransport: {
              ...(process.env.ARBOR_WEB_DIST !== undefined
                ? { staticRoot: process.env.ARBOR_WEB_DIST }
                : {}),
              ...(parsedWebPort !== undefined ? { port: parsedWebPort } : {}),
              ...(webHost !== undefined ? { host: webHost } : {}),
            },
          }
        : {}),
    };
    let restartingProcess = false;
    const program = process.argv.includes("--once")
      ? Effect.scoped(runDaemonOnce(config))
      : Effect.scoped(runDaemonForever(config));
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.raceFirst(
            program,
            Effect.promise(() => stopSignal),
          ),
          main(config),
        ),
      );
      if (
        restartRequested &&
        !shutdownRequested &&
        process.execve !== undefined
      ) {
        restartingProcess = true;
        process.execve(
          process.execPath,
          [process.execPath, ...process.argv.slice(1)],
          ephemeralDaemonToken !== undefined
            ? { ...process.env, ARBOR_DAEMON_TOKEN: ephemeralDaemonToken.token }
            : process.env,
        );
      }
    } catch (error) {
      // Structured diagnosis (Cause/Rollback objects do not stringify).
      process.stderr.write(
        `arbor daemon failed: ${inspect(error, { depth: 6, breakLength: 120 })}\n`,
      );
      process.exitCode = 1;
    } finally {
      if (!restartingProcess) {
        ephemeralDaemonToken?.cleanup();
      }
      removeSafetyHandlers();
      process.off("SIGTERM", requestGracefulShutdown);
      process.off("SIGINT", requestGracefulShutdown);
    }
  })();
}

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { parse, WorkspaceId } from "@arbor/domain";
import { Duration, Effect } from "effect";
import { makeProviderHotReloadController } from "./composition/provider-and-repos.js";
import type { SingleWorkspaceServices } from "./composition.js";
import {
  isTransientSqliteLock,
  main,
  type ProductionDaemonRunConfig,
} from "./main/config.js";
import { runDaemonOnce, runProductionDaemon } from "./main/daemon.js";
import { withRuntimeWriterPermit } from "./main/writer-permit.js";
import { defaultSandboxAuthoritySource } from "./sandbox/sandbox-authority-default.js";
import { hasLinuxWorkspaceWriteEnabledQualificationSync } from "./sandbox/sandbox-linux-qualification.js";
import { hasConfiguredModel, makeModelSetup } from "./settings/model-setup.js";
import { makeHostProjectDirectories } from "./settings/project-directories.js";
import { projectResourceProfilesFromEnvironment } from "./settings/project-resource-profiles.js";
import { findArborConfigFile } from "./settings/provider-config.js";
import { resolveDaemonRuntimePaths } from "./settings/runtime-context.js";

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
export const runDaemonForever = (config: ProductionDaemonRunConfig = {}) =>
  withRuntimeWriterPermit(
    resolveDaemonRuntimePaths(config.databaseFile).databaseFile,
    config.startupDiagnosticProbe,
    Effect.gen(function* () {
      const { deployment, schedulerTick, conversationTick } =
        yield* runProductionDaemon(config, {
          concurrentExecutions: !hasTestQualificationProbe(config),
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
          yield* schedulerTick;
          yield* deployment.daemon.pollConsumers;
          yield* deployment.daemon.recoveryTick;
          yield* conversationTick;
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

const entrypoint = process.argv[1];

if (
  entrypoint !== undefined &&
  import.meta.url === pathToFileURL(entrypoint).href
) {
  const workspaceId = process.env.ARBOR_WORKSPACE_ID;
  const parsedWebPort = parseArborHttpPort(process.env.ARBOR_HTTP_PORT);
  const webHost = process.env.ARBOR_HTTP_HOST;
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
  const loadedConfig = findArborConfigFile();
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
    requestRestart: () => {
      restartRequested = true;
      resolveStop();
    },
  });
  const runtimePaths = resolveDaemonRuntimePaths();
  const projectDirectories = makeHostProjectDirectories({
    registryDirectory: `${resolve(runtimePaths.databaseFile)}.project-directories`,
    startupProfiles: projectResourceProfilesFromEnvironment(),
  });
  const providerHotReload = makeProviderHotReloadController();
  const config: ProductionDaemonRunConfig = {
    databaseFile: runtimePaths.databaseFile,
    ...(runtimePaths.blobRoot !== undefined
      ? { blobRoot: runtimePaths.blobRoot }
      : {}),
    modelSetup,
    providerHotReload,
    projectResourceProfiles: projectDirectories.profiles,
    projectDirectories,
    ...(workspaceId !== undefined
      ? { workspaceId: parse(WorkspaceId)(workspaceId) }
      : {}),
    ...(process.env.ARBOR_WEB_DIST !== undefined || parsedWebPort !== undefined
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
  const program = process.argv.includes("--once")
    ? Effect.scoped(runDaemonOnce(config))
    : Effect.scoped(runDaemonForever(config));
  Effect.runPromise(
    Effect.provide(
      Effect.raceFirst(
        program,
        Effect.promise(() => stopSignal),
      ),
      main(config),
    ),
  )
    .then(() => {
      if (
        restartRequested &&
        !shutdownRequested &&
        process.execve !== undefined
      ) {
        process.execve(
          process.execPath,
          [process.execPath, ...process.argv.slice(1)],
          process.env,
        );
      }
    })
    .catch((error) => {
      // Structured diagnosis (Cause/Rollback objects do not stringify).
      process.stderr.write(
        `arbor daemon failed: ${inspect(error, { depth: 6, breakLength: 120 })}\n`,
      );
      process.exitCode = 1;
    })
    .finally(() => {
      process.off("SIGTERM", requestGracefulShutdown);
      process.off("SIGINT", requestGracefulShutdown);
    });
}

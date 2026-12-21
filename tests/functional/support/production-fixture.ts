import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { windowsTestEnvironment } from "../../support/windows-deployment-qualification.js";
import {
  childHasExited,
  closeServerBounded,
  createSignalSafeCleanup,
  stopChildBounded as stopChild,
  waitForDaemonListening as waitForNonceBoundPort,
} from "./daemon-process-lifecycle.js";
import {
  type CapturedProviderCall,
  extractReconciliationFailureCode,
  extractReconciliationReasonCode,
  extractSafeTypedError,
  MAX_DAEMON_ERROR_CHARS,
  MAX_DAEMON_ERROR_ENTRIES,
  type ProductionFixtureSetupProbeEvent,
  type ProviderResponseGate,
  redactDaemonText,
  type SAFE_TYPED_ERROR_FIELDS,
  type ScriptedProviderResponse,
  safeStartupPhaseEvent,
  sanitizeDiagnosticValue,
  startProvider,
  waitFor,
  waitForDaemonReadiness,
} from "./production-fixture-provider.js";
import { writeFunctionalProviderConfig } from "./provider-config-isolation.js";
import { safeHandshakeFailure } from "./safe-handshake-failure.js";
import {
  cloneFunctionalCurrentSchemaDatabase,
  createFunctionalFixtureDirectory,
  removeFunctionalFixtureDirectory,
} from "./schema44-bootstrap.js";

export type {
  CapturedProviderCall,
  ProductionFixtureSetupProbeEvent,
  ProviderResponseGate,
  ScriptedProviderResponse,
};

const DAEMON_ENTRY = resolve("apps/single-workspace/dist/main.js");
const NONCE_DAEMON_ENTRY = resolve(
  "tests/functional/support/nonce-daemon-child.mjs",
);
const WEB_DIST = resolve("apps/web/dist");

export interface ProductionFixture {
  readonly baseUrl: string;
  readonly directory: string;
  readonly databaseFile: string;
  readonly workspaceDirectory: string;
  readonly providerCalls: ReadonlyArray<CapturedProviderCall>;
  readonly daemonErrors: ReadonlyArray<string>;
  /** Safe allowlisted startup phases and the last structured P39 reason code. */
  readonly startupDiagnostics: () => {
    readonly p39FailureCode: string;
    readonly p39ReasonCode: string;
    readonly typedError: Readonly<
      Partial<Record<(typeof SAFE_TYPED_ERROR_FIELDS)[number], string>>
    >;
    readonly webStaticIndex: "present" | "missing";
    readonly startupPhases: ReadonlyArray<
      Readonly<Record<string, string | number>>
    >;
  };
  /** True only when every primary and additional daemon child has exited. */
  readonly daemonsExited: () => boolean;
  /** Sanitized state of the last primary daemon launcher (never env values). */
  readonly daemonProcessSnapshot: () => {
    readonly pid: number | undefined;
    readonly exitCode: number | null;
    readonly signalCode: NodeJS.Signals | null;
    readonly killed: boolean;
    readonly executable: string | undefined;
    readonly args: ReadonlyArray<string>;
    readonly requestedPort: number;
    readonly environmentKeys: ReadonlyArray<string>;
    readonly alive: boolean;
  } | null;
  readonly crash: () => Promise<void>;
  readonly restart: (options?: {
    /** Custom entries must emit the PID/nonce/listening handshake. */
    readonly entry?: string;
    /** Test-only replacement for the single admitted host Profile root. */
    readonly projectRootDirectory?: string;
    readonly daemonEnvironment?: Readonly<Record<string, string>>;
    /** Test-only quiescent seam between stopping and starting the daemon. */
    readonly beforeStart?: () => void | Promise<void>;
  }) => Promise<void>;
  readonly startAdditionalDaemon: (options: {
    /** Custom entries must emit the PID/nonce/listening handshake. */
    readonly entry: string;
    readonly daemonEnvironment?: Readonly<Record<string, string>>;
    readonly onStdout?: (line: string) => void;
  }) => Promise<{
    readonly baseUrl: string;
    readonly httpPort: number;
    readonly daemonErrors: ReadonlyArray<string>;
    readonly daemonProcessSnapshot: () => {
      readonly pid: number | undefined;
      readonly exitCode: number | null;
      readonly signalCode: NodeJS.Signals | null;
      readonly killed: boolean;
      readonly alive: boolean;
    };
    readonly crash: () => Promise<void>;
  }>;
  readonly stop: () => Promise<void>;
}

export const startProductionFixture = async (input: {
  readonly reply: (
    call: CapturedProviderCall,
    index: number,
  ) => ScriptedProviderResponse;
  readonly onResponseSent?: (call: CapturedProviderCall, index: number) => void;
  /** Test-only gate after a complete provider request arrives but before any
   * response headers or bytes are written. Returning `abort` closes the
   * held connection without producing a provider response. */
  readonly beforeResponse?: ProviderResponseGate;
  /** Host-side resource admission for the pending F21 browser contract. */
  readonly admitWorkspaceDirectory?: boolean;
  /** Preserve isolated DB/process diagnostics after the test fixture is stopped. */
  readonly preserveDirectoryOnStop?: boolean;
  /** Test-only entrypoint for the first daemon incarnation. It must emit the
   * PID/nonce/listening handshake. Restarts default to the ordinary production
   * binary so recovery is never run with a fault hook. */
  readonly firstDaemonEntry?: string;
  /** Deprecated compatibility flag. All fixture daemons now use an
   * OS-selected port and a child-PID/nonce-bound listen report. */
  readonly isolatedPortHandshake?: boolean;
  readonly daemonEnvironment?: Readonly<Record<string, string>>;
  readonly onDaemonStdout?: (line: string) => void;
  /** Test-only bound for exercising daemon HTTP-readiness failure cleanup. */
  readonly daemonReadinessTimeoutMs?: number;
  /** Test-only fetch seam for exercising readiness deadline races. */
  readonly daemonReadinessFetch?: typeof fetch;
  /** Test-only fault probe for verifying early fixture setup cleanup. */
  readonly setupProbe?: (
    event: ProductionFixtureSetupProbeEvent,
  ) => void | Promise<void>;
}): Promise<ProductionFixture> => {
  const directory = createFunctionalFixtureDirectory();
  let workspaceDirectory: string;
  let databaseFile: string;
  let provider: Awaited<ReturnType<typeof startProvider>> | undefined;
  try {
    workspaceDirectory = join(directory, "workspace");
    mkdirSync(workspaceDirectory, { recursive: true });
    writeFileSync(join(workspaceDirectory, "proof.txt"), "FUNCTIONAL_VERIFIED");
    const clones = await cloneFunctionalCurrentSchemaDatabase(directory);
    databaseFile = clones.databaseFile;
    await input.setupProbe?.({ stage: "after-clone", directory });
    provider = await startProvider(
      input.reply,
      input.onResponseSent,
      input.beforeResponse,
    );
    await input.setupProbe?.({
      stage: "provider-started",
      directory,
      providerPort: provider.port,
    });
  } catch (error) {
    const cleanupFailures: Array<unknown> = [];
    try {
      if (provider !== undefined) {
        await closeServerBounded(provider.server);
      }
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
    try {
      removeFunctionalFixtureDirectory(directory);
    } catch (cleanupError) {
      cleanupFailures.push(cleanupError);
    }
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        [error, ...cleanupFailures],
        "production fixture setup and cleanup both failed",
        { cause: error },
      );
    }
    throw error;
  }
  if (provider === undefined) {
    removeFunctionalFixtureDirectory(directory);
    throw new Error("Functional provider did not start.");
  }
  const activeProvider = provider;
  let httpPort = 0;
  let baseUrl = `http://127.0.0.1:${httpPort}`;
  const daemonErrors: string[] = [];
  const startupPhaseEvents: Array<Readonly<Record<string, string | number>>> =
    [];
  let lastP39ReasonCode = "unknown";
  let lastP39FailureCode = "unknown";
  let lastWebStaticIndex: "present" | "missing" = "missing";
  let lastTypedError: Readonly<
    Partial<Record<(typeof SAFE_TYPED_ERROR_FIELDS)[number], string>>
  > = {};
  const recordDaemonError = (message: string) => {
    daemonErrors.push(redactDaemonText(message));
    if (daemonErrors.length > MAX_DAEMON_ERROR_ENTRIES)
      daemonErrors.splice(0, daemonErrors.length - MAX_DAEMON_ERROR_ENTRIES);
  };
  const daemonErrorSummary = () =>
    redactDaemonText(
      daemonErrors.slice(-12).join("\n").slice(-MAX_DAEMON_ERROR_CHARS),
    );
  const stopDaemonAfterStartupFailure = async (
    primary: unknown,
    phase: string,
  ) => {
    try {
      await stopChild(daemon);
    } catch (cleanupError) {
      const diagnostic = `${phase} daemon cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
      recordDaemonError(diagnostic);
      throw new AggregateError(
        [primary, cleanupError],
        `${phase} and daemon cleanup both failed`,
        { cause: primary },
      );
    }
  };
  const additionalDaemons: ChildProcess[] = [];
  let daemon: ChildProcess | undefined;
  let lastDaemonLaunch:
    | {
        readonly child: ChildProcess;
        readonly requestedPort: number;
        readonly environmentKeys: ReadonlyArray<string>;
      }
    | undefined;
  let signalSafeCleanup: ReturnType<typeof createSignalSafeCleanup> | undefined;
  let daemonStarts = 0;
  let lastSafeHandshakeFailure: string | undefined;

  const startDaemon = async (override?: {
    readonly entry?: string;
    readonly projectRootDirectory?: string;
    readonly daemonEnvironment?: Readonly<Record<string, string>>;
  }) => {
    lastSafeHandshakeFailure = undefined;
    const isFirstDaemon = daemonStarts === 0;
    const requestedPort = isFirstDaemon ? 0 : httpPort;
    const daemonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...windowsTestEnvironment(),
      ARBOR_DB: databaseFile,
      ARBOR_HTTP_PORT: String(requestedPort),
      ARBOR_HTTP_HOST: "127.0.0.1",
      ARBOR_WEB_DIST: WEB_DIST,
      ARBOR_AUTH_TOKENS: "",
      ARBOR_TEST_HARNESS: "1",
      ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "1",
      ARBOR_MODEL_BASE_URL: `http://127.0.0.1:${activeProvider.port}/v1`,
      ARBOR_MODEL_NAME: "functional-model",
      ARBOR_MODEL_API_KEY_VAR: "ARBOR_FUNCTIONAL_TEST_KEY",
      ARBOR_FUNCTIONAL_TEST_KEY: "test-only",
      ARBOR_CONFIG: join(directory, "no-provider-config.json"),
      ...input.daemonEnvironment,
      ...override?.daemonEnvironment,
    };
    if (daemonEnv.ARBOR_CONFIG === join(directory, "no-provider-config.json")) {
      daemonEnv.ARBOR_CONFIG = writeFunctionalProviderConfig(
        directory,
        daemonEnv,
      );
    }
    lastWebStaticIndex = existsSync(
      join(
        resolve(directory, daemonEnv.ARBOR_WEB_DIST ?? WEB_DIST),
        "index.html",
      ),
    )
      ? "present"
      : "missing";
    if (input.admitWorkspaceDirectory !== false) {
      daemonEnv.ARBOR_PROJECT_ROOT =
        override?.projectRootDirectory ?? workspaceDirectory;
    } else {
      delete daemonEnv.ARBOR_PROJECT_ROOT;
    }
    delete daemonEnv.FORCE_COLOR;
    delete daemonEnv.NO_COLOR;
    const requestedEntry =
      override?.entry ??
      (isFirstDaemon && input.firstDaemonEntry !== undefined
        ? input.firstDaemonEntry
        : DAEMON_ENTRY);
    const entry =
      resolve(requestedEntry) === DAEMON_ENTRY
        ? NONCE_DAEMON_ENTRY
        : requestedEntry;
    daemonStarts += 1;
    daemon = spawn(process.execPath, [entry], {
      cwd: directory,
      env: daemonEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    lastDaemonLaunch = {
      child: daemon,
      requestedPort,
      environmentKeys: Object.keys(daemonEnv).sort(),
    };
    daemon.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text.length > 0 && !text.includes("ExperimentalWarning")) {
        recordDaemonError(text);
      }
    });
    daemon.on("error", (error) => {
      recordDaemonError(`spawn error=${error.message}`);
    });
    try {
      httpPort = await waitForNonceBoundPort(daemon, requestedPort, {
        onStdoutLine: (line) => {
          const safePhase = safeStartupPhaseEvent(line);
          if (safePhase !== undefined) {
            startupPhaseEvents.push({ ...safePhase, launch: daemonStarts });
            if (startupPhaseEvents.length > 32) startupPhaseEvents.shift();
          }
          input.onDaemonStdout?.(line);
        },
      });
    } catch (error) {
      await stopDaemonAfterStartupFailure(
        error,
        "functional daemon startup handshake",
      );
      const diagnosticText = daemonErrorSummary();
      lastP39ReasonCode = extractReconciliationReasonCode(diagnosticText);
      lastP39FailureCode = extractReconciliationFailureCode(diagnosticText);
      lastTypedError = extractSafeTypedError(diagnosticText);
      const handshakeFailure = safeHandshakeFailure(error);
      lastSafeHandshakeFailure = handshakeFailure;
      throw new Error(
        `functional daemon startup handshake failed: ${handshakeFailure}; exitCode=${String(daemon.exitCode)}; signal=${String(daemon.signalCode)}; typedError=${JSON.stringify(lastTypedError)}; p39FailureCode=${lastP39FailureCode}; p39ReasonCode=${lastP39ReasonCode}; startupPhases=${JSON.stringify(startupPhaseEvents)}`,
        { cause: error },
      );
    }
    baseUrl = `http://127.0.0.1:${httpPort}`;
    try {
      if (daemon === undefined) {
        throw new Error("functional daemon process was not started");
      }
      await waitForDaemonReadiness(
        daemon,
        baseUrl,
        daemonErrorSummary,
        input.daemonReadinessFetch ?? fetch,
        input.daemonReadinessTimeoutMs ?? 60_000,
      );
    } catch (error) {
      await stopDaemonAfterStartupFailure(error, "functional daemon readiness");
      const diagnosticText = daemonErrorSummary();
      lastP39ReasonCode = extractReconciliationReasonCode(diagnosticText);
      lastP39FailureCode = extractReconciliationFailureCode(diagnosticText);
      lastTypedError = extractSafeTypedError(diagnosticText);
      const handshakeFailure = safeHandshakeFailure(error);
      lastSafeHandshakeFailure = handshakeFailure;
      throw new Error(
        `functional daemon startup failed: ${handshakeFailure}; exitCode=${String(daemon?.exitCode)}; signal=${String(daemon?.signalCode)}; webStaticIndex=${lastWebStaticIndex}; startupHint=${lastWebStaticIndex === "missing" ? "web dist not built" : "none"}; typedError=${JSON.stringify(lastTypedError)}; p39FailureCode=${lastP39FailureCode}; p39ReasonCode=${lastP39ReasonCode}; startupPhases=${JSON.stringify(startupPhaseEvents)}`,
        { cause: error },
      );
    }
  };

  try {
    await startDaemon();
  } catch (error) {
    const cleanupFailures: Array<unknown> = [];
    try {
      await stopChild(daemon);
    } catch (cleanupError) {
      recordDaemonError(
        `startup daemon cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
      cleanupFailures.push(cleanupError);
    }
    try {
      await closeServerBounded(activeProvider.server);
    } catch (cleanupError) {
      recordDaemonError(
        `startup provider cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
      cleanupFailures.push(cleanupError);
    }
    const startupChildExited = daemon === undefined || childHasExited(daemon);
    if (input.preserveDirectoryOnStop === true || !startupChildExited) {
      try {
        const filename = join(directory, "startup-failure-evidence.json");
        writeFileSync(
          filename,
          `${JSON.stringify(
            {
              startupFailure: true,
              phase: "initial-daemon-startup",
              handshakeFailure:
                lastSafeHandshakeFailure ?? safeHandshakeFailure(error),
              errorName:
                error instanceof Error
                  ? sanitizeDiagnosticValue(error.name)
                  : "unknown",
              databaseFile,
              workspaceDirectory,
              primaryDaemon: {
                pid: daemon?.pid,
                exitCode: daemon?.exitCode,
                signalCode: daemon?.signalCode,
                alive: daemon !== undefined && !childHasExited(daemon),
              },
              p39FailureCode: lastP39FailureCode,
              p39ReasonCode: lastP39ReasonCode,
              webStaticIndex: lastWebStaticIndex,
              typedError: lastTypedError,
              startupPhases: [...startupPhaseEvents],
              daemonErrors: [...daemonErrors],
              cleanupFailureCount: cleanupFailures.length,
            },
            null,
            2,
          )}\n`,
          { flag: "wx" },
        );
        process.stdout.write(
          `[FUNCTIONAL_FIXTURE_PRESERVED] ${JSON.stringify({ directory, databaseFile, evidenceFile: filename, daemonExited: startupChildExited })}\n`,
        );
      } catch (evidenceError) {
        cleanupFailures.push(evidenceError);
      }
    } else {
      try {
        removeFunctionalFixtureDirectory(directory);
      } catch (cleanupError) {
        cleanupFailures.push(cleanupError);
      }
    }
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        [error, ...cleanupFailures],
        "production fixture startup and cleanup both failed",
        { cause: error },
      );
    }
    throw error;
  }

  const fixture: ProductionFixture = {
    baseUrl,
    directory,
    databaseFile,
    workspaceDirectory,
    providerCalls: activeProvider.calls,
    daemonErrors,
    startupDiagnostics: () => ({
      p39FailureCode: lastP39FailureCode,
      p39ReasonCode: lastP39ReasonCode,
      typedError: { ...lastTypedError },
      webStaticIndex: lastWebStaticIndex,
      startupPhases: [...startupPhaseEvents],
    }),
    daemonsExited: () =>
      [daemon, ...additionalDaemons].every(
        (child) => child === undefined || childHasExited(child),
      ),
    daemonProcessSnapshot: () => {
      const launch = lastDaemonLaunch;
      if (launch === undefined) return null;
      const child = launch.child;
      let alive = false;
      if (child.pid !== undefined && child.exitCode === null) {
        try {
          process.kill(child.pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      return {
        pid: child.pid,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
        killed: child.killed,
        executable: child.spawnfile,
        args: [...child.spawnargs],
        requestedPort: launch.requestedPort,
        environmentKeys: launch.environmentKeys,
        alive,
      };
    },
    crash: () => stopChild(daemon),
    restart: async (override) => {
      await stopChild(daemon);
      await override?.beforeStart?.();
      await startDaemon(override);
    },
    startAdditionalDaemon: async (options) => {
      let additionalPort = 0;
      let additionalBaseUrl = `http://127.0.0.1:${additionalPort}`;
      const additionalErrors: string[] = [];
      const daemonEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...windowsTestEnvironment(),
        ARBOR_DB: databaseFile,
        ARBOR_HTTP_PORT: String(additionalPort),
        ARBOR_HTTP_HOST: "127.0.0.1",
        ARBOR_WEB_DIST: WEB_DIST,
        ARBOR_AUTH_TOKENS: "",
        ARBOR_TEST_HARNESS: "1",
        ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "1",
        ARBOR_MODEL_BASE_URL: `http://127.0.0.1:${activeProvider.port}/v1`,
        ARBOR_MODEL_NAME: "functional-model",
        ARBOR_MODEL_API_KEY_VAR: "ARBOR_FUNCTIONAL_TEST_KEY",
        ARBOR_FUNCTIONAL_TEST_KEY: "test-only",
        ARBOR_CONFIG: join(directory, "no-provider-config.json"),
        ...input.daemonEnvironment,
        ...options.daemonEnvironment,
      };
      if (
        daemonEnv.ARBOR_CONFIG === join(directory, "no-provider-config.json")
      ) {
        daemonEnv.ARBOR_CONFIG = writeFunctionalProviderConfig(
          directory,
          daemonEnv,
        );
      }
      if (input.admitWorkspaceDirectory !== false) {
        daemonEnv.ARBOR_PROJECT_ROOT = workspaceDirectory;
      } else {
        delete daemonEnv.ARBOR_PROJECT_ROOT;
      }
      delete daemonEnv.FORCE_COLOR;
      delete daemonEnv.NO_COLOR;
      const childEntry =
        resolve(options.entry) === DAEMON_ENTRY
          ? NONCE_DAEMON_ENTRY
          : options.entry;
      const child = spawn(process.execPath, [childEntry], {
        cwd: directory,
        env: daemonEnv,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      additionalDaemons.push(child);
      let stdoutBuffer = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuffer += chunk.toString("utf8");
        let newline = stdoutBuffer.indexOf("\n");
        while (newline >= 0) {
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          if (line.length > 0) options.onStdout?.(line);
          newline = stdoutBuffer.indexOf("\n");
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8").trim();
        if (text.length > 0 && !text.includes("ExperimentalWarning")) {
          additionalErrors.push(redactDaemonText(text));
          if (additionalErrors.length > 24) {
            additionalErrors.splice(0, additionalErrors.length - 24);
          }
        }
      });
      child.on("error", (error) => {
        additionalErrors.push(`spawn error=${error.message}`);
      });
      try {
        additionalPort = await waitForNonceBoundPort(child, 0);
        additionalBaseUrl = `http://127.0.0.1:${additionalPort}`;
        await waitFor(
          () => fetch(additionalBaseUrl),
          (response) => response.ok && !childHasExited(child),
          60_000,
        );
      } catch (error) {
        await stopChild(child);
        throw new Error(
          `additional daemon failed to start: ${error instanceof Error ? error.message : String(error)}; stderr=${redactDaemonText(additionalErrors.slice(-12).join("\n")) || "<empty>"}`,
        );
      }
      return {
        baseUrl: additionalBaseUrl,
        httpPort: additionalPort,
        daemonErrors: additionalErrors,
        daemonProcessSnapshot: () => {
          let alive = false;
          if (child.pid !== undefined && child.exitCode === null) {
            try {
              process.kill(child.pid, 0);
              alive = true;
            } catch {
              alive = false;
            }
          }
          return {
            pid: child.pid,
            exitCode: child.exitCode,
            signalCode: child.signalCode,
            killed: child.killed,
            alive,
          };
        },
        crash: () => stopChild(child),
      };
    },
    stop: () => signalSafeCleanup?.stop() ?? Promise.resolve(),
  };
  signalSafeCleanup = createSignalSafeCleanup(
    async () => {
      const failures: Array<unknown> = [];
      for (const child of [daemon, ...additionalDaemons]) {
        try {
          await stopChild(child);
        } catch (error) {
          const diagnostic = `daemon cleanup failed: ${error instanceof Error ? error.message : String(error)}; ${child === undefined ? "pid=undefined" : `pid=${String(child.pid)} exitCode=${String(child.exitCode)} signal=${String(child.signalCode)}`}`;
          recordDaemonError(diagnostic);
          failures.push(new Error(diagnostic, { cause: error }));
        }
      }
      try {
        await closeServerBounded(activeProvider.server);
      } catch (error) {
        const diagnostic = `provider cleanup failed: port=${activeProvider.port}; ${error instanceof Error ? error.message : String(error)}`;
        recordDaemonError(diagnostic);
        failures.push(new Error(diagnostic, { cause: error }));
      }
      try {
        const allDaemonsExited = [daemon, ...additionalDaemons].every(
          (child) => child === undefined || childHasExited(child),
        );
        if (input.preserveDirectoryOnStop !== true && allDaemonsExited) {
          removeFunctionalFixtureDirectory(directory);
        } else if (!allDaemonsExited) {
          recordDaemonError(
            `fixture directory retained because daemon exit was not confirmed; database=${databaseFile}`,
          );
        }
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `production fixture stop failed; daemon=${daemonErrorSummary() || "<empty>"}`,
        );
      }
    },
    {
      onInterrupted: (signal) =>
        recordDaemonError(
          `fixture interrupted by ${signal}; bounded cleanup requested`,
        ),
      onFailure: (signal, error) =>
        recordDaemonError(
          `interrupted fixture cleanup failed after ${signal}: ${error instanceof Error ? error.message : String(error)}`,
        ),
    },
  );
  return fixture;
};

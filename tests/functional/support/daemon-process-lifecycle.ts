import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import {
  childExitDiagnostic,
  childHasExited,
  reapTaskkillHelper,
  type StopChildLifecycleTestSeam,
  waitForChildExit,
  waitForTaskkillCompletion,
  waitForTaskkillOrTarget,
} from "./daemon-process-wait.js";

export { childExitDiagnostic, childHasExited, type StopChildLifecycleTestSeam };

const withTimeout = async <A>(
  promise: Promise<A>,
  timeoutMs: number,
  message: string,
): Promise<A> => {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, rejectTimeout) => {
        timeout = setTimeout(
          () => rejectTimeout(new Error(message)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
};

const WINDOWS_TASKKILL_TIMEOUT_MS = 10_000;
const WINDOWS_TASKKILL_CLEANUP_TIMEOUT_MS = WINDOWS_TASKKILL_TIMEOUT_MS;
const unprovenWindowsTreeCleanup = new WeakMap<ChildProcess, string>();
const cleanedUnixProcessGroups = new WeakSet<ChildProcess>();

const processErrorCode = (error: unknown) =>
  (error as NodeJS.ErrnoException).code;

const unixProcessGroupHasLiveMembers = (processGroupId: number): boolean => {
  if (process.platform !== "linux") return true;
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const endOfCommand = stat.lastIndexOf(") ");
      if (endOfCommand < 0) continue;
      const fields = stat.slice(endOfCommand + 2).split(" ");
      const state = fields[0];
      const processGroup = Number(fields[2]);
      if (processGroup === processGroupId && state !== "Z") return true;
    } catch {
      // The process can disappear between directory enumeration and stat.
    }
  }
  return false;
};

const stopUnixProcessGroupBounded = async (
  child: ChildProcess,
  timeoutMs: number,
  seam: StopChildLifecycleTestSeam,
) => {
  if (cleanedUnixProcessGroups.has(child)) return;
  if (child.pid === undefined) {
    if (childHasExited(child)) return;
    throw new Error(
      `cannot stop child process group without a PID; ${childExitDiagnostic(child)}`,
    );
  }

  const processGroupId = child.pid;
  const signalProcessGroup =
    seam.signalProcessGroup ??
    ((groupId: number, signal: NodeJS.Signals | 0) =>
      process.kill(-groupId, signal));
  const pollIntervalMs = Math.max(1, seam.processGroupPollIntervalMs ?? 25);
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, timeoutMs);
  let groupGone = false;

  while (true) {
    if (!groupGone) {
      try {
        signalProcessGroup(processGroupId, 0);
      } catch (error) {
        const code = processErrorCode(error);
        if (code === "ESRCH") groupGone = true;
        else {
          throw new Error(
            `daemon process group status could not be verified; pgid=${processGroupId}; error=${error instanceof Error ? error.message : String(error)}; ${childExitDiagnostic(child)}`,
            { cause: error },
          );
        }
      }
    }

    if (
      !groupGone &&
      childHasExited(child) &&
      seam.signalProcessGroup === undefined &&
      !unixProcessGroupHasLiveMembers(processGroupId)
    ) {
      groupGone = true;
    }

    if (childHasExited(child) && groupGone) {
      cleanedUnixProcessGroups.add(child);
      return;
    }

    if (!groupGone) {
      try {
        signalProcessGroup(processGroupId, "SIGKILL");
      } catch (error) {
        const code = processErrorCode(error);
        if (code === "ESRCH") groupGone = true;
        else {
          throw new Error(
            `daemon process group could not be killed; pgid=${processGroupId}; error=${error instanceof Error ? error.message : String(error)}; ${childExitDiagnostic(child)}`,
            { cause: error },
          );
        }
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(
        `daemon process group did not drain within ${timeoutMs}ms; pgid=${processGroupId}; ${childExitDiagnostic(child)}`,
      );
    }

    await new Promise<void>((resolvePoll) => {
      setTimeout(resolvePoll, Math.min(pollIntervalMs, remainingMs));
    });
  }
};

interface TaskkillAttemptResult {
  readonly helper?: ChildProcess;
  readonly targetExitedFirst?: boolean;
  readonly succeeded: boolean;
  readonly phase: string;
  readonly detail?: string;
}

const runTaskkillAttempt = async (
  child: ChildProcess,
  attempt: number,
  taskkillTimeoutMs: number,
  targetExitGraceMs: number,
  seam: StopChildLifecycleTestSeam,
): Promise<TaskkillAttemptResult> => {
  if (child.pid === undefined) {
    return {
      succeeded: false,
      phase: `taskkill-${attempt}-spawn`,
      detail: "target PID unavailable",
    };
  }
  let killer: ChildProcess;
  try {
    killer = (
      seam.spawnTaskkill ??
      ((pid) =>
        spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        }))
    )(child.pid, attempt);
  } catch (error) {
    return {
      succeeded: false,
      phase: `taskkill-${attempt}-spawn`,
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const outcome = await waitForTaskkillOrTarget(
    killer,
    child,
    taskkillTimeoutMs,
    seam,
  );
  if (outcome.kind === "target-exit" || childHasExited(child)) {
    const completion = await waitForTaskkillCompletion(
      killer,
      taskkillTimeoutMs,
    );
    if (completion.kind === "exit" && completion.code === 0) {
      return {
        helper: killer,
        targetExitedFirst: true,
        succeeded: true,
        phase: `target-exit-before-taskkill-${attempt}-tree-kill-confirmed`,
      };
    }
    let helperCleanupProven =
      completion.kind === "exit" ||
      (completion.kind === "error" && killer.pid === undefined);
    let cleanupDetail = "helper already settled";
    if (
      completion.kind === "timeout" ||
      (completion.kind === "error" && killer.pid !== undefined)
    ) {
      cleanupDetail = "helper cleanup pending";
      try {
        await reapTaskkillHelper(
          killer,
          seam.taskkillCleanupTimeoutMs ?? WINDOWS_TASKKILL_CLEANUP_TIMEOUT_MS,
          `taskkill-${attempt}-target-first-helper-cleanup`,
          seam,
        );
        helperCleanupProven = true;
        cleanupDetail = "helper reaped";
      } catch (error) {
        helperCleanupProven = false;
        cleanupDetail = error instanceof Error ? error.message : String(error);
      }
    }
    if (!helperCleanupProven) {
      return {
        helper: killer,
        targetExitedFirst: true,
        succeeded: false,
        phase: `taskkill-${attempt}-target-first-helper-cleanup-unproven`,
        detail: `${cleanupDetail}; taskkill outcome=${completion.kind}`,
      };
    }
    const taskkillDetail =
      completion.kind === "exit"
        ? `taskkill exit code=${String(completion.code)} signal=${String(completion.signal)}`
        : completion.kind === "error"
          ? completion.error.message
          : "taskkill timed out";
    return {
      helper: killer,
      targetExitedFirst: true,
      succeeded: false,
      phase: `taskkill-${attempt}-target-first-${completion.kind}`,
      detail: `${taskkillDetail}; ${cleanupDetail}`,
    };
  }
  if (outcome.kind === "taskkill-timeout") {
    return {
      helper: killer,
      succeeded: false,
      phase: `taskkill-${attempt}-timeout`,
      detail: `taskkill exceeded ${taskkillTimeoutMs}ms`,
    };
  }
  if (outcome.kind === "taskkill-error") {
    return {
      ...(killer.pid === undefined ? {} : { helper: killer }),
      succeeded: false,
      phase: `taskkill-${attempt}-error`,
      detail: outcome.error.message,
    };
  }
  if (outcome.code !== 0) {
    return {
      helper: killer,
      succeeded: false,
      phase: `taskkill-${attempt}-exit-${String(outcome.code)}`,
      detail: `signal=${String(outcome.signal)}`,
    };
  }
  try {
    await waitForChildExit(child, targetExitGraceMs);
    return {
      helper: killer,
      succeeded: true,
      phase: `taskkill-${attempt}-target-exit-confirmed`,
    };
  } catch (error) {
    return {
      helper: killer,
      succeeded: false,
      phase: `taskkill-${attempt}-target-exit-timeout`,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
};

const killWindowsProcessTree = async (
  child: ChildProcess,
  targetExitGraceMs: number,
  seam: StopChildLifecycleTestSeam,
) => {
  if (child.pid === undefined) {
    throw new Error(
      `cannot stop child without a PID; ${childExitDiagnostic(child)}`,
    );
  }
  const attempts: string[] = [];
  const taskkillTimeoutMs =
    seam.taskkillTimeoutMs ?? WINDOWS_TASKKILL_TIMEOUT_MS;
  const cleanupTimeoutMs =
    seam.taskkillCleanupTimeoutMs ?? WINDOWS_TASKKILL_CLEANUP_TIMEOUT_MS;

  for (const attemptNumber of [1, 2]) {
    const result = await runTaskkillAttempt(
      child,
      attemptNumber,
      taskkillTimeoutMs,
      targetExitGraceMs,
      seam,
    );
    attempts.push(
      `${result.phase}${result.detail === undefined ? "" : ` (${result.detail})`}`,
    );
    if (result.targetExitedFirst) {
      if (result.succeeded) return;
      break;
    }
    if (result.succeeded) return;
    let helperCleanupProven = true;
    if (result.helper !== undefined && !childHasExited(result.helper)) {
      try {
        await reapTaskkillHelper(
          result.helper,
          cleanupTimeoutMs,
          `taskkill-${attemptNumber}-helper-cleanup`,
          seam,
        );
        attempts.push(`taskkill-${attemptNumber}-helper-reaped`);
      } catch (error) {
        helperCleanupProven = false;
        attempts.push(
          `taskkill-${attemptNumber}-helper-cleanup-unproven (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    if (childHasExited(child)) {
      attempts.push(
        `target-exited-after-failed-taskkill-${attemptNumber}; tree-cleanup-unproven`,
      );
      break;
    }
    if (!helperCleanupProven) break;
  }

  if (!childHasExited(child)) {
    attempts.push("fallback-direct-child-SIGKILL");
    try {
      child.kill("SIGKILL");
      await waitForChildExit(child, targetExitGraceMs);
      attempts.push("fallback-direct-child-exit-confirmed");
    } catch (error) {
      attempts.push(
        `fallback-direct-child-exit-unconfirmed (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }
  throw new Error(
    `Windows process-tree cleanup unproven; attempt phases=${attempts.join(" -> ")}; ${childExitDiagnostic(child)}`,
  );
};

export const stopChildBounded = async (
  child: ChildProcess | undefined,
  timeoutMs = 5_000,
  seam: StopChildLifecycleTestSeam = {},
): Promise<void> => {
  if (child === undefined) return;
  const platform = seam.platform ?? process.platform;
  if (platform === "win32") {
    const priorUnprovenOutcome = unprovenWindowsTreeCleanup.get(child);
    if (priorUnprovenOutcome !== undefined) {
      throw new Error(priorUnprovenOutcome);
    }
    if (childHasExited(child)) return;
    try {
      await killWindowsProcessTree(child, timeoutMs, seam);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("Windows process-tree cleanup unproven")
      ) {
        unprovenWindowsTreeCleanup.set(child, error.message);
      }
      throw error;
    }
  } else {
    await stopUnixProcessGroupBounded(child, timeoutMs, seam);
  }
};

export const waitForDaemonListening = (
  child: ChildProcess,
  requestedPort: number,
  options: {
    readonly timeoutMs?: number;
    readonly onStdoutLine?: (line: string) => void;
  } = {},
): Promise<number> =>
  new Promise<number>((resolvePort, rejectPort) => {
    let settled = false;
    let startedNonce: string | undefined;
    let sawStarted = false;
    let sawListening = false;
    let stdoutBuffer = "";
    let stdoutLineCount = 0;
    const lifecycleMarkers: Array<{
      readonly tag: string;
      readonly pid?: unknown;
      readonly nonce?: unknown;
      readonly port?: unknown;
    }> = [];
    const handshakeDiagnostic = () =>
      JSON.stringify({
        pid: child.pid,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
        startedNonce: startedNonce ?? null,
        stdoutLineCount,
        lifecycleMarkers,
      });
    const timeoutMs = options.timeoutMs ?? 60_000;
    const finish = (
      result: { readonly port: number } | { readonly error: Error },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.removeListener("exit", onExit);
      if ("error" in result) {
        child.stdout?.removeListener("data", readStdout);
        rejectPort(result.error);
      } else {
        // Keep forwarding stdout after the nonce-bound port is accepted.
        // Runtime qualification probes arrive after the listening marker.
        child.stdout?.once("close", () => {
          child.stdout?.removeListener("data", readStdout);
        });
        resolvePort(result.port);
      }
    };
    const timeout = setTimeout(
      () =>
        finish({
          error: new Error(
            `functional daemon startup handshake timed out; observed=${handshakeDiagnostic()}`,
          ),
        }),
      timeoutMs,
    );
    const readLine = (line: string) => {
      if (line.length === 0) return;
      stdoutLineCount += 1;
      options.onStdoutLine?.(line);
      let event: {
        readonly tag?: unknown;
        readonly nonce?: unknown;
        readonly pid?: unknown;
        readonly port?: unknown;
      };
      try {
        event = JSON.parse(line) as typeof event;
      } catch {
        return;
      }
      if (
        event.tag === "FUNCTIONAL_DAEMON_STARTED" ||
        event.tag === "FUNCTIONAL_DAEMON_LISTENING"
      ) {
        lifecycleMarkers.push({
          tag: event.tag,
          pid: event.pid,
          nonce: event.nonce,
          port: event.port,
        });
        if (lifecycleMarkers.length > 8) lifecycleMarkers.shift();
      }
      if (event.tag === "FUNCTIONAL_DAEMON_STARTED") {
        if (sawStarted) {
          finish({
            error: new Error(
              `duplicate functional daemon start marker; observed=${handshakeDiagnostic()}`,
            ),
          });
          return;
        }
        sawStarted = true;
        if (
          typeof event.nonce !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
            event.nonce,
          ) ||
          event.pid !== child.pid ||
          childHasExited(child)
        ) {
          finish({
            error: new Error(
              `invalid functional daemon start identity; observed=${handshakeDiagnostic()}`,
            ),
          });
          return;
        }
        startedNonce = event.nonce;
        return;
      }
      if (event.tag !== "FUNCTIONAL_DAEMON_LISTENING") return;
      if (sawListening) {
        finish({
          error: new Error(
            `duplicate functional daemon listening marker; observed=${handshakeDiagnostic()}`,
          ),
        });
        return;
      }
      sawListening = true;
      if (
        startedNonce === undefined ||
        event.nonce !== startedNonce ||
        event.pid !== child.pid ||
        typeof event.port !== "number" ||
        !Number.isInteger(event.port) ||
        event.port < 1 ||
        event.port > 65_535 ||
        childHasExited(child)
      ) {
        finish({
          error: new Error(
            `functional daemon listening identity mismatch; observed=${handshakeDiagnostic()}`,
          ),
        });
        return;
      }
      if (requestedPort !== 0 && event.port !== requestedPort) {
        finish({
          error: new Error(
            `functional daemon bound unexpected port: requested=${requestedPort} reported=${event.port}; observed=${handshakeDiagnostic()}`,
          ),
        });
        return;
      }
      // Flush the current stdout chunk first so duplicate/conflicting markers
      // emitted with the listening report fail closed before resolving.
      setImmediate(() => finish({ port: event.port as number }));
    };
    const readStdout = (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf8");
      let newline = stdoutBuffer.indexOf("\n");
      while (newline >= 0) {
        readLine(stdoutBuffer.slice(0, newline).trim());
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        newline = stdoutBuffer.indexOf("\n");
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish({
        error: new Error(
          `functional daemon exited before listening report: code=${String(code)} signal=${String(signal)}; observed=${handshakeDiagnostic()}`,
        ),
      });
    child.once("exit", onExit);
    if (child.stdout === null) {
      finish({
        error: new Error("functional daemon stdout is required for handshake"),
      });
      return;
    }
    child.stdout.on("data", readStdout);
  });

export const closeServerBounded = async (
  server: import("node:http").Server,
  timeoutMs = 5_000,
): Promise<void> => {
  if (!server.listening) return;
  try {
    await withTimeout(
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => {
          if (error !== undefined) rejectClose(error);
          else resolveClose();
        });
      }),
      timeoutMs,
      `HTTP server did not close within ${timeoutMs}ms`,
    );
  } catch (error) {
    server.closeAllConnections();
    throw error;
  }
};

export interface SignalSafeCleanup {
  readonly stop: () => Promise<void>;
  readonly dispose: () => void;
}

export const createSignalSafeCleanup = (
  cleanup: () => Promise<void>,
  options: {
    readonly onInterrupted: (signal: "SIGINT" | "SIGTERM") => void;
    readonly onFailure: (signal: "SIGINT" | "SIGTERM", error: unknown) => void;
  },
): SignalSafeCleanup => {
  let cleanupPromise: Promise<void> | undefined;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  };
  const stop = () => {
    if (cleanupPromise !== undefined) return cleanupPromise;
    dispose();
    cleanupPromise = Promise.resolve().then(cleanup);
    return cleanupPromise;
  };
  const onSignal = (signal: "SIGINT" | "SIGTERM") => {
    options.onInterrupted(signal);
    void stop().catch((error: unknown) => options.onFailure(signal, error));
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  return { stop, dispose };
};

import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { startProductionFixture } from "./production-fixture.js";

export const invalidChild = resolve(
  "tests/functional/support/invalid-handshake-child.mjs",
);
export const wrongPortChild = resolve(
  "tests/functional/support/wrong-port-daemon-child.mjs",
);
export const processTreeParent = resolve(
  "tests/functional/support/process-tree-parent.mjs",
);

export const startFixture = (
  onDaemonStdout?: (line: string) => void,
  daemonEnvironment?: Readonly<Record<string, string>>,
) =>
  startProductionFixture({
    reply: () => "unused",
    ...(onDaemonStdout === undefined ? {} : { onDaemonStdout }),
    ...(daemonEnvironment === undefined ? {} : { daemonEnvironment }),
  });

export const lifecycleReports = (lines: ReadonlyArray<string>) =>
  lines.flatMap((line) => {
    try {
      const report = JSON.parse(line) as {
        tag?: string;
        nonce?: string;
        pid?: number;
        port?: number;
      };
      return report.tag === "FUNCTIONAL_DAEMON_STARTED" ||
        report.tag === "FUNCTIONAL_DAEMON_LISTENING"
        ? [report]
        : [];
    } catch {
      return [];
    }
  });

export const fakeLifecycleProcess = (pid: number | undefined) => {
  const emitter = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: () => boolean;
  };
  Object.assign(emitter, {
    pid,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: () => {
      emitter.killed = true;
      emitter.exitCode = 1;
      emitter.emit("exit", 1, null);
      return true;
    },
  });
  return emitter as unknown as ChildProcess;
};

export const fakeTimerClock = () => {
  let now = 0;
  let nextHandle = 0;
  const timers = new Map<
    NodeJS.Timeout,
    {
      readonly dueAt: number;
      readonly callback: Parameters<typeof setTimeout>[0];
    }
  >();
  const setTimeoutFn = ((
    callback: Parameters<typeof setTimeout>[0],
    delay = 0,
  ) => {
    const handle = { id: ++nextHandle } as unknown as NodeJS.Timeout;
    timers.set(handle, { dueAt: now + Number(delay), callback });
    return handle;
  }) as typeof setTimeout;
  const clearTimeoutFn = ((handle) => {
    timers.delete(handle as NodeJS.Timeout);
  }) as typeof clearTimeout;
  return {
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    advanceBy: (elapsedMs: number) => {
      now += elapsedMs;
      for (const [handle, timer] of [...timers]) {
        if (timer.dueAt > now) continue;
        timers.delete(handle);
        timer.callback();
      }
    },
    pendingCount: () => timers.size,
    currentTime: () => now,
  };
};

export const emitProcessExit = (child: ChildProcess, code: number) => {
  (child as unknown as { exitCode: number | null }).exitCode = code;
  child.emit("exit", code, null);
};

export const processGroupError = (code: string) =>
  Object.assign(new Error(`synthetic process-group ${code}`), { code });

export const waitForProcessGone = async (pid: number, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      process.kill(pid, 0);
      if (process.platform === "linux") {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
          const endOfCommand = stat.lastIndexOf(") ");
          if (endOfCommand >= 0) {
            const state = stat.slice(endOfCommand + 2).split(" ")[0];
            if (state === "Z") return;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`process ${pid} did not disappear within ${timeoutMs}ms`);
    }
    await new Promise<void>((resolvePoll) => setTimeout(resolvePoll, 20));
  }
};

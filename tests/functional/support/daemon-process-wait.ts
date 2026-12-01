import type { ChildProcess } from "node:child_process";

export const childHasExited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;

export const childExitDiagnostic = (child: ChildProcess) =>
  `pid=${String(child.pid)} exitCode=${String(child.exitCode)} signal=${String(child.signalCode)}`;

export interface StopChildLifecycleTestSeam {
  readonly platform?: NodeJS.Platform;
  readonly taskkillTimeoutMs?: number;
  readonly taskkillCleanupTimeoutMs?: number;
  readonly spawnTaskkill?: (pid: number, attempt: number) => ChildProcess;
  readonly signalProcessGroup?: (
    processGroupId: number,
    signal: NodeJS.Signals | 0,
  ) => void;
  readonly processGroupPollIntervalMs?: number;
  /** Test-only clock seam for deterministic process-tree stop race coverage. */
  readonly setTimeout?: typeof setTimeout;
  readonly clearTimeout?: typeof clearTimeout;
}

export const waitForChildExit = (child: ChildProcess, timeoutMs: number) => {
  if (childHasExited(child)) return Promise.resolve();
  return new Promise<void>((resolveExit, rejectExit) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.removeListener("exit", onExit);
      if (error === undefined) resolveExit();
      else rejectExit(error);
    };
    const onExit = () => finish();
    const timeout = setTimeout(
      () =>
        finish(
          new Error(
            `daemon process did not exit within ${timeoutMs}ms; ${childExitDiagnostic(child)}`,
          ),
        ),
      timeoutMs,
    );
    child.once("exit", onExit);
    if (childHasExited(child)) finish();
  });
};

export type TaskkillOutcome =
  | { readonly kind: "target-exit" }
  | {
      readonly kind: "taskkill-exit";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | { readonly kind: "taskkill-error"; readonly error: Error }
  | { readonly kind: "taskkill-timeout" };

export const waitForTaskkillOrTarget = (
  killer: ChildProcess,
  target: ChildProcess,
  timeoutMs: number,
  timers: Pick<StopChildLifecycleTestSeam, "setTimeout" | "clearTimeout">,
): Promise<TaskkillOutcome> =>
  new Promise((resolveOutcome) => {
    let settled = false;
    const setTimer = timers.setTimeout ?? setTimeout;
    const clearTimer = timers.clearTimeout ?? clearTimeout;
    let timeout: ReturnType<typeof setTimeout>;
    const finish = (outcome: TaskkillOutcome) => {
      if (settled) return;
      settled = true;
      clearTimer(timeout);
      killer.removeListener("error", onError);
      killer.removeListener("exit", onKillerExit);
      target.removeListener("exit", onTargetExit);
      resolveOutcome(outcome);
    };
    const onError = (error: Error) => finish({ kind: "taskkill-error", error });
    const onKillerExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish({ kind: "taskkill-exit", code, signal });
    const onTargetExit = () => finish({ kind: "target-exit" });
    timeout = setTimer(() => finish({ kind: "taskkill-timeout" }), timeoutMs);
    killer.once("error", onError);
    killer.once("exit", onKillerExit);
    target.once("exit", onTargetExit);
    if (childHasExited(target)) onTargetExit();
    else if (childHasExited(killer)) {
      onKillerExit(killer.exitCode, killer.signalCode);
    }
  });

export type KillerState = "spawn" | "exit" | "error" | "timeout";

export const waitForKillerState = (
  killer: ChildProcess,
  timeoutMs: number,
  timers: Pick<StopChildLifecycleTestSeam, "setTimeout" | "clearTimeout"> = {},
): Promise<KillerState> =>
  new Promise((resolveState) => {
    let settled = false;
    const finish = (state: KillerState) => {
      if (settled) return;
      settled = true;
      (timers.clearTimeout ?? clearTimeout)(timeout);
      killer.removeListener("spawn", onSpawn);
      killer.removeListener("exit", onExit);
      killer.removeListener("error", onError);
      resolveState(state);
    };
    const onSpawn = () => finish("spawn");
    const onExit = () => finish("exit");
    const onError = () => finish("error");
    const timeout = (timers.setTimeout ?? setTimeout)(
      () => finish("timeout"),
      timeoutMs,
    );
    killer.once("spawn", onSpawn);
    killer.once("exit", onExit);
    killer.once("error", onError);
    if (childHasExited(killer)) onExit();
    else if (killer.pid !== undefined) onSpawn();
  });

export const waitForKillerTermination = (
  killer: ChildProcess,
  timeoutMs: number,
  timers: Pick<StopChildLifecycleTestSeam, "setTimeout" | "clearTimeout"> = {},
): Promise<"exit" | "error" | "timeout"> =>
  new Promise((resolveState) => {
    let settled = false;
    const finish = (state: "exit" | "error" | "timeout") => {
      if (settled) return;
      settled = true;
      (timers.clearTimeout ?? clearTimeout)(timeout);
      killer.removeListener("exit", onExit);
      killer.removeListener("error", onError);
      resolveState(state);
    };
    const onExit = () => finish("exit");
    const onError = () => finish("error");
    const timeout = (timers.setTimeout ?? setTimeout)(
      () => finish("timeout"),
      timeoutMs,
    );
    killer.once("exit", onExit);
    killer.once("error", onError);
    if (childHasExited(killer)) onExit();
  });

export type TaskkillCompletion =
  | {
      readonly kind: "exit";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | { readonly kind: "error"; readonly error: Error }
  | { readonly kind: "timeout" };

export const waitForTaskkillCompletion = async (
  killer: ChildProcess,
  timeoutMs: number,
): Promise<TaskkillCompletion> => {
  if (childHasExited(killer)) {
    return {
      kind: "exit",
      code: killer.exitCode,
      signal: killer.signalCode,
    };
  }
  if (killer.pid === undefined) {
    const state = await waitForKillerState(killer, timeoutMs);
    if (state === "error") {
      return {
        kind: "error",
        error: new Error("taskkill failed before spawn"),
      };
    }
    if (state === "exit" || childHasExited(killer)) {
      return {
        kind: "exit",
        code: killer.exitCode,
        signal: killer.signalCode,
      };
    }
    if (state === "timeout") return { kind: "timeout" };
  }
  const state = await waitForKillerTermination(killer, timeoutMs);
  if (state === "error") {
    return {
      kind: "error",
      error: new Error("taskkill process failed while stopping the tree"),
    };
  }
  if (state === "timeout") return { kind: "timeout" };
  return {
    kind: "exit",
    code: killer.exitCode,
    signal: killer.signalCode,
  };
};

export const reapTaskkillHelper = async (
  killer: ChildProcess,
  timeoutMs: number,
  phase: string,
  timers: Pick<StopChildLifecycleTestSeam, "setTimeout" | "clearTimeout"> = {},
): Promise<void> => {
  if (!childHasExited(killer) && killer.pid === undefined) {
    const state = await waitForKillerState(killer, timeoutMs, timers);
    if (state === "error" || state === "exit") {
      if (killer.pid === undefined || childHasExited(killer)) return;
    } else if (state === "timeout") {
      killer.kill();
      if (killer.pid === undefined && !childHasExited(killer)) {
        throw new Error(
          `taskkill helper did not spawn or settle within ${timeoutMs}ms; phase=${phase}; ${childExitDiagnostic(killer)}`,
        );
      }
    }
  }
  if (childHasExited(killer)) return;
  killer.kill();
  if (childHasExited(killer)) return;
  const state = await waitForKillerTermination(killer, timeoutMs, timers);
  if (state === "exit" || (state === "error" && childHasExited(killer))) return;
  throw new Error(
    `taskkill helper could not be reaped within ${timeoutMs}ms; phase=${phase}; ${childExitDiagnostic(killer)}`,
  );
};

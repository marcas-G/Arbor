import { expect, it } from "vitest";
import {
  childHasExited,
  type StopChildLifecycleTestSeam,
  stopChildBounded,
} from "./daemon-process-lifecycle.js";
import {
  emitProcessExit,
  fakeLifecycleProcess,
  fakeTimerClock,
} from "./port-handshake-helpers.js";

export const registerPortHandshakeTaskkillTests = (): void => {
  it("waits a fresh target-exit grace after delayed taskkill completion", async () => {
    const target = fakeLifecycleProcess(41_001);
    const killer = fakeLifecycleProcess(41_002);
    const clock = fakeTimerClock();
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      taskkillTimeoutMs: 10_000,
      spawnTaskkill: () => killer,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    clock.advanceBy(5_100);
    expect(clock.currentTime()).toBeGreaterThan(5_000);
    emitProcessExit(killer, 0);
    await new Promise<void>((resolveImmediate) =>
      setImmediate(resolveImmediate),
    );
    expect(childHasExited(target)).toBe(false);

    emitProcessExit(target, 0);
    await expect(stopped).resolves.toBeUndefined();
    expect(clock.pendingCount()).toBe(0);
    expect(target.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("error")).toBe(0);
  });

  it("waits for successful tree cleanup when the target exits first", async () => {
    const target = fakeLifecycleProcess(41_101);
    const killer = fakeLifecycleProcess(41_102);
    let descendantAlive = true;
    const clock = fakeTimerClock();
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      spawnTaskkill: () => {
        setImmediate(() => {
          emitProcessExit(target, 0);
          setImmediate(() => emitProcessExit(killer, 0));
        });
        return killer;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    setImmediate(() => {
      descendantAlive = false;
    });
    await expect(stopped).resolves.toBeUndefined();

    expect(killer.killed).toBe(false);
    expect(childHasExited(killer)).toBe(true);
    expect(descendantAlive).toBe(false);
    expect(clock.pendingCount()).toBe(0);
    expect(target.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("error")).toBe(0);
  });

  it("waits for a pid-less taskkill helper to spawn and finish successfully", async () => {
    const target = fakeLifecycleProcess(41_201);
    const killer = fakeLifecycleProcess(undefined);
    const clock = fakeTimerClock();
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      spawnTaskkill: () => {
        setImmediate(() => emitProcessExit(target, 0));
        return killer;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    let settled = false;
    const stopped = stopChildBounded(target, 5_000, seam).finally(() => {
      settled = true;
    });
    await new Promise<void>((resolveImmediate) =>
      setImmediate(resolveImmediate),
    );
    expect(settled).toBe(false);

    (killer as unknown as { pid: number }).pid = 41_202;
    killer.emit("spawn");
    await new Promise<void>((resolveImmediate) =>
      setImmediate(resolveImmediate),
    );
    emitProcessExit(killer, 0);
    await expect(stopped).resolves.toBeUndefined();
    expect(killer.killed).toBe(false);
    expect(childHasExited(killer)).toBe(true);
    expect(clock.pendingCount()).toBe(0);
    expect(target.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("spawn")).toBe(0);
    expect(killer.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("error")).toBe(0);
  });

  it("rejects when a pid-less taskkill helper errors after target-first exit", async () => {
    const target = fakeLifecycleProcess(41_301);
    const killer = fakeLifecycleProcess(undefined);
    const clock = fakeTimerClock();
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      spawnTaskkill: () => {
        setImmediate(() => {
          emitProcessExit(target, 0);
          setImmediate(() =>
            killer.emit("error", new Error("injected delayed spawn failure")),
          );
        });
        return killer;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    await expect(stopped).rejects.toThrow(
      /Windows process-tree cleanup unproven; attempt phases=taskkill-1-target-first-error/u,
    );
    expect(killer.killed).toBe(false);
    expect(killer.listenerCount("spawn")).toBe(0);
    expect(killer.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("error")).toBe(0);
    expect(clock.pendingCount()).toBe(0);
  });

  it("rejects when target-first taskkill exits nonzero", async () => {
    const target = fakeLifecycleProcess(41_351);
    const killer = fakeLifecycleProcess(41_352);
    const clock = fakeTimerClock();
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      spawnTaskkill: () => {
        setImmediate(() => {
          emitProcessExit(target, 0);
          setImmediate(() => emitProcessExit(killer, 5));
        });
        return killer;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    await expect(stopped).rejects.toThrow(
      /Windows process-tree cleanup unproven; attempt phases=taskkill-1-target-first-exit \(taskkill exit code=5/u,
    );
    expect(childHasExited(target)).toBe(true);
    expect(childHasExited(killer)).toBe(true);
    expect(killer.killed).toBe(false);
    expect(clock.pendingCount()).toBe(0);
    expect(target.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("exit")).toBe(0);
  });

  it("rejects taskkill code 128 after forced cleanup has started", async () => {
    const target = fakeLifecycleProcess(41_371);
    const killer = fakeLifecycleProcess(41_372);
    const clock = fakeTimerClock();
    let taskkillCalls = 0;
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      spawnTaskkill: () => {
        taskkillCalls += 1;
        setImmediate(() => {
          emitProcessExit(target, 0);
          setImmediate(() => emitProcessExit(killer, 128));
        });
        return killer;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    await expect(stopped).rejects.toThrow(
      /Windows process-tree cleanup unproven; attempt phases=taskkill-1-target-first-exit/u,
    );
    expect(taskkillCalls).toBe(1);
    expect(childHasExited(target)).toBe(true);
    expect(childHasExited(killer)).toBe(true);
    expect(clock.pendingCount()).toBe(0);
    expect(target.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("exit")).toBe(0);
  });

  it("accepts code 0 only when forced taskkill exits the target", async () => {
    const target = fakeLifecycleProcess(41_381);
    const killer = fakeLifecycleProcess(41_382);
    const clock = fakeTimerClock();
    let taskkillCalls = 0;
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      spawnTaskkill: () => {
        taskkillCalls += 1;
        setImmediate(() => {
          emitProcessExit(killer, 0);
          setImmediate(() => emitProcessExit(target, 0));
        });
        return killer;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    await expect(stopped).resolves.toBeUndefined();
    expect(taskkillCalls).toBe(1);
    expect(childHasExited(target)).toBe(true);
    expect(clock.pendingCount()).toBe(0);
    expect(target.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("exit")).toBe(0);
  });

  it("retries a timed-out tree kill and verifies the retry removes the tree", async () => {
    const target = fakeLifecycleProcess(41_401);
    const primary = fakeLifecycleProcess(41_402);
    const retry = fakeLifecycleProcess(41_403);
    const clock = fakeTimerClock();
    let descendantAlive = true;
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      taskkillTimeoutMs: 10_000,
      spawnTaskkill: (_pid, attempt) => {
        if (attempt === 1) return primary;
        setImmediate(() => {
          emitProcessExit(retry, 0);
          setImmediate(() => {
            descendantAlive = false;
            emitProcessExit(target, 0);
          });
        });
        return retry;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    clock.advanceBy(10_000);
    await expect(stopped).resolves.toBeUndefined();
    expect(primary.killed).toBe(true);
    expect(childHasExited(primary)).toBe(true);
    expect(childHasExited(retry)).toBe(true);
    expect(childHasExited(target)).toBe(true);
    expect(descendantAlive).toBe(false);
    expect(clock.pendingCount()).toBe(0);
  });

  it("falls back and rejects as unproven when both tree kills fail", async () => {
    const target = fakeLifecycleProcess(41_501);
    const primary = fakeLifecycleProcess(41_502);
    const retry = fakeLifecycleProcess(41_503);
    const clock = fakeTimerClock();
    const descendantAlive = true;
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      taskkillTimeoutMs: 10_000,
      spawnTaskkill: (_pid, attempt) => {
        if (attempt === 1) return primary;
        setImmediate(() => emitProcessExit(retry, 1));
        return retry;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    clock.advanceBy(10_000);
    await expect(stopped).rejects.toThrow(
      /Windows process-tree cleanup unproven; attempt phases=.*fallback-direct-child-SIGKILL.*fallback-direct-child-exit-confirmed/u,
    );
    expect(primary.killed).toBe(true);
    expect(childHasExited(primary)).toBe(true);
    expect(childHasExited(retry)).toBe(true);
    expect(childHasExited(target)).toBe(true);
    expect(descendantAlive).toBe(true);
    expect(clock.pendingCount()).toBe(0);
    expect(target.listenerCount("exit")).toBe(0);
    expect(primary.listenerCount("exit")).toBe(0);
    expect(retry.listenerCount("exit")).toBe(0);
  });

  it("keeps a failed tree cleanup unproven when the root exits during helper cleanup", async () => {
    const target = fakeLifecycleProcess(41_601);
    const primary = fakeLifecycleProcess(41_602);
    const primaryMutable = primary as unknown as {
      killed: boolean;
      kill: () => boolean;
    };
    primaryMutable.kill = () => {
      primaryMutable.killed = true;
      return true;
    };
    const clock = fakeTimerClock();
    const descendantAlive = true;
    let spawnAttempts = 0;
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      taskkillTimeoutMs: 10_000,
      taskkillCleanupTimeoutMs: 500,
      spawnTaskkill: () => {
        spawnAttempts += 1;
        return primary;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    clock.advanceBy(10_000);
    await new Promise<void>((resolveImmediate) =>
      setImmediate(resolveImmediate),
    );
    expect(primaryMutable.killed).toBe(true);
    expect(childHasExited(target)).toBe(false);

    emitProcessExit(target, 0);
    emitProcessExit(primary, 1);
    let firstFailure = "";
    try {
      await stopped;
    } catch (error) {
      firstFailure = error instanceof Error ? error.message : String(error);
    }

    expect(firstFailure).toContain("Windows process-tree cleanup unproven");
    expect(firstFailure).toContain(
      "target-exited-after-failed-taskkill-1; tree-cleanup-unproven",
    );
    expect(spawnAttempts).toBe(1);
    expect(descendantAlive).toBe(true);
    expect(childHasExited(target)).toBe(true);
    expect(childHasExited(primary)).toBe(true);
    expect(clock.pendingCount()).toBe(0);
    expect(target.listenerCount("exit")).toBe(0);
    expect(primary.listenerCount("exit")).toBe(0);

    await expect(stopChildBounded(target, 5_000, seam)).rejects.toThrow(
      firstFailure,
    );
    expect(spawnAttempts).toBe(1);
    expect(descendantAlive).toBe(true);
  });

  it("retries tree cleanup after a delayed taskkill helper is reaped", async () => {
    const target = fakeLifecycleProcess(41_651);
    const primary = fakeLifecycleProcess(41_652);
    const retry = fakeLifecycleProcess(41_653);
    const clock = fakeTimerClock();
    const primaryMutable = primary as unknown as {
      killed: boolean;
      kill: () => boolean;
    };
    primaryMutable.kill = () => {
      primaryMutable.killed = true;
      clock.setTimeout(() => emitProcessExit(primary, 1), 1_250);
      return true;
    };
    let spawnAttempts = 0;
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      taskkillTimeoutMs: 1_000,
      spawnTaskkill: (_pid, attempt) => {
        spawnAttempts += 1;
        if (attempt === 1) {
          return primary;
        }
        setImmediate(() => {
          emitProcessExit(retry, 0);
          setImmediate(() => emitProcessExit(target, 0));
        });
        return retry;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 5_000, seam);
    let settled = false;
    let failure: unknown;
    void stopped.then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        failure = error;
      },
    );
    clock.advanceBy(1_000);
    await new Promise<void>((resolveImmediate) =>
      setImmediate(resolveImmediate),
    );
    expect(primaryMutable.killed).toBe(true);
    expect(settled).toBe(false);

    clock.advanceBy(1_000);
    await new Promise<void>((resolveImmediate) =>
      setImmediate(resolveImmediate),
    );
    expect(settled).toBe(false);

    clock.advanceBy(250);
    await expect(stopped).resolves.toBeUndefined();

    expect(primaryMutable.killed).toBe(true);
    expect(childHasExited(primary)).toBe(true);
    expect(spawnAttempts).toBe(2);
    expect(childHasExited(retry)).toBe(true);
    expect(childHasExited(target)).toBe(true);
    expect(failure).toBeUndefined();
    expect(clock.pendingCount()).toBe(0);
    expect(target.listenerCount("exit")).toBe(0);
    expect(primary.listenerCount("exit")).toBe(0);
    expect(retry.listenerCount("exit")).toBe(0);
  });

  it("keeps an already-exited, never-stopped child as the existing no-op", async () => {
    const target = fakeLifecycleProcess(41_701);
    emitProcessExit(target, 0);
    let spawnAttempts = 0;
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      spawnTaskkill: () => {
        spawnAttempts += 1;
        return fakeLifecycleProcess(41_702);
      },
    };

    await expect(
      stopChildBounded(target, 5_000, seam),
    ).resolves.toBeUndefined();
    expect(spawnAttempts).toBe(0);
  });

  it("kills and reaps taskkill on its independent timeout", async () => {
    const target = fakeLifecycleProcess(42_001);
    const killer = fakeLifecycleProcess(42_002);
    const clock = fakeTimerClock();
    const seam: StopChildLifecycleTestSeam = {
      platform: "win32",
      taskkillTimeoutMs: 6_000,
      taskkillCleanupTimeoutMs: 500,
      spawnTaskkill: () => killer,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };

    const stopped = stopChildBounded(target, 2_000, seam);
    clock.advanceBy(6_000);
    await expect(stopped).rejects.toThrow(
      /Windows process-tree cleanup unproven; attempt phases=taskkill-1-timeout/u,
    );

    expect(killer.killed).toBe(true);
    expect(childHasExited(killer)).toBe(true);
    expect(target.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("exit")).toBe(0);
    expect(killer.listenerCount("error")).toBe(0);
    expect(clock.pendingCount()).toBe(0);
  });
};

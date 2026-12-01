import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import {
  childHasExited,
  closeServerBounded,
  type StopChildLifecycleTestSeam,
  stopChildBounded,
} from "../support/daemon-process-lifecycle.js";
import {
  emitProcessExit,
  fakeLifecycleProcess,
  invalidChild,
  lifecycleReports,
  processGroupError,
  processTreeParent,
  startFixture,
  waitForProcessGone,
  wrongPortChild,
} from "../support/port-handshake-helpers.js";
import { registerPortHandshakeTaskkillTests } from "../support/port-handshake-taskkill-helpers.js";
import {
  type ProductionFixture,
  startProductionFixture,
} from "../support/production-fixture.js";
import { removeFunctionalFixtureDirectory } from "../support/schema44-bootstrap.js";

const fixtures: ProductionFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.stop()));
});

describe("production fixture port-zero startup handshake", () => {
  it("starts concurrent fixtures on distinct child-reported ports", async () => {
    const firstLines: string[] = [];
    const secondLines: string[] = [];
    const [first, second] = await Promise.all([
      startFixture((line) => firstLines.push(line)),
      startFixture((line) => secondLines.push(line)),
    ]);
    fixtures.push(first, second);

    const firstPort = Number(new URL(first.baseUrl).port);
    const secondPort = Number(new URL(second.baseUrl).port);
    expect(firstPort).toBeGreaterThan(0);
    expect(secondPort).toBeGreaterThan(0);
    expect(secondPort).not.toBe(firstPort);
    const startedChildren = [firstLines, secondLines].map((lines) =>
      lifecycleReports(lines).find(
        (report) => report.tag === "FUNCTIONAL_DAEMON_STARTED",
      ),
    );
    expect(startedChildren[0]?.pid).not.toBe(startedChildren[1]?.pid);
    expect(startedChildren[0]?.nonce).not.toBe(startedChildren[1]?.nonce);
    for (const lines of [firstLines, secondLines]) {
      const reports = lifecycleReports(lines);
      const started = reports.find(
        (report) => report.tag === "FUNCTIONAL_DAEMON_STARTED",
      );
      const listening = reports.find(
        (report) => report.tag === "FUNCTIONAL_DAEMON_LISTENING",
      );
      expect(started).toMatchObject({ pid: expect.any(Number) });
      expect(listening).toMatchObject({
        pid: started?.pid,
        nonce: started?.nonce,
        port: expect.any(Number),
      });
    }
  }, 180_000);

  it("reuses the first actual port after restart waits for the old child", async () => {
    const lines: string[] = [];
    const fixture = await startFixture((line) => lines.push(line));
    fixtures.push(fixture);
    const originalPort = Number(new URL(fixture.baseUrl).port);
    const originalProcess = fixture.daemonProcessSnapshot();
    if (originalProcess?.pid === undefined) {
      throw new Error("fixture daemon PID was not captured");
    }

    await fixture.restart();

    const restartedProcess = fixture.daemonProcessSnapshot();
    expect(Number(new URL(fixture.baseUrl).port)).toBe(originalPort);
    expect(restartedProcess?.requestedPort).toBe(originalPort);
    expect(restartedProcess?.pid).not.toBe(originalProcess?.pid);
    let originalPidAlive = false;
    try {
      process.kill(originalProcess.pid, 0);
      originalPidAlive = true;
    } catch {
      originalPidAlive = false;
    }
    expect(originalPidAlive).toBe(false);
    const reports = lifecycleReports(lines);
    const starts = reports.filter(
      (report) => report.tag === "FUNCTIONAL_DAEMON_STARTED",
    );
    const listening = reports.filter(
      (report) => report.tag === "FUNCTIONAL_DAEMON_LISTENING",
    );
    expect(starts).toHaveLength(2);
    expect(starts[1]?.nonce).not.toBe(starts[0]?.nonce);
    expect(listening.map((report) => report.port)).toEqual([
      originalPort,
      originalPort,
    ]);
  }, 180_000);

  it("runs the restart hook after the old daemon exits and before the new daemon starts", async () => {
    const lines: string[] = [];
    const fixture = await startFixture((line) => lines.push(line));
    fixtures.push(fixture);
    const originalPid = fixture.daemonProcessSnapshot()?.pid;

    await fixture.restart({
      beforeStart: () => {
        expect(fixture.daemonProcessSnapshot()?.alive).toBe(false);
      },
    });

    expect(fixture.daemonProcessSnapshot()?.alive).toBe(true);
    expect(fixture.daemonProcessSnapshot()?.pid).not.toBe(originalPid);
    expect(
      lifecycleReports(lines).filter(
        (report) => report.tag === "FUNCTIONAL_DAEMON_STARTED",
      ),
    ).toHaveLength(2);
  }, 180_000);

  it("does not start a daemon when the restart hook fails and remains stoppable", async () => {
    const lines: string[] = [];
    const fixture = await startFixture((line) => lines.push(line));
    fixtures.push(fixture);
    let hookCalls = 0;

    await expect(
      fixture.restart({
        beforeStart: async () => {
          hookCalls += 1;
          throw new Error("test hook failure");
        },
      }),
    ).rejects.toThrow("test hook failure");

    expect(hookCalls).toBe(1);
    expect(fixture.daemonProcessSnapshot()?.alive).toBe(false);
    expect(
      lifecycleReports(lines).filter(
        (report) => report.tag === "FUNCTIONAL_DAEMON_STARTED",
      ),
    ).toHaveLength(1);
    await expect(fixture.stop()).resolves.toBeUndefined();
    expect(fixture.daemonErrors).toEqual([]);
  }, 180_000);

  it("rejects and stops a custom restart child bound to a different port", async () => {
    const lines: string[] = [];
    const fixture = await startFixture((line) => lines.push(line));
    fixtures.push(fixture);
    const requestedPort = Number(new URL(fixture.baseUrl).port);

    await expect(fixture.restart({ entry: wrongPortChild })).rejects.toThrow(
      new RegExp(`requested=${requestedPort} reported=\\d+`, "u"),
    );

    const stoppedChild = fixture.daemonProcessSnapshot();
    expect(stoppedChild?.requestedPort).toBe(requestedPort);
    expect(stoppedChild?.alive).toBe(false);
    const reports = lifecycleReports(lines);
    const listening = reports.filter(
      (report) => report.tag === "FUNCTIONAL_DAEMON_LISTENING",
    );
    expect(listening).toHaveLength(2);
    expect(listening[0]?.port).toBe(requestedPort);
    expect(listening[1]?.port).not.toBe(requestedPort);
  }, 180_000);

  it("keeps fixture stop idempotent across repeated calls", async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    await fixture.stop();
    await expect(fixture.stop()).resolves.toBeUndefined();
    expect(fixture.daemonProcessSnapshot()?.alive).toBe(false);
    expect(fixture.daemonErrors).toEqual([]);
  }, 180_000);

  it.each([
    ["wrong-pid", /invalid functional daemon start identity/u],
    ["wrong-nonce", /functional daemon listening identity mismatch/u],
    ["early-exit", /exited before listening report/u],
    ["duplicate-started", /duplicate functional daemon start marker/u],
    ["duplicate-listening", /duplicate functional daemon listening marker/u],
  ] as const)("rejects the %s child handshake", async (mode, expected) => {
    await expect(
      startProductionFixture({
        reply: () => "unused",
        firstDaemonEntry: invalidChild,
        daemonEnvironment: { ARBOR_TEST_HANDSHAKE_MODE: mode },
      }),
    ).rejects.toThrow(expected);
  });

  it("fails readiness promptly and cleans up when a listening child exits", async () => {
    let fixtureDirectory: string | undefined;
    let providerPort: number | undefined;
    let childPid: number | undefined;
    let unexpectedFixture: ProductionFixture | undefined;
    let startupError: unknown;
    const lines: string[] = [];
    const startedAt = Date.now();

    try {
      unexpectedFixture = await startProductionFixture({
        reply: () => "unused",
        firstDaemonEntry: invalidChild,
        daemonEnvironment: {
          ARBOR_TEST_HANDSHAKE_MODE: "exit-after-listening",
        },
        preserveDirectoryOnStop: true,
        onDaemonStdout: (line) => {
          lines.push(line);
          try {
            const report = JSON.parse(line) as { tag?: string; pid?: number };
            if (report.tag === "FUNCTIONAL_DAEMON_STARTED") {
              childPid = report.pid;
            }
          } catch {
            // Keep the process output as diagnostic evidence only.
          }
        },
        setupProbe: (event) => {
          fixtureDirectory = event.directory;
          providerPort = event.providerPort;
        },
      });
    } catch (error) {
      startupError = error;
    }

    try {
      if (unexpectedFixture !== undefined) await unexpectedFixture.stop();
      expect(startupError).toBeInstanceOf(Error);
      const startupMessage =
        startupError instanceof Error
          ? startupError.message
          : String(startupError);
      expect(startupMessage).toMatch(
        /exited before HTTP readiness.*exitCode=23/u,
      );
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(fixtureDirectory).toBeDefined();
      const startupEvidencePath = resolve(
        fixtureDirectory ?? "",
        "startup-failure-evidence.json",
      );
      const startupEvidence = JSON.parse(
        readFileSync(startupEvidencePath, "utf8"),
      ) as {
        readonly phase?: string;
        readonly handshakeFailure?: string;
        readonly primaryDaemon?: { readonly exitCode?: number | null };
        readonly daemonErrors?: ReadonlyArray<string>;
      };
      expect(startupEvidence).toMatchObject({
        phase: "initial-daemon-startup",
        handshakeFailure: "functional daemon exited before HTTP readiness",
        primaryDaemon: { exitCode: 23 },
      });
      expect(
        startupEvidence.daemonErrors?.some((line) =>
          line.includes("readiness-exit-sentinel"),
        ),
      ).toBe(true);
      expect(providerPort).toBeDefined();
      await expect(
        fetch(`http://127.0.0.1:${providerPort}/models`),
      ).rejects.toThrow();
      expect(childPid).toBeDefined();
      if (childPid !== undefined) {
        expect(() => process.kill(childPid as number, 0)).toThrow();
      }
      expect(lifecycleReports(lines).map((report) => report.tag)).toEqual([
        "FUNCTIONAL_DAEMON_STARTED",
        "FUNCTIONAL_DAEMON_LISTENING",
      ]);
    } finally {
      if (fixtureDirectory !== undefined && existsSync(fixtureDirectory)) {
        removeFunctionalFixtureDirectory(fixtureDirectory);
      }
    }
    expect(existsSync(fixtureDirectory ?? "")).toBe(false);
  }, 120_000);

  it("aborts hung readiness requests within the overall deadline and cleans up", async () => {
    let fixtureDirectory: string | undefined;
    let providerPort: number | undefined;
    let childPid: number | undefined;
    const lines: string[] = [];
    const timeoutMs = 1_500;
    const startedAt = Date.now();

    await expect(
      startProductionFixture({
        reply: () => "unused",
        firstDaemonEntry: invalidChild,
        daemonEnvironment: { ARBOR_TEST_HANDSHAKE_MODE: "hang-readiness" },
        daemonReadinessTimeoutMs: timeoutMs,
        onDaemonStdout: (line) => {
          lines.push(line);
          try {
            const report = JSON.parse(line) as { tag?: string; pid?: number };
            if (report.tag === "FUNCTIONAL_DAEMON_STARTED") {
              childPid = report.pid;
            }
          } catch {
            // Keep the process output as diagnostic evidence only.
          }
        },
        setupProbe: (event) => {
          fixtureDirectory = event.directory;
          providerPort = event.providerPort;
        },
      }),
    ).rejects.toThrow(
      /functional daemon HTTP readiness timed out after 1500ms/u,
    );

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(
      lines.some((line) =>
        line.includes("FUNCTIONAL_DAEMON_READINESS_REQUEST"),
      ),
    ).toBe(true);
    expect(fixtureDirectory).toBeDefined();
    expect(existsSync(fixtureDirectory ?? "")).toBe(false);
    expect(providerPort).toBeDefined();
    await expect(
      fetch(`http://127.0.0.1:${providerPort}/models`),
    ).rejects.toThrow();
    expect(childPid).toBeDefined();
    if (childPid !== undefined) {
      expect(() => process.kill(childPid as number, 0)).toThrow();
    }
  }, 120_000);

  it("rejects HTTP success that arrives after the overall readiness deadline", async () => {
    let fixtureDirectory: string | undefined;
    let providerPort: number | undefined;
    let childPid: number | undefined;
    let unexpectedFixture:
      | Awaited<ReturnType<typeof startProductionFixture>>
      | undefined;
    let startupError: unknown;
    const lines: string[] = [];
    const timeoutMs = 1_500;
    const startedAt = Date.now();

    try {
      unexpectedFixture = await startProductionFixture({
        reply: () => "unused",
        firstDaemonEntry: invalidChild,
        daemonEnvironment: { ARBOR_TEST_HANDSHAKE_MODE: "late-readiness" },
        daemonReadinessTimeoutMs: timeoutMs,
        // Deliberately ignore the request AbortSignal so the fixture must also
        // reject a late 200 after the absolute readiness deadline.
        daemonReadinessFetch: (input) => fetch(input),
        onDaemonStdout: (line) => {
          lines.push(line);
          try {
            const report = JSON.parse(line) as { tag?: string; pid?: number };
            if (report.tag === "FUNCTIONAL_DAEMON_STARTED") {
              childPid = report.pid;
            }
          } catch {
            // Keep the process output as diagnostic evidence only.
          }
        },
        setupProbe: (event) => {
          fixtureDirectory = event.directory;
          providerPort = event.providerPort;
        },
      });
    } catch (error) {
      startupError = error;
    }

    if (unexpectedFixture !== undefined) await unexpectedFixture.stop();
    expect(startupError).toBeInstanceOf(Error);
    expect(String(startupError)).toContain(
      `functional daemon HTTP readiness timed out after ${timeoutMs}ms`,
    );
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(timeoutMs);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(
      lines.some((line) =>
        line.includes("FUNCTIONAL_DAEMON_READINESS_RESPONSE"),
      ),
    ).toBe(true);
    expect(fixtureDirectory).toBeDefined();
    expect(existsSync(fixtureDirectory ?? "")).toBe(false);
    expect(providerPort).toBeDefined();
    await expect(
      fetch(`http://127.0.0.1:${providerPort}/models`),
    ).rejects.toThrow();
    expect(childPid).toBeDefined();
    if (childPid !== undefined) {
      expect(() => process.kill(childPid as number, 0)).toThrow();
    }
  }, 120_000);

  it("bounds provider close when it hangs or throws", async () => {
    let forcedHangClose = 0;
    const hangingServer = {
      listening: true,
      close: (_callback: (error?: Error) => void) => undefined,
      closeAllConnections: () => {
        forcedHangClose += 1;
      },
    } as unknown as Server;
    await expect(closeServerBounded(hangingServer, 10)).rejects.toThrow(
      "HTTP server did not close within 10ms",
    );
    expect(forcedHangClose).toBe(1);

    let forcedThrowClose = 0;
    const throwingServer = {
      listening: true,
      close: () => {
        throw new Error("injected provider close failure");
      },
      closeAllConnections: () => {
        forcedThrowClose += 1;
      },
    } as unknown as Server;
    await expect(closeServerBounded(throwingServer, 10)).rejects.toThrow(
      "injected provider close failure",
    );
    expect(forcedThrowClose).toBe(1);
  });

  it("waits for Unix process-group drain after the direct child exits", async () => {
    const target = fakeLifecycleProcess(40_901);
    let descendantGroupAlive = true;
    let liveProbes = 0;
    let killSignals = 0;
    const seam: StopChildLifecycleTestSeam = {
      platform: "linux",
      processGroupPollIntervalMs: 5,
      signalProcessGroup: (_processGroupId, signal) => {
        if (signal === 0) {
          if (!descendantGroupAlive) throw processGroupError("ESRCH");
          liveProbes += 1;
          return;
        }
        expect(signal).toBe("SIGKILL");
        killSignals += 1;
        if (!childHasExited(target)) emitProcessExit(target, 0);
        if (killSignals === 3) descendantGroupAlive = false;
      },
    };

    await stopChildBounded(target, 500, seam);
    expect(childHasExited(target)).toBe(true);
    expect(descendantGroupAlive).toBe(false);
    expect(liveProbes).toBeGreaterThan(1);
    expect(killSignals).toBeGreaterThan(1);

    const signalsAfterDrain = killSignals;
    await stopChildBounded(target, 500, seam);
    expect(killSignals).toBe(signalsAfterDrain);
  });

  it("waits for direct child exit after the group reports ESRCH", async () => {
    const target = fakeLifecycleProcess(40_911);
    let probeCount = 0;
    let killSignalCount = 0;
    const seam: StopChildLifecycleTestSeam = {
      platform: "linux",
      signalProcessGroup: (_processGroupId, signal) => {
        if (signal === 0) {
          probeCount += 1;
          throw processGroupError("ESRCH");
        }
        killSignalCount += 1;
      },
    };

    setTimeout(() => emitProcessExit(target, 0), 30);
    const startedAt = Date.now();
    await expect(stopChildBounded(target, 500, seam)).resolves.toBeUndefined();
    expect(probeCount).toBe(1);
    expect(killSignalCount).toBe(0);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25);
  });

  it("fails closed when Unix process-group status is denied", async () => {
    const target = fakeLifecycleProcess(40_921);
    const seam: StopChildLifecycleTestSeam = {
      platform: "linux",
      signalProcessGroup: (_processGroupId, signal) => {
        if (signal === 0) throw processGroupError("EPERM");
      },
    };

    await expect(stopChildBounded(target, 500, seam)).rejects.toThrow(
      "daemon process group status could not be verified; pgid=40921; error=synthetic process-group EPERM",
    );
  });

  it("fails with a stable timeout while the Unix process group remains visible", async () => {
    const target = fakeLifecycleProcess(40_931);
    let killSignals = 0;
    const seam: StopChildLifecycleTestSeam = {
      platform: "linux",
      processGroupPollIntervalMs: 5,
      signalProcessGroup: (_processGroupId, signal) => {
        if (signal === 0) return;
        killSignals += 1;
        if (!childHasExited(target)) emitProcessExit(target, 0);
      },
    };

    await expect(stopChildBounded(target, 35, seam)).rejects.toThrow(
      "daemon process group did not drain within 35ms; pgid=40931; pid=40931 exitCode=0 signal=null",
    );
    expect(childHasExited(target)).toBe(true);
    expect(killSignals).toBeGreaterThan(1);
  });

  registerPortHandshakeTaskkillTests();

  it("stops a real process tree and remains safe on repeated stop", async () => {
    const parent = spawn(process.execPath, [processTreeParent], {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    if (parent.stdout === null) {
      throw new Error("process-tree helper stdout is required");
    }
    const lines = createInterface({ input: parent.stdout });
    try {
      const grandchildPid = await new Promise<number>(
        (resolveReady, rejectReady) => {
          parent.once("error", rejectReady);
          lines.once("line", (line) => {
            try {
              const report = JSON.parse(line) as {
                readonly tag?: string;
                readonly grandchildPid?: number;
              };
              if (
                report.tag !== "PROCESS_TREE_READY" ||
                typeof report.grandchildPid !== "number"
              ) {
                rejectReady(
                  new Error("process-tree helper emitted invalid readiness"),
                );
                return;
              }
              resolveReady(report.grandchildPid);
            } catch (error) {
              rejectReady(error);
            }
          });
        },
      );
      await stopChildBounded(parent);
      await stopChildBounded(parent);
      expect(childHasExited(parent)).toBe(true);
      await waitForProcessGone(grandchildPid, 5_000);
    } finally {
      await stopChildBounded(parent).catch(() => undefined);
      lines.close();
    }
  }, 30_000);
});

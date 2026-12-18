import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TrustedLocalProcessPort,
  type TrustedLocalProcessRequest,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { afterEach, describe, expect, vi } from "vitest";
import { TrustedLocalProcessPortLive } from "../src/trusted-local-process.js";

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0))
    rmSync(path, { recursive: true, force: true });
});

const requestFor = (rootPath: string): TrustedLocalProcessRequest => {
  const root = realpathSync(rootPath);
  return {
    policy: {
      kind: "TrustedLocalUnconfinedRuntimePolicy",
      executionId: "exe_test" as never,
      episodeBinding: {
        _tag: "WorkEpisode",
        workId: "work_test" as never,
        targetWorkRevision: 1 as never,
      },
      sandboxHandleId: "sbx_exe_test",
      policyRevision: 1,
      profile: "FullAccess",
      providerId: "TrustedLocal",
      providerVersion: "builtin-v1",
      capabilityRevision: "builtin-v1",
      boundary: "TrustedLocal",
      trustedRuntimeIdentity: "TrustedLocal",
      trustedRuntimeVersion: "builtin-v1",
      networkBoundary: "Unconfined",
      policyDigest: "a".repeat(64),
      admittedMounts: [
        { ref: "workspace", rootPath: root, access: "ReadWrite" },
      ],
      environmentAllowlist: ["PATH"],
      limits: {
        wallTimeMs: 5000,
        stdoutBytes: 1024,
        stderrBytes: 1024,
        processCount: 1,
        memoryBytes: 1_000_000,
        cpuTimeMs: 5000,
      },
      auditRefs: ["cmd_test"],
    },
    handle: {
      handleId: "sbx_exe_test",
      rootPath: root,
      mounts: [
        {
          ref: "workspace",
          rootPath: root,
          region: {
            resourceSpaceId: "filesystem",
            normalizedRegion: { kind: "FileTree", path: root },
          },
          access: "ReadWrite",
        },
      ],
      writableRegions: [],
    },
    executable: process.execPath,
    args: ["-e", "process.stdout.write('trusted-local-ok')"],
    cwd: { mount: "workspace", path: "." },
    timeoutMs: 5000,
    ambientEnvironment: process.env,
  };
};

describe("TrustedLocalProcessPort", () => {
  it.effect(
    "executes the explicit unconfined local branch through the adapter",
    () =>
      Effect.gen(function* () {
        const directory = mkdtempSync(join(tmpdir(), "arbor-trusted-local-"));
        roots.push(directory);
        const mountRoot = join(directory, "workspace");
        mkdirSync(mountRoot);
        const port = yield* TrustedLocalProcessPort;
        const result = yield* port.run(requestFor(mountRoot));
        expect(result).toMatchObject({
          _tag: "Completed",
          exitCode: 0,
          stdout: "trusted-local-ok",
          timedOut: false,
        });
      }).pipe(Effect.provide(TrustedLocalProcessPortLive)),
  );

  it.effect(
    "rejects a read-only cwd mount and a cwd that escapes its logical mount",
    () =>
      Effect.gen(function* () {
        const directory = mkdtempSync(
          join(tmpdir(), "arbor-trusted-local-reject-"),
        );
        roots.push(directory);
        const mountRoot = join(directory, "workspace");
        mkdirSync(mountRoot);
        const base = requestFor(mountRoot);
        const mounts = base.handle.mounts;
        if (mounts === undefined) throw new Error("test handle has no mounts");
        const testRequest = (request: TrustedLocalProcessRequest) =>
          Effect.gen(function* () {
            const port = yield* TrustedLocalProcessPort;
            return yield* port.run(request);
          }).pipe(Effect.provide(TrustedLocalProcessPortLive));
        const readonly = yield* testRequest({
          ...base,
          handle: {
            ...base.handle,
            mounts: mounts.map((mount) => ({
              ...mount,
              access: "ReadOnly" as const,
            })),
          },
        });
        const escaped = yield* testRequest({
          ...base,
          cwd: { mount: "workspace", path: "../outside" },
        });
        expect(readonly).toMatchObject({
          _tag: "Rejected",
          failureCode: "ProcessCapabilityNotBound",
        });
        expect(escaped).toMatchObject({
          _tag: "Rejected",
          failureCode: "ProcessCapabilityNotBound",
        });
      }),
  );

  it.effect(
    "kills the entire process group including backgrounded grandchildren on timeout and fiber interruption",
    () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return;
        const directory = mkdtempSync(
          join(tmpdir(), "arbor-trusted-local-pg-"),
        );
        roots.push(directory);
        const mountRoot = join(directory, "workspace");
        mkdirSync(mountRoot);
        const pidFile = join(mountRoot, "grandchild.pid");
        const base = requestFor(mountRoot);

        const isAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            if (process.platform === "linux") {
              try {
                const status = readFileSync(`/proc/${pid}/status`, "utf8");
                if (/^State:\s+Z\b/mu.test(status)) {
                  return false;
                }
              } catch {
                return false;
              }
            }
            return true;
          } catch {
            return false;
          }
        };

        const timedOutResult = yield* Effect.flatMap(
          TrustedLocalProcessPort,
          (port) =>
            port.run({
              ...base,
              executable: "/bin/sh",
              args: [
                "-c",
                `sleep 30 >/dev/null 2>&1 & echo $! > "${pidFile}"; wait`,
              ],
              timeoutMs: 150,
            }),
        ).pipe(Effect.provide(TrustedLocalProcessPortLive));

        expect(timedOutResult).toMatchObject({
          _tag: "Completed",
          timedOut: true,
        });
        const timedOutPid = Number(readFileSync(pidFile, "utf8").trim());
        expect(Number.isInteger(timedOutPid) && timedOutPid > 0).toBe(true);
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(isAlive(timedOutPid)).toBe(false), {
            timeout: 2_000,
            interval: 25,
          }),
        );

        const pidFileInterrupt = join(mountRoot, "grandchild-interrupt.pid");
        const fiber = yield* Effect.flatMap(TrustedLocalProcessPort, (port) =>
          port.run({
            ...base,
            executable: "/bin/sh",
            args: [
              "-c",
              `sleep 30 >/dev/null 2>&1 & echo $! > "${pidFileInterrupt}"; wait`,
            ],
            timeoutMs: 10_000,
          }),
        ).pipe(Effect.provide(TrustedLocalProcessPortLive), Effect.forkChild);

        yield* Effect.promise(() =>
          vi.waitFor(
            () => {
              const raw = readFileSync(pidFileInterrupt, "utf8").trim();
              expect(Number(raw) > 0).toBe(true);
            },
            { timeout: 2_000, interval: 25 },
          ),
        );
        const interruptedPid = Number(
          readFileSync(pidFileInterrupt, "utf8").trim(),
        );
        yield* Fiber.interrupt(fiber);
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(isAlive(interruptedPid)).toBe(false), {
            timeout: 2_000,
            interval: 25,
          }),
        );
      }),
  );

  it.effect(
    "settles cleanly with exitCode and timedOut=false when the child exits while a detached grandchild keeps stdout/stderr open",
    () =>
      Effect.gen(function* () {
        if (process.platform === "win32") return;
        const directory = mkdtempSync(
          join(tmpdir(), "arbor-trusted-local-detached-"),
        );
        roots.push(directory);
        const mountRoot = join(directory, "workspace");
        mkdirSync(mountRoot);
        const base = requestFor(mountRoot);
        const spawnedPids: number[] = [];

        const isAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            if (process.platform === "linux") {
              try {
                const status = readFileSync(`/proc/${pid}/status`, "utf8");
                if (/^State:\s+Z\b/mu.test(status)) return false;
              } catch {
                return false;
              }
            }
            return true;
          } catch {
            return false;
          }
        };

        try {
          const pidFileOk = join(mountRoot, "detached-ok.pid");
          const spawnDetachedScript = (pidPath: string, exitCode: number) =>
            [
              'const { spawn } = require("node:child_process");',
              'const { writeFileSync } = require("node:fs");',
              'process.stdout.write("before-bg\\n");',
              'const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: ["ignore", 1, 2] });',
              `writeFileSync(${JSON.stringify(pidPath)}, String(bg.pid));`,
              "bg.unref();",
              'process.stdout.write("after-bg\\n");',
              `process.exit(${exitCode});`,
            ].join(" ");

          const startedAt = Date.now();
          const okResult = yield* Effect.flatMap(
            TrustedLocalProcessPort,
            (port) =>
              port.run({
                ...base,
                executable: process.execPath,
                args: ["-e", spawnDetachedScript(pidFileOk, 0)],
                timeoutMs: 2_000,
              }),
          ).pipe(Effect.provide(TrustedLocalProcessPortLive));
          const elapsedMs = Date.now() - startedAt;

          const bgPidOk = Number(readFileSync(pidFileOk, "utf8").trim());
          expect(Number.isInteger(bgPidOk) && bgPidOk > 0).toBe(true);
          spawnedPids.push(bgPidOk);

          expect(okResult).toMatchObject({
            _tag: "Completed",
            exitCode: 0,
            stdout: "before-bg\nafter-bg\n",
            stderr: "",
            timedOut: false,
            truncated: false,
          });
          expect(elapsedMs).toBeLessThan(1_500);
          expect(isAlive(bgPidOk)).toBe(true);

          const pidFileFail = join(mountRoot, "detached-nonzero.pid");
          const nonZeroResult = yield* Effect.flatMap(
            TrustedLocalProcessPort,
            (port) =>
              port.run({
                ...base,
                executable: process.execPath,
                args: ["-e", spawnDetachedScript(pidFileFail, 42)],
                timeoutMs: 2_000,
              }),
          ).pipe(Effect.provide(TrustedLocalProcessPortLive));

          const bgPidFail = Number(readFileSync(pidFileFail, "utf8").trim());
          expect(Number.isInteger(bgPidFail) && bgPidFail > 0).toBe(true);
          spawnedPids.push(bgPidFail);

          expect(nonZeroResult).toMatchObject({
            _tag: "Completed",
            exitCode: 42,
            stdout: "before-bg\nafter-bg\n",
            timedOut: false,
            truncated: false,
          });
        } finally {
          for (const pid of spawnedPids) {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              try {
                process.kill(pid, "SIGKILL");
              } catch {
                // Already exited.
              }
            }
          }
        }
      }),
  );
});

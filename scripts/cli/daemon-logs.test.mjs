import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT_CODES } from "./cli-parser.mjs";
import { runConfigCli } from "./config-cli.mjs";
import {
  createRotatingLogWriter,
  DEFAULT_DAEMON_LOG_MAX_BYTES,
  DEFAULT_DAEMON_LOG_MAX_FILES,
  DEFAULT_DAEMON_STARTUP_TIMEOUT_MS,
  openDaemonLogDescriptor,
  readTailLogLines,
  resolveDaemonFiles,
  resolveDaemonLogOptions,
  rotateDaemonLogFile,
  runLogsCli,
  runStatusCli,
  stopDaemonProcess,
  waitForDaemonReady,
} from "./daemon-cli.mjs";
import {
  databaseFingerprint,
  resolveUserRuntimeContext,
} from "./user-runtime.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const installShPath = join(root, "scripts/release/install.sh");
const tempDirs = [];

const makeTempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("daemon log rotation", () => {
  it("resolves env log limits with safe bounds and defaults", () => {
    assert.deepEqual(resolveDaemonLogOptions({}), {
      maxBytes: DEFAULT_DAEMON_LOG_MAX_BYTES,
      maxFiles: DEFAULT_DAEMON_LOG_MAX_FILES,
    });
    assert.deepEqual(
      resolveDaemonLogOptions({
        ARBOR_LOG_MAX_BYTES: "4096",
        ARBOR_LOG_MAX_FILES: "3",
      }),
      { maxBytes: 4096, maxFiles: 3 },
    );
    assert.deepEqual(
      resolveDaemonLogOptions({
        ARBOR_LOG_MAX_BYTES: "10", // below 1024 minimum -> fallback
        ARBOR_LOG_MAX_FILES: "abc",
      }),
      {
        maxBytes: DEFAULT_DAEMON_LOG_MAX_BYTES,
        maxFiles: DEFAULT_DAEMON_LOG_MAX_FILES,
      },
    );
  });

  it("rotates oversized daemon logs with bounded backup count and 0600 permissions", () => {
    const dir = makeTempDir("arbor-log-rotate-");
    const logFile = join(dir, "daemon-8787.log");

    const hasLogEntry = (name) => readdirSync(dir).includes(name);

    writeFileSync(logFile, "small\n", { mode: 0o600 });
    const skipped = rotateDaemonLogFile(logFile, {
      maxBytes: 1024,
      maxFiles: 2,
    });
    assert.equal(skipped.rotated, false);
    assert.equal(hasLogEntry("daemon-8787.log.1"), false);

    writeFileSync(logFile, "A".repeat(2048), { mode: 0o600 });
    const r1 = rotateDaemonLogFile(logFile, { maxBytes: 1024, maxFiles: 2 });
    assert.equal(r1.rotated, true);
    assert.equal(hasLogEntry("daemon-8787.log"), false);
    assert.equal(readFileSync(`${logFile}.1`, "utf8"), "A".repeat(2048));

    writeFileSync(logFile, "B".repeat(2048), { mode: 0o600 });
    const r2 = rotateDaemonLogFile(logFile, { maxBytes: 1024, maxFiles: 2 });
    assert.equal(r2.rotated, true);
    assert.equal(readFileSync(`${logFile}.1`, "utf8"), "B".repeat(2048));
    assert.equal(readFileSync(`${logFile}.2`, "utf8"), "A".repeat(2048));

    writeFileSync(logFile, "C".repeat(2048), { mode: 0o600 });
    const fd = openDaemonLogDescriptor(logFile, {
      maxBytes: 1024,
      maxFiles: 2,
    });
    assert.ok(fd > 0);
    try {
      // Oldest backup (.3) is never retained beyond maxFiles=2.
      assert.equal(hasLogEntry("daemon-8787.log.3"), false);
      assert.equal(readFileSync(`${logFile}.1`, "utf8"), "C".repeat(2048));
      assert.equal(readFileSync(`${logFile}.2`, "utf8"), "B".repeat(2048));
      assert.equal(fstatSync(fd).mode & 0o777, 0o600);
    } finally {
      closeSync(fd);
    }
  });

  it("rotates dynamically during continuous writes via createRotatingLogWriter", () => {
    const dir = makeTempDir("arbor-log-writer-");
    const logsDir = join(dir, "logs");
    const logFile = join(logsDir, "daemon-8787.log");
    const writer = createRotatingLogWriter(logFile, {
      maxBytes: 256,
      maxFiles: 2,
    });

    try {
      for (let i = 0; i < 30; i += 1) {
        writer.write(`line-${String(i).padStart(2, "0")}-${"x".repeat(20)}\n`);
      }
    } finally {
      writer.close();
    }

    const entries = new Set(readdirSync(logsDir));
    assert.ok(entries.has("daemon-8787.log"));
    assert.ok(entries.has("daemon-8787.log.1"));
    assert.ok(entries.has("daemon-8787.log.2"));
    assert.equal(entries.has("daemon-8787.log.3"), false);
    const activeFd = openSync(logFile, constants.O_RDONLY);
    try {
      assert.ok(fstatSync(activeFd).size <= 256);
      assert.match(readFileSync(activeFd, "utf8"), /line-29-/u);
    } finally {
      closeSync(activeFd);
    }
  });
});

describe("bounded arbor logs tailing", () => {
  it("reads only the trailing chunks on large logs without full-file allocation", async () => {
    const dir = makeTempDir("arbor-logs-tail-");
    const ctx = resolveUserRuntimeContext({
      root,
      argv: ["--data-dir", dir],
      env: {},
    });
    mkdirSync(ctx.logsDir, { recursive: true });
    const logFile = resolveDaemonFiles(ctx, "8787").primaryLog;

    // Build an ~8 MiB log file with identifiable tail lines.
    const fillerLine = `${"0123456789abcdef".repeat(64)}\n`; // 1025 bytes
    const fillerBlock = fillerLine.repeat(8 * 1024); // ~8 MiB
    writeFileSync(
      logFile,
      `${fillerBlock}tail-alpha\ntail-beta\ntail-gamma-中文\n`,
    );

    const result = readTailLogLines(logFile, 3, {
      chunkSize: 4096,
      maxTailBytes: 1024 * 1024,
    });
    assert.deepEqual(result.lines, [
      "tail-alpha",
      "tail-beta",
      "tail-gamma-中文",
    ]);
    assert.equal(result.truncatedByBytes, false);
    // Verify bounded backward scan read only ~4 KiB rather than the entire ~8 MiB file.
    assert.ok(result.bytesRead <= 4096);
    assert.ok(result.fileSize > 8 * 1024 * 1024);

    const out = [];
    const code = await runLogsCli({
      runtimeContext: ctx,
      port: "8787",
      lines: 2,
      json: true,
      stdout: (s) => out.push(s),
    });
    assert.equal(code, EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(out.join("")).lines, [
      "tail-beta",
      "tail-gamma-中文",
    ]);
  });

  it("caps read bytes safely when a single huge line exceeds maxTailBytes", () => {
    const dir = makeTempDir("arbor-logs-cap-");
    const logFile = join(dir, "huge-line.log");
    writeFileSync(logFile, "Z".repeat(64 * 1024));

    const result = readTailLogLines(logFile, 10, {
      chunkSize: 1024,
      maxTailBytes: 4096,
    });
    assert.equal(result.bytesRead, 4096);
    assert.equal(result.truncatedByBytes, true);
    assert.equal(result.lines.length, 1);
    assert.equal(result.lines[0].length, 4096);
  });
});

describe("foreground mode logging clarity", () => {
  it("reports foreground stdout/stderr mode clearly in arbor logs when log file is absent", async () => {
    const dir = makeTempDir("arbor-fg-logs-");
    const ctx = resolveUserRuntimeContext({
      root,
      argv: ["--data-dir", dir],
      env: {},
    });
    mkdirSync(ctx.stateDir, { recursive: true });
    const files = resolveDaemonFiles(ctx, "8787");
    writeFileSync(
      files.primaryPid,
      JSON.stringify({
        product: "Arbor",
        protocolVersion: 1,
        pid: process.pid,
        mode: "foreground",
        databaseFingerprint: "abc",
      }),
    );

    const jsonOut = [];
    const codeJson = await runLogsCli({
      runtimeContext: ctx,
      port: "8787",
      json: true,
      locale: "en",
      stdout: (s) => jsonOut.push(s),
    });
    assert.equal(codeJson, EXIT_CODES.RUNTIME_ERROR);
    const parsed = JSON.parse(jsonOut.join(""));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.mode, "foreground");
    assert.match(parsed.error, /foreground/iu);
    assert.match(parsed.error, /stdout\/stderr/iu);

    const errOut = [];
    const codeZh = await runLogsCli({
      runtimeContext: ctx,
      port: "8787",
      json: false,
      locale: "zh-CN",
      stderr: (s) => errOut.push(s),
    });
    assert.equal(codeZh, EXIT_CODES.RUNTIME_ERROR);
    assert.match(errOut.join(""), /前台模式/u);
  });

  it("includes mode in arbor status --json when a managed daemon is running", async () => {
    const dir = makeTempDir("arbor-fg-status-");
    const ctx = resolveUserRuntimeContext({
      root,
      argv: ["--data-dir", dir],
      env: {},
    });
    mkdirSync(ctx.stateDir, { recursive: true });
    const files = resolveDaemonFiles(ctx, "18787");
    writeFileSync(
      files.primaryPid,
      JSON.stringify({
        product: "Arbor",
        protocolVersion: 1,
        pid: process.pid,
        mode: "foreground",
        databaseFingerprint: "unused",
      }),
    );

    const { databaseFingerprint } = await import("./user-runtime.mjs");
    const server = createServer((req, res) => {
      if (req.url === "/runtime") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            product: "Arbor",
            protocolVersion: 1,
            pid: process.pid,
            instanceId: "inst-fg",
            buildId: "build-fg",
            databaseFingerprint: databaseFingerprint(ctx.databaseFile),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolveListen) =>
      server.listen(0, "127.0.0.1", resolveListen),
    );
    try {
      const address = server.address();
      const port = String(address.port);
      const url = `http://127.0.0.1:${port}/`;
      const pidFile = resolveDaemonFiles(ctx, port).primaryPid;
      writeFileSync(
        pidFile,
        JSON.stringify({
          product: "Arbor",
          protocolVersion: 1,
          pid: process.pid,
          mode: "foreground",
          databaseFingerprint: databaseFingerprint(ctx.databaseFile),
        }),
      );
      const out = [];
      const code = await runStatusCli({
        runtimeContext: ctx,
        port,
        url,
        json: true,
        stdout: (s) => out.push(s),
      });
      assert.equal(code, EXIT_CODES.SUCCESS);
      const status = JSON.parse(out.join(""));
      assert.equal(status.running, true);
      assert.equal(status.mode, "foreground");

      const textOut = [];
      const textCode = await runStatusCli({
        runtimeContext: ctx,
        port,
        url,
        locale: "en",
        json: false,
        stdout: (s) => textOut.push(s),
      });
      assert.equal(textCode, EXIT_CODES.SUCCESS);
      const rendered = textOut.join("");
      assert.match(rendered, /Arbor is running/u);
      assert.match(
        rendered,
        new RegExp(url.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
      );
      assert.match(rendered, new RegExp(String(process.pid), "u"));
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });
});

describe("install.sh sandbox setup invocation", () => {
  it("invokes `arbor sandbox setup` rather than deprecated `arbor install-environment`", () => {
    const scriptText = readFileSync(installShPath, "utf8");
    assert.doesNotMatch(scriptText, /\binstall-environment\b/u);
    assert.match(scriptText, /\bsandbox setup\b/u);

    if (
      process.platform !== "linux" ||
      !["x64", "arm64"].includes(process.arch)
    ) {
      return;
    }

    const platform = process.arch === "arm64" ? "linux-arm64" : "linux-x64";
    const workDir = makeTempDir("arbor-install-sh-");
    const bundle = join(workDir, `arbor-test-${platform}`);
    const installDir = join(workDir, "install");
    const binDir = join(workDir, "bin");
    const argsLog = join(workDir, "arbor-args.log");

    mkdirSync(join(bundle, "bin"), { recursive: true });
    mkdirSync(join(bundle, "runtime/bin"), { recursive: true });
    writeFileSync(
      join(bundle, "bin/arbor"),
      `#!/usr/bin/env bash
if [[ "$1" == "sandbox" && "$2" == "status" ]]; then
  exit 1
fi
printf '%s\\n' "$*" > "${argsLog}"
`,
      { mode: 0o755 },
    );
    writeFileSync(join(bundle, "runtime/bin/node"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    writeFileSync(
      join(bundle, "RELEASE_MANIFEST.json"),
      JSON.stringify({
        target: platform,
        platform: "linux",
        arch: process.arch,
      }),
    );

    const archive = join(workDir, `arbor-test-${platform}.tar.gz`);
    execFileSync("tar", [
      "-czf",
      archive,
      "-C",
      workDir,
      `arbor-test-${platform}`,
    ]);
    const sha256 = execFileSync("sha256sum", [archive], { encoding: "utf8" })
      .trim()
      .split(/\s+/u)[0];

    execFileSync(
      "bash",
      [
        installShPath,
        "--archive",
        archive,
        "--sha256",
        sha256,
        "--install-dir",
        installDir,
        "--bin-dir",
        binDir,
        "--non-interactive",
        "--no-modify-path",
      ],
      { cwd: root, encoding: "utf8" },
    );

    assert.equal(readFileSync(argsLog, "utf8").trim(), "sandbox setup");

    // Upgrade when `arbor sandbox status` reports drift -> invokes `sandbox setup --force`.
    execFileSync(
      "bash",
      [
        installShPath,
        "--archive",
        archive,
        "--sha256",
        sha256,
        "--install-dir",
        installDir,
        "--bin-dir",
        binDir,
        "--non-interactive",
        "--no-modify-path",
      ],
      { cwd: root, encoding: "utf8" },
    );

    assert.equal(readFileSync(argsLog, "utf8").trim(), "sandbox setup --force");
    chmodSync(join(installDir, "bin/arbor"), 0o755);
  });
});

describe("daemon startup readiness wait", () => {
  it("waits up to 60s for slow packaged cold starts and fails fast if the daemon exits early", async () => {
    assert.equal(DEFAULT_DAEMON_STARTUP_TIMEOUT_MS, 60_000);

    let clockMs = 0;
    let probes = 0;
    const readyAfterSlowColdStart = await waitForDaemonReady({
      pid: 4242,
      buildId: "bld-1",
      instanceId: "ins-1",
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
      hasExited: () => false,
      isRunning: async () => {
        probes += 1;
        if (clockMs < 20_000) return null;
        return { pid: 4242, buildId: "bld-1", instanceId: "ins-1" };
      },
    });
    assert.equal(readyAfterSlowColdStart, true);
    assert.equal(clockMs, 20_000);
    assert.equal(probes, 41);

    let crashProbes = 0;
    const exitedEarly = await waitForDaemonReady({
      pid: 4242,
      buildId: "bld-1",
      instanceId: "ins-1",
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
      hasExited: () => true,
      isRunning: async () => {
        crashProbes += 1;
        return null;
      },
    });
    assert.equal(exitedEarly, false);
    assert.equal(crashProbes, 0);

    let timedOutClock = 0;
    const timedOut = await waitForDaemonReady({
      pid: 4242,
      buildId: "bld-1",
      instanceId: "ins-1",
      now: () => timedOutClock,
      sleep: async (ms) => {
        timedOutClock += ms;
      },
      hasExited: () => false,
      isRunning: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    assert.equal(timedOut, false);
    assert.equal(timedOutClock, 60_000);
  });
});

describe("Round 3 CLI hardening: hung daemon stop and config.json permissions", () => {
  it("terminates a hung managed Linux daemon even when /runtime returns null", async (t) => {
    if (process.platform !== "linux") {
      t.skip("Linux /proc check only runs on Linux");
      return;
    }
    const dir = makeTempDir("arbor-hung-stop-");
    const fakeDaemon = join(dir, "fake-daemon.mjs");
    writeFileSync(fakeDaemon, "setInterval(() => {}, 60_000);\n", "utf8");
    const ctx = resolveUserRuntimeContext({
      root,
      argv: ["--data-dir", dir],
      env: {},
    });
    mkdirSync(ctx.stateDir, { recursive: true });
    const child = spawn(process.execPath, [fakeDaemon], { stdio: "ignore" });
    try {
      const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const processStart = fields[19];
      const files = resolveDaemonFiles(ctx, "18787");
      writeFileSync(
        files.primaryPid,
        JSON.stringify({
          product: "Arbor",
          protocolVersion: 1,
          pid: child.pid,
          processStart,
          instanceId: "ins-hung",
          databaseFingerprint: databaseFingerprint(ctx.databaseFile),
        }),
      );
      const stopped = await stopDaemonProcess({
        runtimeContext: ctx,
        port: "18787",
        url: "http://127.0.0.1:1/",
        daemon: fakeDaemon,
      });
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.wasRunning, true);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already terminated by stopDaemonProcess.
      }
    }
  });

  it("rejects group/world-readable config.json when inline secrets are present", async () => {
    const dir = makeTempDir("arbor-cfg-perm-");
    const ctx = resolveUserRuntimeContext({
      root,
      argv: ["--data-dir", dir],
      env: {},
    });
    mkdirSync(join(dir, "config"), { recursive: true, mode: 0o700 });
    writeFileSync(
      ctx.configFile,
      JSON.stringify({
        provider: {
          deploymentId: "dep_1",
          modelRef: "model-openai-responses",
          secret: { kind: "inline", value: "sk-test-inline-secret" },
        },
      }),
      { mode: 0o644 },
    );
    chmodSync(ctx.configFile, 0o644);
    const out = [];
    const code644 = await runConfigCli({
      subcommand: "validate",
      runtimeContext: ctx,
      json: true,
      stdout: (s) => out.push(s),
    });
    assert.equal(code644, EXIT_CODES.CONFIG_INVALID);
    const parsed644 = JSON.parse(out.join(""));
    assert.equal(parsed644.ok, false);
    assert.ok(
      parsed644.issues.some((issue) => issue.field === "configFile.mode"),
    );

    chmodSync(ctx.configFile, 0o600);
    const outOk = [];
    const code600 = await runConfigCli({
      subcommand: "validate",
      runtimeContext: ctx,
      json: true,
      stdout: (s) => outOk.push(s),
    });
    assert.equal(code600, EXIT_CODES.SUCCESS);
  });
});

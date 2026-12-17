import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT_CODES, parseCliArgs } from "./cli-parser.mjs";
import { runConfigCli } from "./config-cli.mjs";
import { runLogsCli } from "./daemon-cli.mjs";
import { formatCliHelp, shouldUseColor } from "./i18n-cli.mjs";
import { ensureLinuxSandboxReady } from "./sandbox-cli.mjs";
import { resolveUserRuntimeContext } from "./user-runtime.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const startUserPath = join(root, "scripts/cli/start-user.mjs");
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

describe("CLI parser and tiered help", () => {
  it("accepts global flags before or after subcommands and resolves command groups", () => {
    const p1 = parseCliArgs([
      "--json",
      "-p",
      "9090",
      "config",
      "show",
      "-c",
      "/tmp/custom.json",
    ]);
    assert.equal(p1.ok, true);
    assert.equal(p1.command, "config");
    assert.equal(p1.subcommand, "show");
    assert.equal(p1.flags.json, true);
    assert.equal(p1.flags.port, "9090");
    assert.equal(p1.flags.config, "/tmp/custom.json");

    const p2 = parseCliArgs(["./my-repo", "--no-browser", "-q"]);
    assert.equal(p2.ok, true);
    assert.equal(p2.command, "open");
    assert.equal(p2.projectPath, "./my-repo");
    assert.equal(p2.flags.noBrowser, true);
    assert.equal(p2.flags.quiet, true);

    const p3 = parseCliArgs(["start", "--foreground", "-C", "/work/app"]);
    assert.equal(p3.ok, true);
    assert.equal(p3.command, "start");
    assert.equal(p3.flags.foreground, true);
    assert.equal(p3.projectPath, "/work/app");

    const p4 = parseCliArgs(["logs", "-f", "-n", "100"]);
    assert.equal(p4.ok, true);
    assert.equal(p4.command, "logs");
    assert.equal(p4.flags.follow, true);
    assert.equal(p4.flags.lines, 100);
  });

  it("maps legacy commands to command groups with deprecation metadata", () => {
    const cases = [
      ["check-environment", "sandbox", "check", false],
      ["install-environment", "sandbox", "setup", false],
      ["reinstall-environment", "sandbox", "setup", true],
      ["verify-backup", "backup", "verify", false],
      ["restore", "backup", "restore", false],
    ];
    for (const [legacy, group, verb, force] of cases) {
      const res = parseCliArgs([legacy]);
      assert.equal(res.ok, true);
      assert.equal(res.command, group);
      assert.equal(res.subcommand, verb);
      assert.equal(res.flags.force, force);
      assert.equal(res.deprecations.length, 1);
    }

    const legacyBackup = parseCliArgs(["backup", "--to", "/tmp/bak"]);
    assert.equal(legacyBackup.ok, true);
    assert.equal(legacyBackup.command, "backup");
    assert.equal(legacyBackup.subcommand, "create");
    assert.deepEqual(legacyBackup.args, ["/tmp/bak"]);
    assert.equal(legacyBackup.deprecations.length, 1);
  });

  it("returns exit code 2 on unknown options, bad ports, or missing group verbs", () => {
    for (const bad of [
      ["--unknown-flag"],
      ["--port", "abc"],
      ["--port", "99999"],
      ["logs", "-n", "0"],
      ["sandbox"],
      ["sandbox", "invalid-verb"],
      ["nonexistent-cmd-xyz"],
    ]) {
      const res = parseCliArgs(bad, { cwd: "/tmp" });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, EXIT_CODES.USAGE_ERROR);
    }
  });

  it("keeps top-level help clean (global options only) and sinks subcommand flags into subcommand help", () => {
    const rootEn = formatCliHelp("root", "en");
    assert.match(rootEn, /-C, --cd/u);
    assert.match(rootEn, /-p, --port/u);
    assert.match(rootEn, /-c, --config/u);
    assert.match(rootEn, /--json/u);
    assert.match(rootEn, /sandbox <subcommand>/u);
    assert.match(rootEn, /backup <subcommand>/u);
    assert.match(rootEn, /config <subcommand>/u);
    assert.match(rootEn, /models <subcommand>/u);
    assert.doesNotMatch(rootEn, /--no-open|--foreground|--follow|--force/u);

    assert.match(formatCliHelp("open", "en"), /--no-browser/u);
    assert.match(formatCliHelp("start", "en"), /--foreground/u);
    assert.match(formatCliHelp("logs", "en"), /--follow/u);
    assert.match(formatCliHelp("upgrade", "en"), /--check/u);
    assert.match(formatCliHelp("sandbox", "zh-CN"), /--force/u);
    assert.match(formatCliHelp("config", "zh-CN"), /validate/u);
  });

  it("respects NO_COLOR and non-TTY detection", () => {
    assert.equal(shouldUseColor({ isTTY: true }, { NO_COLOR: "1" }), false);
    assert.equal(shouldUseColor({ isTTY: false }, {}), false);
    assert.equal(shouldUseColor({ isTTY: true }, {}), true);
  });
});

describe("config CLI redaction and validation", () => {
  it("config show redacts inline secrets, file secrets, and sensitive extraHeaders", () => {
    const dir = makeTempDir("arbor-cfg-cli-");
    const secretsDir = join(dir, "secrets");
    mkdirSync(secretsDir, { mode: 0o700 });
    const keyFile = join(secretsDir, "api.key");
    writeFileSync(keyFile, "sk-super-secret-file-value-9999", { mode: 0o600 });
    const configFile = join(dir, "config.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        provider: {
          deploymentId: "dep-1",
          modelRef: "model-openai",
          endpoint: "https://api.openai.com/v1",
          secret: { kind: "file", root: secretsDir, ref: "api.key" },
          extraHeaders: [
            { Authorization: "Bearer raw-header-secret", "X-Trace": "ok" },
          ],
        },
        deployments: [
          {
            deploymentId: "dep-1",
            modelRef: "model-openai",
            endpoint: "https://api.openai.com/v1",
            secret: { kind: "file", root: secretsDir, ref: "api.key" },
          },
          {
            deploymentId: "dep-inline",
            modelRef: "model-openai",
            endpoint: "https://api.openai.com/v1",
            secret: { kind: "inline", value: "sk-inline-raw-secret-123456" },
          },
        ],
      }),
      { mode: 0o600 },
    );

    const ctx = resolveUserRuntimeContext({
      root,
      argv: ["--data-dir", dir],
      env: {},
    });

    const out = [];
    const code = runConfigCli({
      subcommand: "show",
      runtimeContext: ctx,
      json: true,
      stdout: (s) => out.push(s),
    });
    assert.equal(code, EXIT_CODES.SUCCESS);
    const raw = out.join("");
    assert.doesNotMatch(raw, /sk-super-secret-file-value-9999/u);
    assert.doesNotMatch(raw, /sk-inline-raw-secret-123456/u);
    assert.doesNotMatch(raw, /raw-header-secret/u);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.provider.secretConfigured, true);
    assert.equal(parsed.provider.secretHint, "sk-…9999");
    assert.equal(parsed.provider.extraHeaders[0].Authorization, "[REDACTED]");
    assert.equal(parsed.provider.extraHeaders[0]["X-Trace"], "ok");

    // Validate passes with 0600/0700
    const valOut = [];
    const valCode = runConfigCli({
      subcommand: "validate",
      runtimeContext: ctx,
      json: true,
      stdout: (s) => valOut.push(s),
    });
    assert.equal(valCode, EXIT_CODES.SUCCESS);
    assert.equal(JSON.parse(valOut.join("")).ok, true);

    // Weakening secrets dir permissions causes config validate to fail with exit code 4
    chmodSync(secretsDir, 0o755);
    const badOut = [];
    const badCode = runConfigCli({
      subcommand: "validate",
      runtimeContext: ctx,
      json: true,
      stdout: (s) => badOut.push(s),
    });
    chmodSync(secretsDir, 0o700);
    assert.equal(badCode, EXIT_CODES.CONFIG_INVALID);
    assert.equal(JSON.parse(badOut.join("")).ok, false);
  });
});

describe("logs dual-path and end-to-end start-user.mjs CLI contracts", () => {
  it("reads logs from normalized state/logs/daemon-<port>.log and falls back to legacy arbor-<port>.log", async () => {
    const dir = makeTempDir("arbor-logs-cli-");
    const ctx = resolveUserRuntimeContext({
      root,
      argv: ["--data-dir", dir],
      env: {},
    });
    writeFileSync(
      join(dir, "arbor-8787.log"),
      "legacy-1\nlegacy-2\nlegacy-3\n",
    );
    const outLegacy = [];
    const codeLegacy = await runLogsCli({
      runtimeContext: ctx,
      port: "8787",
      lines: 2,
      json: true,
      stdout: (s) => outLegacy.push(s),
    });
    assert.equal(codeLegacy, EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(outLegacy.join("")).lines, [
      "legacy-2",
      "legacy-3",
    ]);

    mkdirSync(ctx.logsDir, { recursive: true });
    writeFileSync(join(ctx.logsDir, "daemon-8787.log"), "new-1\nnew-2\n");
    const outNew = [];
    const codeNew = await runLogsCli({
      runtimeContext: ctx,
      port: "8787",
      lines: 10,
      json: true,
      stdout: (s) => outNew.push(s),
    });
    assert.equal(codeNew, EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(outNew.join("")).lines, ["new-1", "new-2"]);
  });

  it("enforces exit code 5 on ARBOR_DATA_DIR vs ARBOR_DB conflict and pure JSON on --json", () => {
    const dirA = makeTempDir("arbor-conflict-a-");
    const dirB = makeTempDir("arbor-conflict-b-");

    const conflict = spawnSync(
      process.execPath,
      [startUserPath, "status", "--json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ARBOR_DATA_DIR: dirA,
          ARBOR_DB: join(dirB, "arbor.db"),
        },
      },
    );
    assert.equal(conflict.status, EXIT_CODES.CONTEXT_CONFLICT);
    assert.equal(JSON.parse(conflict.stdout).ok, false);

    const cfgPathRes = spawnSync(
      process.execPath,
      [startUserPath, "config", "path", "--data-dir", dirA, "--json"],
      { encoding: "utf8", env: { ...process.env, ARBOR_HTTP_PORT: "1" } },
    );
    assert.equal(cfgPathRes.status, EXIT_CODES.SUCCESS);
    const paths = JSON.parse(cfgPathRes.stdout);
    assert.equal(paths.configFile, join(dirA, "config.json"));
    assert.equal(paths.stateDir, join(dirA, "state"));

    const backupListRes = spawnSync(
      process.execPath,
      [startUserPath, "backup", "list", "--data-dir", dirA, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(backupListRes.status, EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(backupListRes.stdout).snapshots, []);

    const deprecationCheck = spawnSync(
      process.execPath,
      [startUserPath, "verify-backup", "--data-dir", dirA, "--lang", "en"],
      { encoding: "utf8" },
    );
    assert.equal(deprecationCheck.status, EXIT_CODES.USAGE_ERROR);
    assert.match(deprecationCheck.stderr, /Deprecated:/u);

    const deprecationQuiet = spawnSync(
      process.execPath,
      [startUserPath, "verify-backup", "--data-dir", dirA, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(deprecationQuiet.status, EXIT_CODES.USAGE_ERROR);
    assert.doesNotMatch(deprecationQuiet.stderr, /Deprecated:/u);
    assert.equal(JSON.parse(deprecationQuiet.stdout).ok, false);

    const badEnvPort = spawnSync(
      process.execPath,
      [startUserPath, "status", "--data-dir", dirA, "--json"],
      {
        encoding: "utf8",
        env: { ...process.env, ARBOR_HTTP_PORT: "8787 & echo injected" },
      },
    );
    assert.equal(badEnvPort.status, EXIT_CODES.USAGE_ERROR);
    assert.equal(JSON.parse(badEnvPort.stdout).ok, false);
  });
});

describe("ensureLinuxSandboxReady", () => {
  it("auto-installs on a fresh data dir even when arbor.config.json already exists", async () => {
    const dir = makeTempDir("arbor-first-run-sandbox-");
    const dbFile = join(dir, "arbor.db");
    const setupCalls = [];

    const result = await ensureLinuxSandboxReady({
      root,
      cliEntryPath: startUserPath,
      databaseFile: dbFile,
      locale: "en",
      platform: "linux",
      stderr: () => undefined,
      loadDeps: async () => ({
        findArborConfigFile: () => ({
          ok: true,
          config: { version: 1, provider: { name: "openai" } },
        }),
        isExplicitlyDisabledOverride: () => false,
        defaultSandboxAuthoritySource: () => undefined,
        defaultSandboxAuthorityPaths: () => ({
          protectedRoot: join(dir, "sandbox-authority"),
        }),
        probeInstalledLinuxSandbox: async () => ({ status: "Unavailable" }),
      }),
      runSetup: async (args) => {
        setupCalls.push(args);
      },
    });

    assert.equal(result.status, "installed");
    assert.equal(result.exitCode, EXIT_CODES.SUCCESS);
    assert.equal(setupCalls.length, 1);
    assert.equal(setupCalls[0].dataDir, dir);
    assert.equal(setupCalls[0].force, false);
  });

  it("auto-refreshes drifted regular authority dir even when database already exists", async () => {
    const dir = makeTempDir("arbor-upgrade-drift-");
    const dbFile = join(dir, "arbor.db");
    writeFileSync(dbFile, "existing-db");
    const authorityDir = join(dir, "sandbox-authority");
    mkdirSync(authorityDir, { recursive: true });
    const setupCalls = [];

    const result = await ensureLinuxSandboxReady({
      root,
      cliEntryPath: startUserPath,
      databaseFile: dbFile,
      locale: "en",
      platform: "linux",
      stderr: () => undefined,
      loadDeps: async () => ({
        findArborConfigFile: () => undefined,
        isExplicitlyDisabledOverride: () => false,
        defaultSandboxAuthoritySource: () => undefined,
        defaultSandboxAuthorityPaths: () => ({
          protectedRoot: authorityDir,
        }),
        probeInstalledLinuxSandbox: async () => ({ status: "Experimental" }),
      }),
      runSetup: async (args) => {
        setupCalls.push(args);
      },
    });

    assert.equal(result.status, "refreshed");
    assert.equal(result.exitCode, EXIT_CODES.SUCCESS);
    assert.equal(setupCalls.length, 1);
    assert.equal(setupCalls[0].force, true);
  });

  it("blocks startup fail-closed (no fallback) when setup fails or authority path is a symlink", async () => {
    const dir = makeTempDir("arbor-blocked-sandbox-");
    const dbFile = join(dir, "arbor.db");
    const failedResult = await ensureLinuxSandboxReady({
      root,
      cliEntryPath: startUserPath,
      databaseFile: dbFile,
      locale: "en",
      platform: "linux",
      stderr: () => undefined,
      loadDeps: async () => ({
        findArborConfigFile: () => undefined,
        isExplicitlyDisabledOverride: () => false,
        defaultSandboxAuthoritySource: () => undefined,
        defaultSandboxAuthorityPaths: () => ({
          protectedRoot: join(dir, "sandbox-authority"),
        }),
        probeInstalledLinuxSandbox: async () => ({ status: "Unavailable" }),
      }),
      runSetup: async () => {
        throw new Error("bwrap missing");
      },
    });
    assert.equal(failedResult.status, "blocked");
    assert.equal(failedResult.exitCode, EXIT_CODES.ENV_NOT_READY);

    const extTarget = join(dir, "external");
    mkdirSync(extTarget, { recursive: true });
    const symlinkAuthority = join(dir, "sandbox-authority");
    symlinkSync(extTarget, symlinkAuthority);
    let setupCalled = false;
    const symlinkResult = await ensureLinuxSandboxReady({
      root,
      cliEntryPath: startUserPath,
      databaseFile: dbFile,
      locale: "en",
      platform: "linux",
      stderr: () => undefined,
      loadDeps: async () => ({
        findArborConfigFile: () => undefined,
        isExplicitlyDisabledOverride: () => false,
        defaultSandboxAuthoritySource: () => undefined,
        defaultSandboxAuthorityPaths: () => ({
          protectedRoot: symlinkAuthority,
        }),
        probeInstalledLinuxSandbox: async () => ({ status: "Unavailable" }),
      }),
      runSetup: async () => {
        setupCalled = true;
      },
    });
    assert.equal(symlinkResult.status, "blocked");
    assert.equal(symlinkResult.exitCode, EXIT_CODES.ENV_NOT_READY);
    assert.equal(setupCalled, false);
  });

  it("skips sandbox setup when config explicitly sets Disabled override", async () => {
    const dir = makeTempDir("arbor-first-run-disabled-");
    const dbFile = join(dir, "arbor.db");
    let setupCalled = false;

    const result = await ensureLinuxSandboxReady({
      root,
      cliEntryPath: startUserPath,
      databaseFile: dbFile,
      locale: "en",
      platform: "linux",
      loadDeps: async () => ({
        findArborConfigFile: () => ({
          ok: true,
          config: { runtime: { overrideMode: "Disabled" } },
        }),
        isExplicitlyDisabledOverride: () => true,
        defaultSandboxAuthoritySource: () => undefined,
        defaultSandboxAuthorityPaths: () => ({
          protectedRoot: join(dir, "sandbox-authority"),
        }),
        probeInstalledLinuxSandbox: async () => ({ status: "Unavailable" }),
      }),
      runSetup: async () => {
        setupCalled = true;
      },
    });

    assert.equal(result.status, "explicitly-disabled");
    assert.equal(result.exitCode, EXIT_CODES.SUCCESS);
    assert.equal(setupCalled, false);
  });
});

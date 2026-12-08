#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXIT_CODES, parseCliArgs } from "./cli-parser.mjs";
import { runConfigCli } from "./config-cli.mjs";
import {
  createRotatingLogWriter,
  openDaemonLogDescriptor,
  readDaemonPidRecord,
  removeDaemonPidFiles,
  resolveDaemonFiles,
  resolveDaemonLogOptions,
  runDoctorCli,
  runLogsCli,
  runStatusCli,
  stopDaemonProcess,
  waitForDaemonReady,
} from "./daemon-cli.mjs";
import {
  formatCliHelp,
  formatCliMessage,
  resolveCliLocale,
} from "./i18n-cli.mjs";
import { runModelsCli } from "./models-cli.mjs";
import { runSandboxCli } from "./sandbox-cli.mjs";
import { runBackupCli, runUpgradeCli } from "./upgrade-cli.mjs";
import {
  currentBuild,
  databaseFingerprint,
  matchesManagedProcess,
  readDaemonToken,
  readRuntime,
  recordBuild,
  resolveUserRuntimeContext,
  sourceFingerprint,
} from "./user-runtime.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

const pathExists = (p) => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};

const readPackageVersion = (rootDirectory) => {
  for (const filename of ["package.json", "RELEASE_MANIFEST.json"]) {
    try {
      const parsed = JSON.parse(
        readFileSync(resolve(rootDirectory, filename), "utf8"),
      );
      if (typeof parsed?.version === "string" && parsed.version.length > 0) {
        return parsed.version;
      }
    } catch {
      // Installed preview/release bundles may omit repo-root package.json.
    }
  }
  return "1.0.0";
};

const packageVersion = readPackageVersion(root);
const argumentsList = process.argv.slice(2);
const locale = resolveCliLocale(argumentsList, process.env);
const parsed = parseCliArgs(argumentsList, { cwd: process.cwd() });

if (!parsed.ok) {
  process.stderr.write(`${parsed.error}\n`);
  process.exit(parsed.exitCode ?? EXIT_CODES.USAGE_ERROR);
}

const {
  command,
  subcommand,
  args,
  flags,
  projectPath,
  helpTopic,
  deprecations,
} = parsed;
const hasExplicitLocale =
  flags.lang !== undefined || Boolean(process.env.ARBOR_LANG);
const startupLocale = hasExplicitLocale ? locale : "zh-CN";

if (flags.help) {
  process.stdout.write(formatCliHelp(helpTopic, locale));
  process.exit(EXIT_CODES.SUCCESS);
}

if (flags.version) {
  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify({ product: "Arbor", version: packageVersion })}\n`,
    );
  } else {
    process.stdout.write(`Arbor ${packageVersion}\n`);
  }
  process.exit(EXIT_CODES.SUCCESS);
}

if (!flags.json && !flags.quiet) {
  for (const dep of deprecations) {
    process.stderr.write(
      `${formatCliMessage("cli.deprecation.hint", locale, dep)}\n`,
    );
  }
}

let runtimeContext;
try {
  runtimeContext = resolveUserRuntimeContext({
    root,
    argv: argumentsList,
    env: process.env,
    cwd: process.cwd(),
    projectRootOverride: projectPath,
  });
} catch (error) {
  const exitCode =
    typeof error?.exitCode === "number"
      ? error.exitCode
      : EXIT_CODES.CONTEXT_CONFLICT;
  const message = error instanceof Error ? error.message : String(error);
  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, code: error?.code ?? "CONTEXT_CONFLICT", error: message })}\n`,
    );
  } else {
    process.stderr.write(`${message}\n`);
  }
  process.exit(exitCode);
}

const readLinuxProcessStart = (pid) => {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 1) {
    return null;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
};

Object.assign(process.env, runtimeContext.envBindings);
const databaseFile = runtimeContext.databaseFile;
const rawPort = flags.port ?? process.env.ARBOR_HTTP_PORT ?? "8787";
const parsedPort = Number.parseInt(rawPort, 10);
if (
  !/^[0-9]+$/u.test(rawPort) ||
  !Number.isInteger(parsedPort) ||
  parsedPort < 1 ||
  parsedPort > 65535
) {
  const msg = `Invalid ARBOR_HTTP_PORT "${rawPort}": expected an integer port in 1..65535`;
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
  } else {
    process.stderr.write(`${msg}\n`);
  }
  process.exit(EXIT_CODES.USAGE_ERROR);
}
const port = String(parsedPort);
const webDist = resolve(root, "apps", "web", "dist");
const daemon = resolve(root, "apps", "single-workspace", "dist", "main.js");
const schemaOperator = resolve(
  root,
  "apps",
  "single-workspace",
  "dist",
  "schema-upgrade.js",
);
const buildProbeUrl = (rawHost, port) => {
  const trimmed = typeof rawHost === "string" ? rawHost.trim() : "";
  const host =
    trimmed.length === 0 || trimmed === "0.0.0.0"
      ? "127.0.0.1"
      : trimmed === "::" || trimmed === "[::]"
        ? "::1"
        : trimmed.startsWith("[") && trimmed.endsWith("]")
          ? trimmed.slice(1, -1)
          : trimmed;
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return `http://${formattedHost}:${port}/`;
};

const url = buildProbeUrl(process.env.ARBOR_HTTP_HOST, port);
const pnpm = "pnpm";
const daemonFiles = resolveDaemonFiles(runtimeContext, port);

const openBrowser = () => {
  if (command !== "open") return;
  const tokenPath = join(runtimeContext.dataDir, "daemon.token");
  const token = readDaemonToken(runtimeContext.dataDir);
  const launchUrl = token !== null ? `${url}#token=${token}` : url;
  const printManualOpenHint = () => {
    if (flags.json || flags.quiet) return;
    process.stderr.write(
      locale === "zh-CN"
        ? `请在浏览器中打开 ${url}（本地访问令牌文件：${tokenPath}）\n`
        : `Open ${url} in your browser (local access token file: ${tokenPath})\n`,
    );
  };
  if (flags.noBrowser) {
    printManualOpenHint();
    return;
  }
  if (process.platform !== "linux" && process.platform !== "darwin") {
    printManualOpenHint();
    return;
  }
  if (
    process.platform === "linux" &&
    !process.env.DISPLAY &&
    !process.env.WAYLAND_DISPLAY
  ) {
    printManualOpenHint();
    return;
  }
  const browserLauncher = process.platform === "darwin" ? "open" : "xdg-open";
  const browserProcess = spawn(browserLauncher, [launchUrl], {
    cwd: root,
    shell: false,
    stdio: "ignore",
    windowsHide: true,
  });
  browserProcess.on("error", printManualOpenHint);
  browserProcess.on("exit", (code) => {
    if (code !== 0 && code !== null) {
      printManualOpenHint();
    }
  });
  browserProcess.unref();
};

const isRunning = () => readRuntime(url, databaseFile);

const stopManagedDaemon = async () => {
  const res = await stopDaemonProcess({ runtimeContext, port, url, daemon });
  return res.stopped;
};

const prepareBuild = () => {
  const existing = currentBuild(root);
  if (
    existing !== null &&
    pathExists(daemon) &&
    pathExists(schemaOperator) &&
    pathExists(resolve(webDist, "index.html"))
  )
    return existing;
  if (!pathExists(resolve(root, "apps/single-workspace/src/main.ts")))
    return null;
  if (!flags.quiet) {
    const out = flags.json ? process.stderr : process.stdout;
    out.write(
      locale === "zh-CN"
        ? "正在构建当前源码对应的 Arbor，请稍候…\n"
        : "Building Arbor from current source, please wait...\n",
    );
  }
  try {
    const sourceDigest = sourceFingerprint(root);
    execFileSync(pnpm, ["exec", "tsc", "-b", "--force"], {
      cwd: root,
      stdio: flags.json ? "ignore" : "inherit",
    });
    execFileSync(pnpm, ["--filter", "@arbor/web", "build"], {
      cwd: root,
      stdio: flags.json ? "ignore" : "inherit",
    });
    return recordBuild(root, sourceDigest);
  } catch {
    return null;
  }
};

const launchDaemon = async ({ background }) => {
  if (pathExists(resolve(dirname(databaseFile), ".arbor-restore-incomplete"))) {
    const msg =
      locale === "zh-CN"
        ? "此目录的备份恢复未完成。请恢复到另一个尚不存在的新目录后再启动。"
        : "Backup restore in this directory is incomplete. Restore into a fresh directory before starting.";
    if (flags.json)
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else process.stderr.write(`${msg}\n`);
    return EXIT_CODES.RUNTIME_ERROR;
  }

  const running = await isRunning();
  if (running !== null) {
    const build = currentBuild(root);
    if (build === null || running.buildId !== build.buildId) {
      const msg =
        locale === "zh-CN"
          ? "正在运行的 Arbor 与当前源码/构建不一致。请先运行 arbor stop，再启动以加载更新。"
          : "Running Arbor does not match the current build. Run `arbor stop` before starting.";
      if (flags.json)
        process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
      else process.stderr.write(`${msg}\n`);
      return EXIT_CODES.RUNTIME_ERROR;
    }
    if (command === "open") openBrowser();
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, alreadyRunning: true, url, pid: running.pid })}\n`,
      );
    } else if (!flags.quiet) {
      process.stdout.write(
        `${formatCliMessage("cli.status.running", locale)}\n`,
      );
    }
    return EXIT_CODES.SUCCESS;
  }

  const build = prepareBuild();
  if (build === null) {
    const msg =
      locale === "zh-CN"
        ? "Arbor 暂时无法启动，请检查安装是否完整及上方构建错误。"
        : "Arbor cannot start; verify installation integrity and build output.";
    if (flags.json)
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else process.stderr.write(`${msg}\n`);
    return EXIT_CODES.ENV_NOT_READY;
  }

  // First-run Linux sandbox qualification before model setup captures initial process mode.
  if (process.platform === "linux" && !pathExists(databaseFile)) {
    const { findArborConfigFile } = await import(
      pathToFileURL(
        resolve(root, "apps/single-workspace/dist/settings/provider-config.js"),
      ).href
    );
    const legacyModelConfigured = Boolean(
      process.env.ARBOR_MODEL_BASE_URL || process.env.ARBOR_MODEL_NAME,
    );
    if (findArborConfigFile() === undefined && !legacyModelConfigured) {
      const { defaultSandboxAuthoritySource, defaultSandboxAuthorityPaths } =
        await import(
          pathToFileURL(
            resolve(
              root,
              "apps/single-workspace/dist/sandbox/sandbox-authority-default.js",
            ),
          ).href
        );
      const { probeInstalledLinuxSandbox } = await import(
        pathToFileURL(
          resolve(
            root,
            "apps/single-workspace/dist/sandbox/sandbox-linux-capability.js",
          ),
        ).href
      );
      const capability = await probeInstalledLinuxSandbox(
        defaultSandboxAuthoritySource(),
      );
      if (capability.status !== "Supported") {
        if (pathExists(defaultSandboxAuthorityPaths().protectedRoot)) {
          process.stderr.write(
            locale === "zh-CN"
              ? "已有隔离执行环境与当前安装不匹配；原配置和检查记录已保留。请运行 arbor sandbox setup --force 重新资格化。\n"
              : "Existing sandbox authority does not match this installation. Run `arbor sandbox setup --force`.\n",
          );
          return EXIT_CODES.ENV_NOT_READY;
        }
        process.stderr.write(
          locale === "zh-CN"
            ? "首次安装 Arbor：先检查并安装隔离执行环境，再打开模型配置。约需 3 分钟。\n"
            : "First-run setup: checking and installing Linux sandbox (~3 minutes)...\n",
        );
        try {
          execFileSync(
            process.execPath,
            [
              fileURLToPath(import.meta.url),
              "sandbox",
              "setup",
              "--data-dir",
              dirname(databaseFile),
            ],
            { cwd: root, env: process.env, stdio: "inherit" },
          );
        } catch {
          process.stderr.write(
            locale === "zh-CN"
              ? "警告：首次命令隔离环境初始化未完成，Arbor 将以降级只读（Disabled）模式继续启动；可稍后运行 arbor sandbox setup 重试。\n"
              : "Warning: Initial sandbox setup did not complete; Arbor will continue in degraded Disabled mode. Retry with `arbor sandbox setup`.\n",
          );
        }
      }
    }
  }

  mkdirSync(dirname(databaseFile), { recursive: true, mode: 0o700 });
  mkdirSync(runtimeContext.stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(runtimeContext.logsDir, { recursive: true, mode: 0o700 });

  const existedBefore = pathExists(databaseFile);
  if (!existedBefore && !flags.quiet) {
    const out = flags.json ? process.stderr : process.stdout;
    out.write(
      startupLocale === "zh-CN"
        ? "正在初始化 Arbor 本地数据库…\n"
        : "Initializing Arbor local database...\n",
    );
  }
  try {
    const { migrateUserDatabase, UserDbMigrationError } = await import(
      pathToFileURL(
        resolve(
          root,
          "apps/single-workspace/dist/maintenance/user-db-migrator.js",
        ),
      ).href
    );
    try {
      const migrated = await migrateUserDatabase({
        databaseFile,
        blobDir: runtimeContext.blobDir,
        reportDatabaseFile: `${databaseFile}.initialization-report.db`,
        targetReleaseVersion: packageVersion,
      });
      if (
        (migrated.status === "initialized" || migrated.status === "migrated") &&
        !flags.quiet &&
        !flags.json
      ) {
        process.stdout.write(
          `Schema upgrade completed at version ${migrated.schemaVersion}.\n`,
        );
      }
    } catch (error) {
      if (error instanceof UserDbMigrationError) {
        if (error.code === "backup/migration-aborted") {
          process.stderr.write(
            `${formatCliMessage("cli.upgrade.aborted", locale, {
              backupId: error.backupId ?? "unknown",
            })}\n`,
          );
        }
        process.stderr.write(
          `${error.recoveryGuidance[locale] ?? error.recoveryGuidance.en}\n`,
        );
      } else {
        process.stderr.write(
          existedBefore
            ? `${error instanceof Error ? error.message : String(error)}\n`
            : "Arbor 数据库初始化未完成；请保留报告和 manifest，检查目录保护与离线初始化诊断后再启动。\n",
        );
      }
      return EXIT_CODES.RUNTIME_ERROR;
    }
  } catch {
    process.stderr.write(
      "Arbor 数据库初始化未完成；请保留报告和 manifest，检查目录保护与离线初始化诊断后再启动。\n",
    );
    return EXIT_CODES.RUNTIME_ERROR;
  }

  const instanceId = randomUUID();
  const environment = {
    ...process.env,
    ...runtimeContext.envBindings,
    ARBOR_BUILD_ID: build.buildId,
    ARBOR_INSTANCE_ID: instanceId,
    ARBOR_HTTP_HOST: process.env.ARBOR_HTTP_HOST ?? "127.0.0.1",
    ARBOR_HTTP_PORT: port,
    ARBOR_WEB_DIST: webDist,
    ARBOR_PROJECT_PROFILE_NAME:
      process.env.ARBOR_PROJECT_PROFILE_NAME ?? "Arbor 项目文件",
    ...(runtimeContext.projectRoot === undefined
      ? {}
      : { ARBOR_PROJECT_ROOT: runtimeContext.projectRoot }),
  };

  const logFile = daemonFiles.primaryLog;
  const logOptions = resolveDaemonLogOptions(process.env);
  const logDescriptor = background
    ? openDaemonLogDescriptor(logFile, logOptions)
    : undefined;
  let foregroundLogWriter;
  if (!background) {
    try {
      foregroundLogWriter = createRotatingLogWriter(logFile, logOptions);
    } catch {
      foregroundLogWriter = undefined;
    }
  }
  const daemonProcess = spawn(process.execPath, [daemon], {
    cwd: root,
    env: environment,
    stdio:
      logDescriptor !== undefined
        ? ["ignore", logDescriptor, logDescriptor]
        : foregroundLogWriter !== undefined
          ? ["inherit", "pipe", "pipe"]
          : "inherit",
    detached: background,
  });
  if (logDescriptor !== undefined) closeSync(logDescriptor);
  if (foregroundLogWriter !== undefined) {
    daemonProcess.stdout?.on("data", (chunk) => {
      process.stdout.write(chunk);
      foregroundLogWriter.write(chunk);
    });
    daemonProcess.stderr?.on("data", (chunk) => {
      process.stderr.write(chunk);
      foregroundLogWriter.write(chunk);
    });
  }
  let startupError;
  daemonProcess.once("error", (error) => {
    startupError = error;
  });
  if (background) daemonProcess.unref();

  const started = await waitForDaemonReady({
    isRunning,
    hasExited: () =>
      startupError !== undefined ||
      daemonProcess.exitCode !== null ||
      daemonProcess.signalCode !== null,
    pid: daemonProcess.pid,
    buildId: build.buildId,
    instanceId,
  });
  if (started) {
    const pidRecord = {
      product: "Arbor",
      protocolVersion: 1,
      instanceId,
      pid: daemonProcess.pid,
      mode: background ? "daemon" : "foreground",
      processStart: readLinuxProcessStart(daemonProcess.pid),
      databaseFingerprint: databaseFingerprint(databaseFile),
      buildId: build.buildId,
    };
    writeFileSync(daemonFiles.primaryPid, `${JSON.stringify(pidRecord)}\n`, {
      mode: 0o600,
    });
    if (command === "open") openBrowser();
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, url, pid: daemonProcess.pid, mode: pidRecord.mode, logFile })}\n`,
      );
    } else if (!flags.quiet) {
      const tokenPath = join(runtimeContext.dataDir, "daemon.token");
      process.stdout.write(
        startupLocale === "zh-CN"
          ? `Arbor 已启动 (${url})。运行 arbor open 打开工作台，或使用 ${tokenPath} 登录。\n`
          : `Arbor started at ${url}. Run \`arbor open\` to open the workbench, or authenticate with ${tokenPath}.\n`,
      );
    }
  }

  if (!started) {
    const msg =
      locale === "zh-CN"
        ? `Arbor 服务未能在 ${url} 启动。${background || foregroundLogWriter !== undefined ? `诊断日志：${logFile}` : "请检查上方诊断。"}`
        : `Arbor failed to start at ${url}.${background || foregroundLogWriter !== undefined ? ` Log: ${logFile}` : ""}`;
    if (flags.json)
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: msg, logFile })}\n`,
      );
    else process.stderr.write(`${msg}\n`);
    daemonProcess.kill();
    foregroundLogWriter?.close();
    removeDaemonPidFiles(runtimeContext, port);
    return EXIT_CODES.RUNTIME_ERROR;
  }

  if (!background) {
    const forwardSigint = () => {
      try {
        daemonProcess.kill("SIGINT");
      } catch {
        // Process already exited.
      }
    };
    const forwardSigterm = () => {
      try {
        daemonProcess.kill("SIGTERM");
      } catch {
        // Process already exited.
      }
    };
    process.on("SIGINT", forwardSigint);
    process.on("SIGTERM", forwardSigterm);
    await new Promise((resolveExit) =>
      daemonProcess.once("close", resolveExit),
    );
    process.off("SIGINT", forwardSigint);
    process.off("SIGTERM", forwardSigterm);
    foregroundLogWriter?.close();
    removeDaemonPidFiles(runtimeContext, port);
  }
  return EXIT_CODES.SUCCESS;
};

const run = async () => {
  if (command === "config") {
    return runConfigCli({
      subcommand,
      runtimeContext,
      locale,
      json: flags.json,
    });
  }
  if (command === "models") {
    return runModelsCli({
      root,
      subcommand,
      args,
      runtimeContext,
      locale,
      json: flags.json,
      prepareBuild,
    });
  }
  if (command === "sandbox") {
    return runSandboxCli({
      root,
      subcommand,
      force: flags.force,
      databaseFile,
      locale,
      json: flags.json,
      quiet: flags.quiet,
      prepareBuild,
    });
  }
  if (command === "backup") {
    return runBackupCli({
      root,
      command: subcommand,
      databaseFile,
      blobDir: runtimeContext.blobDir,
      locale,
      to: subcommand === "create" ? (args[0] ?? flags.to) : flags.to,
      from:
        subcommand === "verify" || subcommand === "restore"
          ? (args[0] ?? flags.from)
          : flags.from,
      explicitDataDir: flags.dataDir,
      json: flags.json,
      prepareBuild,
    });
  }
  if (command === "status") {
    return runStatusCli({
      runtimeContext,
      port,
      url,
      locale,
      json: flags.json,
    });
  }
  if (command === "logs") {
    return runLogsCli({
      runtimeContext,
      port,
      lines: flags.lines,
      follow: flags.follow,
      json: flags.json,
      locale,
    });
  }
  if (command === "doctor") {
    return runDoctorCli({
      root,
      runtimeContext,
      url,
      locale,
      json: flags.json,
    });
  }
  if (command === "upgrade") {
    return runUpgradeCli({
      root,
      databaseFile,
      blobDir: runtimeContext.blobDir,
      url,
      locale,
      checkOnly: flags.check,
      stopIfRunning: flags.stop,
      json: flags.json,
      prepareBuild,
      stopRunningDaemon: stopManagedDaemon,
    });
  }
  if (command === "stop") {
    const { record } = readDaemonPidRecord(runtimeContext, port);
    const info = await isRunning();
    if (record === null) {
      const msg =
        info === null
          ? startupLocale === "zh-CN"
            ? "Arbor 当前未由此启动器管理"
            : "Arbor is not currently managed by this launcher"
          : startupLocale === "zh-CN"
            ? "此 Arbor 实例没有可核验的启动记录，未发送停止信号。"
            : "No verifiable PID record for this Arbor instance; stop signal not sent.";
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({ ok: info === null, stopped: info === null, message: msg })}\n`,
        );
      } else if (info !== null) {
        process.stderr.write(`${msg}\n`);
      } else {
        process.stdout.write(`${msg}\n`);
      }
      return info === null ? EXIT_CODES.SUCCESS : EXIT_CODES.RUNTIME_ERROR;
    }
    if (
      record.databaseFingerprint !== databaseFingerprint(databaseFile) ||
      !matchesManagedProcess(record, info, daemon)
    ) {
      removeDaemonPidFiles(runtimeContext, port);
      const msg =
        startupLocale === "zh-CN"
          ? "启动记录已失效或属于其他进程，未发送停止信号。"
          : "PID record is stale or belongs to another process; stop signal not sent.";
      if (flags.json)
        process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
      else process.stderr.write(`${msg}\n`);
      return EXIT_CODES.RUNTIME_ERROR;
    }
    if (await stopManagedDaemon()) {
      const msg = startupLocale === "zh-CN" ? "Arbor 已停止" : "Arbor stopped";
      if (flags.json)
        process.stdout.write(
          `${JSON.stringify({ ok: true, stopped: true, message: msg })}\n`,
        );
      else if (!flags.quiet) process.stdout.write(`${msg}\n`);
      return EXIT_CODES.SUCCESS;
    }
    const msg =
      startupLocale === "zh-CN"
        ? "已请求 Arbor 停止，仍在等待进程退出；启动记录已保留。"
        : "Stop requested; still waiting for Arbor to exit. PID record preserved.";
    if (flags.json)
      process.stdout.write(
        `${JSON.stringify({ ok: false, stopped: false, error: msg })}\n`,
      );
    else process.stderr.write(`${msg}\n`);
    return EXIT_CODES.RUNTIME_ERROR;
  }
  if (command === "restart") {
    const { record } = readDaemonPidRecord(runtimeContext, port);
    const info = await isRunning();
    const shouldStop =
      info !== null ||
      (record !== null &&
        record.databaseFingerprint === databaseFingerprint(databaseFile) &&
        matchesManagedProcess(record, null, daemon));
    if (shouldStop) {
      const stopped = await stopManagedDaemon();
      if (!stopped) {
        const msg =
          startupLocale === "zh-CN"
            ? "无法停止正在运行的 Arbor 实例，未执行重启。"
            : "Unable to stop the running Arbor instance; restart aborted.";
        if (flags.json)
          process.stdout.write(
            `${JSON.stringify({ ok: false, error: msg })}\n`,
          );
        else process.stderr.write(`${msg}\n`);
        return EXIT_CODES.RUNTIME_ERROR;
      }
    }
    return launchDaemon({ background: true });
  }
  if (command === "start") {
    return launchDaemon({ background: !flags.foreground });
  }
  // Default: open
  return launchDaemon({ background: false });
};

process.exitCode = await run();

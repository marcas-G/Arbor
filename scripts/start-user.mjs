#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatCliMessage, resolveCliLocale } from "./cli/i18n-cli.mjs";
import { runBackupCli, runUpgradeCli } from "./cli/upgrade-cli.mjs";
import {
  currentBuild,
  databaseFingerprint,
  matchesManagedProcess,
  readRuntime,
  recordBuild,
  resolveUserRuntimeContext,
  sourceFingerprint,
} from "./user-runtime.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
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
const commands = new Set([
  "open",
  "start",
  "status",
  "stop",
  "doctor",
  "upgrade",
  "check-environment",
  "install-environment",
  "reinstall-environment",
  "backup",
  "verify-backup",
  "restore",
]);
const command = commands.has(argumentsList[0] ?? "")
  ? argumentsList[0]
  : "open";

const valueAfter = (flag) => {
  const index = argumentsList.indexOf(flag);
  return index >= 0 ? argumentsList[index + 1] : undefined;
};

const inlineValue = (flag) => {
  const prefix = `${flag}=`;
  const argument = argumentsList.find((value) => value.startsWith(prefix));
  return argument?.slice(prefix.length);
};

const help = () => {
  process.stdout.write(formatCliMessage("cli.help.text", locale));
};

if (argumentsList.includes("--help") || argumentsList.includes("-h")) {
  help();
  process.exit(0);
}

if (argumentsList.includes("--version") || argumentsList.includes("-v")) {
  process.stdout.write(`Arbor ${packageVersion}\n`);
  process.exit(0);
}

const port =
  valueAfter("--port") ??
  inlineValue("--port") ??
  process.env.ARBOR_HTTP_PORT ??
  "8787";
const runtimeContext = resolveUserRuntimeContext({
  root,
  argv: argumentsList,
  env: process.env,
});
Object.assign(process.env, runtimeContext.envBindings);
const databaseFile = runtimeContext.databaseFile;
const configuredProjectRoot =
  valueAfter("--project-root") ??
  inlineValue("--project-root") ??
  process.env.ARBOR_PROJECT_ROOT;
const webDist = resolve(root, "apps", "web", "dist");
const daemon = resolve(root, "apps", "single-workspace", "dist", "main.js");
const schemaOperator = resolve(
  root,
  "apps",
  "single-workspace",
  "dist",
  "schema-upgrade.js",
);
const url = `http://127.0.0.1:${port}/`;
const shouldOpen = command === "open" && !process.argv.includes("--no-open");
const background = command === "start";
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

const openBrowser = () => {
  if (!shouldOpen) return;
  const browserCommand =
    process.platform === "win32"
      ? ["cmd.exe", ["/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  const browserProcess = spawn(browserCommand[0], browserCommand[1], {
    cwd: root,
    stdio: "ignore",
    windowsHide: true,
  });
  browserProcess.on("error", () => {
    process.stderr.write(`请在浏览器中打开 ${url}\n`);
  });
  browserProcess.unref();
};

const isRunning = () => readRuntime(url, databaseFile);

const pidFile = resolve(dirname(databaseFile), `arbor-${port}.pid`);

const readPidRecord = () => {
  try {
    const record = JSON.parse(readFileSync(pidFile, "utf8"));
    return typeof record === "object" && record !== null ? record : null;
  } catch {
    return null;
  }
};

const removePid = () => {
  for (const marker of [pidFile]) {
    try {
      unlinkSync(marker);
    } catch {
      // Missing runtime marker is already the desired state.
    }
  }
};

const stopManagedDaemon = async () => {
  const record = readPidRecord();
  const info = await isRunning();
  if (info === null) {
    removePid();
    return true;
  }
  if (
    record === null ||
    record.databaseFingerprint !== databaseFingerprint(databaseFile) ||
    !matchesManagedProcess(record, info, daemon)
  ) {
    return false;
  }
  try {
    process.kill(record.pid);
  } catch {
    return false;
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (!matchesManagedProcess(record, await isRunning(), daemon)) {
      removePid();
      return true;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  return false;
};

const prepareBuild = () => {
  const existing = currentBuild(root);
  if (
    existing !== null &&
    existsSync(daemon) &&
    existsSync(schemaOperator) &&
    existsSync(resolve(webDist, "index.html"))
  )
    return existing;
  if (!existsSync(resolve(root, "apps/single-workspace/src/main.ts")))
    return null;
  process.stdout.write("正在构建当前源码对应的 Arbor，请稍候…\n");
  try {
    const sourceDigest = sourceFingerprint(root);
    execFileSync(pnpm, ["exec", "tsc", "-b", "--force"], {
      cwd: root,
      stdio: "inherit",
    });
    execFileSync(pnpm, ["--filter", "@arbor/web", "build"], {
      cwd: root,
      stdio: "inherit",
    });
    return recordBuild(root, sourceDigest);
  } catch {
    return null;
  }
};

const start = async () => {
  if (
    command === "check-environment" ||
    command === "install-environment" ||
    command === "reinstall-environment"
  ) {
    if (process.platform !== "linux") {
      console.error("隔离执行环境检查目前仅支持 Linux。");
      process.exitCode = 1;
      return;
    }
    if (prepareBuild() === null) {
      console.error("应用文件未准备好，请重新安装 Arbor。");
      process.exitCode = 1;
      return;
    }
    const { checkLinuxSandboxEnvironment } = await import(
      pathToFileURL(
        resolve(
          root,
          "apps/single-workspace/dist/transport/linux-sandbox-checks.js",
        ),
      ).href
    );
    const names = {
      "artifact-drift": "安装组件完整性",
      "file-rw": "项目文件读写",
      "file-ro": "只读文件保护",
      "file-outside-denied": "项目外文件隔离",
      "env-secret-absent": "宿主凭据隔离",
      "readonly-sharing": "只读共享文件",
      "socket-outside-denied": "宿主服务隔离",
      "host-loopback-denied": "宿主本地网络隔离",
      "same-namespace-tcp": "工作区内部服务连接",
      "namespace-escape-denied": "进程隔离边界",
      "raw-network-denied": "公网连接入口",
      "public-https": "公网 HTTPS 连接",
      "private-target-denied": "内网目标隔离",
      "dns-mixed-denied": "混合网络地址检查",
      "dns-rebinding": "重复连接地址检查",
      "process-limit": "进程数量限制",
      "output-bound": "命令输出限制",
      "resource-memory": "内存限制",
      "resource-cpu": "CPU 时间限制",
      "cancel-before-spawn": "启动前取消",
      "cancel-running-tree": "运行中停止进程树",
      "timeout-tree": "超时后停止进程树",
    };
    console.log("正在实际检查隔离执行环境，约需 3 分钟。检查只使用临时目录。");
    const runEnvironmentOperation =
      command === "install-environment" || command === "reinstall-environment"
        ? (
            await import(
              pathToFileURL(
                resolve(
                  root,
                  "apps/single-workspace/dist/transport/linux-environment-install.js",
                ),
              ).href
            )
          )[
            command === "reinstall-environment"
              ? "reinstallLinuxSandboxEnvironment"
              : "installLinuxSandboxEnvironment"
          ]
        : checkLinuxSandboxEnvironment;
    let report;
    try {
      report = await runEnvironmentOperation({
        outputDirectory: resolve(dirname(databaseFile), "environment-checks"),
        onProgress: (caseId, state) =>
          console.log(
            `${state === "running" ? "…" : state === "PASS" ? "✓" : "!"} ${names[caseId] ?? caseId}`,
          ),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        command === "install-environment" &&
        message.includes("An authority installation already exists")
      ) {
        console.error(
          "隔离执行环境已经安装；未修改现有环境。如需在 Arbor 或 Provider 升级后重新资格检查，请运行 arbor reinstall-environment。",
        );
        process.exitCode = 1;
        return;
      }
      if (
        command === "reinstall-environment" &&
        message.includes("not a regular directory")
      ) {
        console.error(
          "现有隔离执行环境路径不是受 Arbor 管理的普通目录；为避免覆盖可疑文件，未修改任何内容。",
        );
        process.exitCode = 1;
        return;
      }
      console.error(
        `执行环境操作未完成：${error?.code === "ELOCKED" ? "另一项环境安装正在运行；如果上次安装意外中断，请等约 30 秒后重试。" : (error?.message ?? error?.code ?? "请查看本机目录权限与存储条件。")}`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(`检查记录：${report.output}`);
    if (report.installed) {
      console.log(
        "隔离执行环境已安装。重新启动 Arbor 后可选择隔离执行策略；项目文件权限仍需在工作台授权。",
      );
      if (report.previousAuthorityDirectory !== undefined) {
        console.log(
          `旧隔离环境已保留：${report.previousAuthorityDirectory}。确认新环境稳定后可手动归档。`,
        );
      }
    } else if (report.status === "QualifiedCandidate") {
      console.log(
        "隔离环境检查通过。运行 arbor install-environment 可检查并安装到本机。",
      );
    } else {
      console.error("隔离环境检查未通过，命令任务仍不可用。请查看检查记录。");
      process.exitCode = 1;
    }
    return;
  }
  if (["backup", "verify-backup", "restore"].includes(command)) {
    process.exitCode = await runBackupCli({
      root,
      command,
      databaseFile,
      locale,
      from: valueAfter("--from") ?? inlineValue("--from"),
      to: valueAfter("--to") ?? inlineValue("--to"),
      explicitDataDir: valueAfter("--data-dir") ?? inlineValue("--data-dir"),
      prepareBuild,
    });
    return;
  }
  if (command === "status") {
    const runningInfo = await isRunning();
    process.stdout.write(
      `${formatCliMessage("cli.status.header", locale, { dataDir: dirname(databaseFile) })}\n` +
        `${formatCliMessage(runningInfo ? "cli.status.running" : "cli.status.stopped", locale)}\n`,
    );
    return;
  }

  if (command === "upgrade") {
    process.exitCode = await runUpgradeCli({
      root,
      databaseFile,
      url,
      locale,
      checkOnly: argumentsList.includes("--check"),
      stopIfRunning: argumentsList.includes("--stop"),
      prepareBuild,
      stopRunningDaemon: stopManagedDaemon,
    });
    return;
  }

  if (command === "stop") {
    const record = readPidRecord();
    const info = await isRunning();
    if (record === null) {
      process.stdout.write(
        info === null
          ? "Arbor 当前未由此启动器管理\n"
          : "此 Arbor 实例没有可核验的启动记录，未发送停止信号。\n",
      );
      return;
    }
    if (
      record.databaseFingerprint !== databaseFingerprint(databaseFile) ||
      !matchesManagedProcess(record, info, daemon)
    ) {
      process.stderr.write("启动记录已失效或属于其他进程，未发送停止信号。\n");
      removePid();
      process.exitCode = 1;
      return;
    }
    if (await stopManagedDaemon()) {
      process.stdout.write("Arbor 已停止\n");
      return;
    } else {
      process.stdout.write(
        "已请求 Arbor 停止，仍在等待进程退出；启动记录已保留。\n",
      );
      process.exitCode = 1;
    }
    return;
  }

  if (command === "doctor") {
    const checks = [];
    const buildReady = currentBuild(root) !== null;
    checks.push({
      ok: buildReady,
      pass: formatCliMessage("cli.doctor.buildReady", locale),
      fail: formatCliMessage("cli.doctor.buildMissing", locale),
    });
    const dataReady = (() => {
      try {
        mkdirSync(dirname(databaseFile), { recursive: true, mode: 0o700 });
        accessSync(dirname(databaseFile), fsConstants.R_OK | fsConstants.W_OK);
        return true;
      } catch {
        return false;
      }
    })();
    checks.push({
      ok: dataReady,
      pass: formatCliMessage("cli.doctor.dataReady", locale),
      fail: formatCliMessage("cli.doctor.dataBlocked", locale),
    });
    const running = await isRunning();
    checks.push({
      ok: true,
      pass: formatCliMessage(
        running ? "cli.doctor.serviceRunning" : "cli.doctor.serviceStopped",
        locale,
      ),
      fail: "",
    });
    const configCandidates = [runtimeContext.configFile];
    let providerReady = false;
    let providerMessage = formatCliMessage("cli.doctor.modelMissing", locale);
    for (const candidate of configCandidates) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8"));
        const secret = parsed?.provider?.secret;
        if (
          parsed?.provider !== undefined &&
          parsed.provider.modelRef !== "model-fake"
        ) {
          providerReady =
            secret?.kind === "inline"
              ? typeof secret.value === "string" && secret.value.length > 0
              : secret?.kind === "env"
                ? (process.env[secret.ref] ?? "").length > 0
                : secret?.kind === "file" && typeof secret.ref === "string"
                  ? (() => {
                      try {
                        return (
                          readFileSync(
                            resolve(
                              secret.root ?? dirname(candidate),
                              secret.ref,
                            ),
                            "utf8",
                          ).trim().length > 0
                        );
                      } catch {
                        return false;
                      }
                    })()
                  : false;
          providerMessage = formatCliMessage(
            providerReady
              ? "cli.doctor.modelConfigured"
              : "cli.doctor.modelCredMissing",
            locale,
          );
        }
        break;
      } catch {
        // An absent or malformed optional config is reported by the daemon on start.
      }
    }
    if (
      !providerReady &&
      process.env.ARBOR_MODEL_BASE_URL &&
      process.env.ARBOR_MODEL_NAME &&
      process.env[process.env.ARBOR_MODEL_API_KEY_VAR ?? "ARBOR_MODEL_API_KEY"]
    ) {
      providerReady = true;
      providerMessage = formatCliMessage(
        "cli.doctor.modelEnvConfigured",
        locale,
      );
    }
    checks.push({
      ok: providerReady,
      pass: providerMessage,
      fail: providerMessage,
    });
    if (process.platform === "linux") {
      let linuxSandboxReady = false;
      if (buildReady) {
        try {
          const sandbox = await import(
            pathToFileURL(
              resolve(
                root,
                "apps",
                "single-workspace",
                "dist",
                "sandbox-linux-capability.js",
              ),
            ).href
          );
          const source = (
            await import(
              pathToFileURL(
                resolve(
                  root,
                  "apps",
                  "single-workspace",
                  "dist",
                  "sandbox-authority-default.js",
                ),
              ).href
            )
          ).defaultSandboxAuthoritySource();
          linuxSandboxReady =
            (await sandbox.probeInstalledLinuxSandbox(source)).status ===
            "Supported";
        } catch {
          linuxSandboxReady = false;
        }
      }
      checks.push({
        ok: linuxSandboxReady,
        pass: formatCliMessage("cli.doctor.sandboxReady", locale, {
          mode: "NativeOsSupportedOnly",
        }),
        fail: formatCliMessage("cli.doctor.sandboxBlocked", locale, {
          reason:
            locale === "zh-CN"
              ? "需要完成环境安装检查"
              : "environment installation check required",
        }),
      });
    }
    process.stdout.write(
      `${checks.map((check) => `${check.ok ? "✓" : "!"} ${check.ok ? check.pass : check.fail}`).join("\n")}\n`,
    );
    if (checks.some((check) => !check.ok)) process.exitCode = 1;
    return;
  }

  if (existsSync(resolve(dirname(databaseFile), ".arbor-restore-incomplete"))) {
    console.error(
      "此目录的备份恢复未完成。请恢复到另一个尚不存在的新目录后再启动。",
    );
    process.exitCode = 1;
    return;
  }

  const running = await isRunning();
  if (running !== null) {
    const build = currentBuild(root);
    if (build === null || running.buildId !== build.buildId) {
      process.stderr.write(
        "正在运行的 Arbor 与当前源码/构建不一致。请先运行 arbor stop，再启动以加载更新。\n",
      );
      process.exitCode = 1;
      return;
    }
    if (command === "open") openBrowser();
    process.stdout.write("Arbor 正在运行\n");
    return;
  }
  const build = prepareBuild();
  if (build === null) {
    console.error("Arbor 暂时无法启动，请检查安装是否完整及上方构建错误。");
    process.exitCode = 1;
    return;
  }

  // A fresh install qualifies its actual executor before model setup captures
  // the initial process mode. Existing configurations remain startup snapshots.
  if (process.platform === "linux" && !existsSync(databaseFile)) {
    const { findArborConfigFile } = await import(
      pathToFileURL(
        resolve(root, "apps/single-workspace/dist/provider-config.js"),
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
              "apps/single-workspace/dist/sandbox-authority-default.js",
            ),
          ).href
        );
      const { probeInstalledLinuxSandbox } = await import(
        pathToFileURL(
          resolve(
            root,
            "apps/single-workspace/dist/sandbox-linux-capability.js",
          ),
        ).href
      );
      const capability = await probeInstalledLinuxSandbox(
        defaultSandboxAuthoritySource(),
      );
      if (capability.status !== "Supported") {
        if (existsSync(defaultSandboxAuthorityPaths().protectedRoot)) {
          console.error(
            "已有隔离执行环境与当前安装不匹配；原配置和检查记录已保留。请运行 arbor reinstall-environment 重新资格化。",
          );
          process.exitCode = 1;
          return;
        }
        process.stdout.write(
          "首次安装 Arbor：先检查并安装隔离执行环境，再打开模型配置。约需 3 分钟。\n",
        );
        try {
          execFileSync(
            process.execPath,
            [
              fileURLToPath(import.meta.url),
              "install-environment",
              "--data-dir",
              dirname(databaseFile),
            ],
            { cwd: root, env: process.env, stdio: "inherit" },
          );
        } catch {
          console.error(
            "首次命令环境安装未完成。请处理上方诊断，再运行 arbor；也可使用 arbor install-environment 重试。",
          );
          process.exitCode = 1;
          return;
        }
      }
    }
  }

  mkdirSync(dirname(databaseFile), { recursive: true, mode: 0o700 });
  const existedBefore = existsSync(databaseFile);
  if (!existedBefore) {
    process.stdout.write("正在初始化 Arbor 本地数据库…\n");
  }
  try {
    const migratorPath = resolve(
      root,
      "apps",
      "single-workspace",
      "dist",
      "user-db-migrator.js",
    );
    const { migrateUserDatabase, UserDbMigrationError } = await import(
      pathToFileURL(migratorPath).href
    );
    try {
      const migrated = await migrateUserDatabase({
        databaseFile,
        reportDatabaseFile: `${databaseFile}.initialization-report.db`,
        targetReleaseVersion: packageVersion,
      });
      if (migrated.status === "initialized" || migrated.status === "migrated") {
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
      process.exitCode = 1;
      return;
    }
  } catch {
    process.stderr.write(
      "Arbor 数据库初始化未完成；请保留报告和 manifest，检查目录保护与离线初始化诊断后再启动。\n",
    );
    process.exitCode = 1;
    return;
  }

  const environment = {
    ...process.env,
    ...runtimeContext.envBindings,
    ARBOR_BUILD_ID: build.buildId,
    ARBOR_HTTP_HOST: process.env.ARBOR_HTTP_HOST ?? "127.0.0.1",
    ARBOR_HTTP_PORT: port,
    ARBOR_WEB_DIST: webDist,
    ARBOR_PROJECT_PROFILE_NAME:
      process.env.ARBOR_PROJECT_PROFILE_NAME ?? "Arbor 项目文件",
    ...(configuredProjectRoot === undefined
      ? {}
      : { ARBOR_PROJECT_ROOT: configuredProjectRoot }),
  };

  const logFile = resolve(dirname(databaseFile), `arbor-${port}.log`);
  const logDescriptor = background ? openSync(logFile, "a", 0o600) : undefined;
  const daemonProcess = spawn(process.execPath, [daemon], {
    cwd: root,
    env: environment,
    stdio:
      logDescriptor === undefined
        ? "inherit"
        : ["ignore", logDescriptor, logDescriptor],
    detached: background,
  });
  if (logDescriptor !== undefined) closeSync(logDescriptor);
  let startupError;
  daemonProcess.once("error", (error) => {
    startupError = error;
  });
  if (background) daemonProcess.unref();

  const waitForWeb = async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (
        startupError !== undefined ||
        daemonProcess.exitCode !== null ||
        daemonProcess.signalCode !== null
      )
        break;
      try {
        const info = await isRunning();
        if (
          info === null ||
          info.pid !== daemonProcess.pid ||
          info.buildId !== build.buildId
        ) {
          throw new Error("waiting for this Arbor instance");
        }
        writeFileSync(pidFile, `${JSON.stringify(info)}\n`, { mode: 0o600 });
        if (command === "open") openBrowser();
        process.stdout.write("Arbor 已启动\n");
        return;
      } catch {
        await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      }
    }
    console.error(
      `Arbor 服务未能在 ${url} 启动。${background ? `诊断日志：${logFile}` : "请检查上方诊断。"}`,
    );
    daemonProcess.kill();
    removePid();
    process.exitCode = 1;
  };

  await waitForWeb();
  if (!background) {
    await new Promise((resolveExit) => daemonProcess.once("exit", resolveExit));
  }
};

await start();

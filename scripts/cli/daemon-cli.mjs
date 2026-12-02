import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  watch,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { EXIT_CODES } from "./cli-parser.mjs";
import { formatCliMessage } from "./i18n-cli.mjs";
import {
  currentBuild,
  databaseFingerprint,
  matchesManagedProcess,
  readRuntime,
} from "./user-runtime.mjs";

const fileExists = (p) => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};

export const resolveDaemonFiles = (runtimeContext, port) => {
  const primaryPid = resolve(runtimeContext.stateDir, `daemon-${port}.pid`);
  const legacyPid = resolve(runtimeContext.dataDir, `arbor-${port}.pid`);
  const primaryLog = resolve(runtimeContext.logsDir, `daemon-${port}.log`);
  const legacyLog = resolve(runtimeContext.dataDir, `arbor-${port}.log`);
  return {
    primaryPid,
    legacyPid,
    activePid: fileExists(primaryPid)
      ? primaryPid
      : fileExists(legacyPid)
        ? legacyPid
        : primaryPid,
    primaryLog,
    legacyLog,
    activeLog: fileExists(primaryLog)
      ? primaryLog
      : fileExists(legacyLog)
        ? legacyLog
        : primaryLog,
  };
};

export const readDaemonPidRecord = (runtimeContext, port) => {
  const files = resolveDaemonFiles(runtimeContext, port);
  for (const candidate of [files.primaryPid, files.legacyPid]) {
    try {
      const record = JSON.parse(readFileSync(candidate, "utf8"));
      if (typeof record === "object" && record !== null) {
        return { record, path: candidate };
      }
    } catch {
      // Try fallback PID marker.
    }
  }
  return { record: null, path: files.primaryPid };
};

export const removeDaemonPidFiles = (runtimeContext, port) => {
  const files = resolveDaemonFiles(runtimeContext, port);
  for (const marker of [files.primaryPid, files.legacyPid]) {
    try {
      unlinkSync(marker);
    } catch {
      // Missing marker is already the desired state.
    }
  }
};

export const stopDaemonProcess = async ({
  runtimeContext,
  port,
  url,
  daemon,
}) => {
  const { record } = readDaemonPidRecord(runtimeContext, port);
  const info = await readRuntime(url, runtimeContext.databaseFile);
  if (info === null) {
    removeDaemonPidFiles(runtimeContext, port);
    return { stopped: true, wasRunning: false };
  }
  if (
    record === null ||
    record.databaseFingerprint !==
      databaseFingerprint(runtimeContext.databaseFile) ||
    !matchesManagedProcess(record, info, daemon)
  ) {
    return { stopped: false, wasRunning: true, unmanaged: true };
  }
  try {
    process.kill(record.pid);
  } catch {
    return { stopped: false, wasRunning: true };
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (
      !matchesManagedProcess(
        record,
        await readRuntime(url, runtimeContext.databaseFile),
        daemon,
      )
    ) {
      removeDaemonPidFiles(runtimeContext, port);
      return { stopped: true, wasRunning: true };
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  return { stopped: false, wasRunning: true, timedOut: true };
};

export const runStatusCli = async ({
  runtimeContext,
  port,
  url,
  locale = "en",
  json = false,
  stdout = (text) => process.stdout.write(text),
}) => {
  const info = await readRuntime(url, runtimeContext.databaseFile);
  const files = resolveDaemonFiles(runtimeContext, port);
  const running = info !== null;
  if (json) {
    stdout(
      `${JSON.stringify(
        {
          running,
          port: Number(port),
          url,
          pid: info?.pid ?? null,
          buildId: info?.buildId ?? null,
          dataDir: runtimeContext.dataDir,
          stateDir: runtimeContext.stateDir,
          configFile: runtimeContext.configFile,
          logFile: files.activeLog,
        },
        null,
        2,
      )}\n`,
    );
    return EXIT_CODES.SUCCESS;
  }
  stdout(
    `${formatCliMessage("cli.status.header", locale, { dataDir: runtimeContext.dataDir })}\n` +
      `${formatCliMessage(running ? "cli.status.running" : "cli.status.stopped", locale)}\n`,
  );
  return EXIT_CODES.SUCCESS;
};

export const runLogsCli = async ({
  runtimeContext,
  port,
  lines = 50,
  follow = false,
  json = false,
  locale = "en",
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
}) => {
  const files = resolveDaemonFiles(runtimeContext, port);
  const logFile = files.activeLog;
  let content;
  try {
    content = readFileSync(logFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      const msg = formatCliMessage("cli.logs.missing", locale, { logFile });
      if (json) {
        stdout(`${JSON.stringify({ ok: false, logFile, lines: [] })}\n`);
      } else {
        stderr(`${msg}\n`);
      }
      return EXIT_CODES.RUNTIME_ERROR;
    }
    throw error;
  }

  const allLines = content.split(/\r?\n/u);
  if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  const tail = allLines.slice(-lines);

  if (json && !follow) {
    stdout(`${JSON.stringify({ ok: true, logFile, lines: tail }, null, 2)}\n`);
    return EXIT_CODES.SUCCESS;
  }
  if (tail.length > 0) {
    stdout(`${tail.join("\n")}\n`);
  }
  if (!follow) {
    return EXIT_CODES.SUCCESS;
  }

  let offset = Buffer.byteLength(content, "utf8");
  const readAppended = () => {
    try {
      const fd = openSync(logFile, "r");
      try {
        const st = fstatSync(fd);
        if (st.size < offset) offset = 0;
        if (st.size === offset) return;
        const length = st.size - offset;
        const buf = Buffer.allocUnsafe(length);
        const bytesRead = readSync(fd, buf, 0, length, offset);
        if (bytesRead > 0) {
          offset += bytesRead;
          stdout(buf.subarray(0, bytesRead).toString("utf8"));
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // Ignore transient rotation errors while following.
    }
  };

  await new Promise((resolveDone) => {
    const watcher = watch(logFile, () => readAppended());
    const interval = setInterval(readAppended, 500);
    const cleanup = () => {
      watcher.close();
      clearInterval(interval);
      resolveDone();
    };
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  });
  return EXIT_CODES.SUCCESS;
};

export const runDoctorCli = async ({
  root,
  runtimeContext,
  url,
  locale = "en",
  json = false,
  stdout = (text) => process.stdout.write(text),
}) => {
  const checks = [];
  const buildReady = currentBuild(root) !== null;
  checks.push({
    id: "build",
    ok: buildReady,
    message: formatCliMessage(
      buildReady ? "cli.doctor.buildReady" : "cli.doctor.buildMissing",
      locale,
    ),
  });

  const dataReady = (() => {
    try {
      mkdirSync(runtimeContext.dataDir, { recursive: true, mode: 0o700 });
      accessSync(runtimeContext.dataDir, fsConstants.R_OK | fsConstants.W_OK);
      return true;
    } catch {
      return false;
    }
  })();
  checks.push({
    id: "data",
    ok: dataReady,
    message: formatCliMessage(
      dataReady ? "cli.doctor.dataReady" : "cli.doctor.dataBlocked",
      locale,
    ),
  });

  if (runtimeContext.legacyDataDirDetected) {
    const primaryDir = resolve(runtimeContext.xdgDataHome, "arbor");
    checks.push({
      id: "legacyDataDir",
      ok: true,
      warning: true,
      message: formatCliMessage("cli.doctor.legacyDataHint", locale, {
        legacyDir: runtimeContext.dataDir,
        primaryDir,
      }),
    });
  }

  const running =
    (await readRuntime(url, runtimeContext.databaseFile)) !== null;
  checks.push({
    id: "service",
    ok: true,
    running,
    message: formatCliMessage(
      running ? "cli.doctor.serviceRunning" : "cli.doctor.serviceStopped",
      locale,
    ),
  });

  let providerReady = false;
  let providerMessage = formatCliMessage("cli.doctor.modelMissing", locale);
  try {
    const parsed = JSON.parse(readFileSync(runtimeContext.configFile, "utf8"));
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
                          secret.root ?? dirname(runtimeContext.configFile),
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
  } catch {
    // Missing or unreadable optional config.
  }
  if (
    !providerReady &&
    process.env.ARBOR_MODEL_BASE_URL &&
    process.env.ARBOR_MODEL_NAME &&
    process.env[process.env.ARBOR_MODEL_API_KEY_VAR ?? "ARBOR_MODEL_API_KEY"]
  ) {
    providerReady = true;
    providerMessage = formatCliMessage("cli.doctor.modelEnvConfigured", locale);
  }
  checks.push({ id: "model", ok: providerReady, message: providerMessage });

  if (process.platform === "linux") {
    let linuxSandboxReady = false;
    if (buildReady) {
      try {
        const sandbox = await import(
          pathToFileURL(
            resolve(
              root,
              "apps/single-workspace/dist/sandbox/sandbox-linux-capability.js",
            ),
          ).href
        );
        const source = (
          await import(
            pathToFileURL(
              resolve(
                root,
                "apps/single-workspace/dist/sandbox/sandbox-authority-default.js",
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
      id: "sandbox",
      ok: linuxSandboxReady,
      message: linuxSandboxReady
        ? formatCliMessage("cli.doctor.sandboxReady", locale, {
            mode: "NativeOsSupportedOnly",
          })
        : formatCliMessage("cli.doctor.sandboxBlocked", locale, {
            reason:
              locale === "zh-CN"
                ? "需要完成环境安装检查"
                : "environment installation check required",
          }),
    });
  }

  const allOk = checks.every((check) => check.ok);
  if (json) {
    stdout(
      `${JSON.stringify(
        {
          ok: allOk,
          checks,
          paths: {
            configFile: runtimeContext.configFile,
            dataDir: runtimeContext.dataDir,
            stateDir: runtimeContext.stateDir,
            sandboxAuthorityDir: runtimeContext.sandboxAuthorityDir,
          },
          legacyDataDirDetected: Boolean(runtimeContext.legacyDataDirDetected),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout(
      `${checks
        .map((c) => `${c.ok ? (c.warning ? "!" : "✓") : "!"} ${c.message}`)
        .join("\n")}\n`,
    );
  }
  return allOk ? EXIT_CODES.SUCCESS : EXIT_CODES.ENV_NOT_READY;
};

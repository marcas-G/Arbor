import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  watch,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { EXIT_CODES } from "./cli-parser.mjs";
import { formatCliMessage } from "./i18n-cli.mjs";
import {
  currentBuild,
  databaseFingerprint,
  matchesManagedProcess,
  readRuntime,
} from "./user-runtime.mjs";

export const DEFAULT_DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_DAEMON_LOG_MAX_FILES = 5;
export const DEFAULT_LOGS_TAIL_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_DAEMON_STARTUP_TIMEOUT_MS = 60_000;
export const DAEMON_STARTUP_POLL_INTERVAL_MS = 500;
const LOG_READ_CHUNK_BYTES = 64 * 1024;

const fileExists = (p) => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};

const parseBoundedPositiveInt = (
  raw,
  fallback,
  min = 1,
  max = Number.MAX_SAFE_INTEGER,
) => {
  if (typeof raw !== "string" || !/^\d+$/u.test(raw.trim())) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
};

export const resolveDaemonLogOptions = (env = process.env) => ({
  maxBytes: parseBoundedPositiveInt(
    env?.ARBOR_LOG_MAX_BYTES,
    DEFAULT_DAEMON_LOG_MAX_BYTES,
    1024,
  ),
  maxFiles: parseBoundedPositiveInt(
    env?.ARBOR_LOG_MAX_FILES,
    DEFAULT_DAEMON_LOG_MAX_FILES,
    0,
    50,
  ),
});

export const rotateDaemonLogFile = (logFile, options = {}) => {
  const maxBytes =
    typeof options.maxBytes === "number" && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_DAEMON_LOG_MAX_BYTES;
  const maxFiles =
    typeof options.maxFiles === "number" && options.maxFiles >= 0
      ? Math.trunc(options.maxFiles)
      : DEFAULT_DAEMON_LOG_MAX_FILES;
  const force = Boolean(options.force);

  let st;
  try {
    st = statSync(logFile);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { rotated: false, reason: "missing" };
    }
    throw error;
  }
  if (!st.isFile()) {
    return { rotated: false, reason: "not-file" };
  }
  if (!force && st.size < maxBytes) {
    return { rotated: false, size: st.size };
  }
  if (st.size === 0) {
    return { rotated: false, size: 0 };
  }

  if (maxFiles <= 0) {
    truncateSync(logFile, 0);
    return { rotated: true, truncated: true, previousSize: st.size };
  }

  const oldestBackup = `${logFile}.${maxFiles}`;
  try {
    unlinkSync(oldestBackup);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  for (let idx = maxFiles - 1; idx >= 1; idx -= 1) {
    const src = `${logFile}.${idx}`;
    const dst = `${logFile}.${idx + 1}`;
    if (fileExists(src)) {
      renameSync(src, dst);
    }
  }
  const rotatedTo = `${logFile}.1`;
  renameSync(logFile, rotatedTo);
  return { rotated: true, rotatedTo, previousSize: st.size };
};

export const openDaemonLogDescriptor = (logFile, options = {}) => {
  mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
  rotateDaemonLogFile(logFile, options);
  return openSync(logFile, "a", 0o600);
};

export const createRotatingLogWriter = (logFile, options = {}) => {
  const maxBytes =
    typeof options.maxBytes === "number" && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_DAEMON_LOG_MAX_BYTES;
  const maxFiles =
    typeof options.maxFiles === "number" && options.maxFiles >= 0
      ? Math.trunc(options.maxFiles)
      : DEFAULT_DAEMON_LOG_MAX_FILES;

  let fd = openDaemonLogDescriptor(logFile, { maxBytes, maxFiles });
  let currentSize = fstatSync(fd).size;
  let closed = false;

  const writeBuffer = (buf) => {
    let written = 0;
    while (written < buf.byteLength) {
      written += writeSync(fd, buf, written, buf.byteLength - written);
    }
  };

  return {
    logFile,
    get currentSize() {
      return currentSize;
    },
    write(chunk) {
      if (closed || chunk === undefined || chunk === null) return;
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(String(chunk), "utf8");
      if (buf.byteLength === 0) return;
      try {
        if (currentSize > 0 && currentSize + buf.byteLength > maxBytes) {
          closeSync(fd);
          fd = undefined;
          rotateDaemonLogFile(logFile, { maxBytes, maxFiles, force: true });
          fd = openSync(logFile, "a", 0o600);
          currentSize = 0;
        }
        writeBuffer(buf);
        currentSize += buf.byteLength;
      } catch (error) {
        if (typeof options.onError === "function") {
          options.onError(error);
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore double-close or closed-fd errors on shutdown.
        }
        fd = undefined;
      }
    },
  };
};

export const readTailLogLines = (logFile, lines = 50, options = {}) => {
  const maxLines = Number.isSafeInteger(lines) && lines > 0 ? lines : 0;
  const maxTailBytes =
    typeof options.maxTailBytes === "number" && options.maxTailBytes > 0
      ? Math.trunc(options.maxTailBytes)
      : DEFAULT_LOGS_TAIL_MAX_BYTES;
  const chunkSize = Math.min(
    typeof options.chunkSize === "number" && options.chunkSize > 0
      ? Math.trunc(options.chunkSize)
      : LOG_READ_CHUNK_BYTES,
    maxTailBytes,
  );

  const fd = openSync(logFile, "r");
  try {
    const st = fstatSync(fd);
    const fileSize = st.size;
    if (fileSize === 0 || maxLines === 0) {
      return {
        lines: [],
        fileSize,
        bytesRead: 0,
        truncatedByBytes: false,
      };
    }

    // Need up to maxLines + 1 newlines from the end to handle an optional trailing newline.
    const neededNewlines = maxLines + 1;
    let pos = fileSize;
    let bytesReadTotal = 0;
    let newlineCount = 0;
    let foundEnoughNewlines = false;
    const reverseChunks = [];

    while (pos > 0 && bytesReadTotal < maxTailBytes) {
      const remainingBudget = maxTailBytes - bytesReadTotal;
      const toRead = Math.min(chunkSize, pos, remainingBudget);
      pos -= toRead;
      const buf = Buffer.allocUnsafe(toRead);
      let chunkRead = 0;
      while (chunkRead < toRead) {
        const n = readSync(
          fd,
          buf,
          chunkRead,
          toRead - chunkRead,
          pos + chunkRead,
        );
        if (n === 0) break;
        chunkRead += n;
      }
      const slice = chunkRead === toRead ? buf : buf.subarray(0, chunkRead);
      bytesReadTotal += slice.byteLength;

      for (let idx = slice.byteLength - 1; idx >= 0; idx -= 1) {
        if (slice[idx] === 0x0a) {
          newlineCount += 1;
          if (newlineCount === neededNewlines) {
            if (idx + 1 < slice.byteLength) {
              reverseChunks.push(slice.subarray(idx + 1));
            }
            foundEnoughNewlines = true;
            break;
          }
        }
      }
      if (foundEnoughNewlines) break;
      reverseChunks.push(slice);
    }

    reverseChunks.reverse();
    const content = Buffer.concat(reverseChunks).toString("utf8");
    const allLines = content.split(/\r?\n/u);
    if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
      allLines.pop();
    }
    return {
      lines: allLines.slice(-maxLines),
      fileSize,
      bytesRead: bytesReadTotal,
      truncatedByBytes: !foundEnoughNewlines && pos > 0,
    };
  } finally {
    closeSync(fd);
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
  const expectedFingerprint = databaseFingerprint(runtimeContext.databaseFile);
  const info = await readRuntime(url, runtimeContext.databaseFile);
  if (info === null) {
    const aliveHungManaged =
      record !== null &&
      record.databaseFingerprint === expectedFingerprint &&
      matchesManagedProcess(record, null, daemon);
    if (!aliveHungManaged) {
      removeDaemonPidFiles(runtimeContext, port);
      return { stopped: true, wasRunning: false };
    }
  } else if (
    record === null ||
    record.databaseFingerprint !== expectedFingerprint ||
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
  const { record } = readDaemonPidRecord(runtimeContext, port);
  const running = info !== null;
  if (json) {
    stdout(
      `${JSON.stringify(
        {
          running,
          port: Number(port),
          url,
          pid: info?.pid ?? null,
          mode: running ? (record?.mode ?? null) : null,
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
  const mode = running ? (record?.mode ?? "unmanaged") : null;
  const details = running
    ? locale === "zh-CN"
      ? `地址：${url}\nPID：${String(info.pid ?? "-")}\n模式：${mode}\n状态目录：${runtimeContext.stateDir}\n日志：${files.activeLog}\n`
      : `URL: ${url}\nPID: ${String(info.pid ?? "-")}\nMode: ${mode}\nState dir: ${runtimeContext.stateDir}\nLog: ${files.activeLog}\n`
    : "";
  stdout(
    `${formatCliMessage("cli.status.header", locale, { dataDir: runtimeContext.dataDir })}\n` +
      `${formatCliMessage(running ? "cli.status.running" : "cli.status.stopped", locale)}\n` +
      details,
  );
  return EXIT_CODES.SUCCESS;
};

export const runLogsCli = async ({
  runtimeContext,
  port,
  lines = 50,
  follow = false,
  json = false,
  maxTailBytes = DEFAULT_LOGS_TAIL_MAX_BYTES,
  locale = "en",
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
}) => {
  const files = resolveDaemonFiles(runtimeContext, port);
  const logFile = files.activeLog;
  let tailResult;
  try {
    tailResult = readTailLogLines(logFile, lines, { maxTailBytes });
  } catch (error) {
    if (error?.code === "ENOENT") {
      const { record } = readDaemonPidRecord(runtimeContext, port);
      if (record?.mode === "foreground") {
        const fgMsg =
          locale === "zh-CN"
            ? `守护进程当前在前台模式运行（pid ${record.pid}），日志直接输出到标准输出/标准错误（未找到日志文件：${logFile}）。`
            : `Daemon is running in foreground mode (pid ${record.pid}); logs are sent directly to stdout/stderr (no log file at ${logFile}).`;
        if (json) {
          stdout(
            `${JSON.stringify({ ok: false, mode: "foreground", logFile, lines: [], error: fgMsg })}\n`,
          );
        } else {
          stderr(`${fgMsg}\n`);
        }
        return EXIT_CODES.RUNTIME_ERROR;
      }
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

  const tail = tailResult.lines;

  if (json && !follow) {
    stdout(
      `${JSON.stringify(
        {
          ok: true,
          logFile,
          lines: tail,
          ...(tailResult.truncatedByBytes ? { truncatedByBytes: true } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return EXIT_CODES.SUCCESS;
  }
  if (tail.length > 0) {
    stdout(`${tail.join("\n")}\n`);
  }
  if (!follow) {
    return EXIT_CODES.SUCCESS;
  }

  let offset = tailResult.fileSize;
  const decoder = new StringDecoder("utf8");
  const chunkBuf = Buffer.allocUnsafe(LOG_READ_CHUNK_BYTES);
  const readAppended = () => {
    try {
      const fd = openSync(logFile, "r");
      try {
        const st = fstatSync(fd);
        if (st.size < offset) offset = 0;
        while (offset < st.size) {
          const toRead = Math.min(LOG_READ_CHUNK_BYTES, st.size - offset);
          const bytesRead = readSync(fd, chunkBuf, 0, toRead, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
          const decoded = decoder.write(chunkBuf.subarray(0, bytesRead));
          if (decoded.length > 0) stdout(decoded);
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
    watcher.on("error", () => {});
    const interval = setInterval(readAppended, 500);
    const cleanup = () => {
      watcher.close();
      clearInterval(interval);
      const remainder = decoder.end();
      if (remainder.length > 0) stdout(remainder);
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

  const isLoopbackUrl = (raw) => {
    if (typeof raw !== "string" || raw.length === 0) return false;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
      }
      const host = parsed.hostname.toLowerCase();
      return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
    } catch {
      return false;
    }
  };

  const isSafeServiceUrl = (raw) => {
    if (typeof raw !== "string") return false;
    const t = raw.trim();
    if (!t || /[\\?#]/u.test(t)) return false;
    try {
      const parsed = new URL(t);
      if (parsed.username || parsed.password) return false;
      return (
        parsed.protocol === "https:" ||
        (parsed.protocol === "http:" && isLoopbackUrl(t))
      );
    } catch {
      return false;
    }
  };

  let providerReady = false;
  let providerMessage = formatCliMessage("cli.doctor.modelMissing", locale);
  try {
    const parsed = JSON.parse(readFileSync(runtimeContext.configFile, "utf8"));
    const secret = parsed?.provider?.secret;
    if (
      parsed?.provider !== undefined &&
      parsed.provider.modelRef !== "model-fake" &&
      parsed.provider.modelRef !== "model-testecho" &&
      isSafeServiceUrl(parsed?.provider?.endpoint)
    ) {
      providerReady =
        secret === undefined
          ? isLoopbackUrl(parsed?.provider?.endpoint)
          : secret?.kind === "inline"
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
    isSafeServiceUrl(process.env.ARBOR_MODEL_BASE_URL) &&
    (process.env[
      process.env.ARBOR_MODEL_API_KEY_VAR ?? "ARBOR_MODEL_API_KEY"
    ] ||
      isLoopbackUrl(process.env.ARBOR_MODEL_BASE_URL))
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

export const waitForDaemonReady = async ({
  isRunning,
  hasExited,
  pid,
  buildId,
  instanceId,
  timeoutMs = DEFAULT_DAEMON_STARTUP_TIMEOUT_MS,
  pollIntervalMs = DAEMON_STARTUP_POLL_INTERVAL_MS,
  now = Date.now,
  sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms)),
}) => {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    if (hasExited()) return false;
    try {
      const info = await isRunning();
      if (
        info !== null &&
        info.pid === pid &&
        info.buildId === buildId &&
        info.instanceId === instanceId
      ) {
        return true;
      }
    } catch {
      // Keep polling until the daemon binds HTTP or the startup deadline expires.
    }
    const remainingMs = deadline - now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }
  return false;
};

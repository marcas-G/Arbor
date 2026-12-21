import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const CLI_SCRIPT_FILES = [
  "scripts/cli/start-user.mjs",
  "scripts/cli/user-runtime.mjs",
  "scripts/cli/cli-parser.mjs",
  "scripts/cli/config-cli.mjs",
  "scripts/cli/daemon-api-client.mjs",
  "scripts/cli/daemon-cli.mjs",
  "scripts/cli/i18n-cli.mjs",
  "scripts/cli/models-cli.mjs",
  "scripts/cli/run-cli.mjs",
  "scripts/cli/sandbox-cli.mjs",
  "scripts/cli/tui-interactive.mjs",
  "scripts/cli/upgrade-cli.mjs",
];

const pathExists = (targetPath) => {
  try {
    statSync(targetPath);
    return true;
  } catch {
    return false;
  }
};

const pickWithLegacyFallback = (primaryPath, legacyPath) => {
  if (pathExists(primaryPath)) return { path: primaryPath, isLegacy: false };
  if (pathExists(legacyPath)) return { path: legacyPath, isLegacy: true };
  return { path: primaryPath, isLegacy: false };
};

const digestFiles = (root, files) => {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  for (const filename of files.sort()) {
    const relPath = relative(root, filename).replaceAll("\\", "/");
    let descriptor;
    try {
      descriptor = openSync(filename, openFlags);
    } catch (error) {
      if (error?.code !== "ELOOP") throw error;
      // Hash the relative link itself; never traverse it or hash a host path.
      const linkTarget = readlinkSync(filename);
      const stat = lstatSync(filename);
      hash.update(
        JSON.stringify([relPath, "link", stat.mode & 0o111, stat.size]),
      );
      hash.update("\0");
      hash.update(linkTarget);
      hash.update("\0");
      continue;
    }
    try {
      const stat = fstatSync(descriptor);
      hash.update(
        JSON.stringify([relPath, "file", stat.mode & 0o111, stat.size]),
      );
      hash.update("\0");
      while (true) {
        const count = readSync(descriptor, buffer, 0, buffer.length, null);
        if (count === 0) break;
        hash.update(buffer.subarray(0, count));
      }
    } finally {
      closeSync(descriptor);
    }
    hash.update("\0");
  }
  return hash.digest("hex");
};

const collect = (directory, files) => {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filename = join(directory, entry.name);
    if (entry.isDirectory()) collect(filename, files);
    else if (
      (entry.isFile() || entry.isSymbolicLink()) &&
      entry.name !== ".tsbuildinfo" &&
      entry.name !== "arbor-build.json"
    )
      files.push(filename);
  }
};

const packageDirectories = (root) =>
  ["apps", "adapters", "packages"].flatMap((kind) => {
    const directory = join(root, kind);
    return existsSync(directory)
      ? readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(directory, entry.name))
      : [];
  });

export const sourceFingerprint = (root) => {
  const files = [];
  for (const name of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "tsconfig.base.json",
    ...CLI_SCRIPT_FILES,
  ]) {
    const filename = join(root, name);
    if (pathExists(filename)) files.push(filename);
  }
  for (const directory of packageDirectories(root)) {
    collect(join(directory, "src"), files);
    collect(join(directory, "public"), files);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        /^(package\.json|tsconfig.*\.json|vite\.config\..+|index\.html)$/u.test(
          entry.name,
        )
      )
        files.push(join(directory, entry.name));
    }
  }
  return digestFiles(root, files);
};

const artifactFingerprint = (root) => {
  const files = [];
  const deployed = !existsSync(join(root, "apps/single-workspace/src/main.ts"));
  for (const directory of packageDirectories(root)) {
    collect(join(directory, "dist"), files);
    if (deployed) {
      // pnpm's portable store contains the actual Workspace packages and
      // dependencies. Top-level dist alone does not identify executed code.
      collect(join(directory, "node_modules"), files);
      collect(join(directory, "src"), files);
      const manifest = join(directory, "package.json");
      if (existsSync(manifest)) files.push(manifest);
    }
  }
  for (const filename of CLI_SCRIPT_FILES) {
    const path = join(root, filename);
    if (pathExists(path)) files.push(path);
  }
  if (deployed) {
    collect(join(root, "bin"), files);
    collect(join(root, "runtime"), files);
    // Offline migration pin sources are also installed outside the app.
    collect(join(root, "adapters/persistence-sqlite/src"), files);
  }
  return digestFiles(root, [...new Set(files)]);
};

const manifestPath = (root) =>
  join(root, "apps/single-workspace/dist/arbor-build.json");
export const recordBuild = (root, sourceDigest) => {
  if (sourceFingerprint(root) !== sourceDigest)
    throw new Error("构建期间源码发生变化，请重新启动以完成构建。");
  const record = {
    version: 2,
    buildId: `sha256:${sourceDigest}`,
    sourceDigest,
    artifactDigest: artifactFingerprint(root),
  };
  writeFileSync(manifestPath(root), `${JSON.stringify(record)}\n`, {
    mode: 0o600,
  });
  return record;
};

/** Preserve the source identity when assembling a source-free local preview.
 * The deployment has a different layout, so hash its own runtime artifacts. */
export const recordDeploymentBuild = (root, sourceBuild) => {
  if (existsSync(join(root, "apps/single-workspace/src/main.ts")))
    throw new Error("deployment must not include application source");
  const record = {
    ...sourceBuild,
    version: 2,
    artifactDigest: artifactFingerprint(root),
  };
  writeFileSync(manifestPath(root), `${JSON.stringify(record)}\n`, {
    mode: 0o600,
  });
  return record;
};
export const currentBuild = (root) => {
  try {
    const record = JSON.parse(readFileSync(manifestPath(root), "utf8"));
    if (
      record.version !== 2 ||
      record.artifactDigest !== artifactFingerprint(root)
    )
      return null;
    if (
      existsSync(join(root, "apps/single-workspace/src/main.ts")) &&
      record.sourceDigest !== sourceFingerprint(root)
    )
      return null;
    return record;
  } catch {
    return null;
  }
};

export const databaseFingerprint = (databaseFile) =>
  createHash("sha256").update(resolve(databaseFile)).digest("hex");

export const readDaemonToken = (dataDir) => {
  if (typeof dataDir !== "string" || dataDir.length === 0) return null;
  const tokenPath = join(resolve(dataDir), "daemon.token");
  let fd;
  try {
    fd = openSync(
      tokenPath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      (process.getuid !== undefined && stat.uid !== process.getuid()) ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 256
    ) {
      return null;
    }
    const token = readFileSync(fd, "utf8").trim();
    return /^[a-f0-9]{64}$/u.test(token) ? token : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
};

export const readRuntime = async (url, databaseFile) => {
  try {
    const response = await fetch(new URL("/runtime", url), {
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    if (
      !response.ok ||
      !response.headers.get("content-type")?.startsWith("application/json")
    )
      return null;
    const info = await response.json();
    return info.product === "Arbor" &&
      info.protocolVersion === 1 &&
      Number.isSafeInteger(info.pid) &&
      info.pid > 1 &&
      typeof info.instanceId === "string" &&
      info.databaseFingerprint === databaseFingerprint(databaseFile)
      ? info
      : null;
  } catch {
    return null;
  }
};

/** Stop a recorded instance only. Linux's start tick disambiguates PID reuse,
 * including when a hung service cannot answer an HTTP probe. */
export const matchesManagedProcess = (
  record,
  info,
  daemon,
  platform = process.platform,
) => {
  if (!Number.isSafeInteger(record?.pid) || record.pid <= 1) return false;
  if (platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${record.pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z" || fields[0] === "X") return false;
      const start = fields[19];
      const argv = readFileSync(`/proc/${record.pid}/cmdline`, "utf8").split(
        "\0",
      );
      return (
        typeof record.processStart === "string" &&
        record.processStart === start &&
        argv[1] === daemon
      );
    } catch {
      return false;
    }
  }
  return (
    info !== null &&
    record.pid === info.pid &&
    record.instanceId === info.instanceId
  );
};

const flagValue = (argv, ...flags) => {
  for (const flag of flags) {
    const index = argv.indexOf(flag);
    if (index >= 0 && index + 1 < argv.length) return argv[index + 1];
    const prefix = `${flag}=`;
    const inline = argv.find((value) => value.startsWith(prefix));
    if (inline !== undefined) return inline.slice(prefix.length);
  }
  return undefined;
};

const nonEmpty = (value) =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const isFileDatabase = (value) =>
  value !== undefined &&
  value.length > 0 &&
  value !== ":memory:" &&
  !value.startsWith("file::memory:");

export const resolveUserRuntimeContext = ({
  root,
  argv = [],
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  projectRootOverride,
}) => {
  const cliDataDir = nonEmpty(flagValue(argv, "--data-dir"));
  const cliConfigFile = nonEmpty(flagValue(argv, "--config", "-c"));
  const cliProjectRoot =
    nonEmpty(projectRootOverride) ??
    nonEmpty(flagValue(argv, "--cd", "-C", "--project-root"));
  const envDataDir = nonEmpty(env.ARBOR_DATA_DIR);
  const envDatabaseFile = nonEmpty(env.ARBOR_DB);
  const envProjectRoot = nonEmpty(env.ARBOR_PROJECT_ROOT);
  if (
    cliDataDir === undefined &&
    envDataDir !== undefined &&
    isFileDatabase(envDatabaseFile) &&
    dirname(resolve(envDatabaseFile)) !== resolve(envDataDir)
  ) {
    const error = new Error(
      `Runtime context mismatch: ARBOR_DATA_DIR (${resolve(envDataDir)}) does not match dirname(ARBOR_DB) (${dirname(resolve(envDatabaseFile))})`,
    );
    error.code = "RUNTIME_CONTEXT_CONFLICT";
    error.exitCode = 5;
    throw error;
  }
  const dataDirectory = cliDataDir ?? envDataDir;
  const homeDirectory = nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE);
  const defaultUserDataRoot =
    platform === "win32"
      ? (nonEmpty(env.LOCALAPPDATA) ??
        nonEmpty(env.APPDATA) ??
        (homeDirectory === undefined
          ? resolve(root, ".arbor-user")
          : resolve(homeDirectory, "AppData", "Local")))
      : platform === "darwin"
        ? resolve(
            homeDirectory ?? resolve(root, ".arbor-user"),
            "Library",
            "Application Support",
          )
        : (nonEmpty(env.XDG_DATA_HOME) ??
          resolve(
            homeDirectory ?? resolve(root, ".arbor-user"),
            ".local",
            "share",
          ));
  const explicitDatabase =
    cliDataDir === undefined && isFileDatabase(envDatabaseFile)
      ? resolve(envDatabaseFile)
      : undefined;
  const explicitContext =
    dataDirectory !== undefined || explicitDatabase !== undefined;
  const databaseFromDataDirectory =
    dataDirectory !== undefined
      ? (explicitDatabase ?? resolve(dataDirectory, "arbor.db"))
      : undefined;
  let databaseFile;
  let legacyDataDirDetected = false;
  if (databaseFromDataDirectory !== undefined) {
    databaseFile = databaseFromDataDirectory;
  } else if (explicitDatabase !== undefined) {
    databaseFile = explicitDatabase;
  } else {
    const primaryDb = resolve(defaultUserDataRoot, "arbor", "arbor.db");
    const legacyDb = resolve(defaultUserDataRoot, "Arbor", "data", "arbor.db");
    const pickedDb = pickWithLegacyFallback(primaryDb, legacyDb);
    databaseFile = pickedDb.path;
    legacyDataDirDetected = pickedDb.isLegacy;
  }
  const dataDir = dirname(databaseFile);
  const xdgDataHome = explicitContext ? dataDir : resolve(defaultUserDataRoot);
  const explicitBlobDir = nonEmpty(env.ARBOR_BLOB_DIR);
  const blobDir =
    explicitBlobDir !== undefined
      ? resolve(explicitBlobDir)
      : pickWithLegacyFallback(
          resolve(dataDir, "blobs"),
          resolve(dataDir, ".blobs"),
        ).path;
  const explicitAuthorityDir = nonEmpty(env.ARBOR_SANDBOX_AUTHORITY_DIR);
  const sandboxAuthorityDir =
    explicitAuthorityDir !== undefined
      ? resolve(explicitAuthorityDir)
      : explicitContext
        ? resolve(dataDir, "sandbox-authority")
        : pickWithLegacyFallback(
            resolve(xdgDataHome, "arbor", "sandbox-authority"),
            resolve(xdgDataHome, "Arbor", "sandbox-authority"),
          ).path;
  const defaultConfigRoot =
    nonEmpty(env.XDG_CONFIG_HOME) ??
    resolve(homeDirectory ?? resolve(root, ".arbor-user"), ".config");
  const explicitConfigFile = cliConfigFile ?? nonEmpty(env.ARBOR_CONFIG);
  const defaultConfigDir = explicitContext
    ? dataDir
    : resolve(defaultConfigRoot, "arbor");
  const configFile =
    explicitConfigFile !== undefined
      ? resolve(cwd, explicitConfigFile)
      : pickWithLegacyFallback(
          resolve(defaultConfigDir, "config.json"),
          resolve(defaultConfigDir, "arbor.config.json"),
        ).path;
  const configDir = dirname(configFile);
  const servicesFile = pickWithLegacyFallback(
    resolve(configDir, "services.json"),
    resolve(configDir, "arbor.config.json.services.json"),
  ).path;
  const secretsDir = pickWithLegacyFallback(
    resolve(configDir, "secrets"),
    resolve(configDir, "arbor.config.json.secrets"),
  ).path;
  const explicitStateDir = nonEmpty(env.ARBOR_STATE_DIR);
  const defaultStateRoot =
    nonEmpty(env.XDG_STATE_HOME) ??
    resolve(homeDirectory ?? resolve(root, ".arbor-user"), ".local", "state");
  const stateDir =
    explicitStateDir !== undefined
      ? resolve(cwd, explicitStateDir)
      : explicitContext
        ? resolve(dataDir, "state")
        : resolve(defaultStateRoot, "arbor");
  const logsDir = resolve(stateDir, "logs");
  const defaultCacheRoot =
    nonEmpty(env.XDG_CACHE_HOME) ??
    resolve(homeDirectory ?? resolve(root, ".arbor-user"), ".cache");
  const cacheDir = explicitContext
    ? resolve(dataDir, "cache")
    : resolve(defaultCacheRoot, "arbor");
  const rawProjectRoot = cliProjectRoot ?? envProjectRoot;
  const projectRoot =
    rawProjectRoot !== undefined ? resolve(cwd, rawProjectRoot) : undefined;
  return {
    databaseFile,
    dataDir,
    xdgDataHome,
    blobDir,
    sandboxAuthorityDir,
    configFile,
    servicesFile,
    secretsDir,
    stateDir,
    logsDir,
    cacheDir,
    legacyDataDirDetected,
    ...(projectRoot !== undefined ? { projectRoot } : {}),
    envBindings: {
      ARBOR_DATA_DIR: dataDir,
      XDG_DATA_HOME: xdgDataHome,
      ARBOR_DB: databaseFile,
      ARBOR_BLOB_DIR: blobDir,
      ARBOR_SANDBOX_AUTHORITY_DIR: sandboxAuthorityDir,
      ARBOR_CONFIG: configFile,
      ARBOR_STATE_DIR: stateDir,
      ...(projectRoot !== undefined ? { ARBOR_PROJECT_ROOT: projectRoot } : {}),
    },
  };
};

export const isLoopbackCliHost = (raw) => {
  const norm = (raw ?? "127.0.0.1")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (norm === "" || norm === "localhost" || norm === "::1") return true;
  if (norm.startsWith("::ffff:")) return isLoopbackCliHost(norm.slice(7));
  const octets = norm.split(".");
  return (
    octets.length === 4 &&
    octets.every(
      (octet) => /^(0|[1-9][0-9]{0,2})$/u.test(octet) && Number(octet) <= 255,
    ) &&
    Number(octets[0]) === 127
  );
};

export const validateCliControlPlaneSecurity = (root, env = process.env) => {
  const rawUnauth = (env.ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK ?? "")
    .trim()
    .toLowerCase();
  if (rawUnauth === "1" || rawUnauth === "true") {
    const inProdBundle =
      existsSync(join(root, "RELEASE_MANIFEST.json")) ||
      env.ARBOR_PRODUCTION_BUNDLE === "1" ||
      env.NODE_ENV === "production";
    const inTestBuild =
      !inProdBundle &&
      (env.ARBOR_TEST_HARNESS === "1" ||
        env.NODE_ENV === "test" ||
        env.VITEST === "true");
    if (!inTestBuild) {
      return {
        ok: false,
        message:
          "arbor blocked: ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 is forbidden in production builds and release bundles.",
      };
    }
  }
  if (
    env.ARBOR_HTTP_HOST !== undefined &&
    !isLoopbackCliHost(env.ARBOR_HTTP_HOST)
  ) {
    return {
      ok: false,
      message: `Invalid ARBOR_HTTP_HOST "${env.ARBOR_HTTP_HOST}": control plane listener is restricted to loopback addresses.`,
    };
  }
  return { ok: true };
};

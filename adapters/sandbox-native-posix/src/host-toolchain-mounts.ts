import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { findHostSocketInDirectories } from "./host-mount-socket-guard.js";

export interface HostNodeToolchainPlan {
  readonly argvArgs: ReadonlyArray<string>;
  readonly pathPrefixes: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

const STANDARD_TOOLCHAIN_ROOTS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/usr/local",
] as const;

const SANDBOX_TOOLCHAIN_BIN = "/arbor/runtime/toolchain/bin";
const SANDBOX_TOOLCHAIN_LIB_NODE_MODULES =
  "/arbor/runtime/toolchain/lib/node_modules";
const SANDBOX_RUNTIME_BIN = "/arbor/runtime/bin";
const SANDBOX_PNPM_DIR = "/arbor/runtime/pnpm";
const SANDBOX_COREPACK_HOME = "/arbor/runtime/corepack";

const within = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
};

const safeCanonical = (targetPath: string): string | undefined => {
  try {
    return realpathSync.native(targetPath);
  } catch {
    return undefined;
  }
};

const forbiddenMountDirectories = (): ReadonlySet<string> => {
  const home = safeCanonical(homedir()) ?? homedir();
  const forbidden = new Set<string>([
    "/",
    "/home",
    "/root",
    "/etc",
    "/var",
    "/tmp",
    "/run",
    "/dev",
    "/proc",
    "/sys",
    home,
    join(home, ".local"),
    join(home, ".local", "bin"),
    join(home, ".local", "share"),
    join(home, ".cache"),
    join(home, ".config"),
    join(home, ".ssh"),
    join(home, ".gnupg"),
    join(home, ".aws"),
  ]);
  return forbidden;
};

const SENSITIVE_PATH_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".config",
  "secrets",
]);

const isSafeReadOnlyToolchainDirectory = (dirPath: string): boolean => {
  if (!isAbsolute(dirPath) || dirPath.includes("\0")) return false;
  const canonical = safeCanonical(dirPath);
  if (canonical === undefined || canonical !== dirPath) return false;
  if (forbiddenMountDirectories().has(canonical)) return false;
  const segments = canonical.split(sep);
  if (segments.some((seg) => SENSITIVE_PATH_SEGMENTS.has(seg))) return false;
  try {
    const st = lstatSync(canonical);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  return (
    findHostSocketInDirectories([canonical], {
      failClosedOnUnreadable: true,
    }) === undefined
  );
};

const isUnderStandardToolchainRoots = (targetPath: string): boolean =>
  STANDARD_TOOLCHAIN_ROOTS.some((root) => within(root, targetPath));

const findHostPnpmExecutable = (
  nodeBinDir: string,
  hostPathEnv: string | undefined,
): string | undefined => {
  const candidates: string[] = [join(nodeBinDir, "pnpm")];
  if (typeof hostPathEnv === "string" && hostPathEnv.length > 0) {
    for (const entry of hostPathEnv.split(":")) {
      const trimmed = entry.trim();
      if (trimmed.length === 0 || !isAbsolute(trimmed)) continue;
      candidates.push(join(trimmed, "pnpm"));
    }
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const real = safeCanonical(candidate);
    if (real === undefined) continue;
    try {
      const st = lstatSync(real);
      if (st.isFile() && !st.isSymbolicLink()) {
        return real;
      }
    } catch {
      // Ignore unreadable candidates.
    }
  }
  return undefined;
};

const resolveCorepackCacheDirectory = (
  hostEnv: NodeJS.ProcessEnv,
): string | undefined => {
  const explicit = hostEnv.COREPACK_HOME?.trim();
  const xdgCache = hostEnv.XDG_CACHE_HOME?.trim();
  const candidates = [
    ...(explicit !== undefined && explicit.length > 0 ? [explicit] : []),
    ...(xdgCache !== undefined && xdgCache.length > 0
      ? [join(xdgCache, "node", "corepack")]
      : []),
    join(homedir(), ".cache", "node", "corepack"),
  ];
  for (const candidate of candidates) {
    const canonical = safeCanonical(candidate);
    if (canonical === undefined) continue;
    if (isSafeReadOnlyToolchainDirectory(canonical)) {
      return canonical;
    }
  }
  return undefined;
};

/**
 * Safely resolve read-only bind mounts for the host daemon's Node / corepack /
 * pnpm toolchain so isolated bwrap sandboxes (verification, terminal, shell)
 * run the same Node version and pnpm as the host without ever mounting user
 * home directories, credentials, or sockets.
 */
export const resolveHostNodeToolchainMounts = (options?: {
  readonly execPath?: string;
  readonly hostEnv?: NodeJS.ProcessEnv;
}): HostNodeToolchainPlan => {
  const execPath = options?.execPath ?? process.execPath;
  const hostEnv = options?.hostEnv ?? process.env;
  const hostNodeReal = safeCanonical(execPath);
  if (hostNodeReal === undefined) {
    return { argvArgs: [], pathPrefixes: [], env: {} };
  }

  const argvArgs: string[] = [];
  const pathPrefixes: string[] = [];
  const env: Record<string, string> = {};
  let hasRuntimeBinDir = false;
  const ensureRuntimeBinDir = (): void => {
    if (!hasRuntimeBinDir) {
      argvArgs.push("--dir", SANDBOX_RUNTIME_BIN);
      hasRuntimeBinDir = true;
    }
  };

  const nodeBinDir = dirname(hostNodeReal);
  let mountedNodeLibModulesHost: string | undefined;
  let mountedNodeBin = false;

  if (
    !isUnderStandardToolchainRoots(nodeBinDir) &&
    isSafeReadOnlyToolchainDirectory(nodeBinDir)
  ) {
    argvArgs.push(
      "--dir",
      "/arbor/runtime/toolchain",
      "--ro-bind",
      nodeBinDir,
      SANDBOX_TOOLCHAIN_BIN,
    );
    mountedNodeBin = true;
    if (basename(nodeBinDir) === "bin") {
      const candidateLibModules = safeCanonical(
        join(dirname(nodeBinDir), "lib", "node_modules"),
      );
      if (
        candidateLibModules !== undefined &&
        isSafeReadOnlyToolchainDirectory(candidateLibModules)
      ) {
        argvArgs.push(
          "--dir",
          "/arbor/runtime/toolchain/lib",
          "--ro-bind",
          candidateLibModules,
          SANDBOX_TOOLCHAIN_LIB_NODE_MODULES,
        );
        mountedNodeLibModulesHost = candidateLibModules;
      }
    }
    pathPrefixes.push(SANDBOX_TOOLCHAIN_BIN);
  }

  const hostPnpmReal = findHostPnpmExecutable(nodeBinDir, hostEnv.PATH);
  if (hostPnpmReal !== undefined) {
    const pnpmAlreadyInMountedBin =
      mountedNodeBin &&
      existsSync(join(nodeBinDir, "pnpm")) &&
      (within(nodeBinDir, hostPnpmReal) ||
        (mountedNodeLibModulesHost !== undefined &&
          within(mountedNodeLibModulesHost, hostPnpmReal)));
    const pnpmInStandardRoots = isUnderStandardToolchainRoots(hostPnpmReal);

    if (!pnpmAlreadyInMountedBin && !pnpmInStandardRoots) {
      if (
        mountedNodeLibModulesHost !== undefined &&
        within(mountedNodeLibModulesHost, hostPnpmReal)
      ) {
        const rel = relative(mountedNodeLibModulesHost, hostPnpmReal)
          .split(sep)
          .join("/");
        ensureRuntimeBinDir();
        argvArgs.push(
          "--symlink",
          `${SANDBOX_TOOLCHAIN_LIB_NODE_MODULES}/${rel}`,
          `${SANDBOX_RUNTIME_BIN}/pnpm`,
        );
        pathPrefixes.unshift(SANDBOX_RUNTIME_BIN);
      } else {
        const pnpmDir = dirname(hostPnpmReal);
        const pnpmDirName = basename(pnpmDir);
        const isDedicatedPnpmDir =
          (pnpmDirName === "pnpm" ||
            pnpmDirName === "dist" ||
            pnpmDirName === "bin") &&
          isSafeReadOnlyToolchainDirectory(pnpmDir);
        if (isDedicatedPnpmDir) {
          ensureRuntimeBinDir();
          argvArgs.push(
            "--ro-bind",
            pnpmDir,
            SANDBOX_PNPM_DIR,
            "--symlink",
            `${SANDBOX_PNPM_DIR}/${basename(hostPnpmReal)}`,
            `${SANDBOX_RUNTIME_BIN}/pnpm`,
          );
          pathPrefixes.unshift(SANDBOX_RUNTIME_BIN);
        } else if (!forbiddenMountDirectories().has(pnpmDir)) {
          ensureRuntimeBinDir();
          argvArgs.push(
            "--ro-bind",
            hostPnpmReal,
            `${SANDBOX_RUNTIME_BIN}/pnpm`,
          );
          pathPrefixes.unshift(SANDBOX_RUNTIME_BIN);
        }
      }
    }

    if (hostPnpmReal.split(sep).includes("corepack")) {
      const corepackCacheDir = resolveCorepackCacheDirectory(hostEnv);
      if (corepackCacheDir !== undefined) {
        argvArgs.push("--ro-bind", corepackCacheDir, SANDBOX_COREPACK_HOME);
        env.COREPACK_HOME = SANDBOX_COREPACK_HOME;
        env.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
      }
    }
  }

  return {
    argvArgs,
    pathPrefixes: [...new Set(pathPrefixes)],
    env,
  };
};

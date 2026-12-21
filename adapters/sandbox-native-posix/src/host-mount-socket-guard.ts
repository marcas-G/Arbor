import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

export const DEFAULT_HOST_SOCKET_SCAN_MAX_DEPTH = 16;
export const DEFAULT_HOST_SOCKET_SCAN_MAX_ENTRIES = 4096;

export interface HostSocketScanOptions {
  readonly failClosedOnUnreadable: boolean;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
}

const SAFE_EXTRA_SOCKET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}\.sock$/u;
const ALLOWED_GIT_FSMONITOR_SOCKET_NAME =
  /^(?:git-)?fsmonitor--daemon(?:\.(?:ipc|sock))?$/u;

export const isAllowedGitFsmonitorSocket = (socketPath: string): boolean =>
  ALLOWED_GIT_FSMONITOR_SOCKET_NAME.test(basename(socketPath));

/**
 * Bounded breadth-first scan of directories for pre-existing Unix domain
 * sockets (S_IFSOCK) without following symlinks outside the scanned tree.
 * Ignores benign `git-fsmonitor--daemon` IPC sockets and bounds depth/entries
 * so large repositories or deep trees cannot hang the event loop.
 */
export const findHostSocketInDirectories = (
  directories: ReadonlyArray<string>,
  options: HostSocketScanOptions,
): string | undefined => {
  const maxDepth = Math.max(
    0,
    options.maxDepth ?? DEFAULT_HOST_SOCKET_SCAN_MAX_DEPTH,
  );
  const maxEntries = Math.max(
    1,
    options.maxEntries ?? DEFAULT_HOST_SOCKET_SCAN_MAX_ENTRIES,
  );
  const queue: Array<{ readonly dir: string; readonly depth: number }> =
    directories.map((dir) => ({ dir, depth: 0 }));
  let cursor = 0;
  let visitedEntries = 0;

  while (cursor < queue.length && visitedEntries < maxEntries) {
    const current = queue[cursor] as {
      readonly dir: string;
      readonly depth: number;
    };
    cursor += 1;
    let entries: Dirent[];
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (
        !options.failClosedOnUnreadable &&
        (code === "ENOENT" || code === "EACCES")
      ) {
        continue;
      }
      return current.dir;
    }
    for (const entry of entries) {
      if (visitedEntries >= maxEntries) {
        break;
      }
      visitedEntries += 1;
      const entryPath = join(current.dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isSocket()) {
        if (isAllowedGitFsmonitorSocket(entryPath)) continue;
        return entryPath;
      }
      if (entry.isDirectory()) {
        if (current.depth < maxDepth) {
          queue.push({ dir: entryPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (
        !entry.isFile() &&
        !entry.isFIFO() &&
        !entry.isBlockDevice() &&
        !entry.isCharacterDevice()
      ) {
        try {
          const stat = lstatSync(entryPath);
          if (stat.isSymbolicLink()) continue;
          if (stat.isSocket()) {
            if (isAllowedGitFsmonitorSocket(entryPath)) continue;
            return entryPath;
          }
          if (stat.isDirectory() && current.depth < maxDepth) {
            queue.push({ dir: entryPath, depth: current.depth + 1 });
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (
            !options.failClosedOnUnreadable &&
            (code === "ENOENT" || code === "EACCES")
          ) {
            continue;
          }
          return entryPath;
        }
      }
    }
  }
  return undefined;
};

/**
 * Validate declared extra sockets in the broker socket directory.
 */
export const validateBrokerExtraSockets = (binding: {
  readonly socketDirectory: string;
  readonly extraSocketNames?: ReadonlyArray<string>;
}): boolean => {
  const extraNames = binding.extraSocketNames ?? [];
  const allowedNames = new Set<string>(["egress.sock"]);
  for (const name of extraNames) {
    if (name === "egress.sock" || !SAFE_EXTRA_SOCKET_NAME.test(name)) {
      return false;
    }
    const fullPath = resolve(binding.socketDirectory, name);
    if (
      realpathSync.native(fullPath) !== fullPath ||
      !lstatSync(fullPath).isSocket()
    ) {
      return false;
    }
    allowedNames.add(name);
  }
  return !readdirSync(binding.socketDirectory).some(
    (name) => !allowedNames.has(name),
  );
};

const immutableToolchainSubtrees = [
  "/etc/alternatives",
  "/etc/ssl",
  "/etc/pki",
  "/etc/ca-certificates",
] as const;

/** Check read-only admitted host mounts (fail-closed) and read-only host config
 * subtrees. Writable workspace mounts are intentionally excluded so stray
 * sockets or unreadable subdirectories inside a project tree never block
 * `shell` execution with a synchronous full-workspace crawl. */
export const findHostSocketInMounts = (
  roots: ReadonlyArray<{
    readonly root: string;
    readonly access?: "ReadOnly" | "ReadWrite";
  }>,
): string | undefined =>
  findHostSocketInDirectories(
    roots
      .filter((entry) => entry.access !== "ReadWrite")
      .map((entry) => entry.root),
    { failClosedOnUnreadable: true },
  ) ??
  findHostSocketInDirectories(immutableToolchainSubtrees, {
    failClosedOnUnreadable: false,
  });

const CANONICAL_HOST_NAME =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/u;

/** Build proxy and optional per-project non-MITM Git Smart HTTP bridge environment variables. */
export const brokerEnvironmentVariables = (
  broker: {
    readonly proxyPort: number;
    readonly gitProxyPort?: number;
    readonly gitProxyHosts?: ReadonlyArray<string>;
  },
  protocol: "V1" | "V2",
): Readonly<Record<string, string>> => {
  const proxyUrl = `http://127.0.0.1:${broker.proxyPort}`;
  const base: Record<string, string> = {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    // Keep loopback traffic local inside the isolated --unshare-net namespace.
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
  };
  if (protocol === "V1") {
    base.CURL_CA_BUNDLE = "/arbor/runtime/network-authority.pem";
    base.SSL_CERT_FILE = "/arbor/runtime/network-authority.pem";
    base.NODE_EXTRA_CA_CERTS = "/arbor/runtime/network-authority.pem";
    base.GIT_SSL_CAINFO = "/arbor/runtime/network-authority.pem";
    base.REQUESTS_CA_BUNDLE = "/arbor/runtime/network-authority.pem";
  } else if (
    broker.gitProxyPort !== undefined &&
    Number.isInteger(broker.gitProxyPort) &&
    broker.gitProxyPort > 0 &&
    broker.gitProxyPort <= 65535 &&
    broker.gitProxyHosts !== undefined &&
    broker.gitProxyHosts.length > 0
  ) {
    const safeHosts = broker.gitProxyHosts.filter((host) =>
      CANONICAL_HOST_NAME.test(host),
    );
    if (safeHosts.length > 0) {
      base.GIT_TERMINAL_PROMPT = "0";
      const gitConfigs: Array<readonly [string, string]> = [
        [`http.http://127.0.0.1:${broker.gitProxyPort}/.proxy`, ""],
      ];
      for (const host of safeHosts) {
        gitConfigs.push([
          `url.http://127.0.0.1:${broker.gitProxyPort}/${host}/.insteadOf`,
          `https://${host}/`,
        ]);
      }
      base.GIT_CONFIG_COUNT = String(gitConfigs.length);
      for (let i = 0; i < gitConfigs.length; i += 1) {
        const entry = gitConfigs[i];
        if (entry === undefined) continue;
        base[`GIT_CONFIG_KEY_${i}`] = entry[0];
        base[`GIT_CONFIG_VALUE_${i}`] = entry[1];
      }
    }
  }
  return base;
};

export const SANDBOX_SSH_AGENT_SOCKET_PATH = "/run/arbor-ssh-agent.sock";
export const SANDBOX_SSH_KNOWN_HOSTS_PATH = "/tmp/.ssh/known_hosts";

export const HOST_NETWORK_PROXY_ENV_NAMES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

const hostDnsResolverFiles = [
  "/etc/resolv.conf",
  "/etc/nsswitch.conf",
] as const;

/**
 * Resolve host proxy environment variables for `Enabled` host-network mode,
 * passing through only standard proxy variables with valid non-NUL values.
 */
export const hostNetworkProxyEnvironmentVariables = (
  ambientEnvironment: NodeJS.ProcessEnv,
): Readonly<Record<string, string>> => {
  const result: Record<string, string> = {};
  for (const name of HOST_NETWORK_PROXY_ENV_NAMES) {
    const value = ambientEnvironment[name];
    if (
      typeof value === "string" &&
      value.length > 0 &&
      !value.includes("\0")
    ) {
      result[name] = value;
    }
  }
  return result;
};

/**
 * Resolve an explicitly authorized host `SSH_AUTH_SOCK` Unix domain socket when
 * `sshAgentForwarding === true`. Never throws and never accepts non-sockets.
 */
export const resolveAuthorizedSshAgentSocket = (
  ambientEnvironment: NodeJS.ProcessEnv,
): string | undefined => {
  const raw = ambientEnvironment.SSH_AUTH_SOCK;
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.includes("\0") ||
    !isAbsolute(raw)
  ) {
    return undefined;
  }
  try {
    const canonical = realpathSync.native(raw);
    return lstatSync(canonical).isSocket() ? canonical : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Resolve only the host user's `~/.ssh/known_hosts` regular file for read-only
 * mounting when `sshAgentForwarding === true`. Private keys (`~/.ssh/id_*`)
 * are never mounted.
 */
export const resolveReadOnlyKnownHostsFile = (
  ambientEnvironment: NodeJS.ProcessEnv,
): string | undefined => {
  const hostHome = ambientEnvironment.HOME;
  if (
    typeof hostHome !== "string" ||
    hostHome.length === 0 ||
    hostHome.includes("\0") ||
    !isAbsolute(hostHome)
  ) {
    return undefined;
  }
  try {
    const candidate = resolve(hostHome, ".ssh", "known_hosts");
    const canonical = realpathSync.native(candidate);
    return lstatSync(canonical).isFile() ? canonical : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Resolve host DNS resolver config files (`/etc/resolv.conf`,
 * `/etc/nsswitch.conf`) as canonical regular files for `Enabled` host-network
 * mode. Follows symlinks (such as systemd-resolved stub-resolv.conf) safely
 * while refusing non-regular files.
 */
export const resolveHostDnsConfigMounts = (): ReadonlyArray<{
  readonly hostPath: string;
  readonly sandboxPath: string;
}> => {
  const mounts: Array<{
    readonly hostPath: string;
    readonly sandboxPath: string;
  }> = [];
  for (const sandboxPath of hostDnsResolverFiles) {
    try {
      const canonical = realpathSync.native(sandboxPath);
      if (lstatSync(canonical).isFile()) {
        mounts.push({ hostPath: canonical, sandboxPath });
      }
    } catch {
      // Optional host file absent or unreadable.
    }
  }
  return mounts;
};

/**
 * Append read-only `bwrap` mounts for an explicitly authorized SSH agent socket
 * and `~/.ssh/known_hosts` regular file. Callers must gate this strictly on
 * `sshAgentForwarding === true` (and never for independent verification).
 */
export const appendAuthorizedSshAgentMounts = (
  argv: string[],
  ambientEnvironment: NodeJS.ProcessEnv,
): string | undefined => {
  const authorizedSshAgentSocket =
    resolveAuthorizedSshAgentSocket(ambientEnvironment);
  if (authorizedSshAgentSocket !== undefined) {
    argv.push(
      "--ro-bind",
      authorizedSshAgentSocket,
      SANDBOX_SSH_AGENT_SOCKET_PATH,
    );
  }
  const knownHostsFile = resolveReadOnlyKnownHostsFile(ambientEnvironment);
  if (knownHostsFile !== undefined) {
    argv.push(
      "--dir",
      "/tmp/.ssh",
      "--ro-bind",
      knownHostsFile,
      SANDBOX_SSH_KNOWN_HOSTS_PATH,
    );
  }
  return authorizedSshAgentSocket;
};

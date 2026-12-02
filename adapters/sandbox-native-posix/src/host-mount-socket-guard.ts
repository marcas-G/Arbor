import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export interface HostSocketScanOptions {
  readonly failClosedOnUnreadable: boolean;
}

const SAFE_EXTRA_SOCKET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}\.sock$/u;

/**
 * Recursively scan directories for pre-existing Unix domain sockets (S_IFSOCK)
 * without following symlinks outside the scanned tree.
 */
export const findHostSocketInDirectories = (
  directories: ReadonlyArray<string>,
  options: HostSocketScanOptions,
): string | undefined => {
  const stack: string[] = [...directories];
  while (stack.length > 0) {
    const currentDir = stack.pop() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (
        !options.failClosedOnUnreadable &&
        (code === "ENOENT" || code === "EACCES")
      ) {
        continue;
      }
      return currentDir;
    }
    for (const entry of entries) {
      const entryPath = join(currentDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isSocket()) return entryPath;
      if (entry.isDirectory()) {
        stack.push(entryPath);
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
          if (stat.isSocket()) return entryPath;
          if (stat.isDirectory()) stack.push(entryPath);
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
 * Validate declared extra sockets in the broker socket directory and optional
 * read-only git credential helper path.
 */
export const validateBrokerExtraSockets = (binding: {
  readonly socketDirectory: string;
  readonly extraSocketNames?: ReadonlyArray<string>;
  readonly gitCredentialHelperPath?: string;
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
  const helperPath = binding.gitCredentialHelperPath;
  if (helperPath !== undefined) {
    if (
      !isAbsolute(helperPath) ||
      realpathSync.native(helperPath) !== helperPath ||
      !lstatSync(helperPath).isFile()
    ) {
      return false;
    }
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

/** Build proxy and optional per-project git credential environment variables. */
export const brokerEnvironmentVariables = (
  broker: {
    readonly proxyPort: number;
    readonly gitCredentialHelperPath?: string;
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
    NO_PROXY: "",
    no_proxy: "",
  };
  if (protocol === "V1") {
    base.CURL_CA_BUNDLE = "/arbor/runtime/network-authority.pem";
    base.SSL_CERT_FILE = "/arbor/runtime/network-authority.pem";
    base.NODE_EXTRA_CA_CERTS = "/arbor/runtime/network-authority.pem";
    base.GIT_SSL_CAINFO = "/arbor/runtime/network-authority.pem";
    base.REQUESTS_CA_BUNDLE = "/arbor/runtime/network-authority.pem";
  } else if (broker.gitCredentialHelperPath !== undefined) {
    base.GIT_TERMINAL_PROMPT = "0";
    base.GIT_CONFIG_COUNT = "1";
    base.GIT_CONFIG_KEY_0 = "credential.helper";
    base.GIT_CONFIG_VALUE_0 =
      "!/arbor/runtime/node /arbor/runtime/git-credential-helper.mjs";
  }
  return base;
};

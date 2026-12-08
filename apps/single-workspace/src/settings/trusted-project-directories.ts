import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type TrustedProjectDirectoryErrorCode =
  | "invalid-path"
  | "not-found"
  | "not-directory"
  | "sensitive-directory"
  | "registry-unavailable";

export class TrustedProjectDirectoryError extends Error {
  constructor(readonly code: TrustedProjectDirectoryErrorCode) {
    super(code);
  }
}

export interface TrustedProjectDirectories {
  readonly registryPath: string;
  readonly list: () => ReadonlyArray<string>;
  readonly isTrusted: (directoryPath: string) => boolean;
  readonly trust: (directoryPath: string) => {
    readonly path: string;
    readonly trustedRoots: ReadonlyArray<string>;
  };
  readonly revoke: (directoryPath: string) => {
    readonly path: string;
    readonly trustedRoots: ReadonlyArray<string>;
  };
}

const MAX_TRUST_FILE_BYTES = 1024 * 1024;

const isContainedWithin = (root: string, target: string): boolean => {
  if (root === target) return true;
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return target.startsWith(prefix);
};

const safeRealpathOrResolved = (input: string): string => {
  try {
    return realpathSync(input);
  } catch {
    return resolve(input);
  }
};

const builtInSensitiveRoots = (): ReadonlyArray<string> => {
  const home = homedir();
  const candidates = [
    "/etc",
    "/proc",
    "/sys",
    "/dev",
    "/boot",
    "/root",
    ...(home.length > 0
      ? [
          join(home, ".ssh"),
          join(home, ".gnupg"),
          join(home, ".aws"),
          join(home, ".kube"),
          join(home, ".config", "gcloud"),
        ]
      : []),
  ];
  const roots = new Set<string>();
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    roots.add(resolved);
    roots.add(safeRealpathOrResolved(resolved));
  }
  return [...roots];
};

/** Reject system/credential host directories and the Arbor runtime data directory itself. */
export const isSensitiveHostDirectory = (
  directoryPath: string,
  extraDeniedRoots: ReadonlyArray<string> = [],
): boolean => {
  const canonical = safeRealpathOrResolved(directoryPath);
  if (canonical === "/") {
    return true;
  }
  const denied = new Set<string>(builtInSensitiveRoots());
  for (const extra of extraDeniedRoots) {
    if (extra.trim().length === 0) continue;
    const resolved = resolve(extra);
    denied.add(resolved);
    denied.add(safeRealpathOrResolved(resolved));
  }
  for (const root of denied) {
    if (root === "/") continue;
    if (isContainedWithin(root, canonical)) {
      return true;
    }
  }
  return false;
};

export const expandAndValidateDirectoryInput = (input: string): string => {
  const home = homedir();
  const expanded =
    input === "~"
      ? home
      : input.startsWith("~/") || input.startsWith("~\\")
        ? join(home, input.slice(2))
        : input;
  if (
    expanded.length === 0 ||
    expanded.length > 4096 ||
    /\p{Cc}/u.test(expanded) ||
    !isAbsolute(expanded)
  ) {
    throw new TrustedProjectDirectoryError("invalid-path");
  }
  return resolve(expanded);
};

export const resolveTrustedProjectDirectoriesPath = (
  databaseFile?: string,
): string | undefined => {
  if (
    databaseFile === undefined ||
    databaseFile.length === 0 ||
    databaseFile === ":memory:" ||
    databaseFile.startsWith("file::memory:")
  ) {
    return undefined;
  }
  return join(dirname(resolve(databaseFile)), "trusted-workspaces.json");
};

const readTrustedRootsFile = (registryPath: string): ReadonlyArray<string> => {
  let fd: number;
  try {
    fd = openSync(
      registryPath,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw new TrustedProjectDirectoryError("registry-unavailable");
  }
  let raw: string;
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      (process.getuid !== undefined && stat.uid !== process.getuid()) ||
      (stat.mode & 0o022) !== 0 ||
      stat.size > MAX_TRUST_FILE_BYTES
    ) {
      throw new TrustedProjectDirectoryError("registry-unavailable");
    }
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null
      ? ((
          parsed as {
            readonly trustedRoots?: unknown;
            readonly directories?: unknown;
          }
        ).trustedRoots ??
        (parsed as { readonly directories?: unknown }).directories)
      : undefined;
  if (!Array.isArray(list)) {
    return [];
  }
  return list.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.trim().length > 0 && isAbsolute(entry),
  );
};

const writeTrustedRootsFileAtomic = (
  registryPath: string,
  trustedRoots: ReadonlyArray<string>,
): void => {
  const dir = dirname(registryPath);
  const temporary = join(dir, `.trusted-workspaces.${randomUUID()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(
        fd,
        `${JSON.stringify({ version: 1, trustedRoots }, null, 2)}\n`,
        "utf8",
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, registryPath);
    if (process.platform !== "win32") {
      const dirFd = openSync(dir, "r");
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    if (error instanceof TrustedProjectDirectoryError) throw error;
    throw new TrustedProjectDirectoryError("registry-unavailable");
  }
};

export const makeTrustedProjectDirectories = (options: {
  readonly registryPath: string;
  readonly deniedRoots?: ReadonlyArray<string>;
}): TrustedProjectDirectories => {
  const registryPath = resolve(options.registryPath);
  const deniedRoots = options.deniedRoots ?? [];

  const loadNormalized = (): ReadonlyArray<string> => {
    const rawRoots = readTrustedRootsFile(registryPath);
    const unique = new Set<string>();
    for (const root of rawRoots) {
      const normalized = safeRealpathOrResolved(root);
      if (!isSensitiveHostDirectory(normalized, deniedRoots)) {
        unique.add(normalized);
      }
    }
    return [...unique].sort();
  };

  const canonicalExistingDirectory = (input: string): string => {
    const resolved = expandAndValidateDirectoryInput(input);
    let canonical: string;
    try {
      canonical = realpathSync(resolved);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new TrustedProjectDirectoryError(
        code === "ENOTDIR" ? "not-directory" : "not-found",
      );
    }
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(canonical);
    } catch {
      throw new TrustedProjectDirectoryError("not-found");
    }
    if (!st.isDirectory()) {
      throw new TrustedProjectDirectoryError("not-directory");
    }
    if (isSensitiveHostDirectory(canonical, deniedRoots)) {
      throw new TrustedProjectDirectoryError("sensitive-directory");
    }
    return canonical;
  };

  return {
    registryPath,
    list: () => loadNormalized(),
    isTrusted: (directoryPath) => {
      try {
        const target = canonicalExistingDirectory(directoryPath);
        return loadNormalized().some((root) => isContainedWithin(root, target));
      } catch {
        return false;
      }
    },
    trust: (directoryPath) => {
      const canonical = canonicalExistingDirectory(directoryPath);
      const next = new Set(loadNormalized());
      next.add(canonical);
      const trustedRoots = [...next].sort();
      writeTrustedRootsFileAtomic(registryPath, trustedRoots);
      return { path: canonical, trustedRoots };
    },
    revoke: (directoryPath) => {
      const resolved = expandAndValidateDirectoryInput(directoryPath);
      const canonical = safeRealpathOrResolved(resolved);
      const current = loadNormalized();
      const trustedRoots = current.filter(
        (root) => root !== canonical && root !== resolved,
      );
      if (trustedRoots.length !== current.length) {
        writeTrustedRootsFileAtomic(registryPath, trustedRoots);
      }
      return { path: canonical, trustedRoots };
    },
  };
};

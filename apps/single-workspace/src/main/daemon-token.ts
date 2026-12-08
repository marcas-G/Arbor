import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const DAEMON_TOKEN_PATTERN = /^[a-f0-9]{64}$/u;
const MAX_DAEMON_TOKEN_BYTES = 256;

export const isValidDaemonToken = (value: string): boolean =>
  DAEMON_TOKEN_PATTERN.test(value);

export const resolveDaemonTokenPath = (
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
  return join(dirname(resolve(databaseFile)), "daemon.token");
};

export const readDaemonTokenFile = (dataDir: string): string | null => {
  const tokenPath = join(resolve(dataDir), "daemon.token");
  let fd: number;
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
      stat.size > MAX_DAEMON_TOKEN_BYTES
    ) {
      return null;
    }
    const candidate = readFileSync(fd, "utf8").trim();
    return isValidDaemonToken(candidate) ? candidate : null;
  } finally {
    closeSync(fd);
  }
};

const writeDaemonTokenAtomic = (tokenPath: string, token: string): void => {
  const dir = dirname(tokenPath);
  const temporary = join(dir, `.daemon.token.${randomUUID()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, `${token}\n`, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, tokenPath);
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
    throw error;
  }
};

export interface EphemeralDaemonTokenHandle {
  readonly token: string;
  readonly tokenPath: string | undefined;
  readonly cleanup: () => void;
}

export const issueEphemeralDaemonToken = (
  databaseFile?: string,
  existingToken?: string,
): EphemeralDaemonTokenHandle => {
  const trimmedExisting = existingToken?.trim();
  const token =
    trimmedExisting !== undefined && isValidDaemonToken(trimmedExisting)
      ? trimmedExisting
      : randomBytes(32).toString("hex");
  const tokenPath = resolveDaemonTokenPath(databaseFile);
  if (tokenPath !== undefined) {
    writeDaemonTokenAtomic(tokenPath, token);
  }
  return {
    token,
    tokenPath,
    cleanup: () => {
      if (tokenPath === undefined) return;
      try {
        const current = readDaemonTokenFile(dirname(tokenPath));
        if (current === token) {
          unlinkSync(tokenPath);
        }
      } catch {
        // Ignore already removed token files during shutdown.
      }
    },
  };
};

export const removeStaleDaemonTokenFile = (databaseFile?: string): void => {
  const tokenPath = resolveDaemonTokenPath(databaseFile);
  if (tokenPath === undefined) return;
  try {
    unlinkSync(tokenPath);
  } catch {
    // Ignore absent or concurrently removed token files.
  }
};

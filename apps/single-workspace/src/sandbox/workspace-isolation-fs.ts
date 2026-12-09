import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { sha256Hex } from "@arbor/ports";

export const COPY_IGNORED_ENTRIES = new Set([
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  "coverage",
  ".cache",
  ".turbo",
  ".parcel-cache",
]);

export const IGNORED_SOURCE_ENTRIES = new Set([
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".eggs",
  ...COPY_IGNORED_ENTRIES,
]);

export interface IndexedFileEntry {
  readonly absPath: string;
  readonly size: number;
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
}

const STREAM_CHUNK_BYTES = 3 * 21_845; // 65535 bytes (exact multiple of 3 for base64 streaming)

export const isCopyIgnoredRelativePath = (relPath: string): boolean => {
  if (relPath.length === 0) return false;
  if (relPath.endsWith(".tsbuildinfo")) return true;
  const normalized = relPath.replaceAll("\\", "/");
  if (
    normalized === ".git/worktrees" ||
    normalized.startsWith(".git/worktrees/")
  ) {
    return true;
  }
  return normalized
    .split("/")
    .some((segment) => COPY_IGNORED_ENTRIES.has(segment));
};

export const isSourceIgnoredRelativePath = (relPath: string): boolean => {
  if (relPath.length === 0) return false;
  return relPath
    .replaceAll("\\", "/")
    .split("/")
    .some((segment) => IGNORED_SOURCE_ENTRIES.has(segment));
};

export const isContainedWithin = (
  rootReal: string,
  targetReal: string,
): boolean => {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export const safeRealpath = (targetPath: string): string | undefined => {
  try {
    return realpathSync(targetPath);
  } catch {
    return undefined;
  }
};

export const hasSymlinkSegmentUnder = (
  rootReal: string,
  targetPath: string,
): boolean => {
  const rel = relative(rootReal, targetPath);
  if (rel.startsWith("..") || isAbsolute(rel)) return true;
  if (rel === "") return false;
  let current = rootReal;
  for (const segment of rel.split("/")) {
    if (segment.length === 0) continue;
    current = join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      return true;
    }
  }
  return false;
};

export const collectFileIndex = (
  rootDir: string,
  excludedAbsPrefix?: string,
): Map<string, IndexedFileEntry> => {
  const files = new Map<string, IndexedFileEntry>();
  const rootReal = safeRealpath(rootDir);
  if (rootReal === undefined) return files;
  const excludedReal =
    excludedAbsPrefix !== undefined
      ? (safeRealpath(excludedAbsPrefix) ?? resolve(excludedAbsPrefix))
      : undefined;

  const walk = (absDir: string, relPrefix: string): void => {
    const entries = (() => {
      try {
        return readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
      } catch {
        return [];
      }
    })();
    for (const entry of entries) {
      if (IGNORED_SOURCE_ENTRIES.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const absPath = join(absDir, entry.name);
      const absReal = safeRealpath(absPath);
      if (absReal === undefined || !isContainedWithin(rootReal, absReal)) {
        continue;
      }
      if (
        excludedReal !== undefined &&
        isContainedWithin(excludedReal, absReal)
      ) {
        continue;
      }
      const relPath =
        relPrefix.length === 0 ? entry.name : posix.join(relPrefix, entry.name);
      if (entry.isDirectory()) {
        walk(absReal, relPath);
      } else if (entry.isFile()) {
        try {
          const st = lstatSync(absReal);
          if (!st.isFile()) continue;
          files.set(relPath, {
            absPath: absReal,
            size: st.size,
            dev: st.dev,
            ino: st.ino,
            mode: st.mode & 0o777,
          });
        } catch {
          // Ignore disappeared or unreadable files during indexing.
        }
      }
    }
  };

  walk(rootReal, "");
  return files;
};

const computeBase64ContentSha256 = (absPath: string): string => {
  const fd = openSync(
    absPath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    if (!fstatSync(fd).isFile()) return sha256Hex("");
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    while (true) {
      const read = readSync(fd, buf, 0, STREAM_CHUNK_BYTES, null);
      if (read === 0) break;
      // Chunk size is a multiple of 3 so intermediate base64 chunks concatenate identically.
      hash.update(buf.subarray(0, read).toString("base64"));
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
};

export const computeIndexDigest = (
  files: ReadonlyMap<string, IndexedFileEntry>,
): string => {
  const parts: string[] = [];
  for (const relPath of [...files.keys()].sort()) {
    const entry = files.get(relPath);
    if (entry === undefined) continue;
    try {
      const contentHash = computeBase64ContentSha256(entry.absPath);
      parts.push(`${relPath}:${contentHash}`);
    } catch {
      // Ignore file if removed concurrently.
    }
  }
  return sha256Hex(parts.join("\n"));
};

export const filesEqualByPath = (
  left: IndexedFileEntry | undefined,
  right: IndexedFileEntry | undefined,
): boolean => {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined) return false;
  if (left.size !== right.size) return false;
  if (left.dev === right.dev && left.ino === right.ino) return true;
  let leftFd: number | undefined;
  let rightFd: number | undefined;
  try {
    leftFd = openSync(
      left.absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    rightFd = openSync(
      right.absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    if (!fstatSync(leftFd).isFile() || !fstatSync(rightFd).isFile()) {
      return false;
    }
    const leftBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const rightBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    while (true) {
      const leftRead = readSync(leftFd, leftBuf, 0, STREAM_CHUNK_BYTES, null);
      const rightRead = readSync(
        rightFd,
        rightBuf,
        0,
        STREAM_CHUNK_BYTES,
        null,
      );
      if (leftRead !== rightRead) return false;
      if (leftRead === 0) return true;
      if (
        Buffer.compare(
          leftBuf.subarray(0, leftRead),
          rightBuf.subarray(0, rightRead),
        ) !== 0
      ) {
        return false;
      }
    }
  } catch {
    return false;
  } finally {
    if (leftFd !== undefined) closeSync(leftFd);
    if (rightFd !== undefined) closeSync(rightFd);
  }
};

export const readRegularFileBytes = (
  absPath: string,
): Uint8Array | undefined => {
  let fd: number | undefined;
  try {
    fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return undefined;
    return new Uint8Array(readFileSync(fd));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

export const writeAtomicBytes = (
  targetPath: string,
  bytes: Uint8Array,
  mode?: number,
): void => {
  const parent = dirname(targetPath);
  mkdirSync(parent, { recursive: true });
  const tempPath = join(
    parent,
    `.arbor-merge-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  writeFileSync(tempPath, bytes);
  if (mode !== undefined) {
    chmodSync(tempPath, mode & 0o777);
  }
  renameSync(tempPath, targetPath);
};

export const copyAtomicReflinkFile = (
  srcAbsPath: string,
  targetPath: string,
  mode?: number,
): void => {
  const parent = dirname(targetPath);
  mkdirSync(parent, { recursive: true });
  const tempPath = join(
    parent,
    `.arbor-merge-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  copyFileSync(srcAbsPath, tempPath, constants.COPYFILE_FICLONE);
  if (mode !== undefined) {
    chmodSync(tempPath, mode & 0o777);
  }
  renameSync(tempPath, targetPath);
};

export const removeFileIfExists = (targetPath: string): void => {
  try {
    if (existsSync(targetPath)) {
      unlinkSync(targetPath);
    }
  } catch {
    // Best-effort cleanup if already absent
  }
};

export const copyTreeWithReflink = (input: {
  readonly parentReal: string;
  readonly treePath: string;
  readonly baselineDir: string;
  readonly excludedReal: string;
  readonly containerReal: string;
}): string => {
  rmSync(input.treePath, { recursive: true, force: true });
  rmSync(input.baselineDir, { recursive: true, force: true });
  mkdirSync(input.treePath, { recursive: true, mode: 0o700 });
  mkdirSync(input.baselineDir, { recursive: true, mode: 0o700 });

  const baselineEntries = new Map<string, IndexedFileEntry>();

  const walk = (absDir: string, relPrefix: string): void => {
    const entries = (() => {
      try {
        return readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
      } catch {
        return [];
      }
    })();
    for (const entry of entries) {
      const srcPath = join(absDir, entry.name);
      const resolvedSrc = resolve(srcPath);
      if (
        isContainedWithin(input.excludedReal, resolvedSrc) ||
        isContainedWithin(input.containerReal, resolvedSrc)
      ) {
        continue;
      }
      const relPath =
        relPrefix.length === 0 ? entry.name : posix.join(relPrefix, entry.name);
      if (isCopyIgnoredRelativePath(relPath)) continue;

      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(srcPath);
      } catch {
        continue;
      }
      if (
        st.isSocket() ||
        st.isFIFO() ||
        st.isBlockDevice() ||
        st.isCharacterDevice()
      ) {
        continue;
      }

      const firstSegment = relPath.split("/")[0] ?? "";
      const isVenvSubtree = firstSegment === ".venv" || firstSegment === "venv";
      const treeTarget = join(input.treePath, relPath);

      if (st.isSymbolicLink()) {
        if (!isVenvSubtree) {
          const targetReal = safeRealpath(srcPath);
          if (
            targetReal === undefined ||
            !isContainedWithin(input.parentReal, targetReal) ||
            isContainedWithin(input.excludedReal, targetReal)
          ) {
            continue;
          }
        }
        try {
          mkdirSync(dirname(treeTarget), { recursive: true, mode: 0o700 });
          symlinkSync(readlinkSync(srcPath), treeTarget);
        } catch {
          // Skip uncreatable symlink entry
        }
        continue;
      }

      const srcReal = safeRealpath(srcPath);
      if (
        srcReal === undefined ||
        !isContainedWithin(input.parentReal, srcReal) ||
        isContainedWithin(input.excludedReal, srcReal)
      ) {
        continue;
      }

      if (st.isDirectory()) {
        mkdirSync(treeTarget, { recursive: true, mode: 0o700 });
        walk(srcReal, relPath);
      } else if (st.isFile()) {
        const mode = st.mode & 0o777;
        mkdirSync(dirname(treeTarget), { recursive: true, mode: 0o700 });
        copyFileSync(srcReal, treeTarget, constants.COPYFILE_FICLONE);
        chmodSync(treeTarget, mode);

        if (!isSourceIgnoredRelativePath(relPath)) {
          const baseTarget = join(input.baselineDir, relPath);
          mkdirSync(dirname(baseTarget), { recursive: true, mode: 0o700 });
          copyFileSync(srcReal, baseTarget, constants.COPYFILE_FICLONE);
          chmodSync(baseTarget, mode);
          baselineEntries.set(relPath, {
            absPath: baseTarget,
            size: st.size,
            dev: st.dev,
            ino: st.ino,
            mode,
          });
        }
      }
    }
  };

  walk(input.parentReal, "");
  return computeIndexDigest(baselineEntries);
};

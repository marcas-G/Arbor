import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { StepCheckpointDto } from "@arbor/api-contracts";

export interface StoredFileSnapshot {
  readonly relativePath: string;
  readonly existed: boolean;
  readonly sha256?: string;
  readonly contentBase64?: string;
}

export interface StoredCheckpoint {
  readonly dto: StepCheckpointDto;
  readonly snapshots: ReadonlyArray<StoredFileSnapshot>;
}

const MAX_CHECKPOINT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WORKSPACE_SNAPSHOT_FILES = 2_500;
export const MAX_RETAINED_CHECKPOINTS = 64;

const IGNORED_SNAPSHOT_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "coverage",
  ".turbo",
  ".cache",
  ".arbor",
  ".arbor-tmp",
  "__pycache__",
  ".venv",
  "venv",
  "target",
]);

export const isSafeRelativePath = (rel: string): string | null => {
  if (rel.length === 0 || rel.includes("\0")) return null;
  const normalized = rel.replaceAll("\\", "/").replace(/^\/+/u, "");
  if (normalized.length === 0) return null;
  const segments = normalized.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    return null;
  }
  return segments.join("/");
};

export const isContainedStrict = (
  rootReal: string,
  candidateReal: string,
): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

export const hasSymlinkComponent = (
  rootReal: string,
  targetPath: string,
): boolean => {
  const rel = relative(rootReal, targetPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return true;
  let current = rootReal;
  for (const segment of rel.split("/")) {
    if (segment.length === 0) continue;
    current = join(current, segment);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      return true;
    }
  }
  return false;
};

export const readContainedRegularFile = (
  rootReal: string,
  fullPath: string,
): Buffer | null => {
  if (hasSymlinkComponent(rootReal, fullPath)) return null;
  try {
    const targetReal = realpathSync(fullPath);
    if (!isContainedStrict(rootReal, targetReal)) return null;
    const fd = openSync(
      targetReal,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_CHECKPOINT_FILE_BYTES) return null;
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
};

export const walkWorkspaceRegularFiles = (
  rootReal: string,
  maxFiles = MAX_WORKSPACE_SNAPSHOT_FILES,
): ReadonlyArray<string> => {
  const found: string[] = [];
  const stack: string[] = [""];
  while (stack.length > 0 && found.length < maxFiles) {
    const relDir = stack.pop();
    if (relDir === undefined) break;
    const absDir = relDir.length === 0 ? rootReal : join(rootReal, relDir);
    let entries: ReadonlyArray<import("node:fs").Dirent>;
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (found.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const childRel =
        relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (IGNORED_SNAPSHOT_DIRS.has(entry.name)) continue;
        stack.push(childRel);
      } else if (entry.isFile()) {
        const clean = isSafeRelativePath(childRel);
        if (clean === null) continue;
        const absFile = resolve(rootReal, clean);
        if (!isContainedStrict(rootReal, absFile)) continue;
        try {
          const stat = lstatSync(absFile);
          if (stat.isFile() && stat.size <= MAX_CHECKPOINT_FILE_BYTES) {
            found.push(clean);
          }
        } catch {
          // Ignore transient files removed mid-walk.
        }
      }
    }
  }
  return found.sort();
};

export const sha256Buffer = (buf: Buffer): string =>
  createHash("sha256").update(buf).digest("hex");

export const textSnippetPreview = (buf: Buffer | null): string | undefined => {
  if (buf === null) return undefined;
  // Detect binary content via NUL byte in first 4KB.
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  if (sample.includes(0)) return `[binary ${buf.length} bytes]`;
  const text = buf.toString("utf8");
  const maxChars = 600;
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…`;
};

const safeWorkspaceDirSegment = (workspaceId: string): string =>
  workspaceId.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 96) || "workspace";

interface DiskCheckpointManifest {
  readonly checkpoints: ReadonlyArray<StoredCheckpoint>;
}

interface CheckpointDiskPersistence {
  readonly loadWorkspace: (
    workspaceId: string,
  ) => ReadonlyArray<StoredCheckpoint>;
  readonly saveWorkspace: (
    workspaceId: string,
    items: ReadonlyArray<StoredCheckpoint>,
  ) => void;
  readonly putBlob: (bytes: Buffer) => string;
  readonly getBlob: (sha256: string) => Buffer | null;
}

const VALID_SHA256_RE = /^[a-f0-9]{64}$/u;

export const makeCheckpointDiskPersistence = (
  dataDir: string,
): CheckpointDiskPersistence => {
  const rootDir = join(dataDir, "checkpoints");
  const blobsDir = join(rootDir, "blobs");

  const manifestPathFor = (workspaceId: string): string =>
    join(rootDir, safeWorkspaceDirSegment(workspaceId), "manifest.json");

  const putBlob = (bytes: Buffer): string => {
    const hash = sha256Buffer(bytes);
    const target = join(blobsDir, hash);
    if (!existsSync(target)) {
      mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
      const tmp = `${target}.tmp.${randomUUID()}`;
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, target);
    }
    return hash;
  };

  const getBlob = (sha256: string): Buffer | null => {
    if (!VALID_SHA256_RE.test(sha256)) return null;
    const target = join(blobsDir, sha256);
    if (!existsSync(target)) return null;
    try {
      return readFileSync(target);
    } catch {
      return null;
    }
  };

  const loadWorkspace = (
    workspaceId: string,
  ): ReadonlyArray<StoredCheckpoint> => {
    const filePath = manifestPathFor(workspaceId);
    if (!existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as Partial<DiskCheckpointManifest>;
      return Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [];
    } catch {
      return [];
    }
  };

  const saveWorkspace = (
    workspaceId: string,
    items: ReadonlyArray<StoredCheckpoint>,
  ): void => {
    const filePath = manifestPathFor(workspaceId);
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    // Store disk manifests compactly using blob hashes instead of repeating base64 inline.
    const compact: ReadonlyArray<StoredCheckpoint> = items.map((item) => ({
      dto: item.dto,
      snapshots: item.snapshots.map((snap) => {
        if (!snap.existed) {
          return { relativePath: snap.relativePath, existed: false };
        }
        const sha256 =
          snap.sha256 ??
          (snap.contentBase64 !== undefined
            ? putBlob(Buffer.from(snap.contentBase64, "base64"))
            : undefined);
        return {
          relativePath: snap.relativePath,
          existed: true,
          ...(sha256 !== undefined ? { sha256 } : {}),
        };
      }),
    }));
    const tmp = `${filePath}.tmp.${randomUUID()}`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ checkpoints: compact }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    renameSync(tmp, filePath);
  };

  return { loadWorkspace, saveWorkspace, putBlob, getBlob };
};

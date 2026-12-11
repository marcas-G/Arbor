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
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { gzipSync } from "node:zlib";
import type {
  UploadedAttachmentDto,
  WorkspaceFileReadResponse,
  WorkspaceFileTreeEntry,
} from "@arbor/api-contracts";
import type { V1TransportConfig } from "./v1-transport-common.js";

export const IGNORED_TREE_DIRS = new Set([".git", "node_modules", ".cache"]);
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_VIEWER_BYTES = 512 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_ARCHIVE_FILES = 200;
export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;

const BINARY_EXTENSIONS = new Set([
  ".zip",
  ".gz",
  ".tar",
  ".wasm",
  ".db",
  ".sqlite",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".exe",
  ".bin",
]);

const hasNulByte = (buf: Buffer): boolean => {
  const limit = Math.min(buf.byteLength, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
};

const ALLOWED_UPLOAD_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
]);

export const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".md": "text/markdown; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
};

export const isWithinRoot = (
  rootReal: string,
  candidateReal: string,
): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export const isForbiddenPathSegment = (relPath: string): boolean =>
  relPath
    .replaceAll("\\", "/")
    .split("/")
    .some((seg) => seg === ".git" || seg === "..");

export const dataDirOf = (config: V1TransportConfig): string =>
  config.databaseFile !== undefined
    ? dirname(resolve(config.databaseFile))
    : resolve(process.env.ARBOR_DATA_DIR ?? ".arbor-data");

export const blobDirOf = (config: V1TransportConfig): string =>
  config.blobRoot !== undefined
    ? resolve(config.blobRoot)
    : join(dataDirOf(config), ".blobs");

const truncateUtf8Bytes = (input: string, maxBytes: number): string => {
  const buf = Buffer.from(input, "utf8");
  if (buf.byteLength <= maxBytes) return input;
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
};

const splitUstarPath = (
  rawPath: string,
): { readonly name: string; readonly prefix: string } => {
  const cleaned = rawPath.replace(/^\/+/u, "");
  if (Buffer.byteLength(cleaned, "utf8") <= 99) {
    return { name: cleaned, prefix: "" };
  }
  const slashIndices: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] === "/") slashIndices.push(i);
  }
  for (let idx = slashIndices.length - 1; idx >= 0; idx -= 1) {
    const pos = slashIndices[idx] ?? 0;
    const prefix = cleaned.slice(0, pos);
    const name = cleaned.slice(pos + 1);
    if (
      Buffer.byteLength(prefix, "utf8") <= 155 &&
      Buffer.byteLength(name, "utf8") <= 99 &&
      name.length > 0
    ) {
      return { name, prefix };
    }
  }
  return { name: truncateUtf8Bytes(cleaned, 99), prefix: "" };
};

/** Pure-JS POSIX ustar tar builder + gzip compression (zero child_process). */
export const createTarGzBuffer = (
  entries: ReadonlyArray<{ readonly name: string; readonly content: Buffer }>,
): Buffer => {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const { name: cleanName, prefix } = splitUstarPath(entry.name);
    const header = Buffer.alloc(512, 0);
    header.write(cleanName, 0, "utf8");
    if (prefix.length > 0) {
      header.write(prefix, 345, "utf8");
    }
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(
      `${entry.content.byteLength.toString(8).padStart(11, "0")}\0`,
      124,
      "ascii",
    );
    header.write(
      `${Math.floor(Date.now() / 1000)
        .toString(8)
        .padStart(11, "0")}\0`,
      136,
      "ascii",
    );
    header.fill(0x20, 148, 156);
    header.write("0", 156, "ascii");
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i] ?? 0;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    chunks.push(header);
    chunks.push(entry.content);
    const pad = (512 - (entry.content.byteLength % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
};

export const listWorkspaceDirectory = (
  workspaceRoot: string,
  relPath: string,
): ReadonlyArray<WorkspaceFileTreeEntry> => {
  if (isForbiddenPathSegment(relPath) || !existsSync(workspaceRoot)) return [];
  const rootReal = realpathSync(workspaceRoot);
  const target = relPath.length > 0 ? resolve(rootReal, relPath) : rootReal;
  if (!existsSync(target)) return [];
  try {
    if (lstatSync(target).isSymbolicLink()) return [];
  } catch {
    return [];
  }
  const targetReal = realpathSync(target);
  if (!isWithinRoot(rootReal, targetReal)) return [];
  const entries = readdirSync(targetReal, { withFileTypes: true })
    .filter(
      (entry) =>
        !entry.isSymbolicLink() &&
        !(entry.isDirectory() && IGNORED_TREE_DIRS.has(entry.name)) &&
        entry.name !== ".git",
    )
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  return entries.slice(0, 300).map((entry) => {
    const full = join(targetReal, entry.name);
    const entryRel = relative(rootReal, full).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      return { name: entry.name, relativePath: entryRel, kind: "directory" };
    }
    let byteSize: number | undefined;
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) {
        byteSize = undefined;
      } else {
        byteSize = st.size;
      }
    } catch {
      byteSize = undefined;
    }
    return {
      name: entry.name,
      relativePath: entryRel,
      kind: "file",
      ...(byteSize !== undefined ? { byteSize } : {}),
    };
  });
};

export const readBoundedRegularFile = (
  targetPath: string,
  maxBytes?: number,
): { readonly bytes: Buffer; readonly byteSize: number } | null => {
  let fd: number;
  try {
    fd = openSync(
      targetPath,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (constants.O_NOFOLLOW ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    if (maxBytes !== undefined && stat.size > maxBytes) {
      return null;
    }
    const raw = readFileSync(fd);
    return { bytes: raw, byteSize: raw.byteLength };
  } finally {
    closeSync(fd);
  }
};

const readViewerSlice = (
  targetPath: string,
): { readonly bytes: Buffer; readonly byteSize: number } | null => {
  let fd: number;
  try {
    fd = openSync(
      targetPath,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (constants.O_NOFOLLOW ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const limit = Math.min(stat.size, MAX_VIEWER_BYTES);
    const buf = Buffer.allocUnsafe(limit);
    let offset = 0;
    while (offset < limit) {
      const readNow = readSync(fd, buf, offset, limit - offset, offset);
      if (readNow === 0) break;
      offset += readNow;
    }
    return {
      bytes: offset === buf.byteLength ? buf : buf.subarray(0, offset),
      byteSize: stat.size,
    };
  } finally {
    closeSync(fd);
  }
};

export const readWorkspaceFileForViewer = (
  workspaceId: string,
  workspaceRoot: string,
  relPath: string,
): WorkspaceFileReadResponse | null => {
  if (
    relPath.trim().length === 0 ||
    isForbiddenPathSegment(relPath) ||
    !existsSync(workspaceRoot)
  ) {
    return null;
  }
  const rootReal = realpathSync(workspaceRoot);
  const target = resolve(rootReal, relPath);
  if (!existsSync(target)) return null;
  try {
    if (lstatSync(target).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const targetReal = realpathSync(target);
  if (!isWithinRoot(rootReal, targetReal)) return null;
  const relReal = relative(rootReal, targetReal).replaceAll("\\", "/");
  if (isForbiddenPathSegment(relReal)) return null;

  const read = readViewerSlice(targetReal);
  if (read === null) return null;
  const ext = extname(targetReal).toLowerCase();
  const knownMime = MIME_BY_EXT[ext];
  const isBinaryByExt =
    BINARY_EXTENSIONS.has(ext) ||
    (knownMime !== undefined &&
      (knownMime.startsWith("image/") || knownMime === "application/pdf"));
  const isBinary = isBinaryByExt || hasNulByte(read.bytes);
  const mediaType =
    knownMime ??
    (isBinary ? "application/octet-stream" : "text/plain; charset=utf-8");
  const truncated = read.byteSize > MAX_VIEWER_BYTES;
  const slice = read.bytes;
  return {
    workspaceId,
    path: relReal,
    mediaType,
    byteSize: read.byteSize,
    truncated,
    encoding: isBinary ? "base64" : "utf8",
    content: isBinary ? slice.toString("base64") : slice.toString("utf8"),
  };
};

export const storeUploadedAttachment = (
  blobDir: string,
  input: {
    readonly filename: string;
    readonly mediaType: string;
    readonly base64Data: string;
  },
): UploadedAttachmentDto => {
  const mime = input.mediaType.trim().toLowerCase();
  if (!ALLOWED_UPLOAD_MIME.has(mime)) {
    throw new Error(`Unsupported attachment mediaType: ${mime}`);
  }
  const cleanName = basename(input.filename.trim() || "attachment.bin").replace(
    /[^a-zA-Z0-9._-]/gu,
    "_",
  );
  const bytes = Buffer.from(input.base64Data, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error(
      `Attachment size out of bounds (1..${MAX_UPLOAD_BYTES} bytes)`,
    );
  }
  const sha = createHash("sha256").update(bytes).digest("hex");
  mkdirSync(blobDir, { recursive: true, mode: 0o700 });
  const target = join(blobDir, sha);
  if (!existsSync(target)) {
    const tmp = `${target}.tmp.${randomUUID()}`;
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, target);
  }
  return {
    ref: `blob:${sha}`,
    filename: cleanName,
    mediaType: mime,
    byteSize: bytes.byteLength,
    ...(mime.startsWith("image/") && bytes.byteLength <= 256 * 1024
      ? { base64Preview: bytes.toString("base64") }
      : {}),
  };
};

export interface WorkspaceArchiveCollection {
  readonly files: ReadonlyArray<{
    readonly name: string;
    readonly content: Buffer;
  }>;
  readonly truncated: boolean;
  readonly includedFiles: number;
}

export const collectWorkspaceArchiveFiles = (
  rootReal: string,
  startReal: string,
  limits?: {
    readonly maxFiles?: number;
    readonly maxBytes?: number;
  },
): WorkspaceArchiveCollection => {
  const maxFiles = limits?.maxFiles ?? MAX_ARCHIVE_FILES;
  const maxBytes = limits?.maxBytes ?? MAX_ARCHIVE_BYTES;
  const files: Array<{ readonly name: string; readonly content: Buffer }> = [];
  let totalBytes = 0;
  let truncated = false;
  const queue = [startReal];
  outer: while (queue.length > 0) {
    const dir = queue.shift();
    if (dir === undefined) continue;
    let dirReal: string;
    try {
      if (lstatSync(dir).isSymbolicLink()) continue;
      dirReal = realpathSync(dir);
    } catch {
      continue;
    }
    if (
      !isWithinRoot(rootReal, dirReal) ||
      isForbiddenPathSegment(relative(rootReal, dirReal))
    ) {
      continue;
    }
    for (const entry of readdirSync(dirReal, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name === ".git") continue;
      if (entry.isDirectory()) {
        if (!IGNORED_TREE_DIRS.has(entry.name)) {
          queue.push(join(dirReal, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= maxFiles) {
        truncated = true;
        break outer;
      }
      const full = join(dirReal, entry.name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (totalBytes + st.size > maxBytes) {
          truncated = true;
          continue;
        }
      } catch {
        continue;
      }
      const read = readBoundedRegularFile(full, maxBytes - totalBytes);
      if (read === null) {
        truncated = true;
        continue;
      }
      if (totalBytes + read.byteSize > maxBytes) {
        truncated = true;
        continue;
      }
      totalBytes += read.byteSize;
      files.push({
        name: relative(startReal, full).replaceAll("\\", "/"),
        content: read.bytes,
      });
    }
  }
  return {
    files,
    truncated,
    includedFiles: files.length,
  };
};

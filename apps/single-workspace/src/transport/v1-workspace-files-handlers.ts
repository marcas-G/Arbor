import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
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
import {
  type FinOpsBudgetSettingsDto,
  type UploadedAttachmentDto,
  UpsertFinOpsBudgetInputSchema,
  type WorkspaceFileReadResponse,
  type WorkspaceFileTreeEntry,
  type WorkspaceFileTreeResponse,
} from "@arbor/api-contracts";
import { Effect, Schema } from "effect";
import { readJsonBody, sendJson, type V1TransportConfig } from "./v1-routes.js";

const IGNORED_TREE_DIRS = new Set([".git", "node_modules", ".cache"]);
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_VIEWER_BYTES = 512 * 1024;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 200;
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;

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

const MIME_BY_EXT: Readonly<Record<string, string>> = {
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

const isWithinRoot = (rootReal: string, candidateReal: string): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const isForbiddenPathSegment = (relPath: string): boolean =>
  relPath
    .replaceAll("\\", "/")
    .split("/")
    .some((seg) => seg === ".git" || seg === "..");

const dataDirOf = (config: V1TransportConfig): string =>
  config.databaseFile !== undefined
    ? dirname(resolve(config.databaseFile))
    : resolve(process.env.ARBOR_DATA_DIR ?? ".arbor-data");

const blobDirOf = (config: V1TransportConfig): string =>
  config.blobRoot !== undefined
    ? resolve(config.blobRoot)
    : join(dataDirOf(config), ".blobs");

const resolveWorkspaceHostRoot = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<string | undefined> => {
  if (config.sql === undefined) return undefined;
  const rows = await Effect.runPromise(
    config.sql.unsafe<{ resource_boundary: string }>(
      "SELECT resource_boundary FROM workspaces WHERE workspace_id = ?",
      [workspaceId],
    ),
  );
  const raw = rows[0]?.resource_boundary;
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = JSON.parse(raw) as {
      addresses?: ReadonlyArray<{ _tag?: string; path?: string }>;
    };
    const match = parsed.addresses?.find(
      (entry) =>
        (entry._tag === "FileTree" || entry._tag === "GitWorktree") &&
        typeof entry.path === "string" &&
        entry.path.length > 0,
    );
    return match?.path;
  } catch {
    return undefined;
  }
};

/** Pure-JS POSIX ustar tar builder + gzip compression (zero child_process). */
export const createTarGzBuffer = (
  entries: ReadonlyArray<{ readonly name: string; readonly content: Buffer }>,
): Buffer => {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/u, "").slice(0, 99);
    const header = Buffer.alloc(512, 0);
    header.write(cleanName, 0, "utf8");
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
  if (!existsSync(workspaceRoot)) return [];
  const rootReal = realpathSync(workspaceRoot);
  const target = relPath.length > 0 ? resolve(rootReal, relPath) : rootReal;
  if (!existsSync(target)) return [];
  const targetReal = realpathSync(target);
  if (!isWithinRoot(rootReal, targetReal)) return [];
  const entries = readdirSync(targetReal, { withFileTypes: true })
    .filter(
      (entry) =>
        !entry.isSymbolicLink() &&
        !(entry.isDirectory() && IGNORED_TREE_DIRS.has(entry.name)),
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
      byteSize = statSync(full).size;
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
  const targetReal = realpathSync(target);
  if (!isWithinRoot(rootReal, targetReal)) return null;

  const fd = openSync(
    targetReal,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const raw = readFileSync(fd);
    const ext = extname(targetReal).toLowerCase();
    const mediaType = MIME_BY_EXT[ext] ?? "text/plain; charset=utf-8";
    const isBinary =
      mediaType.startsWith("image/") || mediaType === "application/pdf";
    const truncated = raw.byteLength > MAX_VIEWER_BYTES;
    const slice = truncated ? raw.subarray(0, MAX_VIEWER_BYTES) : raw;
    return {
      workspaceId,
      path: relative(rootReal, targetReal).replaceAll("\\", "/"),
      mediaType,
      byteSize: raw.byteLength,
      truncated,
      encoding: isBinary ? "base64" : "utf8",
      content: isBinary ? slice.toString("base64") : slice.toString("utf8"),
    };
  } finally {
    closeSync(fd);
  }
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
    const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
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

export interface FinOpsBudgetStore {
  readonly read: () => FinOpsBudgetSettingsDto;
  readonly update: (input: {
    readonly maxWorkCostUsd: number | null;
    readonly maxDailyCostUsd: number | null;
    readonly maxWorkTokens: number | null;
    readonly warningRatio?: number | undefined;
  }) => FinOpsBudgetSettingsDto;
}

export const makeFinOpsBudgetStore = (dataDir: string): FinOpsBudgetStore => {
  const filePath = join(dataDir, "finops-budget-settings.json");
  const defaults = (): FinOpsBudgetSettingsDto => ({
    maxWorkCostUsd: null,
    maxDailyCostUsd: null,
    maxWorkTokens: null,
    warningRatio: 0.8,
    updatedAt: new Date(0).toISOString(),
  });
  return {
    read: () => {
      if (!existsSync(filePath)) return defaults();
      try {
        const parsed = JSON.parse(
          readFileSync(filePath, "utf8"),
        ) as Partial<FinOpsBudgetSettingsDto>;
        return {
          maxWorkCostUsd:
            typeof parsed.maxWorkCostUsd === "number"
              ? parsed.maxWorkCostUsd
              : null,
          maxDailyCostUsd:
            typeof parsed.maxDailyCostUsd === "number"
              ? parsed.maxDailyCostUsd
              : null,
          maxWorkTokens:
            typeof parsed.maxWorkTokens === "number"
              ? parsed.maxWorkTokens
              : null,
          warningRatio:
            typeof parsed.warningRatio === "number" ? parsed.warningRatio : 0.8,
          updatedAt:
            typeof parsed.updatedAt === "string"
              ? parsed.updatedAt
              : new Date().toISOString(),
        };
      } catch {
        return defaults();
      }
    },
    update: (input) => {
      const next: FinOpsBudgetSettingsDto = {
        maxWorkCostUsd:
          input.maxWorkCostUsd !== null && input.maxWorkCostUsd > 0
            ? input.maxWorkCostUsd
            : null,
        maxDailyCostUsd:
          input.maxDailyCostUsd !== null && input.maxDailyCostUsd > 0
            ? input.maxDailyCostUsd
            : null,
        maxWorkTokens:
          input.maxWorkTokens !== null && input.maxWorkTokens > 0
            ? Math.floor(input.maxWorkTokens)
            : null,
        warningRatio:
          input.warningRatio !== undefined &&
          input.warningRatio >= 0.5 &&
          input.warningRatio < 1
            ? input.warningRatio
            : 0.8,
        updatedAt: new Date().toISOString(),
      };
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o600,
        encoding: "utf8",
      });
      renameSync(tmp, filePath);
      return next;
    },
  };
};

export const isWorkspaceFilesFinOpsRoute = (path: string): boolean =>
  path === "/host-config/finops" ||
  path === "/api/v1/settings/finops" ||
  path === "/host-workspace/attachments/upload" ||
  path === "/host-workspace/files/tree" ||
  path === "/host-workspace/files/read" ||
  path === "/host-workspace/files/write" ||
  path === "/host-workspace/files/download" ||
  path === "/host-workspace/files/archive" ||
  /^\/api\/v1\/workspaces\/[^/]+\/(?:attachments\/upload|files\/(?:tree|read|write|download|archive))$/u.test(
    path,
  );

export const handleWorkspaceFilesFinOpsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (!isWorkspaceFilesFinOpsRoute(path)) return false;
  const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1");
  const dataDir = dataDirOf(config);

  if (path === "/host-config/finops" || path === "/api/v1/settings/finops") {
    const store = makeFinOpsBudgetStore(dataDir);
    if (method === "GET") {
      sendJson(response, 200, { ok: true, status: 200, body: store.read() });
      return true;
    }
    if (method === "POST") {
      const body = await readJsonBody(request);
      const decoded = Schema.decodeUnknownOption(UpsertFinOpsBudgetInputSchema)(
        body,
      );
      if (decoded._tag === "None") {
        sendJson(response, 400, {
          ok: false,
          problem: { code: "finops/invalid-input" },
        });
        return true;
      }
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: store.update(decoded.value),
      });
      return true;
    }
    sendJson(response, 405, { ok: false });
    return true;
  }

  const v1Match = /^\/api\/v1\/workspaces\/([^/]+)\/(.+)$/u.exec(path);
  const workspaceId =
    v1Match !== null
      ? decodeURIComponent(v1Match[1] ?? "")
      : (parsedUrl.searchParams.get("workspaceId") ?? "").trim();
  const subRoute =
    v1Match !== null
      ? (v1Match[2] ?? "")
      : path.replace(/^\/host-workspace\//u, "");

  if (subRoute === "attachments/upload" && method === "POST") {
    const body = (await readJsonBody(request, 12 * 1024 * 1024)) as {
      filename?: string;
      mediaType?: string;
      base64Data?: string;
    } | null;
    if (
      typeof body?.filename !== "string" ||
      typeof body?.mediaType !== "string" ||
      typeof body?.base64Data !== "string"
    ) {
      sendJson(response, 400, {
        ok: false,
        problem: { code: "attachment/invalid-input" },
      });
      return true;
    }
    try {
      const stored = storeUploadedAttachment(blobDirOf(config), {
        filename: body.filename,
        mediaType: body.mediaType,
        base64Data: body.base64Data,
      });
      sendJson(response, 200, { ok: true, status: 200, body: stored });
    } catch {
      sendJson(response, 400, {
        ok: false,
        problem: {
          code: "attachment/rejected",
          message: "Attachment upload rejected",
        },
      });
    }
    return true;
  }

  if (subRoute === "files/tree" && method === "GET") {
    const relPath = parsedUrl.searchParams.get("path") ?? "";
    const root =
      workspaceId.length > 0
        ? await resolveWorkspaceHostRoot(config, workspaceId)
        : undefined;
    const payload: WorkspaceFileTreeResponse = {
      workspaceId,
      path: relPath,
      entries: root !== undefined ? listWorkspaceDirectory(root, relPath) : [],
    };
    sendJson(response, 200, { ok: true, status: 200, body: payload });
    return true;
  }

  if (subRoute === "files/read" && method === "GET") {
    const relPath = parsedUrl.searchParams.get("path") ?? "";
    const root =
      workspaceId.length > 0
        ? await resolveWorkspaceHostRoot(config, workspaceId)
        : undefined;
    const read =
      root !== undefined
        ? readWorkspaceFileForViewer(workspaceId, root, relPath)
        : null;
    if (read === null) {
      sendJson(response, 404, {
        ok: false,
        problem: { code: "workspace-files/not-found" },
      });
      return true;
    }
    sendJson(response, 200, { ok: true, status: 200, body: read });
    return true;
  }

  if (subRoute === "files/write" && method === "POST") {
    const body = (await readJsonBody(request, 4 * 1024 * 1024)) as {
      workspaceId?: string;
      path?: string;
      content?: string;
    } | null;
    const wsId =
      workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
    const relPath = body?.path ?? "";
    if (
      wsId.length === 0 ||
      relPath.trim().length === 0 ||
      isForbiddenPathSegment(relPath) ||
      typeof body?.content !== "string"
    ) {
      sendJson(response, 400, {
        ok: false,
        problem: { code: "workspace-files/invalid-write" },
      });
      return true;
    }
    const root = await resolveWorkspaceHostRoot(config, wsId);
    if (root === undefined || !existsSync(root)) {
      sendJson(response, 404, {
        ok: false,
        problem: { code: "workspace-files/workspace-not-found" },
      });
      return true;
    }
    const rootReal = realpathSync(root);
    const target = resolve(rootReal, relPath);
    const parentReal = realpathSync(dirname(target));
    if (!isWithinRoot(rootReal, parentReal)) {
      sendJson(response, 403, {
        ok: false,
        problem: { code: "workspace-files/boundary-denied" },
      });
      return true;
    }
    writeFileSync(target, body.content, "utf8");
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: { saved: true, path: relPath },
    });
    return true;
  }

  if (subRoute === "files/download" && method === "GET") {
    const relPath = parsedUrl.searchParams.get("path") ?? "";
    const root =
      workspaceId.length > 0
        ? await resolveWorkspaceHostRoot(config, workspaceId)
        : undefined;
    if (
      root === undefined ||
      relPath.trim().length === 0 ||
      isForbiddenPathSegment(relPath) ||
      !existsSync(root)
    ) {
      sendJson(response, 404, { ok: false });
      return true;
    }
    const rootReal = realpathSync(root);
    const target = resolve(rootReal, relPath);
    if (!existsSync(target)) {
      sendJson(response, 404, { ok: false });
      return true;
    }
    const targetReal = realpathSync(target);
    if (!isWithinRoot(rootReal, targetReal)) {
      sendJson(response, 403, { ok: false });
      return true;
    }
    const fd = openSync(
      targetReal,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_DOWNLOAD_BYTES) {
        sendJson(response, 400, { ok: false });
        return true;
      }
      const bytes = readFileSync(fd);
      const safeFilename = basename(targetReal).replace(
        /[^a-zA-Z0-9._-]/gu,
        "_",
      );
      response.writeHead(200, {
        "content-type":
          MIME_BY_EXT[extname(targetReal).toLowerCase()] ??
          "application/octet-stream",
        "content-disposition": `attachment; filename="${safeFilename}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "content-length": bytes.byteLength,
      });
      response.end(bytes);
      return true;
    } finally {
      closeSync(fd);
    }
  }

  if (subRoute === "files/archive" && method === "GET") {
    const relPath = parsedUrl.searchParams.get("path") ?? "";
    const root =
      workspaceId.length > 0
        ? await resolveWorkspaceHostRoot(config, workspaceId)
        : undefined;
    if (
      root === undefined ||
      isForbiddenPathSegment(relPath) ||
      !existsSync(root)
    ) {
      sendJson(response, 404, { ok: false });
      return true;
    }
    const rootReal = realpathSync(root);
    const startDir = relPath.length > 0 ? resolve(rootReal, relPath) : rootReal;
    if (!existsSync(startDir)) {
      sendJson(response, 404, { ok: false });
      return true;
    }
    const startReal = realpathSync(startDir);
    if (!isWithinRoot(rootReal, startReal)) {
      sendJson(response, 403, { ok: false });
      return true;
    }
    const files: Array<{ readonly name: string; readonly content: Buffer }> =
      [];
    let totalBytes = 0;
    const queue = [startReal];
    while (
      queue.length > 0 &&
      files.length < MAX_ARCHIVE_FILES &&
      totalBytes < MAX_ARCHIVE_BYTES
    ) {
      const dir = queue.shift();
      if (dir === undefined) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!IGNORED_TREE_DIRS.has(entry.name))
            queue.push(join(dir, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        const full = join(dir, entry.name);
        const content = readFileSync(full);
        if (totalBytes + content.byteLength > MAX_ARCHIVE_BYTES) continue;
        totalBytes += content.byteLength;
        files.push({
          name: relative(startReal, full).replaceAll("\\", "/"),
          content,
        });
        if (files.length >= MAX_ARCHIVE_FILES) break;
      }
    }
    const archive = createTarGzBuffer(files);
    const archiveName = `${(basename(startReal) || "workspace").replace(/[^a-zA-Z0-9._-]/gu, "_")}.tar.gz`;
    response.writeHead(200, {
      "content-type": "application/gzip",
      "content-disposition": `attachment; filename="${archiveName}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "content-length": archive.byteLength,
    });
    response.end(archive);
    return true;
  }

  sendJson(response, 405, { ok: false });
  return true;
};

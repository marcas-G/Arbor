import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import type { WorkspaceFileTreeResponse } from "@arbor/api-contracts";
import { makeProblem } from "./errors.js";
import { SECURITY_RESPONSE_HEADERS } from "./http-standards.js";
import {
  readStrictJsonBody,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import {
  inspectWorkspaceHostLocation,
  resolveWorkspaceHostRoot,
} from "./v1-workspace-activation-handlers.js";
import {
  blobDirOf,
  collectWorkspaceArchiveFiles,
  createTarGzBuffer,
  isForbiddenPathSegment,
  isWithinRoot,
  listWorkspaceDirectory,
  MAX_DOWNLOAD_BYTES,
  MIME_BY_EXT,
  readWorkspaceFileForViewer,
  storeUploadedAttachment,
} from "./v1-workspace-files-io.js";

export const handleAttachmentUpload = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: V1TransportConfig,
): Promise<boolean> => {
  const read = await readStrictJsonBody(request, response, 12 * 1024 * 1024, {
    requireObject: true,
  });
  if (!read.ok) return true;
  const body = read.body as
    | {
        filename?: string;
        mediaType?: string;
        base64Data?: string;
      }
    | undefined;
  if (
    typeof body?.filename !== "string" ||
    typeof body?.mediaType !== "string" ||
    typeof body?.base64Data !== "string"
  ) {
    sendProblem(
      response,
      makeProblem("attachment/invalid-input", "validation", "non-retryable"),
    );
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
    sendProblem(
      response,
      makeProblem("attachment/rejected", "validation", "non-retryable"),
    );
  }
  return true;
};

export const handleFilesTree = async (
  response: ServerResponse,
  parsedUrl: URL,
  workspaceId: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const relPath = parsedUrl.searchParams.get("path") ?? "";
  if (isForbiddenPathSegment(relPath)) {
    sendProblem(
      response,
      makeProblem(
        "workspace-files/boundary-denied",
        "forbidden",
        "non-retryable",
      ),
    );
    return true;
  }
  let root: string | undefined;
  if (workspaceId.length > 0) {
    try {
      root = await resolveWorkspaceHostRoot(config, workspaceId);
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to resolve workspace root",
        }),
      );
      return true;
    }
    if (root === undefined && config.sql !== undefined) {
      sendProblem(
        response,
        makeProblem("workspace/not-found", "not-found", "non-retryable"),
      );
      return true;
    }
  }
  const payload: WorkspaceFileTreeResponse = {
    workspaceId,
    path: relPath,
    entries: root !== undefined ? listWorkspaceDirectory(root, relPath) : [],
  };
  sendJson(response, 200, { ok: true, status: 200, body: payload });
  return true;
};

export const handleFilesRead = async (
  response: ServerResponse,
  parsedUrl: URL,
  workspaceId: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const relPath = parsedUrl.searchParams.get("path") ?? "";
  let root: string | undefined;
  if (workspaceId.length > 0) {
    try {
      root = await resolveWorkspaceHostRoot(config, workspaceId);
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to resolve workspace root",
        }),
      );
      return true;
    }
  }
  const read =
    root !== undefined
      ? readWorkspaceFileForViewer(workspaceId, root, relPath)
      : null;
  if (read === null) {
    sendProblem(
      response,
      makeProblem("workspace-files/not-found", "not-found", "non-retryable"),
    );
    return true;
  }
  sendJson(response, 200, { ok: true, status: 200, body: read });
  return true;
};

export const handleFilesWrite = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const read = await readStrictJsonBody(request, response, 4 * 1024 * 1024, {
    requireObject: true,
  });
  if (!read.ok) return true;
  const body = read.body as
    | {
        workspaceId?: string;
        path?: string;
        content?: string;
      }
    | undefined;
  if (
    workspaceId.length > 0 &&
    typeof body?.workspaceId === "string" &&
    body.workspaceId.length > 0 &&
    body.workspaceId !== workspaceId
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "workspaceId in body does not match path",
      }),
    );
    return true;
  }
  const wsId = workspaceId.length > 0 ? workspaceId : (body?.workspaceId ?? "");
  const relPath = body?.path ?? "";
  if (
    wsId.length === 0 ||
    relPath.trim().length === 0 ||
    isForbiddenPathSegment(relPath) ||
    typeof body?.content !== "string"
  ) {
    sendProblem(
      response,
      makeProblem(
        "workspace-files/invalid-write",
        "validation",
        "non-retryable",
      ),
    );
    return true;
  }
  let root: string | undefined;
  let lifecycle: string | undefined;
  try {
    const location = await inspectWorkspaceHostLocation(config, wsId);
    root = location?.resolvedHostPath;
    lifecycle = location?.lifecycle;
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to resolve workspace root",
      }),
    );
    return true;
  }
  if (lifecycle !== undefined && lifecycle !== "Active") {
    sendProblem(
      response,
      makeProblem("workspace/not-active", "conflict", "non-retryable", {
        workspaceId: wsId,
        lifecycle,
      }),
    );
    return true;
  }
  if (root === undefined || !existsSync(root)) {
    sendProblem(
      response,
      makeProblem(
        "workspace-files/workspace-not-found",
        "not-found",
        "non-retryable",
      ),
    );
    return true;
  }
  const rootReal = realpathSync(root);
  const target = resolve(rootReal, relPath);
  if (!isWithinRoot(rootReal, target)) {
    sendProblem(
      response,
      makeProblem(
        "workspace-files/boundary-denied",
        "forbidden",
        "non-retryable",
      ),
    );
    return true;
  }
  const parentDir = dirname(target);
  if (!existsSync(parentDir)) {
    sendProblem(
      response,
      makeProblem("workspace-files/not-found", "not-found", "non-retryable"),
    );
    return true;
  }
  const parentReal = realpathSync(parentDir);
  if (
    !isWithinRoot(rootReal, parentReal) ||
    isForbiddenPathSegment(relative(rootReal, parentReal))
  ) {
    sendProblem(
      response,
      makeProblem(
        "workspace-files/boundary-denied",
        "forbidden",
        "non-retryable",
      ),
    );
    return true;
  }
  const targetName = basename(target);
  const safeTarget = join(parentReal, targetName);
  const tempTarget = join(parentReal, `.arbor-write-${randomUUID()}`);
  let fd: number | undefined;
  try {
    const existingEntry = readdirSync(parentReal, { withFileTypes: true }).find(
      (entry) => entry.name === targetName,
    );
    if (
      existingEntry !== undefined &&
      (existingEntry.isSymbolicLink() || !existingEntry.isFile())
    ) {
      sendProblem(
        response,
        makeProblem(
          "workspace-files/boundary-denied",
          "forbidden",
          "non-retryable",
        ),
      );
      return true;
    }
    let targetMode = 0o644;
    let preserveExistingMode = false;
    if (existingEntry !== undefined) {
      const existingStat = lstatSync(safeTarget);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        sendProblem(
          response,
          makeProblem(
            "workspace-files/boundary-denied",
            "forbidden",
            "non-retryable",
          ),
        );
        return true;
      }
      targetMode = existingStat.mode & 0o777;
      preserveExistingMode = true;
    }
    fd = openSync(
      tempTarget,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
      targetMode,
    );
    if (preserveExistingMode) {
      fchmodSync(fd, targetMode);
    }
    writeFileSync(fd, body.content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempTarget, safeTarget);
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
    try {
      unlinkSync(tempTarget);
    } catch {
      // Temp file was not created or already renamed.
    }
    sendProblem(
      response,
      makeProblem(
        "workspace-files/boundary-denied",
        "forbidden",
        "non-retryable",
      ),
    );
    return true;
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { saved: true, path: relPath },
  });
  return true;
};

export const buildAttachmentContentDisposition = (
  rawFilename: string,
): string => {
  const clean = rawFilename.replace(/[\r\n"\\]/gu, "").trim() || "download";
  const asciiFallback = clean.replace(/[^a-zA-Z0-9._-]/gu, "_") || "download";
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
};

export const handleFilesDownload = async (
  response: ServerResponse,
  parsedUrl: URL,
  workspaceId: string,
  config: V1TransportConfig,
  headOnly: boolean,
): Promise<boolean> => {
  const relPath = parsedUrl.searchParams.get("path") ?? "";
  let root: string | undefined;
  if (workspaceId.length > 0) {
    try {
      root = await resolveWorkspaceHostRoot(config, workspaceId);
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to resolve workspace root",
        }),
      );
      return true;
    }
  }
  if (
    root === undefined ||
    relPath.trim().length === 0 ||
    isForbiddenPathSegment(relPath) ||
    !existsSync(root)
  ) {
    sendProblem(
      response,
      makeProblem("workspace-files/not-found", "not-found", "non-retryable"),
    );
    return true;
  }
  const rootReal = realpathSync(root);
  const target = resolve(rootReal, relPath);
  if (!existsSync(target)) {
    sendProblem(
      response,
      makeProblem("workspace-files/not-found", "not-found", "non-retryable"),
    );
    return true;
  }
  try {
    if (lstatSync(target).isSymbolicLink()) {
      sendProblem(
        response,
        makeProblem(
          "workspace-files/boundary-denied",
          "forbidden",
          "non-retryable",
        ),
      );
      return true;
    }
  } catch {
    sendProblem(
      response,
      makeProblem("workspace-files/not-found", "not-found", "non-retryable"),
    );
    return true;
  }
  const targetReal = realpathSync(target);
  if (
    !isWithinRoot(rootReal, targetReal) ||
    isForbiddenPathSegment(relative(rootReal, targetReal))
  ) {
    sendProblem(
      response,
      makeProblem(
        "workspace-files/boundary-denied",
        "forbidden",
        "non-retryable",
      ),
    );
    return true;
  }
  let fd: number;
  try {
    fd = openSync(
      targetReal,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (constants.O_NOFOLLOW ?? 0),
    );
  } catch {
    sendProblem(
      response,
      makeProblem(
        "workspace-files/boundary-denied",
        "forbidden",
        "non-retryable",
      ),
    );
    return true;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_DOWNLOAD_BYTES) {
      sendProblem(
        response,
        makeProblem(
          "workspace-files/invalid-download",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    const bytes = readFileSync(fd);
    response.writeHead(200, {
      "content-type":
        MIME_BY_EXT[extname(targetReal).toLowerCase()] ??
        "application/octet-stream",
      "content-disposition": buildAttachmentContentDisposition(
        basename(targetReal),
      ),
      ...SECURITY_RESPONSE_HEADERS,
      "cache-control": "no-store",
      "content-length": bytes.byteLength,
    });
    response.end(headOnly ? undefined : bytes);
    return true;
  } finally {
    closeSync(fd);
  }
};

export const handleFilesArchive = async (
  response: ServerResponse,
  parsedUrl: URL,
  workspaceId: string,
  config: V1TransportConfig,
  headOnly: boolean,
): Promise<boolean> => {
  const relPath = parsedUrl.searchParams.get("path") ?? "";
  let root: string | undefined;
  if (workspaceId.length > 0) {
    try {
      root = await resolveWorkspaceHostRoot(config, workspaceId);
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to resolve workspace root",
        }),
      );
      return true;
    }
  }
  if (
    root === undefined ||
    isForbiddenPathSegment(relPath) ||
    !existsSync(root)
  ) {
    sendProblem(
      response,
      makeProblem("workspace-files/not-found", "not-found", "non-retryable"),
    );
    return true;
  }
  const rootReal = realpathSync(root);
  const startDir = relPath.length > 0 ? resolve(rootReal, relPath) : rootReal;
  if (!existsSync(startDir)) {
    sendProblem(
      response,
      makeProblem("workspace-files/not-found", "not-found", "non-retryable"),
    );
    return true;
  }
  try {
    if (lstatSync(startDir).isSymbolicLink()) {
      sendProblem(
        response,
        makeProblem(
          "workspace-files/boundary-denied",
          "forbidden",
          "non-retryable",
        ),
      );
      return true;
    }
  } catch {
    sendProblem(
      response,
      makeProblem("workspace-files/not-found", "not-found", "non-retryable"),
    );
    return true;
  }
  const startReal = realpathSync(startDir);
  if (
    !isWithinRoot(rootReal, startReal) ||
    isForbiddenPathSegment(relative(rootReal, startReal))
  ) {
    sendProblem(
      response,
      makeProblem(
        "workspace-files/boundary-denied",
        "forbidden",
        "non-retryable",
      ),
    );
    return true;
  }
  const { files, truncated, includedFiles } = collectWorkspaceArchiveFiles(
    rootReal,
    startReal,
  );
  const archive = createTarGzBuffer(files);
  const archiveName = `${basename(startReal) || "workspace"}.tar.gz`;
  response.writeHead(200, {
    "content-type": "application/gzip",
    "content-disposition": buildAttachmentContentDisposition(archiveName),
    "x-arbor-archive-truncated": truncated ? "true" : "false",
    "x-arbor-archive-included-files": String(includedFiles),
    "access-control-expose-headers":
      "X-Arbor-Archive-Truncated, X-Arbor-Archive-Included-Files, Content-Disposition",
    ...SECURITY_RESPONSE_HEADERS,
    "cache-control": "no-store",
    "content-length": archive.byteLength,
  });
  response.end(headOnly ? undefined : archive);
  return true;
};

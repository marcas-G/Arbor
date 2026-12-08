import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { makeProblem } from "./errors.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  runSerializedSqlRead,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

const isWithinRoot = (rootReal: string, candidateReal: string): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const isForbiddenPathSegment = (relPath: string): boolean =>
  relPath
    .replaceAll("\\", "/")
    .split("/")
    .some((seg) => seg === ".git" || seg === "..");

export interface WorkspaceHostLocation {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly isChildWorkspace: boolean;
  readonly rawAddressPath: string | undefined;
  readonly resolvedHostPath: string | undefined;
  readonly rootHostPath: string | undefined;
  readonly displayPath: string | null;
  readonly existsOnDisk: boolean;
  readonly canCreateMissingDirectory: boolean;
}

const extractBoundaryPath = (
  jsonText: string | null | undefined,
): string | undefined => {
  if (typeof jsonText !== "string") return undefined;
  try {
    const parsed = JSON.parse(jsonText) as {
      addresses?: ReadonlyArray<{ _tag?: string; path?: string }>;
    };
    return parsed.addresses?.find(
      (entry) =>
        (entry._tag === "FileTree" || entry._tag === "GitWorktree") &&
        typeof entry.path === "string" &&
        entry.path.length > 0,
    )?.path;
  } catch {
    return undefined;
  }
};

export const inspectWorkspaceHostLocation = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<WorkspaceHostLocation | undefined> => {
  if (config.sql === undefined) return undefined;
  const rows = await runSerializedSqlRead(
    config.sql,
    config.sql.unsafe<{
      workspace_id: string;
      name: string;
      parent_workspace_id: string | null;
      resource_boundary: string;
      root_resource_boundary: string | null;
    }>(
      `SELECT w.workspace_id, w.name, w.parent_workspace_id, w.resource_boundary,
              rw.resource_boundary AS root_resource_boundary
       FROM workspaces w
       LEFT JOIN projects p ON p.project_id = w.project_id
       LEFT JOIN workspaces rw ON rw.workspace_id = p.root_workspace_id
       WHERE w.workspace_id = ?`,
      [workspaceId],
    ),
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  const isChildWorkspace = row.parent_workspace_id !== null;
  const rawAddressPath = extractBoundaryPath(row.resource_boundary);
  const rawRootPath = extractBoundaryPath(row.root_resource_boundary);
  const rootHostPath =
    rawRootPath !== undefined && isAbsolute(rawRootPath)
      ? resolve(rawRootPath)
      : undefined;

  let resolvedHostPath: string | undefined;
  if (rawAddressPath !== undefined) {
    if (isAbsolute(rawAddressPath)) {
      resolvedHostPath = resolve(rawAddressPath);
    } else if (rootHostPath !== undefined) {
      const candidate = resolve(rootHostPath, rawAddressPath);
      if (isWithinRoot(rootHostPath, candidate)) {
        resolvedHostPath = candidate;
      }
    }
  }

  const existsOnDisk =
    resolvedHostPath !== undefined &&
    existsSync(resolvedHostPath) &&
    (() => {
      try {
        return statSync(resolvedHostPath).isDirectory();
      } catch {
        return false;
      }
    })();

  let displayPath: string | null = null;
  if (resolvedHostPath !== undefined) {
    if (
      isChildWorkspace &&
      rootHostPath !== undefined &&
      isWithinRoot(rootHostPath, resolvedHostPath)
    ) {
      const rel = relative(rootHostPath, resolvedHostPath).replaceAll(
        "\\",
        "/",
      );
      displayPath = rel.length > 0 ? rel : resolvedHostPath;
    } else {
      displayPath = resolvedHostPath;
    }
  } else if (rawAddressPath !== undefined) {
    displayPath = rawAddressPath;
  }

  const canCreateMissingDirectory =
    !existsOnDisk &&
    resolvedHostPath !== undefined &&
    (isChildWorkspace
      ? rootHostPath !== undefined &&
        existsSync(rootHostPath) &&
        (() => {
          try {
            const rootReal = realpathSync(rootHostPath);
            const rel = relative(rootHostPath, resolvedHostPath).replaceAll(
              "\\",
              "/",
            );
            return (
              rel.length > 0 &&
              !isForbiddenPathSegment(rel) &&
              isWithinRoot(rootReal, resolve(rootReal, rel))
            );
          } catch {
            return false;
          }
        })()
      : existsSync(dirname(resolvedHostPath)));

  return {
    workspaceId: row.workspace_id,
    workspaceName: row.name,
    isChildWorkspace,
    rawAddressPath,
    resolvedHostPath,
    rootHostPath,
    displayPath,
    existsOnDisk,
    canCreateMissingDirectory,
  };
};

export const resolveWorkspaceHostRoot = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<string | undefined> => {
  const location = await inspectWorkspaceHostLocation(config, workspaceId);
  return location?.resolvedHostPath;
};

export const handleWorkspaceActivationSubRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  subRoute: string,
  method: string,
  workspaceId: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (subRoute === "resources/activation-status" && method === "GET") {
    if (workspaceId.length === 0 || config.sql === undefined) {
      sendProblem(
        response,
        makeProblem(
          "workspace-activation/invalid-workspace",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    let location: WorkspaceHostLocation | undefined;
    let intentRows: ReadonlyArray<{ status: string }>;
    try {
      location = await inspectWorkspaceHostLocation(config, workspaceId);
      if (location === undefined) {
        sendProblem(
          response,
          makeProblem(
            "workspace-activation/not-found",
            "not-found",
            "non-retryable",
          ),
        );
        return true;
      }
      intentRows = await runSerializedSqlRead(
        config.sql,
        config.sql.unsafe<{ status: string }>(
          `SELECT status FROM workspace_resource_activation_intents
           WHERE workspace_id = ?
           ORDER BY resource_boundary_revision DESC LIMIT 1`,
          [workspaceId],
        ),
      );
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to read workspace activation status",
        }),
      );
      return true;
    }
    const intentStatus = intentRows[0]?.status ?? "None";
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        workspaceId: location.workspaceId,
        workspaceName: location.workspaceName,
        isChildWorkspace: location.isChildWorkspace,
        status: intentStatus,
        displayPath: location.displayPath,
        existsOnDisk: location.existsOnDisk,
        canCreateMissingDirectory: location.canCreateMissingDirectory,
      },
    });
    return true;
  }

  if (subRoute === "resources/activate" && method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          workspaceId?: string;
          createMissingDirectories?: boolean;
        }
      | undefined;
    const effectiveWorkspaceId =
      workspaceId.length > 0
        ? workspaceId
        : typeof body?.workspaceId === "string"
          ? body.workspaceId.trim()
          : "";
    if (effectiveWorkspaceId.length === 0 || config.sql === undefined) {
      sendProblem(
        response,
        makeProblem(
          "workspace-activation/invalid-workspace",
          "validation",
          "non-retryable",
        ),
      );
      return true;
    }
    const createMissing = body?.createMissingDirectories === true;
    let location: WorkspaceHostLocation | undefined;
    try {
      location = await inspectWorkspaceHostLocation(
        config,
        effectiveWorkspaceId,
      );
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to inspect workspace host location",
        }),
      );
      return true;
    }
    if (location === undefined) {
      sendProblem(
        response,
        makeProblem(
          "workspace-activation/not-found",
          "not-found",
          "non-retryable",
        ),
      );
      return true;
    }
    if (createMissing && !location.existsOnDisk) {
      if (
        !location.canCreateMissingDirectory ||
        location.resolvedHostPath === undefined
      ) {
        sendProblem(
          response,
          makeProblem(
            "workspace-activation/directory-outside-boundary",
            "validation",
            "non-retryable",
          ),
        );
        return true;
      }
      try {
        if (location.isChildWorkspace && location.rootHostPath !== undefined) {
          const rootReal = realpathSync(location.rootHostPath);
          const rel = relative(
            location.rootHostPath,
            location.resolvedHostPath,
          ).replaceAll("\\", "/");
          const safeTarget = resolve(rootReal, rel);
          if (
            rel.length === 0 ||
            isForbiddenPathSegment(rel) ||
            !isWithinRoot(rootReal, safeTarget)
          ) {
            sendProblem(
              response,
              makeProblem(
                "workspace-activation/directory-outside-boundary",
                "forbidden",
                "non-retryable",
              ),
            );
            return true;
          }
          mkdirSync(safeTarget, { recursive: true });
        } else {
          mkdirSync(location.resolvedHostPath, { recursive: true });
        }
      } catch {
        sendProblem(
          response,
          makeProblem(
            "workspace-activation/mkdir-failed",
            "unavailable",
            "retryable",
          ),
        );
        return true;
      }
    }
    await config.runRecoverySweep?.();
    let updatedLocation: WorkspaceHostLocation | undefined;
    let intentRows: ReadonlyArray<{ status: string }>;
    try {
      updatedLocation = await inspectWorkspaceHostLocation(
        config,
        effectiveWorkspaceId,
      );
      intentRows = await runSerializedSqlRead(
        config.sql,
        config.sql.unsafe<{ status: string }>(
          `SELECT status FROM workspace_resource_activation_intents
           WHERE workspace_id = ?
           ORDER BY resource_boundary_revision DESC LIMIT 1`,
          [effectiveWorkspaceId],
        ),
      );
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to reload workspace activation status",
        }),
      );
      return true;
    }
    const intentStatus = intentRows[0]?.status ?? "None";
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        workspaceId: effectiveWorkspaceId,
        workspaceName: updatedLocation?.workspaceName ?? location.workspaceName,
        isChildWorkspace: location.isChildWorkspace,
        status: intentStatus,
        displayPath: updatedLocation?.displayPath ?? location.displayPath,
        existsOnDisk: updatedLocation?.existsOnDisk ?? false,
        canCreateMissingDirectory:
          updatedLocation?.canCreateMissingDirectory ?? false,
      },
    });
    return true;
  }

  return false;
};

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type Problem,
  SetWorkspacePermissionModeRequestSchema,
  type WorkDiffFileEntry,
  type WorkDiffRes,
  WorkIdSchema,
  WorkspaceIdSchema,
} from "@arbor/api-contracts";
import {
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  isWorkspacePermissionMode,
  type ProjectId,
  resolveEffectiveWorkspacePermissionMode,
  type WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import { Effect, Exit, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { failureResponse, makeProblem } from "./errors.js";
import type { HttpShell } from "./http.js";

const PERMISSION_MODE_PATTERN =
  /^\/api\/v1\/workspaces\/([^/]+)\/permission-mode$/u;
const WORK_DIFF_PATTERN = /^\/api\/v1\/works\/([^/]+)\/diff$/u;
const MAX_V1_BODY_BYTES = 1024 * 1024;
const MAX_DIFF_FILES = 200;

export type WorkDiffProvider = (workId: string) => Promise<WorkDiffRes | null>;

export interface Wave3TransportConfig {
  readonly sql?: SqlClient | undefined;
  readonly http?: HttpShell | undefined;
  readonly workDiffProvider?: WorkDiffProvider | undefined;
}

interface WorkspaceLineageRow {
  readonly workspace_id: string;
  readonly project_id: string;
  readonly parent_workspace_id: string | null;
}

interface PermissionModeRow {
  readonly workspace_id: string;
  readonly mode: string;
  readonly human_locked: number;
  readonly revision: number;
  readonly updated_at: string;
  readonly updated_by: string;
  readonly reason: string | null;
}

interface WorkRow {
  readonly work_id: string;
  readonly project_id: string;
  readonly workspace_id: string;
  readonly revision: number;
}

interface EnvironmentChangeRow {
  readonly change_id: string;
  readonly from_revision: string;
  readonly to_revision: string;
  readonly changed_regions_json: string;
  readonly cause: string;
  readonly recorded_at: string;
}

const sendJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
): void => {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": bytes.byteLength,
  });
  response.end(bytes);
};

const sendProblem = (response: ServerResponse, problem: Problem): void => {
  const res = failureResponse(problem);
  sendJson(response, res.status, res);
};

const readJsonBody = (
  request: IncomingMessage,
  maxBytes = MAX_V1_BODY_BYTES,
): Promise<unknown> =>
  new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes <= maxBytes) chunks.push(chunk);
    });
    request.on("end", () => {
      if (bytes > maxBytes) {
        resolveBody(null);
        return;
      }
      if (chunks.length === 0) {
        resolveBody(undefined);
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolveBody(null);
      }
    });
    request.on("error", () => resolveBody(null));
  });

const decodeSegment = (raw: string): string | null => {
  try {
    const value = decodeURIComponent(raw);
    return value.trim().length > 0 ? value : null;
  } catch {
    return null;
  }
};

export const isWave3V1Route = (path: string, method: string): boolean => {
  const m = method.toUpperCase();
  if (PERMISSION_MODE_PATTERN.test(path) && (m === "GET" || m === "PUT")) {
    return true;
  }
  return WORK_DIFF_PATTERN.test(path) && m === "GET";
};

const handleGetPermissionMode = async (
  response: ServerResponse,
  workspaceId: string,
  config: Wave3TransportConfig,
): Promise<void> => {
  if (config.sql === undefined) {
    sendProblem(
      response,
      makeProblem("transport/unavailable", "unavailable", "retryable", {
        detail: "SQL persistence unavailable",
      }),
    );
    return;
  }
  const sql = config.sql;
  const rows = await Effect.runPromise(
    sql.unsafe<WorkspaceLineageRow>(
      "SELECT workspace_id, project_id, parent_workspace_id FROM workspaces WHERE workspace_id = ?",
      [workspaceId],
    ),
  );
  const workspace = rows[0];
  if (workspace === undefined) {
    sendProblem(
      response,
      makeProblem("transport/not-found", "not-found", "non-retryable", {
        workspaceId,
      }),
    );
    return;
  }
  const projectWorkspaces = await Effect.runPromise(
    sql.unsafe<WorkspaceLineageRow>(
      "SELECT workspace_id, project_id, parent_workspace_id FROM workspaces WHERE project_id = ?",
      [workspace.project_id],
    ),
  );
  const modeRows = await Effect.runPromise(
    sql.unsafe<PermissionModeRow>(
      `SELECT workspace_id, mode, human_locked, revision, updated_at, updated_by, reason
         FROM workspace_permission_modes
        WHERE project_id = ?`,
      [workspace.project_id],
    ),
  );
  const byWs = new Map(projectWorkspaces.map((w) => [w.workspace_id, w]));
  const modesByWs = new Map<
    WorkspaceId,
    { readonly mode: WorkspacePermissionMode; readonly humanLocked: boolean }
  >();
  for (const row of modeRows) {
    if (isWorkspacePermissionMode(row.mode)) {
      modesByWs.set(row.workspace_id as WorkspaceId, {
        mode: row.mode,
        humanLocked: row.human_locked === 1,
      });
    }
  }
  const lineage: Array<{
    readonly workspaceId: WorkspaceId;
    readonly parentWorkspaceId: WorkspaceId | null;
    readonly mode?: WorkspacePermissionMode;
    readonly humanLocked?: boolean;
  }> = [];
  const visited = new Set<string>();
  let cursor: WorkspaceLineageRow | undefined = workspace;
  while (cursor !== undefined && !visited.has(cursor.workspace_id)) {
    visited.add(cursor.workspace_id);
    const wsId = cursor.workspace_id as WorkspaceId;
    const rec = modesByWs.get(wsId);
    lineage.push({
      workspaceId: wsId,
      parentWorkspaceId:
        cursor.parent_workspace_id === null
          ? null
          : (cursor.parent_workspace_id as WorkspaceId),
      ...(rec === undefined
        ? {}
        : { mode: rec.mode, humanLocked: rec.humanLocked }),
    });
    cursor =
      cursor.parent_workspace_id === null
        ? undefined
        : byWs.get(cursor.parent_workspace_id);
  }
  const resolved = resolveEffectiveWorkspacePermissionMode({
    projectId: workspace.project_id as ProjectId,
    workspaceId: workspaceId as WorkspaceId,
    lineage,
  });
  const current = modeRows.find((r) => r.workspace_id === workspaceId);
  const permissionMode: WorkspacePermissionMode =
    current !== undefined && isWorkspacePermissionMode(current.mode)
      ? current.mode
      : DEFAULT_WORKSPACE_PERMISSION_MODE;
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      workspaceId,
      permissionMode,
      effectiveMode: resolved.effectiveMode,
      humanLocked: current !== undefined ? current.human_locked === 1 : false,
      revision: current !== undefined ? Number(current.revision) : 0,
      updatedAt: current?.updated_at ?? null,
      updatedBy: current?.updated_by ?? null,
      reason: current?.reason ?? null,
    },
  });
};

const handlePutPermissionMode = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string,
  config: Wave3TransportConfig,
): Promise<void> => {
  const rawBody = await readJsonBody(request);
  if (rawBody === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid or oversized JSON body",
      }),
    );
    return;
  }
  const decoded = Schema.decodeUnknownExit(
    SetWorkspacePermissionModeRequestSchema,
  )(rawBody);
  if (!Exit.isSuccess(decoded)) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: String(decoded.cause),
      }),
    );
    return;
  }
  if (config.sql === undefined || config.http === undefined) {
    sendProblem(
      response,
      makeProblem("transport/unavailable", "unavailable", "retryable", {
        detail: "command gateway unavailable",
      }),
    );
    return;
  }
  const wsRows = await Effect.runPromise(
    config.sql.unsafe<{ readonly project_id: string }>(
      "SELECT project_id FROM workspaces WHERE workspace_id = ?",
      [workspaceId],
    ),
  );
  const ws = wsRows[0];
  if (ws === undefined) {
    sendProblem(
      response,
      makeProblem("transport/not-found", "not-found", "non-retryable", {
        workspaceId,
      }),
    );
    return;
  }
  const authorization = request.headers.authorization;
  const result = await Effect.runPromise(
    config.http.handle({
      method: "POST",
      path: "/commands",
      ...(authorization !== undefined ? { authorization } : {}),
      body: {
        commandType: "SetWorkspacePermissionMode",
        commandId: `cmd_${randomUUID()}`,
        projectId: ws.project_id,
        payload: {
          workspaceId,
          permissionMode: decoded.value.permissionMode,
          ...(decoded.value.reason !== undefined
            ? { reason: decoded.value.reason }
            : {}),
        },
      },
    }),
  );
  sendJson(response, result.status, result);
};

const extractDiffFilesFromChanges = (
  changes: ReadonlyArray<EnvironmentChangeRow>,
): {
  readonly files: ReadonlyArray<WorkDiffFileEntry>;
  readonly truncated: boolean;
} => {
  const seen = new Map<string, WorkDiffFileEntry>();
  let truncated = false;
  for (const change of changes) {
    let regions: unknown;
    try {
      regions = JSON.parse(change.changed_regions_json);
    } catch {
      continue;
    }
    if (!Array.isArray(regions)) continue;
    for (const region of regions) {
      if (seen.size >= MAX_DIFF_FILES) {
        truncated = true;
        break;
      }
      if (typeof region !== "object" || region === null) continue;
      const rec = region as Record<string, unknown>;
      const pathValue =
        typeof rec.path === "string"
          ? rec.path
          : typeof rec.relativePath === "string"
            ? rec.relativePath
            : typeof rec.normalizedRegion === "object" &&
                rec.normalizedRegion !== null &&
                typeof (rec.normalizedRegion as Record<string, unknown>)
                  .path === "string"
              ? ((rec.normalizedRegion as Record<string, unknown>)
                  .path as string)
              : null;
      if (pathValue === null || pathValue.trim().length === 0) continue;
      const trimmed = pathValue.trim();
      if (!seen.has(trimmed)) {
        seen.set(trimmed, {
          path: trimmed,
          status: "Modified",
          unifiedDiff: "",
          truncated: false,
        });
      }
    }
  }
  return { files: [...seen.values()], truncated };
};

const handleGetWorkDiff = async (
  response: ServerResponse,
  workId: string,
  config: Wave3TransportConfig,
): Promise<void> => {
  if (config.workDiffProvider !== undefined) {
    const provided = await config.workDiffProvider(workId);
    if (provided === null) {
      sendProblem(
        response,
        makeProblem("transport/not-found", "not-found", "non-retryable", {
          workId,
        }),
      );
      return;
    }
    sendJson(response, 200, { ok: true, status: 200, body: provided });
    return;
  }
  if (config.sql === undefined) {
    sendProblem(
      response,
      makeProblem("transport/unavailable", "unavailable", "retryable", {
        detail: "SQL persistence unavailable",
      }),
    );
    return;
  }
  const workRows = await Effect.runPromise(
    config.sql.unsafe<WorkRow>(
      "SELECT work_id, project_id, workspace_id, revision FROM works WHERE work_id = ?",
      [workId],
    ),
  );
  const work = workRows[0];
  if (work === undefined) {
    sendProblem(
      response,
      makeProblem("transport/not-found", "not-found", "non-retryable", {
        workId,
      }),
    );
    return;
  }
  let changeRows: ReadonlyArray<EnvironmentChangeRow> = [];
  try {
    changeRows = await Effect.runPromise(
      config.sql.unsafe<EnvironmentChangeRow>(
        `SELECT change_id, from_revision, to_revision, changed_regions_json, cause, recorded_at
           FROM environment_changes
          WHERE project_id = ?
          ORDER BY recorded_at DESC
          LIMIT 25`,
        [work.project_id],
      ),
    );
  } catch {
    changeRows = [];
  }
  const { files, truncated } = extractDiffFilesFromChanges(changeRows);
  const body: WorkDiffRes = {
    workId: work.work_id,
    baseRevision: Number(work.revision),
    files,
    truncated,
  };
  sendJson(response, 200, { ok: true, status: 200, body });
};

export const handleWave3V1Request = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: Wave3TransportConfig,
): Promise<boolean> => {
  const m = method.toUpperCase();
  const modeMatch = PERMISSION_MODE_PATTERN.exec(path);
  if (modeMatch !== null && (m === "GET" || m === "PUT")) {
    const workspaceId = decodeSegment(modeMatch[1] ?? "");
    if (
      workspaceId === null ||
      !Exit.isSuccess(Schema.decodeUnknownExit(WorkspaceIdSchema)(workspaceId))
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid workspaceId" },
        ),
      );
      return true;
    }
    if (m === "GET") {
      await handleGetPermissionMode(response, workspaceId, config);
    } else {
      await handlePutPermissionMode(request, response, workspaceId, config);
    }
    return true;
  }

  const diffMatch = WORK_DIFF_PATTERN.exec(path);
  if (diffMatch !== null && m === "GET") {
    const workId = decodeSegment(diffMatch[1] ?? "");
    if (
      workId === null ||
      !Exit.isSuccess(Schema.decodeUnknownExit(WorkIdSchema)(workId))
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid workId" },
        ),
      );
      return true;
    }
    await handleGetWorkDiff(response, workId, config);
    return true;
  }

  return false;
};

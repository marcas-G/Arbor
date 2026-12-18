import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type Problem,
  SetWorkspacePermissionModeRequestSchema,
  type WorkDiffFileEntry,
  type WorkDiffRes,
  WorkIdSchema,
  type WorkspaceDiffRes,
  WorkspaceIdSchema,
} from "@arbor/api-contracts";
import { newUuid7 } from "@arbor/application";
import {
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  isWorkspacePermissionMode,
  type ProjectId,
  resolveEffectiveWorkspacePermissionMode,
  type WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import { Effect, Exit, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { makeDaemonWorkspaceDiffProvider } from "../runtime/work-diff-provider.js";
import { LOCAL_PRINCIPAL } from "./auth.js";
import { failureResponse, makeProblem } from "./errors.js";
import type { HttpShell } from "./http.js";
import { readJsonBodyResult, sendStandardJson } from "./http-standards.js";
import { safeDecodePathSegment } from "./v1-transport-common.js";

const PERMISSION_MODE_PATTERN =
  /^\/api\/v1\/workspaces\/([^/]+)\/permission-mode$/u;
const WORK_DIFF_PATTERN = /^\/api\/v1\/works\/([^/]+)\/diff$/u;
const WORKSPACE_DIFF_PATTERN = /^\/api\/v1\/workspaces\/([^/]+)\/diff$/u;
const MAX_V1_BODY_BYTES = 1024 * 1024;
const MAX_DIFF_FILES = 200;

export type WorkDiffProvider = (workId: string) => Promise<WorkDiffRes | null>;
export type WorkspaceDiffProvider = (
  workspaceId: string,
) => Promise<WorkspaceDiffRes | null>;

export interface Wave3TransportConfig {
  readonly sql?: SqlClient | undefined;
  readonly http?: HttpShell | undefined;
  readonly workDiffProvider?: WorkDiffProvider | undefined;
  readonly workspaceDiffProvider?: WorkspaceDiffProvider | undefined;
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
  sendStandardJson(response, status, body);
};

const sendProblem = (response: ServerResponse, problem: Problem): void => {
  const res = failureResponse(problem);
  sendJson(response, res.status, res);
};

const decodeSegment = (raw: string): string | null => {
  const value = safeDecodePathSegment(raw);
  return value !== null && value.trim().length > 0 ? value : null;
};

export const isWave3V1Route = (path: string, method: string): boolean => {
  const m = method.toUpperCase();
  if (PERMISSION_MODE_PATTERN.test(path) && (m === "GET" || m === "PUT")) {
    return true;
  }
  return (
    (WORK_DIFF_PATTERN.test(path) || WORKSPACE_DIFF_PATTERN.test(path)) &&
    m === "GET"
  );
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
  let workspace: WorkspaceLineageRow | undefined;
  let projectWorkspaces: ReadonlyArray<WorkspaceLineageRow>;
  let modeRows: ReadonlyArray<PermissionModeRow>;
  let grantRows: ReadonlyArray<{
    readonly permission_grant_id: string;
    readonly subject_kind: string | null;
    readonly subject_ref: string | null;
    readonly capability: string | null;
    readonly target: string | null;
    readonly expires_at: string | null;
    readonly revision: number | null;
  }>;
  try {
    const loaded = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        Effect.gen(function* () {
          const rows = yield* sql.unsafe<WorkspaceLineageRow>(
            "SELECT workspace_id, project_id, parent_workspace_id FROM workspaces WHERE workspace_id = ?",
            [workspaceId],
          );
          const ws = rows[0];
          if (ws === undefined) {
            return null;
          }
          const projWs = yield* sql.unsafe<WorkspaceLineageRow>(
            "SELECT workspace_id, project_id, parent_workspace_id FROM workspaces WHERE project_id = ?",
            [ws.project_id],
          );
          const modes = yield* sql.unsafe<PermissionModeRow>(
            `SELECT workspace_id, mode, human_locked, revision, updated_at, updated_by, reason
               FROM workspace_permission_modes
              WHERE project_id = ?`,
            [ws.project_id],
          );
          const nowIso = new Date().toISOString();
          const grants = yield* sql.unsafe<{
            readonly permission_grant_id: string;
            readonly subject_kind: string | null;
            readonly subject_ref: string | null;
            readonly capability: string | null;
            readonly target: string | null;
            readonly expires_at: string | null;
            readonly revision: number | null;
          }>(
            `SELECT permission_grant_id, subject_kind, subject_ref, capability, target, expires_at, revision
               FROM permission_grants
              WHERE project_id = ?
                AND state = 'Active'
                AND (expires_at IS NULL OR expires_at > ?)
                AND (
                  target = ?
                  OR target = ?
                  OR target = '*'
                  OR (subject_kind = 'WorkspaceAgent' AND subject_ref = ?)
                )`,
            [ws.project_id, nowIso, workspaceId, ws.project_id, workspaceId],
          );
          return { ws, projWs, modes, grants };
        }),
      ),
    );
    if (loaded === null) {
      sendProblem(
        response,
        makeProblem("transport/not-found", "not-found", "non-retryable", {
          workspaceId,
        }),
      );
      return;
    }
    workspace = loaded.ws;
    projectWorkspaces = loaded.projWs;
    modeRows = loaded.modes;
    grantRows = loaded.grants;
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to read workspace permission mode",
      }),
    );
    return;
  }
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
  const permissionGrants = grantRows
    .filter((row) => row.capability !== null && row.target !== null)
    .map((row) => ({
      permissionGrantId: row.permission_grant_id,
      ...(row.subject_kind === "WorkspaceAgent" && row.subject_ref !== null
        ? {
            subject: {
              _tag: "WorkspaceAgent",
              workspaceId: row.subject_ref,
            },
            subjectRef: row.subject_ref,
          }
        : row.subject_kind === "Execution" && row.subject_ref !== null
          ? {
              subject: { _tag: "Execution", executionId: row.subject_ref },
              subjectRef: row.subject_ref,
            }
          : row.subject_kind === "HumanPrincipal" && row.subject_ref !== null
            ? {
                subject: {
                  _tag: "HumanPrincipal",
                  principal: row.subject_ref,
                },
                subjectRef: row.subject_ref,
              }
            : { subjectRef: row.subject_ref ?? "" }),
      capability: row.capability,
      target: row.target,
      expiresAt: row.expires_at,
      ...(row.revision !== null ? { revision: Number(row.revision) } : {}),
    }));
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
      permissionGrants,
    },
  });
};

const handlePutPermissionMode = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string,
  config: Wave3TransportConfig,
  actorPrincipal?: string,
): Promise<void> => {
  const bodyRes = await readJsonBodyResult(request, MAX_V1_BODY_BYTES);
  if (!bodyRes.ok) {
    sendProblem(
      response,
      bodyRes.reason === "payload-too-large"
        ? makeProblem(
            "transport/payload-too-large",
            "payload-too-large",
            "non-retryable",
          )
        : makeProblem(
            "transport/invalid-request",
            "validation",
            "non-retryable",
            { detail: "invalid JSON body" },
          ),
    );
    return;
  }
  const decoded = Schema.decodeUnknownExit(
    SetWorkspacePermissionModeRequestSchema,
  )(bodyRes.body);
  if (!Exit.isSuccess(decoded)) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "schema validation failed",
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
  let wsRows: ReadonlyArray<{ readonly project_id: string }>;
  try {
    wsRows = await Effect.runPromise(
      withSerializedSqliteRead(
        config.sql,
        config.sql.unsafe<{ readonly project_id: string }>(
          "SELECT project_id FROM workspaces WHERE workspace_id = ?",
          [workspaceId],
        ),
      ),
    );
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to resolve workspace",
      }),
    );
    return;
  }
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
        commandId: `cmd_${newUuid7("v1-permission-mode", `${workspaceId}:${randomUUID()}`)}`,
        projectId: ws.project_id,
        actor: actorPrincipal ?? LOCAL_PRINCIPAL,
        issuedAt: new Date().toISOString(),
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
  const sql = config.sql;
  let work: WorkRow | undefined;
  let changeRows: ReadonlyArray<EnvironmentChangeRow>;
  try {
    const loaded = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        Effect.gen(function* () {
          const workRows = yield* sql.unsafe<WorkRow>(
            "SELECT work_id, project_id, workspace_id, revision FROM works WHERE work_id = ?",
            [workId],
          );
          const found = workRows[0];
          if (found === undefined) return null;
          const changes = yield* sql.unsafe<EnvironmentChangeRow>(
            `SELECT change_id, from_revision, to_revision, changed_regions_json, cause, recorded_at
               FROM environment_changes
              WHERE project_id = ?
              ORDER BY recorded_at DESC
              LIMIT 25`,
            [found.project_id],
          );
          return { found, changes };
        }),
      ),
    );
    if (loaded === null) {
      sendProblem(
        response,
        makeProblem("transport/not-found", "not-found", "non-retryable", {
          workId,
        }),
      );
      return;
    }
    work = loaded.found;
    changeRows = loaded.changes;
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to read work diff",
      }),
    );
    return;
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

const handleGetWorkspaceDiff = async (
  response: ServerResponse,
  workspaceId: string,
  config: Wave3TransportConfig,
): Promise<void> => {
  const provider =
    config.workspaceDiffProvider ??
    (config.sql !== undefined
      ? makeDaemonWorkspaceDiffProvider(config.sql)
      : undefined);
  if (provider === undefined) {
    sendProblem(
      response,
      makeProblem("transport/unavailable", "unavailable", "retryable", {
        detail: "SQL persistence unavailable",
      }),
    );
    return;
  }
  try {
    const provided = await provider(workspaceId);
    if (provided === null) {
      sendProblem(
        response,
        makeProblem("transport/not-found", "not-found", "non-retryable", {
          workspaceId,
        }),
      );
      return;
    }
    sendJson(response, 200, { ok: true, status: 200, body: provided });
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to read workspace diff",
      }),
    );
  }
};

export const handleWave3V1Request = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: Wave3TransportConfig,
  principal?: string,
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
      await handlePutPermissionMode(
        request,
        response,
        workspaceId,
        config,
        principal,
      );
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

  const wsDiffMatch = WORKSPACE_DIFF_PATTERN.exec(path);
  if (wsDiffMatch !== null && m === "GET") {
    const workspaceId = decodeSegment(wsDiffMatch[1] ?? "");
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
    await handleGetWorkspaceDiff(response, workspaceId, config);
    return true;
  }

  return false;
};

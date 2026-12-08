import type { IncomingMessage, ServerResponse } from "node:http";
import type { WorkspaceTerminalRunRequestDto } from "@arbor/api-contracts";
import type { SandboxProcessRunner } from "@arbor/ports";
import { buildWorkspaceRepoMap } from "@arbor/tool-runtime";
import {
  makeWorkspaceBackgroundProcessManager,
  type WorkspaceBackgroundProcessManager,
} from "../runtime/background-process-manager.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  runSerializedSqlRead,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

export type TerminalTransportConfig = V1TransportConfig & {
  readonly processManager?: WorkspaceBackgroundProcessManager | undefined;
  readonly terminalRunner?: SandboxProcessRunner | undefined;
};

const sharedProcessManager = makeWorkspaceBackgroundProcessManager();
const activeSharedTerminalWorkspaces = new Set<string>();

export const stopAllSharedBackgroundProcesses = (): number => {
  let stopped = 0;
  for (const workspaceId of activeSharedTerminalWorkspaces) {
    stopped += sharedProcessManager.stopAllForWorkspace(workspaceId);
  }
  activeSharedTerminalWorkspaces.clear();
  return stopped;
};

const MAX_TERMINAL_TIMEOUT_MS = 600_000;

export const resolveWorkspaceInfo = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<{
  readonly exists: boolean;
  readonly root: string | null;
}> => {
  if (config.sql === undefined) return { exists: true, root: null };
  const rows = await runSerializedSqlRead(
    config.sql,
    config.sql.unsafe<{
      readonly project_id?: string;
      readonly resource_boundary?: string;
    }>(
      "SELECT project_id, resource_boundary FROM workspaces WHERE workspace_id = ? LIMIT 1",
      [workspaceId],
    ),
  );
  const row = rows[0];
  if (row === undefined) {
    return { exists: false, root: null };
  }
  const raw = row.resource_boundary;
  if (typeof raw !== "string") return { exists: true, root: null };
  try {
    const parsed = JSON.parse(raw) as {
      readonly addresses?: ReadonlyArray<{
        readonly _tag?: string;
        readonly path?: string;
      }>;
    };
    const found = parsed.addresses?.find(
      (a) =>
        (a._tag === "FileTree" || a._tag === "GitWorktree") &&
        typeof a.path === "string" &&
        a.path.length > 0,
    );
    return { exists: true, root: found?.path ?? null };
  } catch {
    return { exists: true, root: null };
  }
};

const resolveCheckedWorkspaceId = (
  pathWorkspaceId: string | null,
  bodyWorkspaceId: unknown,
  queryWorkspaceId: string | null,
): string | null => {
  if (pathWorkspaceId !== null) {
    if (
      typeof bodyWorkspaceId === "string" &&
      bodyWorkspaceId.length > 0 &&
      bodyWorkspaceId !== pathWorkspaceId
    ) {
      return null;
    }
    return pathWorkspaceId;
  }
  if (typeof bodyWorkspaceId === "string") return bodyWorkspaceId;
  return queryWorkspaceId ?? "";
};

export const handleCodeIntelligenceRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  parsedUrl: URL,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (method !== "GET" && method !== "POST") {
    sendMethodNotAllowed(response, ["GET", "POST"]);
    return true;
  }
  let body:
    | { readonly workspaceId?: string; readonly query?: string }
    | undefined;
  if (method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    body = read.body as
      | { readonly workspaceId?: string; readonly query?: string }
      | undefined;
  }
  const match = /^\/api\/v1\/workspaces\/([^/]+)\/code-intelligence$/u.exec(
    path,
  );
  const decodedPathWs =
    match !== null ? safeDecodePathSegment(match[1] ?? "") : null;
  if (match !== null && decodedPathWs === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return true;
  }
  const workspaceId = resolveCheckedWorkspaceId(
    decodedPathWs,
    body?.workspaceId,
    parsedUrl.searchParams.get("workspaceId"),
  );
  if (workspaceId === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "workspaceId in body does not match path",
      }),
    );
    return true;
  }
  const queryText =
    typeof body?.query === "string"
      ? body.query
      : (parsedUrl.searchParams.get("q") ??
        parsedUrl.searchParams.get("query") ??
        undefined);
  let root: string | null = null;
  if (workspaceId.length > 0) {
    try {
      root = (await resolveWorkspaceInfo(config, workspaceId)).root;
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
  if (root === null) {
    sendProblem(
      response,
      makeProblem("workspace/not-found", "not-found", "non-retryable"),
    );
    return true;
  }
  const result = buildWorkspaceRepoMap(root, {
    ...(typeof queryText === "string" ? { query: queryText } : {}),
  });
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { workspaceId, ...result },
  });
  return true;
};

export const handleBackgroundProcessItemRoute = async (
  response: ServerResponse,
  method: string,
  config: TerminalTransportConfig,
  rawWorkspaceId: string,
  rawProcessId: string,
): Promise<boolean> => {
  if (method !== "DELETE") {
    sendMethodNotAllowed(response, ["DELETE"]);
    return true;
  }
  const procMgr = config.processManager ?? sharedProcessManager;
  const workspaceId = safeDecodePathSegment(rawWorkspaceId);
  const processId = safeDecodePathSegment(rawProcessId);
  if (
    workspaceId === null ||
    workspaceId.trim().length === 0 ||
    processId === null ||
    processId.trim().length === 0
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId or processId",
      }),
    );
    return true;
  }
  try {
    const info = await resolveWorkspaceInfo(config, workspaceId);
    if (!info.exists) {
      sendProblem(
        response,
        makeProblem("workspace/not-found", "not-found", "non-retryable"),
      );
      return true;
    }
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to verify workspace",
      }),
    );
    return true;
  }
  const stopped = procMgr.stopProcess(workspaceId, processId);
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      stopped,
      processId,
      processes: procMgr.listForWorkspace(workspaceId),
    },
  });
  return true;
};

export const handleBackgroundProcessesRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  parsedUrl: URL,
  config: TerminalTransportConfig,
): Promise<boolean> => {
  if (method !== "GET" && method !== "POST" && method !== "DELETE") {
    sendMethodNotAllowed(response, ["GET", "POST", "DELETE"]);
    return true;
  }
  const procMgr = config.processManager ?? sharedProcessManager;
  let body:
    | {
        readonly workspaceId?: string;
        readonly action?: "list" | "stop" | "stop-all";
        readonly processId?: string;
      }
    | undefined;
  if (method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    body = read.body as
      | {
          readonly workspaceId?: string;
          readonly action?: "list" | "stop" | "stop-all";
          readonly processId?: string;
        }
      | undefined;
  }
  const match = /^\/api\/v1\/workspaces\/([^/]+)\/background-processes$/u.exec(
    path,
  );
  const decodedPathWs =
    match !== null ? safeDecodePathSegment(match[1] ?? "") : null;
  if (match !== null && decodedPathWs === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return true;
  }
  const workspaceId = resolveCheckedWorkspaceId(
    decodedPathWs,
    body?.workspaceId,
    parsedUrl.searchParams.get("workspaceId"),
  );
  if (workspaceId === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "workspaceId in body does not match path",
      }),
    );
    return true;
  }
  if (workspaceId.length > 0) {
    try {
      const info = await resolveWorkspaceInfo(config, workspaceId);
      if (!info.exists) {
        sendProblem(
          response,
          makeProblem("workspace/not-found", "not-found", "non-retryable"),
        );
        return true;
      }
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to verify workspace",
        }),
      );
      return true;
    }
  }
  if (method === "DELETE" || body?.action === "stop-all") {
    procMgr.stopAllForWorkspace(workspaceId);
  } else if (body?.action === "stop" && typeof body.processId === "string") {
    procMgr.stopProcess(workspaceId, body.processId);
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { processes: procMgr.listForWorkspace(workspaceId) },
  });
  return true;
};

export const handleTerminalRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: TerminalTransportConfig,
): Promise<boolean> => {
  if (method !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }
  const procMgr = config.processManager ?? sharedProcessManager;
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as Partial<WorkspaceTerminalRunRequestDto> | undefined;
  const match = /^\/api\/v1\/workspaces\/([^/]+)\/terminal$/u.exec(path);
  const decodedPathWs =
    match !== null ? safeDecodePathSegment(match[1] ?? "") : null;
  if (match !== null && decodedPathWs === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return true;
  }
  const workspaceId = resolveCheckedWorkspaceId(
    decodedPathWs,
    body?.workspaceId,
    null,
  );
  if (
    workspaceId === null ||
    workspaceId.length === 0 ||
    typeof body?.command !== "string" ||
    body.command.trim().length === 0
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable"),
    );
    return true;
  }
  if (
    body.timeoutMs !== undefined &&
    (typeof body.timeoutMs !== "number" ||
      !Number.isSafeInteger(body.timeoutMs) ||
      body.timeoutMs < 1 ||
      body.timeoutMs > MAX_TERMINAL_TIMEOUT_MS)
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: `timeoutMs must be an integer between 1 and ${MAX_TERMINAL_TIMEOUT_MS}`,
      }),
    );
    return true;
  }
  try {
    const info = await resolveWorkspaceInfo(config, workspaceId);
    if (!info.exists) {
      sendProblem(
        response,
        makeProblem("workspace/not-found", "not-found", "non-retryable"),
      );
      return true;
    }
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to verify workspace",
      }),
    );
    return true;
  }
  if (procMgr === sharedProcessManager) {
    activeSharedTerminalWorkspaces.add(workspaceId);
  }
  const runner =
    config.terminalRunner ?? config.terminalRunnerForWorkspace?.(workspaceId);
  const result = await procMgr.runCommand({
    workspaceId,
    command: body.command,
    ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
    ...(body.background === true ? { background: true } : {}),
    ...(typeof body.timeoutMs === "number"
      ? { timeoutMs: body.timeoutMs }
      : {}),
    ...(runner !== undefined ? { runner } : {}),
  });
  if (result.unavailable === true) {
    sendProblem(
      response,
      makeProblem("sandbox/unavailable", "unavailable", "retryable", {
        detail: result.stderr,
      }),
    );
    return true;
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { ok: result.exitCode === 0 || result.background, ...result },
  });
  return true;
};

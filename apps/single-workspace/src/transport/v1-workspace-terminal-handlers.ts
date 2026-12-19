import type { IncomingMessage, ServerResponse } from "node:http";
import type { WorkspaceTerminalRunRequestDto } from "@arbor/api-contracts";
import type { SandboxProcessRunner } from "@arbor/ports";
import { buildWorkspaceRepoMap } from "@arbor/tool-runtime";
import {
  sharedBackgroundProcessManager,
  stopAllSharedBackgroundProcesses,
  type WorkspaceBackgroundProcessManager,
} from "../runtime/background-process-manager.js";

export { stopAllSharedBackgroundProcesses };

import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  extractWorkspaceBoundaryPath,
  readStrictJsonBody,
  runSerializedSqlRead,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import {
  sharedTerminalSessionManager,
  tryApplyTerminalBuiltin,
  type WorkspaceTerminalSessionManager,
} from "./workspace-terminal-session.js";

export type TerminalTransportConfig = V1TransportConfig & {
  readonly processManager?: WorkspaceBackgroundProcessManager | undefined;
  readonly terminalRunner?: SandboxProcessRunner | undefined;
  readonly terminalSessionManager?: WorkspaceTerminalSessionManager | undefined;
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
  return { exists: true, root: extractWorkspaceBoundaryPath(raw) ?? null };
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
  const procMgr = config.processManager ?? sharedBackgroundProcessManager;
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
  const procMgr = config.processManager ?? sharedBackgroundProcessManager;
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
  const sessionMgr =
    config.terminalSessionManager ?? sharedTerminalSessionManager;
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      processes: procMgr.listForWorkspace(workspaceId),
      ...(workspaceId.length > 0
        ? { terminalSession: sessionMgr.getSnapshot(workspaceId) }
        : {}),
    },
  });
  return true;
};

const validateTerminalRunRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  decodedPathWs: string | null,
  hasPathWs: boolean,
  config: TerminalTransportConfig,
): Promise<{
  readonly workspaceId: string;
  readonly workspaceRoot: string | null;
  readonly command: string;
  readonly cwd?: string;
  readonly background: boolean;
  readonly timeoutMs?: number;
} | null> => {
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return null;
  const body = read.body as Partial<WorkspaceTerminalRunRequestDto> | undefined;
  if (hasPathWs && decodedPathWs === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return null;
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
    return null;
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
    return null;
  }
  let workspaceRoot: string | null = null;
  try {
    const info = await resolveWorkspaceInfo(config, workspaceId);
    if (!info.exists) {
      sendProblem(
        response,
        makeProblem("workspace/not-found", "not-found", "non-retryable"),
      );
      return null;
    }
    workspaceRoot = info.root;
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to verify workspace",
      }),
    );
    return null;
  }
  return {
    workspaceId,
    workspaceRoot,
    command: body.command,
    ...(typeof body.cwd === "string" && body.cwd.trim().length > 0
      ? { cwd: body.cwd.trim() }
      : {}),
    background: body.background === true,
    ...(typeof body.timeoutMs === "number"
      ? { timeoutMs: body.timeoutMs }
      : {}),
  };
};

export const handleTerminalSessionRoute = async (
  response: ServerResponse,
  method: string,
  config: TerminalTransportConfig,
  rawWorkspaceId: string,
): Promise<boolean> => {
  if (method !== "GET") {
    sendMethodNotAllowed(response, ["GET"]);
    return true;
  }
  const workspaceId = safeDecodePathSegment(rawWorkspaceId);
  if (workspaceId === null || workspaceId.trim().length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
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
  const sessionMgr =
    config.terminalSessionManager ?? sharedTerminalSessionManager;
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: sessionMgr.getSnapshot(workspaceId),
  });
  return true;
};

export const handleTerminalCancelRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  config: TerminalTransportConfig,
  rawWorkspaceId: string,
): Promise<boolean> => {
  if (method !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }
  const workspaceId = safeDecodePathSegment(rawWorkspaceId);
  if (workspaceId === null || workspaceId.trim().length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return true;
  }
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as { readonly runId?: string } | undefined;
  const procMgr = config.processManager ?? sharedBackgroundProcessManager;
  const sessionMgr =
    config.terminalSessionManager ?? sharedTerminalSessionManager;
  const cancelled = sessionMgr.cancelActiveRun(
    workspaceId,
    typeof body?.runId === "string" ? body.runId : undefined,
  );
  if (cancelled.processId !== null) {
    procMgr.stopProcess(workspaceId, cancelled.processId);
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: cancelled,
  });
  return true;
};

const writeSseEvent = (
  response: ServerResponse,
  eventName: string,
  data: unknown,
): void => {
  if (response.writableEnded || response.destroyed) return;
  response.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
};

export const handleTerminalStreamRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  config: TerminalTransportConfig,
  rawWorkspaceId: string,
): Promise<boolean> => {
  if (method !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }
  const decodedWs = safeDecodePathSegment(rawWorkspaceId);
  const validated = await validateTerminalRunRequest(
    request,
    response,
    decodedWs,
    true,
    config,
  );
  if (validated === null) return true;

  const procMgr = config.processManager ?? sharedBackgroundProcessManager;
  const sessionMgr =
    config.terminalSessionManager ?? sharedTerminalSessionManager;
  const session = sessionMgr.getOrCreate(validated.workspaceId);

  if (!validated.background) {
    const builtin = tryApplyTerminalBuiltin(
      session,
      validated.command,
      validated.workspaceRoot,
    );
    if (builtin !== null) {
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      const runId = `trun_builtin_${Date.now().toString(36)}`;
      writeSseEvent(response, "start", {
        runId,
        cwd: session.cwd,
        command: validated.command,
      });
      if (builtin.stdout.length > 0) {
        writeSseEvent(response, "stdout", { text: builtin.stdout });
      }
      if (builtin.stderr.length > 0) {
        writeSseEvent(response, "stderr", { text: builtin.stderr });
      }
      writeSseEvent(response, "exit", {
        runId,
        processId: runId,
        exitCode: builtin.exitCode,
        cwd: builtin.cwd,
        truncated: false,
        background: false,
      });
      response.end();
      return true;
    }
  }

  const runner =
    config.terminalRunner ??
    config.terminalRunnerForWorkspace?.(validated.workspaceId);
  if (runner === undefined) {
    sendProblem(
      response,
      makeProblem("sandbox/unavailable", "unavailable", "retryable", {
        detail:
          "Sandbox process runner is not bound for direct terminal execution in this host profile.",
      }),
    );
    return true;
  }

  const activeRun = sessionMgr.beginRun(
    validated.workspaceId,
    validated.command,
  );
  const effectiveCwd = validated.cwd ?? session.cwd;
  const envSnapshot = Object.fromEntries(session.env.entries());

  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });
  writeSseEvent(response, "start", {
    runId: activeRun.runId,
    cwd: effectiveCwd,
    command: validated.command,
  });

  const onClientClose = () => {
    if (!response.writableEnded) {
      activeRun.abortController.abort();
      if (activeRun.processId !== null) {
        procMgr.stopProcess(validated.workspaceId, activeRun.processId);
      }
    }
  };
  response.once("close", onClientClose);

  let emittedChunk = false;
  try {
    const result = await procMgr.runCommand({
      workspaceId: validated.workspaceId,
      command: validated.command,
      cwd: effectiveCwd,
      env: envSnapshot,
      background: validated.background,
      ...(validated.timeoutMs !== undefined
        ? { timeoutMs: validated.timeoutMs }
        : {}),
      runner,
      signal: activeRun.abortController.signal,
      onStarted: (pid) => {
        activeRun.processId = pid;
      },
      onOutputChunk: (stream, chunk) => {
        emittedChunk = true;
        writeSseEvent(response, stream, { text: chunk });
      },
    });
    if (!emittedChunk) {
      if (result.stdout.length > 0) {
        writeSseEvent(response, "stdout", { text: result.stdout });
      }
      if (result.stderr.length > 0) {
        writeSseEvent(response, "stderr", { text: result.stderr });
      }
    }
    writeSseEvent(response, "exit", {
      runId: activeRun.runId,
      processId: result.processId,
      exitCode: result.exitCode,
      cwd: session.cwd,
      truncated: result.truncated,
      background: result.background,
      cancelled: activeRun.abortController.signal.aborted,
    });
  } catch (error) {
    writeSseEvent(response, "stderr", {
      text: `${error instanceof Error ? error.message : String(error)}\n`,
    });
    writeSseEvent(response, "exit", {
      runId: activeRun.runId,
      processId: activeRun.processId ?? activeRun.runId,
      exitCode: 1,
      cwd: session.cwd,
      truncated: false,
      background: false,
    });
  } finally {
    response.off("close", onClientClose);
    sessionMgr.finishRun(validated.workspaceId, activeRun.runId);
    if (!response.writableEnded) response.end();
  }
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
  const match = /^\/api\/v1\/workspaces\/([^/]+)\/terminal$/u.exec(path);
  const decodedPathWs =
    match !== null ? safeDecodePathSegment(match[1] ?? "") : null;
  const validated = await validateTerminalRunRequest(
    request,
    response,
    decodedPathWs,
    match !== null,
    config,
  );
  if (validated === null) return true;

  const procMgr = config.processManager ?? sharedBackgroundProcessManager;
  const sessionMgr =
    config.terminalSessionManager ?? sharedTerminalSessionManager;
  const session = sessionMgr.getOrCreate(validated.workspaceId);

  if (!validated.background) {
    const builtin = tryApplyTerminalBuiltin(
      session,
      validated.command,
      validated.workspaceRoot,
    );
    if (builtin !== null) {
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          ok: builtin.exitCode === 0,
          processId: `proc_builtin_${Date.now().toString(36)}`,
          exitCode: builtin.exitCode,
          stdout: builtin.stdout,
          stderr: builtin.stderr,
          truncated: false,
          background: false,
          cwd: builtin.cwd,
        },
      });
      return true;
    }
  }

  const runner =
    config.terminalRunner ??
    config.terminalRunnerForWorkspace?.(validated.workspaceId);
  const result = await procMgr.runCommand({
    workspaceId: validated.workspaceId,
    command: validated.command,
    cwd: validated.cwd ?? session.cwd,
    env: Object.fromEntries(session.env.entries()),
    ...(validated.background ? { background: true } : {}),
    ...(validated.timeoutMs !== undefined
      ? { timeoutMs: validated.timeoutMs }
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
    body: {
      ok: result.exitCode === 0 || result.background,
      cwd: session.cwd,
      ...result,
    },
  });
  return true;
};

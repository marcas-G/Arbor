import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  ConversationStreamEvent,
  ConversationStreamFrame,
} from "@arbor/api-contracts";
import type { Principal } from "@arbor/domain";
import { Effect } from "effect";
import { ModelSetupError } from "../../settings/model-setup.js";
import { ProjectDirectoryError } from "../../settings/project-directories.js";
import { LOCAL_PRINCIPAL } from "../auth.js";
import {
  type ConversationProgressHub,
  defaultConversationProgressHub,
} from "../conversation-progress.js";
import { makeProblem } from "../errors.js";
import { resolveStatic } from "../static-assets.js";
import {
  bearerToken,
  DEFAULT_MAX_BODY_BYTES,
  isLoopbackListenerHost,
  readStrictJsonBody,
  runSerializedSqlRead,
  sendJson,
  sendProblem,
} from "../v1-transport-common.js";
import {
  authenticateLocalSensitiveRead,
  sendBytes,
  type WebTransportConfig,
} from "./boundary.js";
import {
  applyProjectDirectoryEnrichment,
  loadProjectDirectoryEnrichment,
} from "./project-directory-enrichment.js";

const isTerminalJobStatus = (status: string | undefined): boolean =>
  status === "Answered" ||
  status === "Cancelled" ||
  status === "NeedsAttention";

const pipeSseProgressStream = (input: {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly hub: ConversationProgressHub;
  readonly streamKey: string;
  readonly initialTerminalEvent?: ConversationStreamEvent;
  readonly config: WebTransportConfig;
}): void => {
  const { request, response, hub, streamKey, initialTerminalEvent, config } =
    input;
  if (request.destroyed || response.destroyed || response.writableEnded) {
    return;
  }

  // Long-lived SSE streams must not be killed by idle/request timeouts.
  request.setTimeout?.(0);
  response.setTimeout?.(0);

  const after = Number.parseInt(
    request.headers["last-event-id"]?.toString() ?? "0",
    10,
  );
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  response.flushHeaders();
  config.sseResponses?.add(response);

  let cleanedUp = false;
  let sawTerminalFrame = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    unsubscribe?.();
    config.sseResponses?.delete(response);
  };
  request.on("aborted", cleanup);
  response.on("close", cleanup);
  response.on("finish", cleanup);

  const writeFrame = (frame: ConversationStreamFrame): void => {
    if (response.writableEnded || response.destroyed) return;
    response.write(
      `id: ${frame.sequence}\ndata: ${JSON.stringify(frame.event)}\n\n`,
    );
    if (frame.event.type === "settled" || frame.event.type === "interrupted") {
      sawTerminalFrame = true;
      response.end();
    }
  };
  const subscription = hub.subscribe(
    streamKey,
    Number.isNaN(after) ? 0 : after,
    writeFrame,
  );
  unsubscribe = () => subscription.unsubscribe();
  if (
    cleanedUp ||
    subscription.terminal ||
    sawTerminalFrame ||
    response.writableEnded ||
    response.destroyed
  ) {
    cleanup();
    if (!response.writableEnded && !response.destroyed) {
      response.end();
    }
    return;
  }
  if (initialTerminalEvent !== undefined && !sawTerminalFrame) {
    const lastEventId = Number.isNaN(after) ? 0 : after;
    const fallbackId = Math.max(1, lastEventId + 1);
    if (!response.writableEnded && !response.destroyed) {
      response.write(
        `id: ${fallbackId}\ndata: ${JSON.stringify(initialTerminalEvent)}\n\n`,
      );
      response.end();
    }
    cleanup();
    return;
  }

  heartbeat = setInterval(() => {
    if (response.writableEnded || response.destroyed) {
      cleanup();
      return;
    }
    response.write(": keep-alive\n\n");
  }, 15_000);
  heartbeat.unref();
};

export const streamConversationProgress = async (
  request: IncomingMessage,
  response: ServerResponse,
  messageId: string,
  config: WebTransportConfig,
): Promise<void> => {
  const hub = config.conversationProgress ?? defaultConversationProgressHub;
  const principal = await authenticateLocalSensitiveRead(
    request,
    response,
    config,
    { status: 403, code: "conversation-progress/forbidden" },
  );
  if (principal === null) return;
  let rows: ReadonlyArray<{
    readonly human_principal: string;
    readonly job_status?: string | null;
    readonly execution_id?: string | null;
  }>;
  try {
    rows = await runSerializedSqlRead(
      config.sql,
      config.sql.unsafe<{
        readonly human_principal: string;
        readonly job_status?: string | null;
        readonly execution_id?: string | null;
      }>(
        `SELECT hm.human_principal,
                crj.state AS job_status,
                COALESCE(crj.response_execution_id, crj.active_execution_id) AS execution_id
           FROM human_messages hm
           LEFT JOIN conversation_response_jobs crj
             ON crj.message_id = hm.message_id
          WHERE hm.message_id = ?`,
        [messageId],
      ),
    );
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to read conversation stream metadata",
      }),
    );
    return;
  }
  const row = rows[0];
  if (row === undefined) {
    sendJson(response, 404, {
      ok: false,
      problem: { code: "conversation-progress/not-found" },
    });
    return;
  }
  const isParentWorkspaceTurn = row.human_principal.startsWith("workspace:");
  if (row.human_principal !== String(principal) && !isParentWorkspaceTurn) {
    sendJson(response, 403, {
      ok: false,
      problem: { code: "conversation-progress/forbidden" },
    });
    return;
  }

  const initialTerminalEvent =
    typeof row.job_status === "string" && isTerminalJobStatus(row.job_status)
      ? row.job_status === "Cancelled"
        ? ({
            type: "interrupted",
            executionId: row.execution_id ?? "exe_settled",
          } as const)
        : ({
            type: "settled",
            executionId: row.execution_id ?? "exe_settled",
          } as const)
      : undefined;

  pipeSseProgressStream({
    request,
    response,
    hub,
    streamKey: messageId,
    ...(initialTerminalEvent === undefined ? {} : { initialTerminalEvent }),
    config,
  });
};

export const streamExecutionProgress = async (
  request: IncomingMessage,
  response: ServerResponse,
  executionId: string,
  config: WebTransportConfig,
): Promise<void> => {
  const hub = config.conversationProgress ?? defaultConversationProgressHub;
  const principal = await authenticateLocalSensitiveRead(
    request,
    response,
    config,
    { status: 403, code: "execution-progress/forbidden" },
  );
  if (principal === null) return;
  let rows: ReadonlyArray<{
    readonly execution_id: string;
    readonly settlement_kind?: string | null;
  }>;
  try {
    rows = await runSerializedSqlRead(
      config.sql,
      config.sql.unsafe<{
        readonly execution_id: string;
        readonly settlement_kind?: string | null;
      }>(
        `SELECT execution_id, settlement_kind
           FROM executions
          WHERE execution_id = ?
          LIMIT 1`,
        [executionId],
      ),
    );
  } catch {
    sendProblem(
      response,
      makeProblem("persistence/unavailable", "unavailable", "retryable", {
        detail: "failed to read execution stream metadata",
      }),
    );
    return;
  }
  const row = rows[0];
  if (row === undefined) {
    sendJson(response, 404, {
      ok: false,
      problem: { code: "execution-progress/not-found" },
    });
    return;
  }

  const initialTerminalEvent =
    typeof row.settlement_kind === "string"
      ? row.settlement_kind === "Interrupted"
        ? ({ type: "interrupted", executionId } as const)
        : ({ type: "settled", executionId } as const)
      : undefined;

  pipeSseProgressStream({
    request,
    response,
    hub,
    streamKey: executionId,
    ...(initialTerminalEvent === undefined ? {} : { initialTerminalEvent }),
    config,
  });
};

export const readLocalProjectDirectory = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: WebTransportConfig,
): Promise<void> => {
  const principal = await authenticateLocalSensitiveRead(
    request,
    response,
    config,
    { status: 503, code: "project-directory/visibility-resolver-required" },
  );
  if (principal === null) return;
  const rows = await Effect.runPromise(config.projectDirectory.list());
  let boundaries: ReadonlyArray<{
    readonly project_id: string;
    readonly resource_boundary: string;
  }> = [];
  if (config.projectDirectories !== undefined) {
    try {
      boundaries = await runSerializedSqlRead(
        config.sql,
        config.sql.unsafe<{
          readonly project_id: string;
          readonly resource_boundary: string;
        }>(
          "SELECT p.project_id, w.resource_boundary FROM projects p JOIN workspaces w ON w.workspace_id = p.root_workspace_id",
        ),
      );
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to load project boundaries",
        }),
      );
      return;
    }
  }
  const paths = new Map<string, string | undefined>();
  for (const row of boundaries) {
    try {
      const boundary = JSON.parse(row.resource_boundary) as {
        addresses?: ReadonlyArray<{ _tag?: string; path?: string }>;
      };
      const filePath = boundary?.addresses?.find(
        (address) =>
          address._tag === "FileTree" && typeof address.path === "string",
      )?.path;
      paths.set(row.project_id, filePath);
    } catch {
      paths.set(row.project_id, undefined);
    }
  }
  const enrichment = await loadProjectDirectoryEnrichment(config.sql);
  const baseProjects = rows.map((row) => ({
    projectId: row.projectId,
    name: row.name,
    lifecycle: row.lifecycle,
    rootWorkspaceId: row.rootWorkspaceId,
    revision: row.revision,
    updatedAt: row.updatedAt,
    resourceSource: row.resourceSource,
    ...(config.projectDirectories === undefined
      ? {}
      : { directoryPath: paths.get(row.projectId) ?? null }),
  }));
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      projects: applyProjectDirectoryEnrichment(baseProjects, enrichment),
    },
  });
};

export const readLocalProjectResourceProfiles = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: WebTransportConfig,
): Promise<void> => {
  if (!config.authenticatorConfigured && !isLoopbackListenerHost(config.host)) {
    sendJson(response, 503, {
      ok: false,
      problem: { code: "project-resource-profiles/local-listener-required" },
    });
    return;
  }
  const token = bearerToken(request.headers.authorization);
  const principal = !config.authenticatorConfigured
    ? (LOCAL_PRINCIPAL as Principal)
    : config.authenticator === undefined
      ? null
      : await Effect.runPromise(
          config.authenticator.authenticate(token === null ? null : { token }),
        ).catch(() => null);
  if (principal === null) {
    sendJson(response, 401, {
      ok: false,
      problem: { code: "auth/unauthenticated" },
    });
    return;
  }
  if (String(principal) !== LOCAL_PRINCIPAL) {
    sendJson(response, 503, {
      ok: false,
      problem: {
        code: "project-resource-profiles/visibility-resolver-required",
      },
    });
    return;
  }
  const profiles =
    config.projectResourceProfiles === undefined
      ? []
      : await Effect.runPromise(config.projectResourceProfiles.list());
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      profiles,
      conversationOnlySupported: true,
      ...(config.projectDirectories === undefined
        ? {}
        : { directorySelectionSupported: true }),
    },
  });
};

export const handleProjectDirectories = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: WebTransportConfig,
): Promise<void> => {
  const principal = await authenticateLocalSensitiveRead(
    request,
    response,
    config,
    { status: 403, code: "project-directories/forbidden" },
  );
  if (principal === null) return;
  const directories = config.projectDirectories;
  if (directories === undefined) {
    sendJson(response, 404, {
      ok: false,
      problem: { code: "project-directories/unavailable" },
    });
    return;
  }
  try {
    if (request.method === "GET" || request.method === "HEAD") {
      const query = new URL(request.url ?? "/", "http://localhost")
        .searchParams;
      const listing = await directories.browse(query.get("path") ?? undefined);
      sendJson(response, 200, { ok: true, body: listing });
      return;
    }
    if (
      request.method !== "POST" ||
      bearerToken(request.headers.authorization) === null ||
      !request.headers["content-type"]?.startsWith("application/json") ||
      (request.headers.origin !== undefined &&
        new URL(request.headers.origin).host !== request.headers.host)
    ) {
      sendJson(response, 403, {
        ok: false,
        problem: { code: "project-directories/invalid-request" },
      });
      return;
    }
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return;
    const body = read.body;
    if (
      typeof body !== "object" ||
      body === null ||
      !("path" in body) ||
      typeof body.path !== "string" ||
      !("create" in body) ||
      typeof body.create !== "boolean" ||
      Object.keys(body).some((key) => key !== "path" && key !== "create")
    ) {
      sendJson(response, 400, {
        ok: false,
        problem: { code: "project-directories/invalid-path" },
      });
      return;
    }
    const prepared = await directories.prepare(body.path, body.create);
    const existing = await runSerializedSqlRead(
      config.sql,
      config.sql.unsafe<{
        project_id: string;
        root_workspace_id: string;
        name: string;
        lifecycle: string;
      }>(
        `SELECT p.project_id, p.root_workspace_id, p.name, p.lifecycle
           FROM projects p JOIN workspaces w ON w.workspace_id = p.root_workspace_id
          WHERE EXISTS (SELECT 1 FROM json_each(w.resource_boundary, '$.addresses') a
            WHERE json_extract(a.value, '$._tag') = 'FileTree'
              AND json_extract(a.value, '$.path') = ?)
          ORDER BY p.created_at, p.project_id LIMIT 1`,
        [prepared.path],
      ),
    );
    const project = existing[0];
    sendJson(response, 200, {
      ok: true,
      body: {
        ...prepared,
        existingProject:
          project === undefined
            ? null
            : {
                projectId: project.project_id,
                rootWorkspaceId: project.root_workspace_id,
                name: project.name,
                lifecycle: project.lifecycle,
              },
      },
    });
  } catch (error) {
    const code =
      error instanceof ProjectDirectoryError ? error.code : "unavailable";
    const message =
      error instanceof ProjectDirectoryError && error.message !== error.code
        ? error.message
        : undefined;
    sendJson(response, 400, {
      ok: false,
      problem: {
        code: `project-directories/${code}`,
        ...(message === undefined ? {} : { message }),
      },
    });
  }
};

export const handleModelSetupRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  config: WebTransportConfig,
): Promise<void> => {
  const setup = config.modelSetup;
  if (setup === undefined) {
    response.writeHead(404).end();
    return;
  }
  if (method === "GET" || method === "HEAD") {
    sendJson(response, 200, setup.status());
    return;
  }
  if (
    method !== "POST" ||
    (!isLoopbackListenerHost(config.host) && !config.authenticatorConfigured) ||
    !request.headers["content-type"]?.startsWith("application/json")
  ) {
    sendJson(response, 403, {
      ok: false,
      code: "model-setup/local-configuration-required",
    });
    return;
  }
  if (config.authenticatorConfigured) {
    const principal = await authenticateLocalSensitiveRead(
      request,
      response,
      config,
      { status: 403, code: "model-setup/local-configuration-required" },
    );
    if (principal === null) return;
  }
  const read = await readStrictJsonBody(request, response, 65536, {
    requireObject: true,
  });
  if (!read.ok) return;
  try {
    await setup.save(read.body);
    response.once("finish", setup.requestRestart);
    sendJson(response, 200, { ok: true, restarting: true });
  } catch (error) {
    const status = error instanceof ModelSetupError ? error.httpStatus : 400;
    sendJson(response, status, {
      ok: false,
      code: `model-setup/${error instanceof ModelSetupError ? error.code : "configuration-failed"}`,
      ...(error instanceof ModelSetupError
        ? { message: error.userMessage }
        : {}),
    });
  }
};

export const handleViewsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  path: string,
  config: WebTransportConfig,
): Promise<void> => {
  if (method !== "POST") {
    sendJson(response, 400, {
      ok: false,
      problem: { code: "transport/invalid-request" },
    });
    return;
  }
  if (!config.authenticatorConfigured && !isLoopbackListenerHost(config.host)) {
    sendJson(response, 503, {
      ok: false,
      problem: { code: "auth/local-listener-required" },
    });
    return;
  }
  const authorizationFailure = await Effect.runPromise(
    config.http.authorizeSensitiveRead(request.headers.authorization),
  );
  if (authorizationFailure !== null) {
    sendJson(response, authorizationFailure.status, authorizationFailure);
    return;
  }
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return;
  const result = await Effect.runPromise(
    config.http.handleAuthorizedView({
      method,
      path,
      ...(request.headers.authorization === undefined
        ? {}
        : { authorization: request.headers.authorization }),
      body: read.body,
    }),
  );
  sendBytes(
    response,
    result.status,
    "application/json; charset=utf-8",
    "no-store",
    Buffer.from(JSON.stringify(result)),
    false,
  );
};

export const handleStaticRoute = (
  response: ServerResponse,
  staticRoot: string,
  url: string,
  method: string,
): void => {
  const resolution = resolveStatic(staticRoot, url);
  if (resolution.kind === "file") {
    sendBytes(
      response,
      200,
      resolution.contentType,
      resolution.cacheControl,
      resolution.bytes,
      method === "HEAD",
    );
    return;
  }
  if (resolution.kind === "rejected") {
    response.writeHead(404).end();
    return;
  }
  sendBytes(
    response,
    503,
    "text/plain; charset=utf-8",
    "no-store",
    Buffer.from("web dist not built"),
    method === "HEAD",
  );
};

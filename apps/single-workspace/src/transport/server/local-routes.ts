import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConversationStreamFrame } from "@arbor/api-contracts";
import type { Principal } from "@arbor/domain";
import { Effect } from "effect";
import { ModelSetupError } from "../../settings/model-setup.js";
import { ProjectDirectoryError } from "../../settings/project-directories.js";
import { LOCAL_PRINCIPAL } from "../auth.js";
import { defaultConversationProgressHub } from "../conversation-progress.js";
import { resolveStatic } from "../static-assets.js";
import {
  bearerToken,
  isLoopbackListenerHost,
  readJsonBody as readBody,
  sendJson,
} from "../v1-routes.js";
import {
  authenticateLocalSensitiveRead,
  sendBytes,
  type WebTransportConfig,
} from "./boundary.js";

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
  const rows = await Effect.runPromise(
    config.sql.unsafe<{ human_principal: string }>(
      "SELECT human_principal FROM human_messages WHERE message_id = ?",
      [messageId],
    ),
  );
  const row = rows[0];
  if (row === undefined) {
    sendJson(response, 404, {
      ok: false,
      problem: { code: "conversation-progress/not-found" },
    });
    return;
  }
  if (row.human_principal !== String(principal)) {
    sendJson(response, 403, {
      ok: false,
      problem: { code: "conversation-progress/forbidden" },
    });
    return;
  }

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
  const writeFrame = (frame: ConversationStreamFrame): void => {
    if (response.writableEnded) return;
    response.write(
      `id: ${frame.sequence}\ndata: ${JSON.stringify(frame.event)}\n\n`,
    );
    if (frame.event.type === "settled" || frame.event.type === "interrupted") {
      response.end();
    }
  };
  const subscription = hub.subscribe(
    messageId,
    Number.isNaN(after) ? 0 : after,
    writeFrame,
  );
  if (subscription.terminal) {
    response.end();
    return;
  }
  const heartbeat = setInterval(() => {
    if (!response.writableEnded) {
      response.write(": keep-alive\n\n");
    }
  }, 15_000);
  const cleanup = (): void => {
    clearInterval(heartbeat);
    subscription.unsubscribe();
  };
  request.on("aborted", cleanup);
  response.on("close", cleanup);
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
  const boundaries =
    config.projectDirectories === undefined
      ? []
      : await Effect.runPromise(
          config.sql.unsafe<{ project_id: string; resource_boundary: string }>(
            "SELECT p.project_id, w.resource_boundary FROM projects p JOIN workspaces w ON w.workspace_id = p.root_workspace_id",
          ),
        );
  const paths = new Map(
    boundaries.map((row) => {
      const boundary = JSON.parse(row.resource_boundary) as {
        addresses?: ReadonlyArray<{ _tag: string; path?: string }>;
      };
      return [
        row.project_id,
        boundary.addresses?.find(
          (address) =>
            address._tag === "FileTree" && typeof address.path === "string",
        )?.path,
      ];
    }),
  );
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      projects: rows.map((row) => ({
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
      })),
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
    ? (LOCAL_PRINCIPAL as unknown as Principal)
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
    if (request.method === "GET") {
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
    const body = await readBody(request);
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
    const existing = await Effect.runPromise(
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
    sendJson(response, 400, {
      ok: false,
      problem: { code: `project-directories/${code}` },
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
  if (method === "GET") {
    sendJson(response, 200, setup.status());
    return;
  }
  if (
    method !== "POST" ||
    config.authenticatorConfigured ||
    !isLoopbackListenerHost(config.host) ||
    !request.headers["content-type"]?.startsWith("application/json")
  ) {
    sendJson(response, 403, {
      ok: false,
      code: "model-setup/local-configuration-required",
    });
    return;
  }
  try {
    await setup.save(await readBody(request, 65536));
    response.once("finish", setup.requestRestart);
    sendJson(response, 200, { ok: true, restarting: true });
  } catch (error) {
    sendJson(response, 400, {
      ok: false,
      code: `model-setup/${error instanceof ModelSetupError ? error.code : "configuration-failed"}`,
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
  const body = await readBody(request);
  const result = await Effect.runPromise(
    config.http.handleAuthorizedView({
      method,
      path,
      ...(request.headers.authorization === undefined
        ? {}
        : { authorization: request.headers.authorization }),
      body,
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

import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type {
  WorkspaceContextMention,
  WorkspaceMentionsResponse,
} from "@arbor/api-contracts";
import { makeProblem } from "./errors.js";
import {
  allowedMethodsForKnownV1Path,
  sendMethodNotAllowed,
} from "./http-standards.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import {
  buildWorkspaceCustomizations,
  collectWorkspaceMentionCandidates,
  dataDirOf,
  resolveWorkspaceHostRoot,
  resolveWorkspaceMentions,
} from "./v1-workspace-mentions.js";
import {
  handleClarificationsRoute,
  handleNotificationSettingsRoute,
  handleNotificationWebhookTestRoute,
  handlePermissionModeRoute,
  handleSessionActionRoute,
} from "./v1-workspace-session-clarification-handlers.js";

export {
  buildWorkspaceCustomizations,
  collectWorkspaceMentionCandidates,
  resolveWorkspaceMentions,
};

export const isWorkspaceInteractionRoute = (path: string): boolean =>
  path === "/host-workspace/mentions" ||
  path === "/host-workspace/customizations" ||
  path === "/host-workspace/resolve-mentions" ||
  path === "/host-workspace/session-action" ||
  path === "/host-workspace/permission-mode" ||
  path === "/host-workspace/clarifications" ||
  path === "/host-workspace/clarifications/answer" ||
  path === "/host-workspace/clarifications/dismiss" ||
  path === "/host-config/notifications" ||
  path === "/api/v1/settings/notifications" ||
  path === "/api/v1/settings/notifications/test" ||
  /^\/api\/v1\/workspaces\/[^/]+\/(?:mentions|customizations|resolve-mentions|session-action|clarifications(?:\/(?:[^/]+\/)?(?:answer|dismiss))?)$/u.test(
    path,
  );

const handleMentionsRoute = async (
  response: ServerResponse,
  parsedUrl: URL,
  workspaceId: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const query = parsedUrl.searchParams.get("q") ?? "";
  let root: string | undefined;
  if (workspaceId.length > 0) {
    try {
      const resolved = await resolveWorkspaceHostRoot(config, workspaceId);
      if (!resolved.exists) {
        sendProblem(
          response,
          makeProblem("workspace/not-found", "not-found", "non-retryable"),
        );
        return true;
      }
      root = resolved.root;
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
  const payload: WorkspaceMentionsResponse = {
    workspaceId,
    query,
    candidates:
      root !== undefined ? collectWorkspaceMentionCandidates(root, query) : [],
  };
  sendJson(response, 200, { ok: true, status: 200, body: payload });
  return true;
};

const handleCustomizationsRoute = async (
  response: ServerResponse,
  workspaceId: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  let root: string | undefined;
  if (workspaceId.length > 0) {
    try {
      const resolved = await resolveWorkspaceHostRoot(config, workspaceId);
      if (!resolved.exists) {
        sendProblem(
          response,
          makeProblem("workspace/not-found", "not-found", "non-retryable"),
        );
        return true;
      }
      root = resolved.root;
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
  const trustRegistryPath =
    config.trustedProjectDirectories?.registryPath ?? config.trustRegistryPath;
  const hostConfigDir =
    config.modelSetup?.configPath !== undefined
      ? dirname(config.modelSetup.configPath)
      : config.databaseFile !== undefined
        ? dirname(config.databaseFile)
        : join(process.cwd(), ".arbor");
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: buildWorkspaceCustomizations(
      workspaceId,
      root,
      trustRegistryPath !== undefined ? { trustRegistryPath } : undefined,
      hostConfigDir,
    ),
  });
  return true;
};

const handleResolveMentionsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string,
  config: V1TransportConfig,
): Promise<boolean> => {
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
        mentions?: ReadonlyArray<WorkspaceContextMention>;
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
  let root: string | undefined;
  if (wsId.length > 0) {
    try {
      const resolved = await resolveWorkspaceHostRoot(config, wsId);
      if (!resolved.exists) {
        sendProblem(
          response,
          makeProblem("workspace/not-found", "not-found", "non-retryable"),
        );
        return true;
      }
      root = resolved.root;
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
  const blocks =
    root !== undefined && Array.isArray(body?.mentions)
      ? resolveWorkspaceMentions(root, body.mentions)
      : [];
  sendJson(response, 200, { ok: true, status: 200, body: { blocks } });
  return true;
};

export const handleWorkspaceInteractionRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (!isWorkspaceInteractionRoute(path)) return false;

  const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1");
  const dataDir = dataDirOf(config);

  if (path === "/api/v1/settings/notifications/test") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleNotificationWebhookTestRoute(request, response, dataDir);
  }
  if (
    path === "/host-config/notifications" ||
    path === "/api/v1/settings/notifications"
  ) {
    return handleNotificationSettingsRoute(request, response, method, dataDir);
  }

  const v1Match = /^\/api\/v1\/workspaces\/([^/]+)\/(.+)$/u.exec(path);
  let workspaceId = "";
  if (v1Match !== null) {
    const decodedWs = safeDecodePathSegment(v1Match[1] ?? "");
    if (decodedWs === null) {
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
    workspaceId = decodedWs;
  } else {
    workspaceId = (parsedUrl.searchParams.get("workspaceId") ?? "").trim();
  }
  const subRoute =
    v1Match !== null
      ? (v1Match[2] ?? "")
      : path.replace(/^\/host-workspace\//u, "");

  if (subRoute === "mentions" && method === "GET") {
    return handleMentionsRoute(response, parsedUrl, workspaceId, config);
  }
  if (subRoute === "customizations" && method === "GET") {
    return handleCustomizationsRoute(response, workspaceId, config);
  }
  if (subRoute === "resolve-mentions" && method === "POST") {
    return handleResolveMentionsRoute(request, response, workspaceId, config);
  }
  if (subRoute === "permission-mode" && method === "POST") {
    return handlePermissionModeRoute(request, response, workspaceId, config);
  }
  if (subRoute === "session-action" && method === "POST") {
    return handleSessionActionRoute(
      request,
      response,
      workspaceId,
      config,
      dataDir,
    );
  }
  if (
    await handleClarificationsRoute(
      request,
      response,
      subRoute,
      method,
      workspaceId,
      dataDir,
      config,
    )
  ) {
    return true;
  }

  if (path.startsWith("/host-workspace/") && subRoute === "permission-mode") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }
  const allowed = allowedMethodsForKnownV1Path(
    `/api/v1/workspaces/ws/${subRoute}`,
  ) ?? ["GET", "POST"];
  sendMethodNotAllowed(response, [...allowed]);
  return true;
};

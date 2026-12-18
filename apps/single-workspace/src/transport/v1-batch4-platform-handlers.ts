import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  handleAgentPreferencesRoute,
  handleMemoryItemRoute,
  handleMemoryRoute,
  handleMigrateRoute,
  handleOllamaRoute,
  handleRoutingRoute,
  handleScheduleItemRoute,
  handleScheduleRunNowRoute,
  handleSchedulesRoute,
} from "./v1-batch4-settings-handlers.js";
import {
  handleArenaRoute,
  handleCheckpointsRoute,
  handleEvalsRoute,
  handleGitPrRoute,
  handleGlobalSearchRoute,
  handleIdeBridgeRoute,
} from "./v1-batch4-workspace-handlers.js";
import type { V1TransportConfig } from "./v1-transport-common.js";

const resolveHostConfigDir = (config: V1TransportConfig): string => {
  if (config.modelSetup?.configPath !== undefined) {
    return dirname(config.modelSetup.configPath);
  }
  if (config.databaseFile !== undefined) {
    return dirname(config.databaseFile);
  }
  return join(process.cwd(), ".arbor");
};

const BATCH4_PATHS = new Set([
  "/host-workspace/global-search",
  "/host-workspace/checkpoints",
  "/host-workspace/ide-bridge",
  "/host-workspace/git-pr",
  "/host-workspace/arena",
  "/host-workspace/evals",
  "/host-config/memory",
  "/host-config/migrate",
  "/host-config/routing",
  "/host-config/agent-preferences",
  "/host-config/ollama",
  "/host-config/schedules",
  "/api/v1/global-search",
  "/api/v1/settings/routing",
  "/api/v1/settings/agent-preferences",
  "/api/v1/settings/ollama",
  "/api/v1/settings/schedules",
  "/api/v1/settings/memory",
  "/api/v1/settings/migrate",
]);

export const isBatch4PlatformRoute = (path: string): boolean =>
  BATCH4_PATHS.has(path) ||
  /^\/api\/v1\/settings\/(?:memory|schedules)\/[^/]+$/u.test(path) ||
  /^\/api\/v1\/settings\/schedules\/[^/]+\/run$/u.test(path);

export const handleBatch4PlatformRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const hostDir = resolveHostConfigDir(config);
  const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1");

  if (
    path === "/host-workspace/global-search" ||
    path === "/api/v1/global-search"
  ) {
    return handleGlobalSearchRoute(
      request,
      response,
      method,
      parsedUrl,
      config,
    );
  }
  if (path === "/host-workspace/checkpoints") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleCheckpointsRoute(request, response, config);
  }
  if (path === "/host-workspace/ide-bridge") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleIdeBridgeRoute(request, response);
  }
  const memoryItemMatch = /^\/api\/v1\/settings\/memory\/([^/]+)$/u.exec(path);
  if (memoryItemMatch !== null) {
    return handleMemoryItemRoute(
      request,
      response,
      method,
      hostDir,
      memoryItemMatch[1] ?? "",
      parsedUrl,
      config,
    );
  }
  if (path === "/host-config/memory" || path === "/api/v1/settings/memory") {
    if (method !== "GET" && method !== "POST") {
      sendMethodNotAllowed(response, ["GET", "POST"]);
      return true;
    }
    return handleMemoryRoute(
      request,
      response,
      method,
      hostDir,
      parsedUrl,
      config,
    );
  }
  if (path === "/host-config/migrate" || path === "/api/v1/settings/migrate") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleMigrateRoute(request, response, hostDir, config);
  }
  if (path === "/host-config/routing" || path === "/api/v1/settings/routing") {
    if (method !== "GET" && method !== "POST" && method !== "PUT") {
      sendMethodNotAllowed(response, ["GET", "POST", "PUT"]);
      return true;
    }
    return handleRoutingRoute(request, response, method, hostDir);
  }
  if (
    path === "/host-config/agent-preferences" ||
    path === "/api/v1/settings/agent-preferences"
  ) {
    if (method !== "GET" && method !== "PUT" && method !== "POST") {
      sendMethodNotAllowed(response, ["GET", "PUT", "POST"]);
      return true;
    }
    return handleAgentPreferencesRoute(request, response, method, hostDir);
  }
  if (path === "/host-config/ollama" || path === "/api/v1/settings/ollama") {
    if (method !== "GET") {
      sendMethodNotAllowed(response, ["GET"]);
      return true;
    }
    return handleOllamaRoute(response, hostDir);
  }
  const scheduleRunMatch =
    /^\/api\/v1\/settings\/schedules\/([^/]+)\/run$/u.exec(path);
  if (scheduleRunMatch !== null) {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleScheduleRunNowRoute(
      response,
      hostDir,
      scheduleRunMatch[1] ?? "",
      config,
    );
  }
  const scheduleItemMatch = /^\/api\/v1\/settings\/schedules\/([^/]+)$/u.exec(
    path,
  );
  if (scheduleItemMatch !== null) {
    return handleScheduleItemRoute(
      request,
      response,
      method,
      hostDir,
      scheduleItemMatch[1] ?? "",
    );
  }
  if (
    path === "/host-config/schedules" ||
    path === "/api/v1/settings/schedules"
  ) {
    if (method !== "GET" && method !== "POST") {
      sendMethodNotAllowed(response, ["GET", "POST"]);
      return true;
    }
    return handleSchedulesRoute(request, response, method, hostDir);
  }
  if (path === "/host-workspace/git-pr") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleGitPrRoute(request, response);
  }
  if (path === "/host-workspace/arena") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleArenaRoute(request, response);
  }
  if (path === "/host-workspace/evals") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleEvalsRoute(response);
  }

  return false;
};

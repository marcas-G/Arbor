import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type {
  LifecycleHookRuleDto,
  McpServerConfigDto,
  McpToolDescriptorDto,
} from "@arbor/api-contracts";
import {
  classifyMcpToolSemantics,
  McpClientSession,
  makeStreamableHttpMcpTransport,
  sanitizeMcpDescription,
  sanitizeMcpQualifiedName,
} from "@arbor/tool-runtime";
import {
  discoverPluginBundles,
  makeHooksConfigStore,
  makeMcpConfigStore,
} from "../settings/mcp-and-plugins.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  defaultResolveMcpHostname,
  isDisallowedPrivateIp,
  isSafeMcpHttpUrl,
  isSafeMcpHttpUrlWithDns,
  validateMcpServerPayload,
} from "./v1-mcp-ssrf.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import {
  handleBackgroundProcessesRoute,
  handleBackgroundProcessItemRoute,
  handleCodeIntelligenceRoute,
  handleTerminalRoute,
  resolveWorkspaceInfo,
  stopAllSharedBackgroundProcesses,
  type TerminalTransportConfig,
} from "./v1-workspace-terminal-handlers.js";

export {
  defaultResolveMcpHostname,
  isDisallowedPrivateIp,
  isSafeMcpHttpUrl,
  isSafeMcpHttpUrlWithDns,
  stopAllSharedBackgroundProcesses,
};

const resolveHostConfigDir = (config: V1TransportConfig): string => {
  if (config.modelSetup?.configPath !== undefined) {
    return dirname(config.modelSetup.configPath);
  }
  if (config.databaseFile !== undefined) {
    return dirname(config.databaseFile);
  }
  return join(process.cwd(), ".arbor");
};

const handleMcpItemRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  config: V1TransportConfig,
  mcpStore: ReturnType<typeof makeMcpConfigStore>,
  rawServerId: string,
): Promise<boolean> => {
  const serverId = safeDecodePathSegment(rawServerId);
  if (serverId === null || serverId.trim().length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid serverId",
      }),
    );
    return true;
  }
  if (method === "GET") {
    const server = mcpStore.read().find((s) => s.id === serverId);
    if (server === undefined) {
      sendProblem(
        response,
        makeProblem("mcp/server-not-found", "not-found", "non-retryable", {
          serverId,
        }),
      );
      return true;
    }
    sendJson(response, 200, { ok: true, status: 200, body: { server } });
    return true;
  }
  if (method === "PUT") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as Partial<McpServerConfigDto> | undefined;
    if (
      !(await validateMcpServerPayload(body, serverId, config.resolveMcpHost))
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid MCP server config payload or unsafe URL" },
        ),
      );
      return true;
    }
    const servers = mcpStore.upsert({
      ...(body as McpServerConfigDto),
      id: serverId,
    });
    const synced =
      config.mcpToolBridge !== undefined
        ? await config.mcpToolBridge.syncServers({ servers })
        : { servers, discoveredTools: [] };
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: synced,
    });
    return true;
  }
  if (method === "DELETE") {
    const exists = mcpStore.read().some((s) => s.id === serverId);
    if (!exists) {
      sendProblem(
        response,
        makeProblem("mcp/server-not-found", "not-found", "non-retryable", {
          serverId,
        }),
      );
      return true;
    }
    const servers = mcpStore.remove(serverId);
    const synced =
      config.mcpToolBridge !== undefined
        ? await config.mcpToolBridge.syncServers({ servers })
        : { servers, discoveredTools: [] };
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: { deleted: true, serverId, ...synced },
    });
    return true;
  }
  sendMethodNotAllowed(response, ["GET", "PUT", "DELETE"]);
  return true;
};

const handleMcpCollectionRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  config: V1TransportConfig,
  mcpStore: ReturnType<typeof makeMcpConfigStore>,
): Promise<boolean> => {
  if (method === "GET") {
    const servers = mcpStore.read();
    if (config.mcpToolBridge !== undefined) {
      const synced = await config.mcpToolBridge.syncServers({ servers });
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: synced,
      });
      return true;
    }
    const probeResults = await Promise.allSettled(
      servers.map(async (srv) => {
        if (
          !srv.enabled ||
          (srv.transport !== "streamable-http" && srv.transport !== "sse") ||
          !(await isSafeMcpHttpUrlWithDns(srv.url, {
            resolveHost: config.resolveMcpHost,
            requireResolvedAddress: true,
          }))
        ) {
          return [];
        }
        const session = new McpClientSession(
          srv.id,
          makeStreamableHttpMcpTransport({ url: srv.url as string }),
        );
        const tools = await session.listTools(AbortSignal.timeout(3000));
        return tools.map((t): McpToolDescriptorDto => {
          const c = classifyMcpToolSemantics(t);
          return {
            serverId: srv.id,
            name: t.name,
            qualifiedName: sanitizeMcpQualifiedName(srv.id, t.name),
            description: sanitizeMcpDescription(t.description, ""),
            inputSchemaJson: JSON.stringify(t.inputSchema ?? {}),
            readOnly: c.readOnly,
            destructive: c.destructive,
            ...(t._meta?.ui?.resourceUri !== undefined
              ? { uiResourceUri: t._meta.ui.resourceUri }
              : {}),
          };
        });
      }),
    );
    const discoveredTools: McpToolDescriptorDto[] = [];
    for (const outcome of probeResults) {
      if (outcome.status === "fulfilled") {
        discoveredTools.push(...outcome.value);
      }
    }
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: { servers, discoveredTools },
    });
    return true;
  }
  if (method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          readonly action?: "upsert" | "remove";
          readonly server?: McpServerConfigDto;
          readonly serverId?: string;
        }
      | undefined;
    if (body === undefined) {
      sendProblem(
        response,
        makeProblem("transport/invalid-request", "validation", "non-retryable"),
      );
      return true;
    }
    if (
      body.action !== "remove" &&
      body.server !== undefined &&
      !(await validateMcpServerPayload(
        body.server,
        undefined,
        config.resolveMcpHost,
      ))
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid MCP server config payload or unsafe URL" },
        ),
      );
      return true;
    }
    const servers =
      body.action === "remove" && typeof body.serverId === "string"
        ? mcpStore.remove(body.serverId)
        : body.server !== undefined
          ? mcpStore.upsert(body.server)
          : mcpStore.read();
    const synced =
      config.mcpToolBridge !== undefined
        ? await config.mcpToolBridge.syncServers({ servers })
        : { servers, discoveredTools: [] };
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: synced,
    });
    return true;
  }
  sendMethodNotAllowed(response, ["GET", "POST"]);
  return true;
};

const handlePluginsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  parsedUrl: URL,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (method !== "GET" && method !== "POST") {
    sendMethodNotAllowed(response, ["GET", "POST"]);
    return true;
  }
  let body: { readonly workspaceId?: string } | undefined;
  if (method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    body = read.body as { readonly workspaceId?: string } | undefined;
  }
  const requestedWorkspaceId =
    typeof body?.workspaceId === "string"
      ? body.workspaceId
      : (parsedUrl.searchParams.get("workspaceId") ?? undefined);
  let wsRoot: string | undefined;
  if (
    typeof requestedWorkspaceId === "string" &&
    requestedWorkspaceId.length > 0
  ) {
    try {
      wsRoot =
        (await resolveWorkspaceInfo(config, requestedWorkspaceId)).root ??
        undefined;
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
  const plugins = discoverPluginBundles(
    wsRoot !== undefined ? { workspaceRoot: wsRoot } : undefined,
  ).map((b) => b.dto);
  sendJson(response, 200, { ok: true, status: 200, body: { plugins } });
  return true;
};

const handleHooksRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hooksStore: ReturnType<typeof makeHooksConfigStore>,
): Promise<boolean> => {
  if (method === "GET") {
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: { hooks: hooksStore.read() },
    });
    return true;
  }
  if (method === "POST" || method === "PUT") {
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | { readonly hooks?: ReadonlyArray<LifecycleHookRuleDto> }
      | undefined;
    const hooks = Array.isArray(body?.hooks)
      ? hooksStore.save(body.hooks)
      : hooksStore.read();
    sendJson(response, 200, { ok: true, status: 200, body: { hooks } });
    return true;
  }
  sendMethodNotAllowed(response, ["GET", "POST", "PUT"]);
  return true;
};

export const isMcpHooksTerminalRoute = (path: string): boolean =>
  path === "/host-config/mcp" ||
  path === "/host-config/plugins" ||
  path === "/host-config/hooks" ||
  path === "/api/v1/settings/mcp" ||
  /^\/api\/v1\/settings\/mcp\/[^/]+$/u.test(path) ||
  path === "/api/v1/settings/plugins" ||
  path === "/api/v1/settings/hooks" ||
  path === "/host-workspace/code-intelligence" ||
  path === "/host-workspace/background-processes" ||
  path === "/host-workspace/terminal" ||
  /^\/api\/v1\/workspaces\/[^/]+\/(?:code-intelligence|background-processes(?:\/[^/]+)?|terminal)$/u.test(
    path,
  );

export const handleMcpHooksTerminalRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: TerminalTransportConfig,
): Promise<boolean> => {
  const hostDir = resolveHostConfigDir(config);
  const mcpStore = makeMcpConfigStore(hostDir);
  const hooksStore = makeHooksConfigStore(hostDir);
  const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1");

  const mcpItemMatch = /^\/api\/v1\/settings\/mcp\/([^/]+)$/u.exec(path);
  if (mcpItemMatch !== null) {
    return handleMcpItemRoute(
      request,
      response,
      method,
      config,
      mcpStore,
      mcpItemMatch[1] ?? "",
    );
  }
  if (path === "/host-config/mcp" || path === "/api/v1/settings/mcp") {
    return handleMcpCollectionRoute(
      request,
      response,
      method,
      config,
      mcpStore,
    );
  }
  if (path === "/host-config/plugins" || path === "/api/v1/settings/plugins") {
    return handlePluginsRoute(request, response, method, parsedUrl, config);
  }
  if (path === "/host-config/hooks" || path === "/api/v1/settings/hooks") {
    return handleHooksRoute(request, response, method, hooksStore);
  }
  if (
    path === "/host-workspace/code-intelligence" ||
    /^\/api\/v1\/workspaces\/[^/]+\/code-intelligence$/u.test(path)
  ) {
    return handleCodeIntelligenceRoute(
      request,
      response,
      path,
      method,
      parsedUrl,
      config,
    );
  }
  const bgItemMatch =
    /^\/api\/v1\/workspaces\/([^/]+)\/background-processes\/([^/]+)$/u.exec(
      path,
    );
  if (bgItemMatch !== null) {
    return handleBackgroundProcessItemRoute(
      response,
      method,
      config,
      bgItemMatch[1] ?? "",
      bgItemMatch[2] ?? "",
    );
  }
  if (
    path === "/host-workspace/background-processes" ||
    /^\/api\/v1\/workspaces\/[^/]+\/background-processes$/u.test(path)
  ) {
    return handleBackgroundProcessesRoute(
      request,
      response,
      path,
      method,
      parsedUrl,
      config,
    );
  }
  if (
    path === "/host-workspace/terminal" ||
    /^\/api\/v1\/workspaces\/[^/]+\/terminal$/u.test(path)
  ) {
    return handleTerminalRoute(request, response, path, method, config);
  }

  return false;
};

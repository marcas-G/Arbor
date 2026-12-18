import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  McpServerConfigDto,
  McpServerStatusDto,
  McpToolDescriptorDto,
} from "@arbor/api-contracts";
import type { WorkspaceId } from "@arbor/domain";
import {
  classifyMcpToolSemantics,
  McpClientSession,
  makeStreamableHttpMcpTransport,
  sanitizeMcpDescription,
  sanitizeMcpQualifiedName,
} from "@arbor/tool-runtime";
import {
  discoverPluginBundles,
  type makeMcpConfigStore,
} from "../settings/mcp-and-plugins.js";
import { isWorkspaceRootTrusted } from "../settings/workspace-customization-loader.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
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
import { resolveWorkspaceInfo } from "./v1-workspace-terminal-handlers.js";

export const resolveTrustedWorkspaceContext = async (
  config: V1TransportConfig,
  workspaceId: string | undefined,
): Promise<{
  readonly workspaceId?: WorkspaceId;
  readonly workspaceRoot?: string;
  readonly trustedWorkspaceRoot?: string;
}> => {
  if (workspaceId === undefined || workspaceId.trim().length === 0) {
    return {};
  }
  try {
    const info = await resolveWorkspaceInfo(config, workspaceId.trim());
    const root = info.root ?? undefined;
    const trustRegistryPath =
      config.trustedProjectDirectories?.registryPath ??
      config.trustRegistryPath;
    const trusted =
      root !== undefined &&
      isWorkspaceRootTrusted(
        root,
        trustRegistryPath !== undefined ? { trustRegistryPath } : undefined,
      );
    return {
      workspaceId: workspaceId.trim() as WorkspaceId,
      ...(root !== undefined ? { workspaceRoot: root } : {}),
      ...(trusted && root !== undefined ? { trustedWorkspaceRoot: root } : {}),
    };
  } catch {
    return {};
  }
};

const fallbackProbeMcpServers = async (
  servers: ReadonlyArray<McpServerConfigDto>,
  mcpStore: ReturnType<typeof makeMcpConfigStore>,
  config: V1TransportConfig,
): Promise<{
  readonly servers: ReadonlyArray<McpServerConfigDto>;
  readonly discoveredTools: ReadonlyArray<McpToolDescriptorDto>;
  readonly serverStatuses: ReadonlyArray<McpServerStatusDto>;
}> => {
  const discoveredTools: McpToolDescriptorDto[] = [];
  const serverStatuses: McpServerStatusDto[] = [];
  await Promise.all(
    servers.map(async (srv) => {
      const checkedAt = new Date().toISOString();
      if (!srv.enabled) {
        serverStatuses.push({
          serverId: srv.id,
          state: "disabled",
          toolCount: 0,
          lastCheckedAt: checkedAt,
        });
        return;
      }
      if (srv.transport !== "streamable-http" && srv.transport !== "sse") {
        serverStatuses.push({
          serverId: srv.id,
          state: "skipped",
          toolCount: 0,
          error:
            "Sandboxed stdio runner unavailable in transport-only test mode",
          lastCheckedAt: checkedAt,
        });
        return;
      }
      const started = Date.now();
      const safe = await isSafeMcpHttpUrlWithDns(srv.url, {
        resolveHost: config.resolveMcpHost,
        requireResolvedAddress: true,
        allowLoopback: srv.allowLocalhost === true,
      });
      if (!safe || typeof srv.url !== "string") {
        serverStatuses.push({
          serverId: srv.id,
          state: "error",
          toolCount: 0,
          error:
            "Blocked URL: use https:// (or enable 'Allow localhost' for loopback servers)",
          latencyMs: Date.now() - started,
          lastCheckedAt: checkedAt,
        });
        return;
      }
      try {
        const secrets = mcpStore.readSecrets(srv.id);
        const session = new McpClientSession(
          srv.id,
          makeStreamableHttpMcpTransport({
            url: srv.url,
            ...(secrets.headers !== undefined
              ? { headers: secrets.headers }
              : {}),
          }),
        );
        const tools = await session.listTools(AbortSignal.timeout(3000));
        for (const t of tools) {
          const c = classifyMcpToolSemantics(t);
          discoveredTools.push({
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
          });
        }
        serverStatuses.push({
          serverId: srv.id,
          state: "connected",
          toolCount: tools.length,
          latencyMs: Date.now() - started,
          lastCheckedAt: checkedAt,
        });
      } catch (error) {
        const isTimeout =
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError");
        serverStatuses.push({
          serverId: srv.id,
          state: "error",
          toolCount: 0,
          error: isTimeout
            ? "MCP server connection timed out"
            : "MCP server connection failed",
          latencyMs: Date.now() - started,
          lastCheckedAt: checkedAt,
        });
      }
    }),
  );
  return { servers, discoveredTools, serverStatuses };
};

const syncMcpState = async (
  config: V1TransportConfig,
  mcpStore: ReturnType<typeof makeMcpConfigStore>,
  wsCtx: {
    readonly workspaceId?: WorkspaceId;
    readonly trustedWorkspaceRoot?: string;
  },
) => {
  if (config.mcpToolBridge !== undefined) {
    return config.mcpToolBridge.syncServers({
      ...(wsCtx.trustedWorkspaceRoot !== undefined
        ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
        : {}),
      ...(wsCtx.workspaceId !== undefined
        ? { workspaceId: wsCtx.workspaceId }
        : {}),
    });
  }
  const servers = mcpStore.read(wsCtx.trustedWorkspaceRoot);
  return fallbackProbeMcpServers(servers, mcpStore, config);
};

export const handleMcpTestRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  parsedUrl: URL,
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
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as
    | { readonly server?: McpServerConfigDto; readonly workspaceId?: string }
    | undefined;
  const wsCtx = await resolveTrustedWorkspaceContext(
    config,
    body?.workspaceId ?? parsedUrl.searchParams.get("workspaceId") ?? undefined,
  );
  const candidate =
    body?.server !== undefined
      ? { ...body.server, id: serverId }
      : (mcpStore
          .read(wsCtx.trustedWorkspaceRoot)
          .find((s) => s.id === serverId) ??
        discoverPluginBundles({
          hostConfigDir: mcpStore.hostConfigDir,
          ...(wsCtx.trustedWorkspaceRoot !== undefined
            ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
            : {}),
        })
          .filter((b) => b.dto.enabled)
          .flatMap((b) => b.mcpServers)
          .find((s) => s.id === serverId));
  if (candidate === undefined) {
    sendProblem(
      response,
      makeProblem("mcp/server-not-found", "not-found", "non-retryable", {
        serverId,
      }),
    );
    return true;
  }
  if (
    !(await validateMcpServerPayload(
      candidate,
      serverId,
      config.resolveMcpHost,
    ))
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid MCP server config payload or blocked URL",
      }),
    );
    return true;
  }
  if (config.mcpToolBridge !== undefined) {
    const result = await config.mcpToolBridge.testServer(candidate, {
      ...(wsCtx.trustedWorkspaceRoot !== undefined
        ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
        : {}),
      ...(wsCtx.workspaceId !== undefined
        ? { workspaceId: wsCtx.workspaceId }
        : {}),
    });
    sendJson(response, 200, { ok: true, status: 200, body: result });
    return true;
  }
  const probed = await fallbackProbeMcpServers([candidate], mcpStore, config);
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      status: probed.serverStatuses[0],
      discoveredTools: probed.discoveredTools,
    },
  });
  return true;
};

export const handleMcpImportRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  parsedUrl: URL,
  config: V1TransportConfig,
  mcpStore: ReturnType<typeof makeMcpConfigStore>,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as {
    readonly mcpServers?: Readonly<Record<string, Record<string, unknown>>>;
    readonly servers?: ReadonlyArray<Partial<McpServerConfigDto>>;
    readonly scope?: "global" | "workspace";
    readonly workspaceId?: string;
    readonly allowLocalhost?: boolean;
  };
  const wsCtx = await resolveTrustedWorkspaceContext(
    config,
    body.workspaceId ?? parsedUrl.searchParams.get("workspaceId") ?? undefined,
  );
  const targetScope: "global" | "workspace" =
    body.scope === "workspace" && wsCtx.trustedWorkspaceRoot !== undefined
      ? "workspace"
      : "global";
  const candidates: McpServerConfigDto[] = [];

  if (
    body.mcpServers !== undefined &&
    typeof body.mcpServers === "object" &&
    body.mcpServers !== null &&
    !Array.isArray(body.mcpServers)
  ) {
    for (const [id, raw] of Object.entries(body.mcpServers)) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        continue;
      }
      const url = typeof raw.url === "string" ? raw.url.trim() : undefined;
      const command =
        typeof raw.command === "string" ? raw.command.trim() : undefined;
      const rawTransport = raw.transport ?? raw.type;
      const transport =
        rawTransport === "stdio" ||
        rawTransport === "sse" ||
        rawTransport === "streamable-http"
          ? rawTransport
          : rawTransport === "http"
            ? "streamable-http"
            : command !== undefined && command.length > 0
              ? "stdio"
              : "streamable-http";
      const args = Array.isArray(raw.args)
        ? raw.args.filter((a): a is string => typeof a === "string")
        : undefined;
      const env =
        raw.env !== null &&
        typeof raw.env === "object" &&
        !Array.isArray(raw.env)
          ? (raw.env as Record<string, string>)
          : undefined;
      const headers =
        raw.headers !== null &&
        typeof raw.headers === "object" &&
        !Array.isArray(raw.headers)
          ? (raw.headers as Record<string, string>)
          : undefined;
      const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : undefined;
      const allowLocalhost =
        raw.allowLocalhost === true || body.allowLocalhost === true;
      candidates.push({
        id: id.trim(),
        name:
          typeof raw.name === "string" && raw.name.trim().length > 0
            ? raw.name.trim()
            : id.trim(),
        transport,
        enabled: raw.disabled === true ? false : raw.enabled !== false,
        scope: targetScope,
        ...(url !== undefined && url.length > 0 ? { url } : {}),
        ...(allowLocalhost ? { allowLocalhost: true } : {}),
        ...(command !== undefined && command.length > 0 ? { command } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(cwd !== undefined && cwd.length > 0 ? { cwd } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(headers !== undefined ? { headers } : {}),
      });
    }
  } else if (Array.isArray(body.servers)) {
    for (const raw of body.servers) {
      if (typeof raw?.id !== "string" || raw.id.trim().length === 0) continue;
      candidates.push({
        ...(raw as McpServerConfigDto),
        id: raw.id.trim(),
        name: raw.name?.trim() || raw.id.trim(),
        enabled: raw.enabled !== false,
        scope:
          raw.scope === "workspace" && wsCtx.trustedWorkspaceRoot !== undefined
            ? "workspace"
            : targetScope,
      });
    }
  }

  if (candidates.length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail:
          "Provide a JSON object with `mcpServers` (Claude/Cursor format) or `servers` array",
      }),
    );
    return true;
  }

  const importedIds: string[] = [];
  const skipped: Array<{ readonly id: string; readonly reason: string }> = [];
  for (const srv of candidates) {
    const valid = await validateMcpServerPayload(
      srv,
      undefined,
      config.resolveMcpHost,
    );
    if (!valid) {
      skipped.push({
        id: srv.id,
        reason: "Invalid configuration or blocked URL",
      });
      continue;
    }
    mcpStore.upsert(srv, {
      ...(wsCtx.trustedWorkspaceRoot !== undefined
        ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
        : {}),
    });
    importedIds.push(srv.id);
  }

  const synced = await syncMcpState(config, mcpStore, wsCtx);
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { importedIds, skipped, ...synced },
  });
  return true;
};

export const handleMcpItemRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  parsedUrl: URL,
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
  const queryWsId = parsedUrl.searchParams.get("workspaceId") ?? undefined;
  if (method === "GET") {
    const wsCtx = await resolveTrustedWorkspaceContext(config, queryWsId);
    const server = mcpStore
      .read(wsCtx.trustedWorkspaceRoot)
      .find((s) => s.id === serverId);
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
    const body = read.body as
      | (Partial<McpServerConfigDto> & { readonly workspaceId?: string })
      | undefined;
    if (
      !(await validateMcpServerPayload(body, serverId, config.resolveMcpHost))
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail:
              "invalid MCP server config payload or blocked URL (enable allowLocalhost for local HTTP servers)",
          },
        ),
      );
      return true;
    }
    const wsCtx = await resolveTrustedWorkspaceContext(
      config,
      body?.workspaceId ?? queryWsId,
    );
    if (
      body?.scope === "workspace" &&
      wsCtx.trustedWorkspaceRoot === undefined
    ) {
      sendProblem(
        response,
        makeProblem("mcp/workspace-untrusted", "validation", "non-retryable", {
          detail:
            "Trust the active project directory before saving workspace-scoped MCP servers",
        }),
      );
      return true;
    }
    mcpStore.upsert(
      {
        ...(body as McpServerConfigDto),
        id: serverId,
      },
      {
        ...(wsCtx.trustedWorkspaceRoot !== undefined
          ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
          : {}),
      },
    );
    const synced = await syncMcpState(config, mcpStore, wsCtx);
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: synced,
    });
    return true;
  }
  if (method === "DELETE") {
    const wsCtx = await resolveTrustedWorkspaceContext(config, queryWsId);
    const exists = mcpStore
      .read(wsCtx.trustedWorkspaceRoot)
      .some((s) => s.id === serverId);
    if (!exists) {
      sendProblem(
        response,
        makeProblem("mcp/server-not-found", "not-found", "non-retryable", {
          serverId,
        }),
      );
      return true;
    }
    mcpStore.remove(serverId, {
      ...(wsCtx.trustedWorkspaceRoot !== undefined
        ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
        : {}),
    });
    const synced = await syncMcpState(config, mcpStore, wsCtx);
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

export const handleMcpCollectionRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  parsedUrl: URL,
  config: V1TransportConfig,
  mcpStore: ReturnType<typeof makeMcpConfigStore>,
): Promise<boolean> => {
  const queryWsId = parsedUrl.searchParams.get("workspaceId") ?? undefined;
  if (method === "GET") {
    const wsCtx = await resolveTrustedWorkspaceContext(config, queryWsId);
    const synced = await syncMcpState(config, mcpStore, wsCtx);
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: synced,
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
          readonly workspaceId?: string;
        }
      | undefined;
    if (body === undefined) {
      sendProblem(
        response,
        makeProblem("transport/invalid-request", "validation", "non-retryable"),
      );
      return true;
    }
    const wsCtx = await resolveTrustedWorkspaceContext(
      config,
      body.workspaceId ?? queryWsId,
    );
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
          {
            detail:
              "invalid MCP server config payload or blocked URL (enable allowLocalhost for local HTTP servers)",
          },
        ),
      );
      return true;
    }
    if (
      body.action !== "remove" &&
      body.server?.scope === "workspace" &&
      wsCtx.trustedWorkspaceRoot === undefined
    ) {
      sendProblem(
        response,
        makeProblem("mcp/workspace-untrusted", "validation", "non-retryable", {
          detail:
            "Trust the active project directory before saving workspace-scoped MCP servers",
        }),
      );
      return true;
    }
    if (body.action === "remove" && typeof body.serverId === "string") {
      mcpStore.remove(body.serverId, {
        ...(wsCtx.trustedWorkspaceRoot !== undefined
          ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
          : {}),
      });
    } else if (body.server !== undefined) {
      mcpStore.upsert(body.server, {
        ...(wsCtx.trustedWorkspaceRoot !== undefined
          ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
          : {}),
      });
    }
    const synced = await syncMcpState(config, mcpStore, wsCtx);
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

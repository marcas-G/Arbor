import { lookup, Resolver } from "node:dns/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import type {
  LifecycleHookRuleDto,
  McpServerConfigDto,
  McpToolDescriptorDto,
  WorkspaceTerminalRunRequestDto,
} from "@arbor/api-contracts";
import type { SandboxProcessRunner } from "@arbor/ports";
import {
  buildWorkspaceRepoMap,
  classifyMcpToolSemantics,
  McpClientSession,
  makeStreamableHttpMcpTransport,
  sanitizeMcpDescription,
  sanitizeMcpQualifiedName,
} from "@arbor/tool-runtime";
import {
  makeWorkspaceBackgroundProcessManager,
  type WorkspaceBackgroundProcessManager,
} from "../runtime/background-process-manager.js";
import {
  discoverPluginBundles,
  makeHooksConfigStore,
  makeMcpConfigStore,
} from "../settings/mcp-and-plugins.js";
import { isSafeServiceEndpoint } from "../settings/provider-adapters-v1.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import { validateEgressAnswersV2 } from "./network-egress.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  runSerializedSqlRead,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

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

const resolveHostConfigDir = (config: V1TransportConfig): string => {
  if (config.modelSetup?.configPath !== undefined) {
    return dirname(config.modelSetup.configPath);
  }
  if (config.databaseFile !== undefined) {
    return dirname(config.databaseFile);
  }
  return join(process.cwd(), ".arbor");
};

const resolveWorkspaceInfo = async (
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

export const isDisallowedPrivateIp = (hostname: string): boolean => {
  const bare = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare.endsWith(".local") ||
    bare.endsWith(".internal")
  ) {
    return true;
  }
  const ipKind = isIP(bare);
  if (ipKind !== 0) {
    return validateEgressAnswersV2([bare]) === null;
  }
  return false;
};

export const defaultResolveMcpHostname = async (
  hostname: string,
): Promise<ReadonlyArray<string>> => {
  const resolver = new Resolver();
  const [v4, v6, lookedUp] = await Promise.allSettled([
    resolver.resolve4(hostname),
    resolver.resolve6(hostname),
    lookup(hostname, { all: true }),
  ]);
  const out = new Set<string>();
  if (v4.status === "fulfilled") {
    for (const addr of v4.value) out.add(addr);
  }
  if (v6.status === "fulfilled") {
    for (const addr of v6.value) out.add(addr);
  }
  if (lookedUp.status === "fulfilled") {
    for (const entry of lookedUp.value) out.add(entry.address);
  }
  if (out.size === 0) {
    const isOfflineMiss = [v4, v6, lookedUp].every((res) => {
      if (res.status !== "rejected") return true;
      const code = (res.reason as NodeJS.ErrnoException | undefined)?.code;
      return code === "ENODATA" || code === "ENOTFOUND" || code === "EAI_AGAIN";
    });
    if (!isOfflineMiss) {
      throw new Error("mcp/dns-resolution-failed");
    }
  }
  return [...out];
};

export const isSafeMcpHttpUrl = (raw: unknown): raw is string => {
  if (typeof raw !== "string" || !isSafeServiceEndpoint(raw)) return false;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return false;
    }
    return !isDisallowedPrivateIp(parsed.hostname);
  } catch {
    return false;
  }
};

export const isSafeMcpHttpUrlWithDns = async (
  raw: unknown,
  options?: {
    readonly resolveHost?:
      | ((hostname: string) => Promise<ReadonlyArray<string>>)
      | undefined;
    readonly requireResolvedAddress?: boolean;
  },
): Promise<boolean> => {
  if (!isSafeMcpHttpUrl(raw)) return false;
  const parsed = new URL(raw.trim());
  const bare = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (isIP(bare) !== 0) {
    return validateEgressAnswersV2([bare]) !== null;
  }
  const resolveFn = options?.resolveHost ?? defaultResolveMcpHostname;
  try {
    const addresses = await resolveFn(bare);
    if (addresses.length === 0) {
      return (
        options?.resolveHost === undefined &&
        options?.requireResolvedAddress !== true
      );
    }
    return validateEgressAnswersV2(addresses) !== null;
  } catch {
    return false;
  }
};

const validateMcpServerPayload = async (
  payload: unknown,
  expectedId: string | undefined,
  resolveHost?: (hostname: string) => Promise<ReadonlyArray<string>>,
): Promise<boolean> => {
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return false;
  }
  const candidate = payload as Partial<McpServerConfigDto>;
  if (expectedId !== undefined) {
    if (candidate.id !== undefined && candidate.id !== expectedId) {
      return false;
    }
  } else if (
    typeof candidate.id !== "string" ||
    candidate.id.trim().length === 0
  ) {
    return false;
  }
  if (
    candidate.transport !== "stdio" &&
    candidate.transport !== "streamable-http" &&
    candidate.transport !== "sse"
  ) {
    return false;
  }
  if (
    candidate.transport === "streamable-http" ||
    candidate.transport === "sse"
  ) {
    if (!(await isSafeMcpHttpUrlWithDns(candidate.url, { resolveHost }))) {
      return false;
    }
  }
  return true;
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
  config: V1TransportConfig & {
    readonly processManager?: WorkspaceBackgroundProcessManager | undefined;
    readonly terminalRunner?: SandboxProcessRunner | undefined;
  },
): Promise<boolean> => {
  const hostDir = resolveHostConfigDir(config);
  const mcpStore = makeMcpConfigStore(hostDir);
  const hooksStore = makeHooksConfigStore(hostDir);
  const procMgr = config.processManager ?? sharedProcessManager;
  const parsedUrl = new URL(request.url ?? path, "http://127.0.0.1");

  // 1a. Individual MCP Server item resource (/api/v1/settings/mcp/:serverId)
  const mcpItemMatch = /^\/api\/v1\/settings\/mcp\/([^/]+)$/u.exec(path);
  if (mcpItemMatch !== null) {
    const serverId = safeDecodePathSegment(mcpItemMatch[1] ?? "");
    if (serverId === null || serverId.trim().length === 0) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid serverId" },
        ),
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
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { servers, discoveredTools: [] },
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
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { deleted: true, serverId, servers },
      });
      return true;
    }
    sendMethodNotAllowed(response, ["GET", "PUT", "DELETE"]);
    return true;
  }

  // 1b. MCP Servers collection config & live HTTP probe
  if (path === "/host-config/mcp" || path === "/api/v1/settings/mcp") {
    if (method === "GET") {
      const servers = mcpStore.read();
      const discoveredTools: McpToolDescriptorDto[] = [];
      for (const srv of servers) {
        if (
          !srv.enabled ||
          (srv.transport !== "streamable-http" && srv.transport !== "sse") ||
          !(await isSafeMcpHttpUrlWithDns(srv.url, {
            resolveHost: config.resolveMcpHost,
            requireResolvedAddress: true,
          }))
        ) {
          continue;
        }
        try {
          const session = new McpClientSession(
            srv.id,
            makeStreamableHttpMcpTransport({ url: srv.url as string }),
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
        } catch {
          // keep server listed even if currently offline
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
          makeProblem(
            "transport/invalid-request",
            "validation",
            "non-retryable",
          ),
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
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { servers, discoveredTools: [] },
      });
      return true;
    }
    sendMethodNotAllowed(response, ["GET", "POST"]);
    return true;
  }

  // 2. Plugin Bundles
  if (path === "/host-config/plugins" || path === "/api/v1/settings/plugins") {
    if (method === "GET" || method === "POST") {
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
    }
    sendMethodNotAllowed(response, ["GET", "POST"]);
    return true;
  }

  // 3. Deterministic Lifecycle Hooks
  if (path === "/host-config/hooks" || path === "/api/v1/settings/hooks") {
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
  }

  // 4. Workspace Code Intelligence (Repo Map + Symbols + Diagnostics)
  if (
    path === "/host-workspace/code-intelligence" ||
    /^\/api\/v1\/workspaces\/[^/]+\/code-intelligence$/u.test(path)
  ) {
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
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid workspaceId" },
        ),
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
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "workspaceId in body does not match path",
          },
        ),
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
  }

  // 5a. Workspace Background Process item (/api/v1/workspaces/:id/background-processes/:processId)
  const bgItemMatch =
    /^\/api\/v1\/workspaces\/([^/]+)\/background-processes\/([^/]+)$/u.exec(
      path,
    );
  if (bgItemMatch !== null) {
    if (method !== "DELETE") {
      sendMethodNotAllowed(response, ["DELETE"]);
      return true;
    }
    const workspaceId = safeDecodePathSegment(bgItemMatch[1] ?? "");
    const processId = safeDecodePathSegment(bgItemMatch[2] ?? "");
    if (
      workspaceId === null ||
      workspaceId.trim().length === 0 ||
      processId === null ||
      processId.trim().length === 0
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          { detail: "invalid workspaceId or processId" },
        ),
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
  }

  // 5b. Workspace Background Processes collection
  if (
    path === "/host-workspace/background-processes" ||
    /^\/api\/v1\/workspaces\/[^/]+\/background-processes$/u.test(path)
  ) {
    if (method !== "GET" && method !== "POST" && method !== "DELETE") {
      sendMethodNotAllowed(response, ["GET", "POST", "DELETE"]);
      return true;
    }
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
    const match =
      /^\/api\/v1\/workspaces\/([^/]+)\/background-processes$/u.exec(path);
    const decodedPathWs =
      match !== null ? safeDecodePathSegment(match[1] ?? "") : null;
    if (match !== null && decodedPathWs === null) {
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
    const workspaceId = resolveCheckedWorkspaceId(
      decodedPathWs,
      body?.workspaceId,
      parsedUrl.searchParams.get("workspaceId"),
    );
    if (workspaceId === null) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "workspaceId in body does not match path",
          },
        ),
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
  }

  // 6. Workspace Terminal Execution
  if (
    path === "/host-workspace/terminal" ||
    /^\/api\/v1\/workspaces\/[^/]+\/terminal$/u.test(path)
  ) {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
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
      | Partial<WorkspaceTerminalRunRequestDto>
      | undefined;
    const match = /^\/api\/v1\/workspaces\/([^/]+)\/terminal$/u.exec(path);
    const decodedPathWs =
      match !== null ? safeDecodePathSegment(match[1] ?? "") : null;
    if (match !== null && decodedPathWs === null) {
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
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: `timeoutMs must be an integer between 1 and ${MAX_TERMINAL_TIMEOUT_MS}`,
          },
        ),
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
  }

  return false;
};

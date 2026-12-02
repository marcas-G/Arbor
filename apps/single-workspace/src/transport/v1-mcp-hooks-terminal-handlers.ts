import type { IncomingMessage, ServerResponse } from "node:http";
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
  sanitizeMcpQualifiedName,
} from "@arbor/tool-runtime";
import { Effect } from "effect";
import {
  makeWorkspaceBackgroundProcessManager,
  type WorkspaceBackgroundProcessManager,
} from "../runtime/background-process-manager.js";
import {
  discoverPluginBundles,
  makeHooksConfigStore,
  makeMcpConfigStore,
} from "../settings/mcp-and-plugins.js";
import { makeProblem } from "./errors.js";
import { readJsonBody, sendJson, type V1TransportConfig } from "./v1-routes.js";

const sharedProcessManager = makeWorkspaceBackgroundProcessManager();

const resolveHostConfigDir = (config: V1TransportConfig): string => {
  if (config.modelSetup?.configPath !== undefined) {
    return dirname(config.modelSetup.configPath);
  }
  if (config.databaseFile !== undefined) {
    return dirname(config.databaseFile);
  }
  return join(process.cwd(), ".arbor");
};

const resolveWorkspaceRoot = async (
  config: V1TransportConfig,
  workspaceId: string,
): Promise<string | null> => {
  if (config.sql === undefined) return null;
  try {
    const rows = await Effect.runPromise(
      config.sql.unsafe<{ readonly resource_boundary: string }>(
        "SELECT resource_boundary FROM workspaces WHERE workspace_id = ? LIMIT 1",
        [workspaceId],
      ),
    );
    const raw = rows[0]?.resource_boundary;
    if (typeof raw !== "string") return null;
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
    return found?.path ?? null;
  } catch {
    return null;
  }
};

export const isMcpHooksTerminalRoute = (path: string): boolean =>
  path === "/host-config/mcp" ||
  path === "/host-config/plugins" ||
  path === "/host-config/hooks" ||
  path === "/api/v1/settings/mcp" ||
  path === "/api/v1/settings/plugins" ||
  path === "/api/v1/settings/hooks" ||
  path === "/host-workspace/code-intelligence" ||
  path === "/host-workspace/background-processes" ||
  path === "/host-workspace/terminal" ||
  /^\/api\/v1\/workspaces\/[^/]+\/(?:code-intelligence|background-processes|terminal)$/.test(
    path,
  );

export const handleMcpHooksTerminalRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig & {
    readonly processManager?: WorkspaceBackgroundProcessManager;
    readonly terminalRunner?: SandboxProcessRunner;
  },
): Promise<boolean> => {
  const hostDir = resolveHostConfigDir(config);
  const mcpStore = makeMcpConfigStore(hostDir);
  const hooksStore = makeHooksConfigStore(hostDir);
  const procMgr = config.processManager ?? sharedProcessManager;

  // 1. MCP Servers config & live HTTP probe
  if (path === "/host-config/mcp" || path === "/api/v1/settings/mcp") {
    if (method === "GET") {
      const servers = mcpStore.read();
      const discoveredTools: McpToolDescriptorDto[] = [];
      for (const srv of servers) {
        if (
          !srv.enabled ||
          (srv.transport !== "streamable-http" && srv.transport !== "sse") ||
          typeof srv.url !== "string"
        ) {
          continue;
        }
        try {
          const session = new McpClientSession(
            srv.id,
            makeStreamableHttpMcpTransport({ url: srv.url }),
          );
          const tools = await session.listTools(AbortSignal.timeout(3000));
          for (const t of tools) {
            const c = classifyMcpToolSemantics(t);
            discoveredTools.push({
              serverId: srv.id,
              name: t.name,
              qualifiedName: sanitizeMcpQualifiedName(srv.id, t.name),
              description: t.description ?? "",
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
      const body = (await readJsonBody(request)) as
        | {
            readonly action?: "upsert" | "remove";
            readonly server?: McpServerConfigDto;
            readonly serverId?: string;
          }
        | null
        | undefined;
      if (body === null || body === undefined) {
        sendJson(response, 400, {
          ok: false,
          problem: makeProblem(
            "transport/invalid-request",
            "validation",
            "non-retryable",
          ),
        });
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
  }

  // 2. Plugin Bundles
  if (path === "/host-config/plugins" || path === "/api/v1/settings/plugins") {
    if (method === "GET" || method === "POST") {
      const body =
        method === "POST"
          ? ((await readJsonBody(request)) as
              | { readonly workspaceId?: string }
              | null
              | undefined)
          : undefined;
      const wsRoot =
        typeof body?.workspaceId === "string"
          ? ((await resolveWorkspaceRoot(config, body.workspaceId)) ??
            undefined)
          : undefined;
      const plugins = discoverPluginBundles(
        wsRoot !== undefined ? { workspaceRoot: wsRoot } : undefined,
      ).map((b) => b.dto);
      sendJson(response, 200, { ok: true, status: 200, body: { plugins } });
      return true;
    }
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
    if (method === "POST") {
      const body = (await readJsonBody(request)) as
        | { readonly hooks?: ReadonlyArray<LifecycleHookRuleDto> }
        | null
        | undefined;
      const hooks = Array.isArray(body?.hooks)
        ? hooksStore.save(body.hooks)
        : hooksStore.read();
      sendJson(response, 200, { ok: true, status: 200, body: { hooks } });
      return true;
    }
  }

  // 4. Workspace Code Intelligence (Repo Map + Symbols + Diagnostics)
  if (
    path === "/host-workspace/code-intelligence" ||
    /^\/api\/v1\/workspaces\/[^/]+\/code-intelligence$/.test(path)
  ) {
    const body =
      method === "POST"
        ? ((await readJsonBody(request)) as
            | { readonly workspaceId?: string; readonly query?: string }
            | null
            | undefined)
        : undefined;
    const match = /^\/api\/v1\/workspaces\/([^/]+)\/code-intelligence$/.exec(
      path,
    );
    const workspaceId =
      body?.workspaceId ??
      (match !== null ? decodeURIComponent(match[1] ?? "") : "");
    const root =
      workspaceId.length > 0
        ? await resolveWorkspaceRoot(config, workspaceId)
        : null;
    if (root === null) {
      sendJson(response, 404, {
        ok: false,
        problem: makeProblem(
          "workspace/not-found",
          "not-found",
          "non-retryable",
        ),
      });
      return true;
    }
    const result = buildWorkspaceRepoMap(root, {
      ...(typeof body?.query === "string" ? { query: body.query } : {}),
    });
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: { workspaceId, ...result },
    });
    return true;
  }

  // 5. Workspace Background Processes
  if (
    path === "/host-workspace/background-processes" ||
    /^\/api\/v1\/workspaces\/[^/]+\/background-processes$/.test(path)
  ) {
    const body =
      method === "POST"
        ? ((await readJsonBody(request)) as
            | {
                readonly workspaceId?: string;
                readonly action?: "list" | "stop" | "stop-all";
                readonly processId?: string;
              }
            | null
            | undefined)
        : undefined;
    const match = /^\/api\/v1\/workspaces\/([^/]+)\/background-processes$/.exec(
      path,
    );
    const workspaceId =
      body?.workspaceId ??
      (match !== null ? decodeURIComponent(match[1] ?? "") : "");
    if (body?.action === "stop" && typeof body.processId === "string") {
      procMgr.stopProcess(workspaceId, body.processId);
    } else if (body?.action === "stop-all") {
      procMgr.stopAllForWorkspace(workspaceId);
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
    /^\/api\/v1\/workspaces\/[^/]+\/terminal$/.test(path)
  ) {
    if (method !== "POST") return false;
    const body = (await readJsonBody(request)) as
      | Partial<WorkspaceTerminalRunRequestDto>
      | null
      | undefined;
    const match = /^\/api\/v1\/workspaces\/([^/]+)\/terminal$/.exec(path);
    const workspaceId =
      body?.workspaceId ??
      (match !== null ? decodeURIComponent(match[1] ?? "") : "");
    if (
      workspaceId.length === 0 ||
      typeof body?.command !== "string" ||
      body.command.trim().length === 0
    ) {
      sendJson(response, 400, {
        ok: false,
        problem: makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
        ),
      });
      return true;
    }
    const result = await procMgr.runCommand({
      workspaceId,
      command: body.command,
      ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
      ...(body.background === true ? { background: true } : {}),
      ...(typeof body.timeoutMs === "number"
        ? { timeoutMs: body.timeoutMs }
        : {}),
      ...(config.terminalRunner !== undefined
        ? { runner: config.terminalRunner }
        : {}),
    });
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: { ok: result.exitCode === 0 || result.background, ...result },
    });
    return true;
  }

  return false;
};

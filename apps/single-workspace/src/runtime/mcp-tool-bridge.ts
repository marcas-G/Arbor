import { createHash } from "node:crypto";
import type {
  McpServerConfigDto,
  McpServerStatusDto,
  McpToolDescriptorDto,
} from "@arbor/api-contracts";
import type { ProjectId, WorkspaceId } from "@arbor/domain";
import type {
  ProjectToolRegistryService,
  SandboxProcessRunner,
  ToolDefinition,
  TransactionPortService,
} from "@arbor/ports";
import { ProjectToolRegistry, TransactionPort } from "@arbor/ports";
import {
  bindMcpServerToolsToProjectRegistry,
  classifyMcpToolSemantics,
  McpClientSession,
  type McpFetch,
  type McpRemoteTool,
  makeMcpToolExecutor,
  makeSandboxedStdioMcpTransport,
  makeStreamableHttpMcpTransport,
  mcpToolToArborDefinition,
  sanitizeMcpDescription,
  sanitizeMcpQualifiedName,
  type ToolExecutor,
} from "@arbor/tool-runtime";
import { Context, Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  discoverPluginBundles,
  makeMcpConfigStore,
} from "../settings/mcp-and-plugins.js";
import { isSafeMcpHttpUrlWithDns } from "../transport/v1-mcp-ssrf.js";

const DEFAULT_SYNC_TIMEOUT_MS = 5000;
const TEST_SERVER_TIMEOUT_MS = 8000;

export interface McpToolBridgeOptions {
  readonly hostConfigDir: string;
  readonly fetchImpl?: McpFetch;
  readonly validateUrl?: (
    url: string | undefined,
    allowLoopback?: boolean,
  ) => Promise<boolean>;
  readonly resolveHost?: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly timeoutMs?: number;
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
}

export interface McpBridgeRuntimeBindings {
  readonly registry: ProjectToolRegistryService;
  readonly tx: TransactionPortService;
  readonly listProjectIds: () => Effect.Effect<ReadonlyArray<ProjectId>>;
  readonly listDefaultWorkspaceId?: () => Effect.Effect<
    WorkspaceId | undefined
  >;
  readonly listDefaultWorkspaceRoot?: () => Effect.Effect<string | undefined>;
  readonly processRunnerForWorkspace?: (
    workspaceId: WorkspaceId,
  ) => SandboxProcessRunner | undefined;
}

export interface McpSyncInput {
  readonly servers?: ReadonlyArray<McpServerConfigDto>;
  readonly workspaceRoot?: string;
  readonly workspaceId?: WorkspaceId;
  readonly projectId?: ProjectId;
  readonly processRunner?: SandboxProcessRunner;
}

export interface McpSyncResult {
  readonly servers: ReadonlyArray<McpServerConfigDto>;
  readonly discoveredTools: ReadonlyArray<McpToolDescriptorDto>;
  readonly serverStatuses: ReadonlyArray<McpServerStatusDto>;
}

export interface McpTestResult {
  readonly status: McpServerStatusDto;
  readonly discoveredTools: ReadonlyArray<McpToolDescriptorDto>;
}

export interface McpToolBridge {
  readonly listDefinitions: () => ReadonlyArray<ToolDefinition>;
  readonly resolveExecutor: (toolName: string) => ToolExecutor | undefined;
  readonly isRegisteredToolActive: (tool: ToolDefinition) => boolean;
  readonly getDiscoveredDescriptors: () => ReadonlyArray<McpToolDescriptorDto>;
  readonly getServerStatuses: () => ReadonlyArray<McpServerStatusDto>;
  readonly syncServers: (input?: McpSyncInput) => Promise<McpSyncResult>;
  readonly testServer: (
    server: McpServerConfigDto,
    input?: Omit<McpSyncInput, "servers">,
  ) => Promise<McpTestResult>;
  readonly bindRuntime: (bindings: McpBridgeRuntimeBindings) => void;
  readonly dispose: () => void;
}

export class McpToolBridgeService extends Context.Service<
  McpToolBridgeService,
  McpToolBridge
>()("arbor/McpToolBridgeService") {}

const mcpServerPrefix = (serverId: string): string => {
  const sanitized =
    serverId.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 40) || "mcp";
  return `mcp__${sanitized}__`;
};

const toDescriptor = (
  serverId: string,
  tool: McpRemoteTool,
): McpToolDescriptorDto => {
  const c = classifyMcpToolSemantics(tool);
  return {
    serverId,
    name: tool.name,
    qualifiedName: sanitizeMcpQualifiedName(serverId, tool.name),
    description: sanitizeMcpDescription(tool.description, ""),
    inputSchemaJson: JSON.stringify(tool.inputSchema ?? {}),
    readOnly: c.readOnly,
    destructive: c.destructive,
    ...(tool._meta?.ui?.resourceUri !== undefined
      ? { uiResourceUri: tool._meta.ui.resourceUri }
      : {}),
  };
};

export const makeMcpToolBridge = (
  options: McpToolBridgeOptions,
): McpToolBridge => {
  const definitionsByName = new Map<string, ToolDefinition>();
  const executorsByName = new Map<string, ToolExecutor>();
  const inactivePrefixes = new Set<string>();
  const seenServerIds = new Set<string>();
  let descriptors: McpToolDescriptorDto[] = [];
  let serverStatuses: McpServerStatusDto[] = [];
  let hasSyncedOnce = false;
  let bindings: McpBridgeRuntimeBindings | undefined;
  let activeAbort: AbortController | undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;

  const validateUrl =
    options.validateUrl ??
    ((url: string | undefined, allowLoopback?: boolean) =>
      isSafeMcpHttpUrlWithDns(url, {
        ...(options.resolveHost !== undefined
          ? { resolveHost: options.resolveHost }
          : {}),
        requireResolvedAddress: true,
        allowLoopback: allowLoopback === true,
      }));

  const resolveDefaultWorkspaceRoot = async (): Promise<string | undefined> => {
    const current = bindings;
    if (current?.listDefaultWorkspaceRoot === undefined) return undefined;
    return Effect.runPromise(current.listDefaultWorkspaceRoot()).catch(
      () => undefined,
    );
  };

  const loadConfiguredServers = async (
    explicitWorkspaceRoot: string | undefined,
  ): Promise<ReadonlyArray<McpServerConfigDto>> => {
    const candidateRoot =
      explicitWorkspaceRoot ?? (await resolveDefaultWorkspaceRoot());
    const trustedWsRoot =
      candidateRoot !== undefined &&
      options.isWorkspaceRootTrusted?.(candidateRoot) === true
        ? candidateRoot
        : undefined;
    const byId = new Map<string, McpServerConfigDto>();
    const plugins = discoverPluginBundles({
      hostConfigDir: options.hostConfigDir,
      ...(trustedWsRoot !== undefined ? { workspaceRoot: trustedWsRoot } : {}),
    });
    for (const bundle of plugins) {
      if (!bundle.dto.enabled) continue;
      for (const srv of bundle.mcpServers) {
        byId.set(srv.id, srv);
      }
    }
    const stored = makeMcpConfigStore(options.hostConfigDir).read(
      trustedWsRoot,
    );
    for (const srv of stored) {
      byId.set(srv.id, srv);
    }
    return [...byId.values()];
  };

  const buildStdioSessionForRunner = (
    srv: McpServerConfigDto,
    runner: SandboxProcessRunner,
    callTimeoutMs: number,
  ): McpClientSession | undefined => {
    if (
      srv.transport !== "stdio" ||
      typeof srv.command !== "string" ||
      srv.command.trim().length === 0
    ) {
      return undefined;
    }
    const secrets = makeMcpConfigStore(options.hostConfigDir).readSecrets(
      srv.id,
    );
    const mergedEnv = {
      ...(secrets.env ?? {}),
      ...(srv.env ?? {}),
    };
    return new McpClientSession(
      srv.id,
      makeSandboxedStdioMcpTransport({
        command: srv.command,
        ...(srv.args !== undefined ? { args: srv.args } : {}),
        ...(srv.cwd !== undefined && srv.cwd.trim().length > 0
          ? { cwdPath: srv.cwd.trim() }
          : {}),
        ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
        runner,
        timeoutMs: callTimeoutMs,
      }),
      { timeoutMs: callTimeoutMs },
    );
  };

  const resolveRunner = async (
    input: Omit<McpSyncInput, "servers"> | undefined,
  ): Promise<SandboxProcessRunner | undefined> => {
    if (input?.processRunner !== undefined) return input.processRunner;
    const current = bindings;
    if (current?.processRunnerForWorkspace === undefined) return undefined;
    if (input?.workspaceId !== undefined) {
      return current.processRunnerForWorkspace(input.workspaceId);
    }
    if (current.listDefaultWorkspaceId !== undefined) {
      const defaultWsId = await Effect.runPromise(
        current.listDefaultWorkspaceId(),
      ).catch(() => undefined);
      if (defaultWsId !== undefined) {
        return current.processRunnerForWorkspace(defaultWsId);
      }
    }
    return undefined;
  };

  const buildSessionForServer = async (
    srv: McpServerConfigDto,
    fallbackRunner: SandboxProcessRunner | undefined,
    callTimeoutMs: number,
  ): Promise<
    | { readonly ok: true; readonly session: McpClientSession }
    | {
        readonly ok: false;
        readonly state: "error" | "skipped";
        readonly error: string;
      }
  > => {
    const secrets = makeMcpConfigStore(options.hostConfigDir).readSecrets(
      srv.id,
    );
    const mergedHeaders = {
      ...(secrets.headers ?? {}),
      ...(srv.headers ?? {}),
    };
    const mergedEnv = {
      ...(secrets.env ?? {}),
      ...(srv.env ?? {}),
    };

    if (srv.transport === "streamable-http" || srv.transport === "sse") {
      if (typeof srv.url !== "string" || srv.url.trim().length === 0) {
        return { ok: false, state: "error", error: "Missing MCP server URL" };
      }
      const safe = await validateUrl(
        srv.url,
        srv.allowLocalhost === true,
      ).catch(() => false);
      if (!safe) {
        return {
          ok: false,
          state: "error",
          error:
            "Blocked URL: use https:// (or enable 'Allow localhost' for local loopback servers)",
        };
      }
      return {
        ok: true,
        session: new McpClientSession(
          srv.id,
          makeStreamableHttpMcpTransport({
            url: srv.url,
            ...(Object.keys(mergedHeaders).length > 0
              ? { headers: mergedHeaders }
              : {}),
            ...(options.fetchImpl !== undefined
              ? { fetchImpl: options.fetchImpl }
              : {}),
            timeoutMs: callTimeoutMs,
          }),
          { timeoutMs: callTimeoutMs },
        ),
      };
    }

    if (srv.transport === "stdio") {
      if (typeof srv.command !== "string" || srv.command.trim().length === 0) {
        return { ok: false, state: "error", error: "Missing stdio command" };
      }
      if (fallbackRunner === undefined) {
        return {
          ok: false,
          state: "skipped",
          error:
            "No sandboxed workspace process runner available (open or create a workspace to run stdio MCP servers)",
        };
      }
      return {
        ok: true,
        session: new McpClientSession(
          srv.id,
          makeSandboxedStdioMcpTransport({
            command: srv.command,
            ...(srv.args !== undefined ? { args: srv.args } : {}),
            ...(srv.cwd !== undefined && srv.cwd.trim().length > 0
              ? { cwdPath: srv.cwd.trim() }
              : {}),
            ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
            runner: fallbackRunner,
            timeoutMs: callTimeoutMs,
          }),
          { timeoutMs: callTimeoutMs },
        ),
      };
    }

    return {
      ok: false,
      state: "error",
      error: `Unsupported transport: ${String(srv.transport)}`,
    };
  };

  const persistServerTools = async (
    srv: McpServerConfigDto,
    tools: ReadonlyArray<McpRemoteTool>,
    explicitProjectId: ProjectId | undefined,
  ): Promise<void> => {
    const current = bindings;
    if (current === undefined || tools.length === 0) return;
    const targetProjectIds =
      explicitProjectId !== undefined
        ? [explicitProjectId]
        : await Effect.runPromise(current.listProjectIds()).catch(() => []);
    if (targetProjectIds.length === 0) return;
    const contentDigest = createHash("sha256")
      .update(JSON.stringify(tools), "utf8")
      .digest("hex")
      .slice(0, 12);
    const version = `v1-${contentDigest}`;
    for (const projectId of targetProjectIds) {
      await Effect.runPromise(
        current.tx.transact(
          bindMcpServerToolsToProjectRegistry({
            registry: current.registry,
            projectId,
            serverId: srv.id,
            version,
            tools,
          }),
        ),
      ).catch(() => undefined);
    }
  };

  return {
    listDefinitions: () => [...definitionsByName.values()],
    resolveExecutor: (toolName) => executorsByName.get(toolName),
    isRegisteredToolActive: (tool) => {
      if (hasSyncedOnce && tool.name.startsWith("mcp__")) {
        return definitionsByName.has(tool.name);
      }
      for (const prefix of inactivePrefixes) {
        if (tool.name.startsWith(prefix)) return false;
      }
      return true;
    },
    getDiscoveredDescriptors: () => descriptors,
    getServerStatuses: () => serverStatuses,
    bindRuntime: (nextBindings) => {
      bindings = nextBindings;
    },
    dispose: () => {
      activeAbort?.abort();
      activeAbort = undefined;
      bindings = undefined;
    },
    testServer: async (srv, input) => {
      const started = Date.now();
      const checkedAt = new Date().toISOString();
      if (!srv.enabled) {
        return {
          status: {
            serverId: srv.id,
            state: "disabled",
            toolCount: 0,
            lastCheckedAt: checkedAt,
          },
          discoveredTools: [],
        };
      }
      const runner = await resolveRunner(input);
      const built = await buildSessionForServer(
        srv,
        runner,
        TEST_SERVER_TIMEOUT_MS,
      );
      if (!built.ok) {
        return {
          status: {
            serverId: srv.id,
            state: built.state,
            toolCount: 0,
            error: built.error,
            latencyMs: Date.now() - started,
            lastCheckedAt: checkedAt,
          },
          discoveredTools: [],
        };
      }
      try {
        const remoteTools = await built.session.listTools(
          AbortSignal.timeout(TEST_SERVER_TIMEOUT_MS),
        );
        const discoveredTools = remoteTools.map((t) => toDescriptor(srv.id, t));
        return {
          status: {
            serverId: srv.id,
            state: "connected",
            toolCount: discoveredTools.length,
            latencyMs: Date.now() - started,
            lastCheckedAt: checkedAt,
          },
          discoveredTools,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          status: {
            serverId: srv.id,
            state: "error",
            toolCount: 0,
            error: msg.slice(0, 300),
            latencyMs: Date.now() - started,
            lastCheckedAt: checkedAt,
          },
          discoveredTools: [],
        };
      }
    },
    syncServers: async (input) => {
      activeAbort?.abort();
      const controller = new AbortController();
      activeAbort = controller;
      const servers =
        input?.servers ?? (await loadConfiguredServers(input?.workspaceRoot));
      const currentEnabledIds = new Set(
        servers.filter((srv) => srv.enabled).map((srv) => srv.id),
      );
      for (const prevId of seenServerIds) {
        if (!currentEnabledIds.has(prevId)) {
          inactivePrefixes.add(mcpServerPrefix(prevId));
        }
      }
      for (const srv of servers) {
        seenServerIds.add(srv.id);
        const prefix = mcpServerPrefix(srv.id);
        if (srv.enabled) {
          inactivePrefixes.delete(prefix);
        } else {
          inactivePrefixes.add(prefix);
        }
      }

      const nextDefinitions = new Map<string, ToolDefinition>();
      const nextExecutors = new Map<string, ToolExecutor>();
      const nextDescriptors: McpToolDescriptorDto[] = [];
      const nextStatuses: McpServerStatusDto[] = [];
      const hasEnabledStdio = servers.some(
        (srv) => srv.enabled && srv.transport === "stdio",
      );
      const fallbackRunner = hasEnabledStdio
        ? await resolveRunner(input)
        : undefined;

      for (const srv of servers) {
        const checkedAt = new Date().toISOString();
        if (!srv.enabled) {
          nextStatuses.push({
            serverId: srv.id,
            state: "disabled",
            toolCount: 0,
            lastCheckedAt: checkedAt,
          });
          continue;
        }
        if (controller.signal.aborted) break;

        const started = Date.now();
        const built = await buildSessionForServer(
          srv,
          fallbackRunner,
          timeoutMs,
        );
        if (!built.ok) {
          nextStatuses.push({
            serverId: srv.id,
            state: built.state,
            toolCount: 0,
            error: built.error,
            latencyMs: Date.now() - started,
            lastCheckedAt: checkedAt,
          });
          continue;
        }

        let remoteTools: ReadonlyArray<McpRemoteTool> = [];
        try {
          const timeoutSignal = AbortSignal.timeout(timeoutMs);
          const signal = AbortSignal.any([controller.signal, timeoutSignal]);
          remoteTools = await built.session.listTools(signal);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          nextStatuses.push({
            serverId: srv.id,
            state: "error",
            toolCount: 0,
            error: msg.slice(0, 300),
            latencyMs: Date.now() - started,
            lastCheckedAt: checkedAt,
          });
          continue;
        }
        if (controller.signal.aborted) break;

        for (const remoteTool of remoteTools) {
          const definition = mcpToolToArborDefinition(srv.id, remoteTool);
          const executor =
            srv.transport === "stdio"
              ? makeMcpToolExecutor({
                  serverId: srv.id,
                  tool: remoteTool,
                  processCapability: "SandboxProcess",
                  resolveSession: ({ context, runProcess }) => {
                    const effectiveRunner =
                      runProcess ??
                      bindings?.processRunnerForWorkspace?.(
                        context.workspaceId,
                      );
                    if (effectiveRunner === undefined) return undefined;
                    return buildStdioSessionForRunner(
                      srv,
                      effectiveRunner,
                      timeoutMs,
                    );
                  },
                })
              : makeMcpToolExecutor({
                  serverId: srv.id,
                  tool: remoteTool,
                  session: built.session,
                });
          nextDefinitions.set(definition.name, definition);
          nextExecutors.set(executor.name, executor);
          nextDescriptors.push(toDescriptor(srv.id, remoteTool));
        }
        nextStatuses.push({
          serverId: srv.id,
          state: "connected",
          toolCount: remoteTools.length,
          latencyMs: Date.now() - started,
          lastCheckedAt: checkedAt,
        });
        await persistServerTools(srv, remoteTools, input?.projectId);
      }

      if (!controller.signal.aborted) {
        definitionsByName.clear();
        for (const [k, v] of nextDefinitions) definitionsByName.set(k, v);
        executorsByName.clear();
        for (const [k, v] of nextExecutors) executorsByName.set(k, v);
        descriptors = nextDescriptors;
        serverStatuses = nextStatuses;
        hasSyncedOnce = true;
      }
      if (activeAbort === controller) {
        activeAbort = undefined;
      }
      return {
        servers,
        discoveredTools: nextDescriptors,
        serverStatuses: nextStatuses,
      };
    },
  };
};

export const listProjectIdsSafely = (
  sql: import("effect/unstable/sql/SqlClient").SqlClient,
): Effect.Effect<ReadonlyArray<ProjectId>> =>
  Effect.match(
    sql.unsafe<{ readonly project_id: string }>(
      "SELECT project_id FROM projects",
    ),
    {
      onFailure: () => [],
      onSuccess: (rows) => rows.map((row) => row.project_id as ProjectId),
    },
  );

const listDefaultWorkspaceIdSafely = (
  sql: import("effect/unstable/sql/SqlClient").SqlClient,
): Effect.Effect<WorkspaceId | undefined> =>
  Effect.match(
    sql.unsafe<{ readonly workspace_id: string }>(
      `SELECT workspace_id FROM workspaces
        WHERE parent_workspace_id IS NULL
        ORDER BY CASE WHEN lifecycle = 'Active' THEN 0 ELSE 1 END, rowid DESC
        LIMIT 1`,
    ),
    {
      onFailure: () => undefined,
      onSuccess: (rows) =>
        rows[0]?.workspace_id !== undefined
          ? (rows[0].workspace_id as WorkspaceId)
          : undefined,
    },
  );

const extractWorkspaceRootPath = (
  resourceBoundaryJson: string | null | undefined,
): string | undefined => {
  if (typeof resourceBoundaryJson !== "string") return undefined;
  try {
    const parsed = JSON.parse(resourceBoundaryJson) as {
      readonly isolationRoot?: {
        readonly _tag?: string;
        readonly worktreePath?: string;
        readonly copyPath?: string;
        readonly hostRealPath?: string;
      };
      readonly addresses?: ReadonlyArray<{
        readonly _tag?: string;
        readonly path?: string;
      }>;
    };
    const iso = parsed.isolationRoot;
    const isoPath =
      iso?._tag === "IsolatedGitWorktree"
        ? iso.worktreePath
        : iso?._tag === "IsolatedSnapshotCopy"
          ? iso.copyPath
          : iso?._tag === "ProjectRootDirect"
            ? iso.hostRealPath
            : undefined;
    if (typeof isoPath === "string" && isoPath.trim().length > 0) {
      return isoPath;
    }
    const addr = parsed.addresses?.find(
      (entry) =>
        (entry._tag === "FileTree" || entry._tag === "GitWorktree") &&
        typeof entry.path === "string" &&
        entry.path.trim().length > 0,
    );
    return addr?.path;
  } catch {
    return undefined;
  }
};

const listDefaultWorkspaceRootSafely = (
  sql: import("effect/unstable/sql/SqlClient").SqlClient,
): Effect.Effect<string | undefined> =>
  Effect.match(
    sql.unsafe<{ readonly resource_boundary: string }>(
      `SELECT resource_boundary FROM workspaces
        WHERE parent_workspace_id IS NULL
        ORDER BY CASE WHEN lifecycle = 'Active' THEN 0 ELSE 1 END, rowid DESC
        LIMIT 1`,
    ),
    {
      onFailure: () => undefined,
      onSuccess: (rows) => extractWorkspaceRootPath(rows[0]?.resource_boundary),
    },
  );

export const bindMcpToolBridgeEffect = (input: {
  readonly bridge: McpToolBridge;
  readonly hostConfigDir: string;
  readonly processRunnerForWorkspace: (
    workspaceId: WorkspaceId,
  ) => SandboxProcessRunner | undefined;
}) =>
  Effect.gen(function* () {
    const registry = yield* ProjectToolRegistry;
    const tx = yield* TransactionPort;
    const sql = yield* SqlClient;
    input.bridge.bindRuntime({
      registry,
      tx,
      listProjectIds: () => listProjectIdsSafely(sql),
      listDefaultWorkspaceId: () => listDefaultWorkspaceIdSafely(sql),
      listDefaultWorkspaceRoot: () => listDefaultWorkspaceRootSafely(sql),
      processRunnerForWorkspace: input.processRunnerForWorkspace,
    });
    void input.bridge.syncServers().catch(() => undefined);
  });

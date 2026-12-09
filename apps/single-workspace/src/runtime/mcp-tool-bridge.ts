import { createHash } from "node:crypto";
import type {
  McpServerConfigDto,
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

const DEFAULT_SYNC_TIMEOUT_MS = 3000;

export interface McpToolBridgeOptions {
  readonly hostConfigDir: string;
  readonly fetchImpl?: McpFetch;
  readonly validateUrl?: (url: string | undefined) => Promise<boolean>;
  readonly resolveHost?: (hostname: string) => Promise<ReadonlyArray<string>>;
  readonly timeoutMs?: number;
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
}

export interface McpBridgeRuntimeBindings {
  readonly registry: ProjectToolRegistryService;
  readonly tx: TransactionPortService;
  readonly listProjectIds: () => Effect.Effect<ReadonlyArray<ProjectId>>;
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
}

export interface McpToolBridge {
  readonly listDefinitions: () => ReadonlyArray<ToolDefinition>;
  readonly resolveExecutor: (toolName: string) => ToolExecutor | undefined;
  readonly isRegisteredToolActive: (tool: ToolDefinition) => boolean;
  readonly getDiscoveredDescriptors: () => ReadonlyArray<McpToolDescriptorDto>;
  readonly syncServers: (input?: McpSyncInput) => Promise<McpSyncResult>;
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
  let bindings: McpBridgeRuntimeBindings | undefined;
  let activeAbort: AbortController | undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;

  const validateUrl =
    options.validateUrl ??
    ((url: string | undefined) =>
      isSafeMcpHttpUrlWithDns(url, {
        ...(options.resolveHost !== undefined
          ? { resolveHost: options.resolveHost }
          : {}),
        requireResolvedAddress: true,
      }));

  const loadConfiguredServers = (
    workspaceRoot: string | undefined,
  ): ReadonlyArray<McpServerConfigDto> => {
    const trustedWsRoot =
      workspaceRoot !== undefined &&
      options.isWorkspaceRootTrusted?.(workspaceRoot) === true
        ? workspaceRoot
        : undefined;
    const byId = new Map<string, McpServerConfigDto>();
    const plugins = discoverPluginBundles(
      trustedWsRoot !== undefined ? { workspaceRoot: trustedWsRoot } : {},
    );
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
      for (const prefix of inactivePrefixes) {
        if (tool.name.startsWith(prefix)) return false;
      }
      return true;
    },
    getDiscoveredDescriptors: () => descriptors,
    bindRuntime: (nextBindings) => {
      bindings = nextBindings;
    },
    dispose: () => {
      activeAbort?.abort();
      activeAbort = undefined;
      bindings = undefined;
    },
    syncServers: async (input) => {
      activeAbort?.abort();
      const controller = new AbortController();
      activeAbort = controller;
      const servers =
        input?.servers ?? loadConfiguredServers(input?.workspaceRoot);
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
      const fallbackRunner =
        input?.processRunner ??
        (input?.workspaceId !== undefined
          ? bindings?.processRunnerForWorkspace?.(input.workspaceId)
          : undefined);

      for (const srv of servers) {
        if (!srv.enabled || controller.signal.aborted) continue;
        let session: McpClientSession | undefined;
        if (srv.transport === "streamable-http" || srv.transport === "sse") {
          const safe = await validateUrl(srv.url).catch(() => false);
          if (!safe || typeof srv.url !== "string") continue;
          session = new McpClientSession(
            srv.id,
            makeStreamableHttpMcpTransport({
              url: srv.url,
              ...(options.fetchImpl !== undefined
                ? { fetchImpl: options.fetchImpl }
                : {}),
              timeoutMs,
            }),
            { timeoutMs },
          );
        } else if (
          srv.transport === "stdio" &&
          typeof srv.command === "string" &&
          srv.command.trim().length > 0 &&
          fallbackRunner !== undefined
        ) {
          session = new McpClientSession(
            srv.id,
            makeSandboxedStdioMcpTransport({
              command: srv.command,
              ...(srv.args !== undefined ? { args: srv.args } : {}),
              runner: fallbackRunner,
              timeoutMs,
            }),
            { timeoutMs },
          );
        }
        if (session === undefined) continue;

        let remoteTools: ReadonlyArray<McpRemoteTool> = [];
        try {
          const timeoutSignal = AbortSignal.timeout(timeoutMs);
          const signal = AbortSignal.any([controller.signal, timeoutSignal]);
          remoteTools = await session.listTools(signal);
        } catch {
          continue;
        }
        if (controller.signal.aborted) break;

        for (const remoteTool of remoteTools) {
          const definition = mcpToolToArborDefinition(srv.id, remoteTool);
          const executor = makeMcpToolExecutor({
            serverId: srv.id,
            tool: remoteTool,
            session,
          });
          nextDefinitions.set(definition.name, definition);
          nextExecutors.set(executor.name, executor);
          nextDescriptors.push(toDescriptor(srv.id, remoteTool));
        }
        await persistServerTools(srv, remoteTools, input?.projectId);
      }

      if (!controller.signal.aborted) {
        definitionsByName.clear();
        for (const [k, v] of nextDefinitions) definitionsByName.set(k, v);
        executorsByName.clear();
        for (const [k, v] of nextExecutors) executorsByName.set(k, v);
        descriptors = nextDescriptors;
      }
      if (activeAbort === controller) {
        activeAbort = undefined;
      }
      return { servers, discoveredTools: nextDescriptors };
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
      processRunnerForWorkspace: input.processRunnerForWorkspace,
    });
    if (
      makeMcpConfigStore(input.hostConfigDir)
        .read()
        .some((s) => s.enabled)
    ) {
      void input.bridge.syncServers().catch(() => undefined);
    }
  });

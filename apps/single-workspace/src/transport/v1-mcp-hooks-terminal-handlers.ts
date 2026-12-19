import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type {
  LifecycleHookEvent,
  LifecycleHookRuleDto,
} from "@arbor/api-contracts";
import { runLifecycleHooks } from "@arbor/tool-runtime";
import {
  discoverPluginBundles,
  makeHooksConfigStore,
  makeMcpConfigStore,
  makePluginStateStore,
} from "../settings/mcp-and-plugins.js";
import { isWorkspaceRootTrusted } from "../settings/workspace-customization-loader.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  handleMcpCollectionRoute,
  handleMcpImportRoute,
  handleMcpItemRoute,
  handleMcpTestRoute,
  resolveTrustedWorkspaceContext,
} from "./v1-mcp-settings-handlers.js";
import {
  defaultResolveMcpHostname,
  isDisallowedPrivateIp,
  isSafeMcpHttpUrl,
  isSafeMcpHttpUrlWithDns,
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
  handleTerminalCancelRoute,
  handleTerminalRoute,
  handleTerminalSessionRoute,
  handleTerminalStreamRoute,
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

const VALID_HOOK_EVENTS = new Set<LifecycleHookEvent>([
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "PreClaimCompletion",
  "OnStop",
]);

const resolveHostConfigDir = (config: V1TransportConfig): string => {
  if (config.modelSetup?.configPath !== undefined) {
    return dirname(config.modelSetup.configPath);
  }
  if (config.databaseFile !== undefined) {
    return dirname(config.databaseFile);
  }
  return join(process.cwd(), ".arbor");
};

const handlePluginItemRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  parsedUrl: URL,
  config: V1TransportConfig,
  hostDir: string,
  rawPluginId: string,
): Promise<boolean> => {
  if (method !== "PUT") {
    sendMethodNotAllowed(response, ["PUT"]);
    return true;
  }
  const pluginId = safeDecodePathSegment(rawPluginId);
  if (pluginId === null || pluginId.trim().length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid pluginId",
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
  const body = read.body as {
    readonly enabled?: unknown;
    readonly workspaceId?: string;
  };
  if (typeof body.enabled !== "boolean") {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "enabled boolean is required",
      }),
    );
    return true;
  }
  const wsCtx = await resolveTrustedWorkspaceContext(
    config,
    body.workspaceId ?? parsedUrl.searchParams.get("workspaceId") ?? undefined,
  );
  const discoveredBefore = discoverPluginBundles({
    hostConfigDir: hostDir,
    ...(wsCtx.trustedWorkspaceRoot !== undefined
      ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
      : {}),
  });
  const matchedPlugin = discoveredBefore.find((b) => b.dto.id === pluginId);
  if (matchedPlugin === undefined) {
    sendProblem(
      response,
      makeProblem("plugin/not-found", "not-found", "non-retryable", {
        detail: "plugin not found",
      }),
    );
    return true;
  }
  const canonicalPluginId = matchedPlugin.dto.id;
  const nextEnabled = body.enabled === true;
  makePluginStateStore(hostDir).setEnabled(canonicalPluginId, nextEnabled);
  if (config.mcpToolBridge !== undefined) {
    await config.mcpToolBridge
      .syncServers({
        ...(wsCtx.trustedWorkspaceRoot !== undefined
          ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
          : {}),
        ...(wsCtx.workspaceId !== undefined
          ? { workspaceId: wsCtx.workspaceId }
          : {}),
      })
      .catch(() => undefined);
  }
  const plugins = discoverPluginBundles({
    hostConfigDir: hostDir,
    ...(wsCtx.trustedWorkspaceRoot !== undefined
      ? { workspaceRoot: wsCtx.trustedWorkspaceRoot }
      : {}),
  }).map((b) => b.dto);
  const plugin = plugins.find((p) => p.id === canonicalPluginId) ?? null;
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { plugin, plugins },
  });
  return true;
};

const handlePluginsRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  parsedUrl: URL,
  config: V1TransportConfig,
  hostDir: string,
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
      const resolved =
        (await resolveWorkspaceInfo(config, requestedWorkspaceId)).root ??
        undefined;
      const trustRegistryPath =
        config.trustedProjectDirectories?.registryPath ??
        config.trustRegistryPath;
      if (
        resolved !== undefined &&
        isWorkspaceRootTrusted(
          resolved,
          trustRegistryPath !== undefined ? { trustRegistryPath } : undefined,
        )
      ) {
        wsRoot = resolved;
      }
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
  const plugins = discoverPluginBundles({
    hostConfigDir: hostDir,
    ...(wsRoot !== undefined ? { workspaceRoot: wsRoot } : {}),
  }).map((b) => b.dto);
  sendJson(response, 200, { ok: true, status: 200, body: { plugins } });
  return true;
};

const validateHookRules = (
  rules: ReadonlyArray<LifecycleHookRuleDto>,
): string | null => {
  for (const rule of rules) {
    if (typeof rule.id !== "string" || rule.id.trim().length === 0) {
      return "Every hook rule must have a non-empty id";
    }
    if (!VALID_HOOK_EVENTS.has(rule.event)) {
      return `Invalid hook event: ${String(rule.event)}`;
    }
    if (rule.kind !== "command" && rule.kind !== "webhook") {
      return `Invalid hook kind for ${rule.id}`;
    }
    if (
      rule.kind === "command" &&
      (typeof rule.command !== "string" || rule.command.trim().length === 0)
    ) {
      return `Command hook ${rule.id} requires a non-empty command`;
    }
    if (rule.kind === "webhook") {
      if (!isSafeMcpHttpUrl(rule.webhookUrl, { allowLoopback: false })) {
        return `Webhook hook ${rule.id} requires a valid public https:// or http:// URL`;
      }
    }
    if (
      rule.timeoutMs !== undefined &&
      (!Number.isFinite(rule.timeoutMs) ||
        rule.timeoutMs < 500 ||
        rule.timeoutMs > 60_000)
    ) {
      return `Hook ${rule.id} timeoutMs must be between 500 and 60000`;
    }
  }
  return null;
};

const handleHooksTestRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: V1TransportConfig,
  hooksStore: ReturnType<typeof makeHooksConfigStore>,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as {
    readonly rule?: LifecycleHookRuleDto;
    readonly event?: LifecycleHookEvent;
    readonly workspaceId?: string;
    readonly toolName?: string;
    readonly targetPath?: string;
  };
  const rules = body.rule !== undefined ? [body.rule] : hooksStore.read();
  const validationError = validateHookRules(rules);
  if (validationError !== null) {
    sendProblem(
      response,
      makeProblem("hooks/invalid-rule", "validation", "non-retryable", {
        detail: validationError,
      }),
    );
    return true;
  }
  const event: LifecycleHookEvent =
    body.event ?? body.rule?.event ?? "PreToolUse";
  const workspaceId = body.workspaceId?.trim() || "test-workspace";
  const processRunner =
    body.workspaceId !== undefined && body.workspaceId.trim().length > 0
      ? (config.terminalRunnerForWorkspace?.(body.workspaceId.trim()) ??
        config.terminalRunner)
      : config.terminalRunner;
  const result = await runLifecycleHooks({
    rules: rules.map((r) => ({ ...r, enabled: true })),
    payload: {
      event,
      workspaceId,
      ...(body.toolName !== undefined ? { toolName: body.toolName } : {}),
      ...(body.targetPath !== undefined ? { targetPath: body.targetPath } : {}),
    },
    ...(processRunner !== undefined ? { processRunner } : {}),
    ...(config.resolveMcpHost !== undefined
      ? { resolveHost: config.resolveMcpHost }
      : {}),
  });
  sendJson(response, 200, { ok: true, status: 200, body: result });
  return true;
};

const handleHooksRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  parsedUrl: URL,
  config: V1TransportConfig,
  hooksStore: ReturnType<typeof makeHooksConfigStore>,
): Promise<boolean> => {
  if (method === "GET") {
    const wsCtx = await resolveTrustedWorkspaceContext(
      config,
      parsedUrl.searchParams.get("workspaceId") ?? undefined,
    );
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: { hooks: hooksStore.read(wsCtx.trustedWorkspaceRoot) },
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
    if (!Array.isArray(body?.hooks)) {
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { hooks: hooksStore.read() },
      });
      return true;
    }
    const validationError = validateHookRules(body.hooks);
    if (validationError !== null) {
      sendProblem(
        response,
        makeProblem("hooks/invalid-rule", "validation", "non-retryable", {
          detail: validationError,
        }),
      );
      return true;
    }
    const hooks = hooksStore.save(body.hooks);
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
  path === "/api/v1/settings/mcp/import" ||
  /^\/api\/v1\/settings\/mcp\/[^/]+\/test$/u.test(path) ||
  /^\/api\/v1\/settings\/mcp\/[^/]+$/u.test(path) ||
  path === "/api/v1/settings/plugins" ||
  /^\/api\/v1\/settings\/plugins\/[^/]+$/u.test(path) ||
  path === "/api/v1/settings/hooks" ||
  path === "/api/v1/settings/hooks/test" ||
  path === "/host-workspace/code-intelligence" ||
  path === "/host-workspace/background-processes" ||
  path === "/host-workspace/terminal" ||
  /^\/api\/v1\/workspaces\/[^/]+\/(?:code-intelligence|background-processes(?:\/[^/]+)?|terminal(?:\/(?:session|stream|cancel))?)$/u.test(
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

  if (path === "/api/v1/settings/mcp/import") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleMcpImportRoute(request, response, parsedUrl, config, mcpStore);
  }
  const mcpTestMatch = /^\/api\/v1\/settings\/mcp\/([^/]+)\/test$/u.exec(path);
  if (mcpTestMatch !== null) {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleMcpTestRoute(
      request,
      response,
      parsedUrl,
      config,
      mcpStore,
      mcpTestMatch[1] ?? "",
    );
  }
  const mcpItemMatch = /^\/api\/v1\/settings\/mcp\/([^/]+)$/u.exec(path);
  if (mcpItemMatch !== null) {
    return handleMcpItemRoute(
      request,
      response,
      method,
      parsedUrl,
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
      parsedUrl,
      config,
      mcpStore,
    );
  }
  const pluginItemMatch = /^\/api\/v1\/settings\/plugins\/([^/]+)$/u.exec(path);
  if (pluginItemMatch !== null) {
    return handlePluginItemRoute(
      request,
      response,
      method,
      parsedUrl,
      config,
      hostDir,
      pluginItemMatch[1] ?? "",
    );
  }
  if (path === "/host-config/plugins" || path === "/api/v1/settings/plugins") {
    return handlePluginsRoute(
      request,
      response,
      method,
      parsedUrl,
      config,
      hostDir,
    );
  }
  if (path === "/api/v1/settings/hooks/test") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    return handleHooksTestRoute(request, response, config, hooksStore);
  }
  if (path === "/host-config/hooks" || path === "/api/v1/settings/hooks") {
    return handleHooksRoute(
      request,
      response,
      method,
      parsedUrl,
      config,
      hooksStore,
    );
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
  const termSessionMatch =
    /^\/api\/v1\/workspaces\/([^/]+)\/terminal\/session$/u.exec(path);
  if (termSessionMatch !== null) {
    return handleTerminalSessionRoute(
      response,
      method,
      config,
      termSessionMatch[1] ?? "",
    );
  }
  const termStreamMatch =
    /^\/api\/v1\/workspaces\/([^/]+)\/terminal\/stream$/u.exec(path);
  if (termStreamMatch !== null) {
    return handleTerminalStreamRoute(
      request,
      response,
      method,
      config,
      termStreamMatch[1] ?? "",
    );
  }
  const termCancelMatch =
    /^\/api\/v1\/workspaces\/([^/]+)\/terminal\/cancel$/u.exec(path);
  if (termCancelMatch !== null) {
    return handleTerminalCancelRoute(
      request,
      response,
      method,
      config,
      termCancelMatch[1] ?? "",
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

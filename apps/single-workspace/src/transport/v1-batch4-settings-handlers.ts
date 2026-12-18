import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  ModelRoutingConfigDto,
  ProjectMemoryEntryDto,
  UpsertAgentPreferencesInput,
} from "@arbor/api-contracts";
import {
  isValidCronExpression,
  makeCronScheduleStore,
} from "../runtime/cron-and-git-pr.js";
import { runCronScheduleNow } from "../runtime/daemon-automation-runners.js";
import {
  AgentPreferencesValidationError,
  isAgentResponseLanguageMode,
  isUiLocalePreference,
  makeAgentPreferencesStore,
} from "../settings/agent-preferences.js";
import {
  discoverOllamaModels,
  makeModelRoutingStore,
} from "../settings/model-routing.js";
import {
  makeProjectMemoryStore,
  migrateExternalAgentConfigs,
} from "../settings/project-memory.js";
import { isWorkspaceRootTrusted } from "../settings/workspace-customization-loader.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  MAX_PLATFORM_BODY_BYTES,
  readPlatformJsonObject,
  resolveWorkspaceRoot,
} from "./v1-batch4-workspace-handlers.js";
import {
  readStrictJsonBody,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

const resolveMemoryTargetDir = async (
  config: V1TransportConfig,
  hostDir: string,
  workspaceId: string | undefined,
): Promise<string> => {
  if (workspaceId === undefined || workspaceId.trim().length === 0) {
    return hostDir;
  }
  try {
    const wsRoot = await resolveWorkspaceRoot(config, workspaceId.trim());
    if (wsRoot === null) return hostDir;
    const trustRegistryPath =
      config.trustedProjectDirectories?.registryPath ??
      config.trustRegistryPath;
    if (
      isWorkspaceRootTrusted(
        wsRoot,
        trustRegistryPath !== undefined ? { trustRegistryPath } : undefined,
      )
    ) {
      return wsRoot;
    }
    return hostDir;
  } catch {
    return hostDir;
  }
};

export const handleMemoryItemRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
  rawId: string,
  parsedUrl?: URL,
  config?: V1TransportConfig,
): Promise<boolean> => {
  if (method !== "PUT" && method !== "DELETE") {
    sendMethodNotAllowed(response, ["PUT", "DELETE"]);
    return true;
  }
  const decodedId = safeDecodePathSegment(rawId);
  const id = decodedId?.trim() ?? "";
  if (decodedId === null || id.length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "memory id is invalid",
      }),
    );
    return true;
  }
  const queryWsId = parsedUrl?.searchParams.get("workspaceId") ?? undefined;
  if (method === "DELETE") {
    const targetDir =
      config !== undefined
        ? await resolveMemoryTargetDir(config, hostDir, queryWsId)
        : hostDir;
    const memoryStore = makeProjectMemoryStore(targetDir);
    const entries = memoryStore.remove(id);
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        deleted: true,
        id,
        entries,
        markdown: memoryStore.renderMarkdown(),
      },
    });
    return true;
  }
  const read = await readPlatformJsonObject(request, response);
  if (!read.ok) return true;
  const body = read.body as {
    readonly category?: ProjectMemoryEntryDto["category"];
    readonly title?: string;
    readonly content?: string;
    readonly workspaceId?: string;
  };
  if (typeof body.content !== "string") {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "memory content is required",
      }),
    );
    return true;
  }
  const targetDir =
    config !== undefined
      ? await resolveMemoryTargetDir(
          config,
          hostDir,
          body.workspaceId ?? queryWsId,
        )
      : hostDir;
  const memoryStore = makeProjectMemoryStore(targetDir);
  memoryStore.upsert({
    id,
    category: body.category ?? "convention",
    title: body.title ?? "Learned guidance",
    content: body.content,
  });
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      entries: memoryStore.list(),
      markdown: memoryStore.renderMarkdown(),
    },
  });
  return true;
};

export const handleMemoryRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
  parsedUrl?: URL,
  config?: V1TransportConfig,
): Promise<boolean> => {
  const queryWsId = parsedUrl?.searchParams.get("workspaceId") ?? undefined;
  if (method === "POST") {
    const read = await readPlatformJsonObject(request, response);
    if (!read.ok) return true;
    const body = read.body as {
      readonly action?: "upsert" | "remove" | "list";
      readonly id?: string;
      readonly category?: ProjectMemoryEntryDto["category"];
      readonly title?: string;
      readonly content?: string;
      readonly workspaceId?: string;
    };
    const targetDir =
      config !== undefined
        ? await resolveMemoryTargetDir(
            config,
            hostDir,
            body.workspaceId ?? queryWsId,
          )
        : hostDir;
    const memoryStore = makeProjectMemoryStore(targetDir);
    if (body.action === "remove" && typeof body.id === "string") {
      memoryStore.remove(body.id);
    } else if (
      (body.action === "upsert" || body.action === undefined) &&
      typeof body.content === "string" &&
      body.content.trim().length > 0
    ) {
      const created = memoryStore.upsert({
        ...(typeof body.id === "string" && body.id.trim().length > 0
          ? { id: body.id.trim() }
          : {}),
        category: body.category ?? "convention",
        title: typeof body.title === "string" ? body.title : "Learned guidance",
        content: body.content,
      });
      if (body.action === undefined) {
        sendJson(
          response,
          201,
          {
            ok: true,
            status: 201,
            body: {
              entry: created,
              entries: memoryStore.list(),
              markdown: memoryStore.renderMarkdown(),
            },
          },
          {
            location: `/api/v1/settings/memory/${encodeURIComponent(created.id)}`,
          },
        );
        return true;
      }
    } else if (body.action !== "list") {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "memory content is required",
          },
        ),
      );
      return true;
    }
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        entries: memoryStore.list(),
        markdown: memoryStore.renderMarkdown(),
      },
    });
    return true;
  }
  const targetDir =
    config !== undefined
      ? await resolveMemoryTargetDir(config, hostDir, queryWsId)
      : hostDir;
  const memoryStore = makeProjectMemoryStore(targetDir);
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      entries: memoryStore.list(),
      markdown: memoryStore.renderMarkdown(),
    },
  });
  return true;
};

export const handleMigrateRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  hostDir: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const read = await readStrictJsonBody(
    request,
    response,
    MAX_PLATFORM_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as
    | { readonly workspaceId?: string; readonly projectId?: string }
    | undefined;
  let root: string | null = null;
  if (
    typeof body?.workspaceId === "string" &&
    body.workspaceId.trim().length > 0
  ) {
    try {
      root = await resolveWorkspaceRoot(config, body.workspaceId.trim());
    } catch {
      sendProblem(
        response,
        makeProblem("persistence/unavailable", "unavailable", "retryable", {
          detail: "failed to resolve workspace root",
        }),
      );
      return true;
    }
  } else if (
    typeof body?.projectId === "string" &&
    body.projectId.trim().length > 0 &&
    config.sql !== undefined
  ) {
    try {
      const sql = config.sql;
      const rows = await import("effect").then(({ Effect }) =>
        Effect.runPromise(
          sql.unsafe<{ readonly root_workspace_id: string }>(
            "SELECT root_workspace_id FROM projects WHERE project_id = ? LIMIT 1",
            [body.projectId?.trim() ?? ""],
          ),
        ),
      );
      const rootWsId = rows[0]?.root_workspace_id;
      if (typeof rootWsId === "string" && rootWsId.length > 0) {
        root = await resolveWorkspaceRoot(config, rootWsId);
      }
    } catch {
      root = null;
    }
  }
  // Preserve compatibility for direct host-dir tests without SQL/workspaces,
  // while refusing silent hostDir fallback when a project/workspace DB is active.
  const resolvedRoot =
    root ??
    (config.sql === undefined && config.workspaces === undefined
      ? hostDir
      : null);
  if (resolvedRoot === null) {
    sendProblem(
      response,
      makeProblem("migrate/workspace-required", "validation", "non-retryable", {
        detail:
          "Select an active project workspace before importing .claude / .cursor / .codex files",
      }),
    );
    return true;
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: migrateExternalAgentConfigs(resolvedRoot),
  });
  return true;
};

export const handleRoutingRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
): Promise<boolean> => {
  const routingStore = makeModelRoutingStore(hostDir);
  if (method === "POST" || method === "PUT") {
    const read = await readStrictJsonBody(
      request,
      response,
      MAX_PLATFORM_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as Partial<ModelRoutingConfigDto> | undefined;
    const current = routingStore.read();
    const saved = routingStore.save({
      roleBindings: body?.roleBindings ?? current.roleBindings,
      ollamaBaseUrl: body?.ollamaBaseUrl ?? current.ollamaBaseUrl,
      ...(typeof body?.apiKeyHelperCommand === "string"
        ? { apiKeyHelperCommand: body.apiKeyHelperCommand }
        : {}),
    });
    sendJson(response, 200, { ok: true, status: 200, body: saved });
    return true;
  }
  sendJson(response, 200, { ok: true, status: 200, body: routingStore.read() });
  return true;
};

export const handleAgentPreferencesRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
): Promise<boolean> => {
  if (method !== "GET" && method !== "PUT" && method !== "POST") {
    sendMethodNotAllowed(response, ["GET", "PUT", "POST"]);
    return true;
  }
  const store = makeAgentPreferencesStore(hostDir);
  if (method === "GET") {
    sendJson(response, 200, { ok: true, status: 200, body: store.read() });
    return true;
  }
  const read = await readStrictJsonBody(
    request,
    response,
    MAX_PLATFORM_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  if (
    read.body === undefined ||
    read.body === null ||
    typeof read.body !== "object" ||
    Array.isArray(read.body)
  ) {
    sendProblem(
      response,
      makeProblem(
        "agent-preferences/invalid-input",
        "validation",
        "non-retryable",
        { detail: "JSON object body is required" },
      ),
    );
    return true;
  }
  const raw = read.body as Record<string, unknown>;
  let responseLanguage: UpsertAgentPreferencesInput["responseLanguage"];
  let uiLocale: UpsertAgentPreferencesInput["uiLocale"];
  let globalInstructions: UpsertAgentPreferencesInput["globalInstructions"];
  if ("responseLanguage" in raw && raw.responseLanguage !== undefined) {
    if (!isAgentResponseLanguageMode(raw.responseLanguage)) {
      sendProblem(
        response,
        makeProblem(
          "agent-preferences/invalid-input",
          "validation",
          "non-retryable",
          {
            detail:
              "responseLanguage must be one of follow-ui, zh-CN, en, follow-input",
          },
        ),
      );
      return true;
    }
    responseLanguage = raw.responseLanguage;
  }
  if ("uiLocale" in raw && raw.uiLocale !== undefined) {
    if (!isUiLocalePreference(raw.uiLocale)) {
      sendProblem(
        response,
        makeProblem(
          "agent-preferences/invalid-input",
          "validation",
          "non-retryable",
          { detail: "uiLocale must be zh-CN or en" },
        ),
      );
      return true;
    }
    uiLocale = raw.uiLocale;
  }
  if ("globalInstructions" in raw && raw.globalInstructions !== undefined) {
    if (typeof raw.globalInstructions !== "string") {
      sendProblem(
        response,
        makeProblem(
          "agent-preferences/invalid-input",
          "validation",
          "non-retryable",
          { detail: "globalInstructions must be a string" },
        ),
      );
      return true;
    }
    globalInstructions = raw.globalInstructions;
  }
  const input: UpsertAgentPreferencesInput = {
    ...(responseLanguage !== undefined ? { responseLanguage } : {}),
    ...(uiLocale !== undefined ? { uiLocale } : {}),
    ...(globalInstructions !== undefined ? { globalInstructions } : {}),
  };
  try {
    const updated = store.update(input);
    sendJson(response, 200, { ok: true, status: 200, body: updated });
  } catch (error) {
    if (error instanceof AgentPreferencesValidationError) {
      sendProblem(
        response,
        makeProblem(error.code, "validation", "non-retryable", {
          detail: error.message,
        }),
      );
      return true;
    }
    throw error;
  }
  return true;
};

export const handleOllamaRoute = async (
  response: ServerResponse,
  hostDir: string,
): Promise<boolean> => {
  const baseUrl = makeModelRoutingStore(hostDir).read().ollamaBaseUrl;
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: await discoverOllamaModels(baseUrl),
  });
  return true;
};

export const handleScheduleRunNowRoute = async (
  response: ServerResponse,
  hostDir: string,
  rawId: string,
  config: V1TransportConfig,
): Promise<boolean> => {
  const decodedId = safeDecodePathSegment(rawId);
  const id = decodedId?.trim() ?? "";
  if (decodedId === null || id.length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "schedule id is invalid",
      }),
    );
    return true;
  }
  const scheduleStore = makeCronScheduleStore(hostDir);
  const rule = scheduleStore.list().find((s) => s.id === id);
  if (rule === undefined) {
    sendProblem(
      response,
      makeProblem("schedules/not-found", "not-found", "non-retryable", { id }),
    );
    return true;
  }
  if (
    config.sql === undefined ||
    (config.gateway === undefined && config.http === undefined)
  ) {
    sendProblem(
      response,
      makeProblem("schedules/runtime-unavailable", "unavailable", "retryable", {
        detail: "Daemon command runtime is unavailable",
      }),
    );
    return true;
  }
  const isModelConfigured = (): boolean =>
    config.modelSetup === undefined
      ? true
      : config.modelSetup.configured && config.modelSetup.status().configured;
  if (!isModelConfigured()) {
    sendProblem(
      response,
      makeProblem(
        "schedules/model-not-configured",
        "validation",
        "non-retryable",
        {
          detail: "Model is not configured; refusing to start scheduled task",
        },
      ),
    );
    return true;
  }
  const outcome = await runCronScheduleNow(
    {
      hostConfigDir: hostDir,
      sql: config.sql,
      ...(config.gateway !== undefined ? { gateway: config.gateway } : {}),
      ...(config.http !== undefined ? { http: config.http } : {}),
      ...(config.principal !== undefined
        ? { principal: String(config.principal) }
        : {}),
      isModelConfigured,
      ...(config.triggerVerifySpawn !== undefined
        ? { onDispatched: config.triggerVerifySpawn }
        : {}),
    },
    rule,
    new Date(),
    { triggerMode: "manual" },
  );
  if (!outcome.ok) {
    sendProblem(
      response,
      makeProblem("schedules/dispatch-failed", "validation", "non-retryable", {
        detail: outcome.error ?? "Failed to run schedule",
      }),
    );
    return true;
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      ranAt: outcome.ranAt,
      schedules: scheduleStore.list(),
    },
  });
  return true;
};

export const handleScheduleItemRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
  rawId: string,
): Promise<boolean> => {
  if (method !== "PUT" && method !== "DELETE") {
    sendMethodNotAllowed(response, ["PUT", "DELETE"]);
    return true;
  }
  const decodedId = safeDecodePathSegment(rawId);
  const id = decodedId?.trim() ?? "";
  if (decodedId === null || id.length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "schedule id is invalid",
      }),
    );
    return true;
  }
  const scheduleStore = makeCronScheduleStore(hostDir);
  if (method === "DELETE") {
    const schedules = scheduleStore.remove(id);
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: { deleted: true, id, schedules },
    });
    return true;
  }
  const read = await readPlatformJsonObject(request, response);
  if (!read.ok) return true;
  const body = read.body as {
    readonly name?: string;
    readonly workspaceId?: string;
    readonly cronExpression?: string;
    readonly prompt?: string;
    readonly enabled?: boolean;
  };
  const existing = scheduleStore.list().find((s) => s.id === id);
  const cronExpression = body.cronExpression ?? existing?.cronExpression;
  const prompt = body.prompt ?? existing?.prompt;
  if (
    typeof cronExpression !== "string" ||
    !isValidCronExpression(cronExpression)
  ) {
    sendProblem(
      response,
      makeProblem("schedules/invalid-cron", "validation", "non-retryable", {
        detail: "cronExpression must be a valid 5-field cron expression (UTC)",
      }),
    );
    return true;
  }
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "prompt is required",
      }),
    );
    return true;
  }
  scheduleStore.upsert({
    id,
    name: body.name ?? existing?.name ?? "Scheduled task",
    workspaceId: body.workspaceId ?? existing?.workspaceId ?? "root",
    cronExpression,
    prompt,
    ...(body.enabled !== undefined
      ? { enabled: body.enabled }
      : existing !== undefined
        ? { enabled: existing.enabled }
        : {}),
  });
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { schedules: scheduleStore.list() },
  });
  return true;
};

export const handleSchedulesRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  hostDir: string,
): Promise<boolean> => {
  const scheduleStore = makeCronScheduleStore(hostDir);
  if (method === "POST") {
    const read = await readStrictJsonBody(
      request,
      response,
      MAX_PLATFORM_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          readonly action?: "upsert" | "remove";
          readonly id?: string;
          readonly name?: string;
          readonly workspaceId?: string;
          readonly cronExpression?: string;
          readonly prompt?: string;
          readonly enabled?: boolean;
        }
      | undefined;
    if (body?.action === "remove" && typeof body.id === "string") {
      scheduleStore.remove(body.id);
    } else if (
      typeof body?.cronExpression === "string" &&
      typeof body.prompt === "string"
    ) {
      if (!isValidCronExpression(body.cronExpression)) {
        sendProblem(
          response,
          makeProblem("schedules/invalid-cron", "validation", "non-retryable", {
            detail:
              "cronExpression must be a valid 5-field cron expression (UTC)",
          }),
        );
        return true;
      }
      if (body.prompt.trim().length === 0) {
        sendProblem(
          response,
          makeProblem(
            "transport/invalid-request",
            "validation",
            "non-retryable",
            { detail: "prompt is required" },
          ),
        );
        return true;
      }
      scheduleStore.upsert({
        ...(typeof body.id === "string" ? { id: body.id } : {}),
        name: body.name ?? "Scheduled task",
        workspaceId: body.workspaceId ?? "root",
        cronExpression: body.cronExpression,
        prompt: body.prompt,
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      });
    }
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { schedules: scheduleStore.list() },
  });
  return true;
};

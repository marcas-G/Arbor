import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  ModelRoutingConfigDto,
  ProjectMemoryEntryDto,
  UpsertAgentPreferencesInput,
} from "@arbor/api-contracts";
import { makeCronScheduleStore } from "../runtime/cron-and-git-pr.js";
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

export const handleMemoryItemRoute = async (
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
        detail: "memory id is invalid",
      }),
    );
    return true;
  }
  const memoryStore = makeProjectMemoryStore(hostDir);
  if (method === "DELETE") {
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
): Promise<boolean> => {
  const memoryStore = makeProjectMemoryStore(hostDir);
  if (method === "POST") {
    const read = await readPlatformJsonObject(request, response);
    if (!read.ok) return true;
    const body = read.body as {
      readonly action?: "upsert" | "remove" | "list";
      readonly id?: string;
      readonly category?: ProjectMemoryEntryDto["category"];
      readonly title?: string;
      readonly content?: string;
    };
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
  const body = read.body as { readonly workspaceId?: string } | undefined;
  let root = hostDir;
  if (typeof body?.workspaceId === "string") {
    try {
      root = (await resolveWorkspaceRoot(config, body.workspaceId)) ?? hostDir;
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
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: migrateExternalAgentConfigs(root),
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
  if (
    typeof body.cronExpression !== "string" ||
    typeof body.prompt !== "string"
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "cronExpression and prompt are required",
      }),
    );
    return true;
  }
  scheduleStore.upsert({
    id,
    name: body.name ?? "Scheduled task",
    workspaceId: body.workspaceId ?? "root",
    cronExpression: body.cronExpression,
    prompt: body.prompt,
    ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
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

import type {
  ConfigMigrationResultDto,
  CronScheduleRuleDto,
  GlobalSearchResponseDto,
  ModelRoutingConfigDto,
  OllamaModelInfoDto,
  ProjectMemoryEntryDto,
} from "@arbor/api-contracts";
import type { SettingsApiResult } from "./mcpHooksTerminal.js";

const postHeaders = (token?: string | null): Record<string, string> => ({
  "content-type": "application/json",
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
});

const getHeaders = (token?: string | null): Record<string, string> =>
  token ? { Authorization: `Bearer ${token}` } : {};

const extractError = (
  res: Response,
  json: unknown,
  fallback: string,
): string => {
  if (typeof json === "object" && json !== null) {
    const problem = (
      json as {
        readonly problem?: {
          readonly safeDetails?: { readonly detail?: string };
          readonly message?: string;
          readonly code?: string;
        };
      }
    ).problem;
    if (
      typeof problem?.safeDetails?.detail === "string" &&
      problem.safeDetails.detail.trim().length > 0
    ) {
      return problem.safeDetails.detail;
    }
    if (
      typeof problem?.message === "string" &&
      problem.message.trim().length > 0
    ) {
      return problem.message;
    }
    if (typeof problem?.code === "string" && problem.code.trim().length > 0) {
      return problem.code;
    }
  }
  return `${fallback} (HTTP ${res.status})`;
};

const withWorkspaceQuery = (base: string, workspaceId?: string): string =>
  workspaceId && workspaceId.trim().length > 0
    ? `${base}?workspaceId=${encodeURIComponent(workspaceId.trim())}`
    : base;

export const queryGlobalSearchApi = async (
  query: string,
  projectId?: string,
  token?: string | null,
): Promise<GlobalSearchResponseDto> => {
  try {
    const res = await fetch("/api/v1/global-search", {
      method: "POST",
      headers: postHeaders(token),
      body: JSON.stringify({
        query,
        ...(projectId !== undefined ? { projectId } : {}),
      }),
    });
    if (!res.ok) return { query, hits: [] };
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: GlobalSearchResponseDto;
    };
    return json.ok === true &&
      json.body !== undefined &&
      Array.isArray(json.body.hits)
      ? json.body
      : { query, hits: [] };
  } catch {
    return { query, hits: [] };
  }
};

export const fetchProjectMemoriesResult = async (
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<ReadonlyArray<ProjectMemoryEntryDto>>> => {
  try {
    const res = await fetch(
      withWorkspaceQuery("/api/v1/settings/memory", workspaceId),
      { headers: getHeaders(token) },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly entries: ReadonlyArray<ProjectMemoryEntryDto>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.entries)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to load project memory"),
      };
    }
    return { ok: true, data: json.body.entries };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchProjectMemories = async (
  token?: string | null,
  workspaceId?: string,
): Promise<ReadonlyArray<ProjectMemoryEntryDto>> => {
  const res = await fetchProjectMemoriesResult(token, workspaceId);
  return res.ok ? res.data : [];
};

export const saveProjectMemoryResult = async (
  entry: {
    readonly id?: string;
    readonly category: ProjectMemoryEntryDto["category"];
    readonly title: string;
    readonly content: string;
  },
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<ReadonlyArray<ProjectMemoryEntryDto>>> => {
  try {
    const isUpdate = entry.id !== undefined && entry.id.trim().length > 0;
    const res = await fetch(
      isUpdate
        ? `/api/v1/settings/memory/${encodeURIComponent(entry.id as string)}`
        : "/api/v1/settings/memory",
      {
        method: isUpdate ? "PUT" : "POST",
        headers: postHeaders(token),
        body: JSON.stringify({
          ...(isUpdate ? {} : { action: "upsert" }),
          category: entry.category,
          title: entry.title,
          content: entry.content,
          ...(workspaceId ? { workspaceId } : {}),
        }),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly entries: ReadonlyArray<ProjectMemoryEntryDto>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.entries)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to save memory"),
      };
    }
    return { ok: true, data: json.body.entries };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const saveProjectMemory = async (
  entry: {
    readonly category: ProjectMemoryEntryDto["category"];
    readonly title: string;
    readonly content: string;
  },
  token?: string | null,
  workspaceId?: string,
): Promise<ReadonlyArray<ProjectMemoryEntryDto> | null> => {
  const res = await saveProjectMemoryResult(entry, token, workspaceId);
  return res.ok ? res.data : null;
};

export const deleteProjectMemoryResult = async (
  id: string,
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<ReadonlyArray<ProjectMemoryEntryDto>>> => {
  try {
    const res = await fetch(
      withWorkspaceQuery(
        `/api/v1/settings/memory/${encodeURIComponent(id)}`,
        workspaceId,
      ),
      {
        method: "DELETE",
        headers: getHeaders(token),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly entries: ReadonlyArray<ProjectMemoryEntryDto>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.entries)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to delete memory"),
      };
    }
    return { ok: true, data: json.body.entries };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const runExternalConfigMigrationResult = async (
  token?: string | null,
  target?: { readonly workspaceId?: string; readonly projectId?: string },
): Promise<SettingsApiResult<ConfigMigrationResultDto>> => {
  try {
    const res = await fetch("/api/v1/settings/migrate", {
      method: "POST",
      headers: postHeaders(token),
      body: JSON.stringify({
        ...(target?.workspaceId ? { workspaceId: target.workspaceId } : {}),
        ...(target?.projectId ? { projectId: target.projectId } : {}),
      }),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: ConfigMigrationResultDto;
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Config import failed"),
      };
    }
    return { ok: true, data: json.body };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const runExternalConfigMigration = async (
  token?: string | null,
  target?: { readonly workspaceId?: string; readonly projectId?: string },
): Promise<ConfigMigrationResultDto | null> => {
  const res = await runExternalConfigMigrationResult(token, target);
  return res.ok ? res.data : null;
};

export const fetchModelRoutingResult = async (
  token?: string | null,
): Promise<SettingsApiResult<ModelRoutingConfigDto>> => {
  try {
    const res = await fetch("/api/v1/settings/routing", {
      headers: getHeaders(token),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: Partial<ModelRoutingConfigDto>;
    } | null;
    if (
      !res.ok ||
      json?.ok !== true ||
      json.body === undefined ||
      typeof json.body.roleBindings !== "object" ||
      json.body.roleBindings === null
    ) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to load model routing"),
      };
    }
    return {
      ok: true,
      data: {
        roleBindings: json.body.roleBindings,
        ollamaBaseUrl:
          typeof json.body.ollamaBaseUrl === "string"
            ? json.body.ollamaBaseUrl
            : "http://127.0.0.1:11434",
        ...(typeof json.body.apiKeyHelperCommand === "string"
          ? { apiKeyHelperCommand: json.body.apiKeyHelperCommand }
          : {}),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchModelRouting = async (
  token?: string | null,
): Promise<ModelRoutingConfigDto | null> => {
  const res = await fetchModelRoutingResult(token);
  return res.ok ? res.data : null;
};

export const saveModelRoutingResult = async (
  config: ModelRoutingConfigDto,
  token?: string | null,
): Promise<SettingsApiResult<ModelRoutingConfigDto>> => {
  try {
    const res = await fetch("/api/v1/settings/routing", {
      method: "POST",
      headers: postHeaders(token),
      body: JSON.stringify(config),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: Partial<ModelRoutingConfigDto>;
    } | null;
    if (
      !res.ok ||
      json?.ok !== true ||
      json.body === undefined ||
      typeof json.body.roleBindings !== "object" ||
      json.body.roleBindings === null
    ) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to save model routing"),
      };
    }
    return {
      ok: true,
      data: {
        roleBindings: json.body.roleBindings,
        ollamaBaseUrl:
          typeof json.body.ollamaBaseUrl === "string"
            ? json.body.ollamaBaseUrl
            : "http://127.0.0.1:11434",
        ...(typeof json.body.apiKeyHelperCommand === "string"
          ? { apiKeyHelperCommand: json.body.apiKeyHelperCommand }
          : {}),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const saveModelRouting = async (
  config: ModelRoutingConfigDto,
  token?: string | null,
): Promise<ModelRoutingConfigDto | null> => {
  const res = await saveModelRoutingResult(config, token);
  return res.ok ? res.data : null;
};

export const discoverLocalOllamaModelsResult = async (
  token?: string | null,
): Promise<
  SettingsApiResult<{
    readonly reachable: boolean;
    readonly models: ReadonlyArray<OllamaModelInfoDto>;
  }>
> => {
  try {
    const res = await fetch("/api/v1/settings/ollama", {
      headers: getHeaders(token),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly reachable: boolean;
        readonly models: ReadonlyArray<OllamaModelInfoDto>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Ollama discovery failed"),
      };
    }
    return {
      ok: true,
      data: {
        reachable: json.body.reachable === true,
        models: Array.isArray(json.body.models) ? json.body.models : [],
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const discoverLocalOllamaModels = async (
  token?: string | null,
): Promise<{
  readonly reachable: boolean;
  readonly models: ReadonlyArray<OllamaModelInfoDto>;
}> => {
  const res = await discoverLocalOllamaModelsResult(token);
  return res.ok ? res.data : { reachable: false, models: [] };
};

export const fetchCronSchedulesResult = async (
  token?: string | null,
): Promise<SettingsApiResult<ReadonlyArray<CronScheduleRuleDto>>> => {
  try {
    const res = await fetch("/api/v1/settings/schedules", {
      headers: getHeaders(token),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly schedules: ReadonlyArray<CronScheduleRuleDto>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.schedules)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to load schedules"),
      };
    }
    return { ok: true, data: json.body.schedules };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchCronSchedules = async (
  token?: string | null,
): Promise<ReadonlyArray<CronScheduleRuleDto>> => {
  const res = await fetchCronSchedulesResult(token);
  return res.ok ? res.data : [];
};

export const saveCronScheduleResult = async (
  rule: {
    readonly id?: string;
    readonly name: string;
    readonly workspaceId: string;
    readonly cronExpression: string;
    readonly prompt: string;
    readonly enabled?: boolean;
  },
  token?: string | null,
): Promise<SettingsApiResult<ReadonlyArray<CronScheduleRuleDto>>> => {
  try {
    const isUpdate = rule.id !== undefined && rule.id.trim().length > 0;
    const res = await fetch(
      isUpdate
        ? `/api/v1/settings/schedules/${encodeURIComponent(rule.id as string)}`
        : "/api/v1/settings/schedules",
      {
        method: isUpdate ? "PUT" : "POST",
        headers: postHeaders(token),
        body: JSON.stringify(isUpdate ? rule : { action: "upsert", ...rule }),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly schedules: ReadonlyArray<CronScheduleRuleDto>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.schedules)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to save schedule"),
      };
    }
    return { ok: true, data: json.body.schedules };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const saveCronSchedule = async (
  rule: {
    readonly name: string;
    readonly workspaceId: string;
    readonly cronExpression: string;
    readonly prompt: string;
  },
  token?: string | null,
): Promise<ReadonlyArray<CronScheduleRuleDto> | null> => {
  const res = await saveCronScheduleResult(rule, token);
  return res.ok ? res.data : null;
};

export const deleteCronScheduleResult = async (
  id: string,
  token?: string | null,
): Promise<SettingsApiResult<ReadonlyArray<CronScheduleRuleDto>>> => {
  try {
    const res = await fetch(
      `/api/v1/settings/schedules/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        headers: getHeaders(token),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly schedules: ReadonlyArray<CronScheduleRuleDto>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.schedules)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to delete schedule"),
      };
    }
    return { ok: true, data: json.body.schedules };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const runCronScheduleNowResult = async (
  id: string,
  token?: string | null,
): Promise<
  SettingsApiResult<{
    readonly ranAt: string;
    readonly schedules: ReadonlyArray<CronScheduleRuleDto>;
  }>
> => {
  try {
    const res = await fetch(
      ["/api/v1/settings/schedules", encodeURIComponent(id), "run"].join("/"),
      {
        method: "POST",
        headers: postHeaders(token),
        body: JSON.stringify({}),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly ranAt: string;
        readonly schedules: ReadonlyArray<CronScheduleRuleDto>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to trigger schedule"),
      };
    }
    return { ok: true, data: json.body };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

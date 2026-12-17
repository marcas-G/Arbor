import type {
  ConfigMigrationResultDto,
  CronScheduleRuleDto,
  GlobalSearchResponseDto,
  ModelRoutingConfigDto,
  OllamaModelInfoDto,
  ProjectMemoryEntryDto,
} from "@arbor/api-contracts";

const postHeaders = (token?: string | null): Record<string, string> => ({
  "content-type": "application/json",
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
});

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

export const fetchProjectMemories = async (
  token?: string | null,
): Promise<ReadonlyArray<ProjectMemoryEntryDto>> => {
  try {
    const res = await fetch("/api/v1/settings/memory", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly entries: ReadonlyArray<ProjectMemoryEntryDto>;
      };
    };
    return json.ok === true && Array.isArray(json.body?.entries)
      ? json.body.entries
      : [];
  } catch {
    return [];
  }
};

export const saveProjectMemory = async (
  entry: {
    readonly category: ProjectMemoryEntryDto["category"];
    readonly title: string;
    readonly content: string;
  },
  token?: string | null,
): Promise<ReadonlyArray<ProjectMemoryEntryDto> | null> => {
  try {
    const res = await fetch("/api/v1/settings/memory", {
      method: "POST",
      headers: postHeaders(token),
      body: JSON.stringify({ action: "upsert", ...entry }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly entries: ReadonlyArray<ProjectMemoryEntryDto>;
      };
    };
    return json.ok === true && Array.isArray(json.body?.entries)
      ? json.body.entries
      : null;
  } catch {
    return null;
  }
};

export const runExternalConfigMigration = async (
  token?: string | null,
): Promise<ConfigMigrationResultDto | null> => {
  try {
    const res = await fetch("/api/v1/settings/migrate", {
      method: "POST",
      headers: postHeaders(token),
      body: JSON.stringify({}),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: ConfigMigrationResultDto;
    };
    return json.ok === true && json.body !== undefined ? json.body : null;
  } catch {
    return null;
  }
};

export const fetchModelRouting = async (
  token?: string | null,
): Promise<ModelRoutingConfigDto | null> => {
  try {
    const res = await fetch("/api/v1/settings/routing", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: ModelRoutingConfigDto;
    };
    if (json.ok !== true || json.body === undefined || json.body === null) {
      return null;
    }
    const raw = json.body as Partial<ModelRoutingConfigDto>;
    if (typeof raw.roleBindings !== "object" || raw.roleBindings === null) {
      return null;
    }
    return {
      roleBindings: raw.roleBindings,
      ollamaBaseUrl:
        typeof raw.ollamaBaseUrl === "string"
          ? raw.ollamaBaseUrl
          : "http://127.0.0.1:11434",
    };
  } catch {
    return null;
  }
};

export const saveModelRouting = async (
  config: ModelRoutingConfigDto,
  token?: string | null,
): Promise<ModelRoutingConfigDto | null> => {
  try {
    const res = await fetch("/api/v1/settings/routing", {
      method: "POST",
      headers: postHeaders(token),
      body: JSON.stringify(config),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: ModelRoutingConfigDto;
    };
    if (json.ok !== true || json.body === undefined || json.body === null) {
      return null;
    }
    const raw = json.body as Partial<ModelRoutingConfigDto>;
    if (typeof raw.roleBindings !== "object" || raw.roleBindings === null) {
      return null;
    }
    return {
      roleBindings: raw.roleBindings,
      ollamaBaseUrl:
        typeof raw.ollamaBaseUrl === "string"
          ? raw.ollamaBaseUrl
          : "http://127.0.0.1:11434",
    };
  } catch {
    return null;
  }
};

export const discoverLocalOllamaModels = async (
  token?: string | null,
): Promise<{
  readonly reachable: boolean;
  readonly models: ReadonlyArray<OllamaModelInfoDto>;
}> => {
  try {
    const res = await fetch("/api/v1/settings/ollama", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return { reachable: false, models: [] };
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly reachable: boolean;
        readonly models: ReadonlyArray<OllamaModelInfoDto>;
      };
    };
    return json.ok === true && json.body !== undefined
      ? {
          reachable: json.body.reachable === true,
          models: Array.isArray(json.body.models) ? json.body.models : [],
        }
      : { reachable: false, models: [] };
  } catch {
    return { reachable: false, models: [] };
  }
};

export const fetchCronSchedules = async (
  token?: string | null,
): Promise<ReadonlyArray<CronScheduleRuleDto>> => {
  try {
    const res = await fetch("/api/v1/settings/schedules", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly schedules: ReadonlyArray<CronScheduleRuleDto>;
      };
    };
    return json.ok === true && Array.isArray(json.body?.schedules)
      ? json.body.schedules
      : [];
  } catch {
    return [];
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
  try {
    const res = await fetch("/api/v1/settings/schedules", {
      method: "POST",
      headers: postHeaders(token),
      body: JSON.stringify({ action: "upsert", ...rule }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly schedules: ReadonlyArray<CronScheduleRuleDto>;
      };
    };
    return json.ok === true && Array.isArray(json.body?.schedules)
      ? json.body.schedules
      : null;
  } catch {
    return null;
  }
};

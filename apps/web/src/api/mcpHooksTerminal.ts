import type {
  BackgroundProcessDto,
  LifecycleHookRuleDto,
  McpServerConfigDto,
  McpServersResponseDto,
  PluginBundleDto,
  WorkspaceCodeIntelligenceDto,
  WorkspaceTerminalRunResponseDto,
} from "@arbor/api-contracts";

const authHeaders = (token?: string | null): Record<string, string> => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
};

export const fetchMcpServers = async (
  token?: string | null,
  signal?: AbortSignal,
): Promise<McpServersResponseDto | null> => {
  try {
    const res = await fetch("/api/v1/settings/mcp", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: McpServersResponseDto;
    };
    return json.ok === true && json.body !== undefined ? json.body : null;
  } catch {
    return null;
  }
};

export const upsertMcpServer = async (
  server: McpServerConfigDto,
  token?: string | null,
): Promise<McpServersResponseDto | null> => {
  try {
    const res = await fetch("/api/v1/settings/mcp", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ action: "upsert", server }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: McpServersResponseDto;
    };
    return json.ok === true && json.body !== undefined ? json.body : null;
  } catch {
    return null;
  }
};

export const removeMcpServer = async (
  serverId: string,
  token?: string | null,
): Promise<McpServersResponseDto | null> => {
  try {
    const res = await fetch("/api/v1/settings/mcp", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ action: "remove", serverId }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: McpServersResponseDto;
    };
    return json.ok === true && json.body !== undefined ? json.body : null;
  } catch {
    return null;
  }
};

export const fetchPluginBundles = async (
  workspaceId?: string,
  token?: string | null,
): Promise<ReadonlyArray<PluginBundleDto>> => {
  try {
    const res = await fetch("/api/v1/settings/plugins", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify(workspaceId ? { workspaceId } : {}),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: { readonly plugins: ReadonlyArray<PluginBundleDto> };
    };
    return json.ok === true && Array.isArray(json.body?.plugins)
      ? json.body.plugins
      : [];
  } catch {
    return [];
  }
};

export const fetchLifecycleHooks = async (
  token?: string | null,
): Promise<ReadonlyArray<LifecycleHookRuleDto>> => {
  try {
    const res = await fetch("/api/v1/settings/hooks", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: { readonly hooks: ReadonlyArray<LifecycleHookRuleDto> };
    };
    return json.ok === true && Array.isArray(json.body?.hooks)
      ? json.body.hooks
      : [];
  } catch {
    return [];
  }
};

export const saveLifecycleHooks = async (
  hooks: ReadonlyArray<LifecycleHookRuleDto>,
  token?: string | null,
): Promise<ReadonlyArray<LifecycleHookRuleDto> | null> => {
  try {
    const res = await fetch("/api/v1/settings/hooks", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ hooks }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: { readonly hooks: ReadonlyArray<LifecycleHookRuleDto> };
    };
    return json.ok === true && Array.isArray(json.body?.hooks)
      ? json.body.hooks
      : null;
  } catch {
    return null;
  }
};

const workspaceUrl = (
  workspaceId: string,
  ...segments: ReadonlyArray<string>
): string => {
  const path = [encodeURIComponent(workspaceId), ...segments].join("/");
  return `/api/v1/workspaces/${path}`;
};

export const fetchWorkspaceCodeIntelligence = async (
  workspaceId: string,
  query?: string,
  token?: string | null,
): Promise<WorkspaceCodeIntelligenceDto | null> => {
  try {
    const res = await fetch(workspaceUrl(workspaceId, "code-intelligence"), {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ workspaceId, ...(query ? { query } : {}) }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: WorkspaceCodeIntelligenceDto;
    };
    return json.ok === true && json.body !== undefined ? json.body : null;
  } catch {
    return null;
  }
};

export const fetchBackgroundProcesses = async (
  workspaceId: string,
  token?: string | null,
): Promise<ReadonlyArray<BackgroundProcessDto>> => {
  try {
    const res = await fetch(workspaceUrl(workspaceId, "background-processes"), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly processes: ReadonlyArray<BackgroundProcessDto>;
      };
    };
    return json.ok === true && Array.isArray(json.body?.processes)
      ? json.body.processes
      : [];
  } catch {
    return [];
  }
};

export const stopBackgroundProcess = async (
  workspaceId: string,
  processId: string,
  token?: string | null,
): Promise<ReadonlyArray<BackgroundProcessDto> | null> => {
  try {
    const res = await fetch(
      workspaceUrl(
        workspaceId,
        "background-processes",
        encodeURIComponent(processId),
      ),
      {
        method: "DELETE",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly processes: ReadonlyArray<BackgroundProcessDto>;
      };
    };
    return json.ok === true && Array.isArray(json.body?.processes)
      ? json.body.processes
      : null;
  } catch {
    return null;
  }
};

export const runWorkspaceTerminalCommand = async (
  input: {
    readonly workspaceId: string;
    readonly command: string;
    readonly cwd?: string;
    readonly background?: boolean;
  },
  token?: string | null,
): Promise<WorkspaceTerminalRunResponseDto | null> => {
  try {
    const res = await fetch(workspaceUrl(input.workspaceId, "terminal"), {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify(input),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      readonly ok?: boolean;
      readonly body?: WorkspaceTerminalRunResponseDto;
    };
    return json.ok === true && json.body !== undefined ? json.body : null;
  } catch {
    return null;
  }
};

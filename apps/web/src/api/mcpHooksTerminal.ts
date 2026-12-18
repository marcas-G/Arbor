import type {
  BackgroundProcessDto,
  LifecycleHookEvent,
  LifecycleHookRuleDto,
  LifecycleHookTestResultDto,
  ManagedSkillDetailDto,
  ManagedSkillsResponseDto,
  McpServerConfigDto,
  McpServerStatusDto,
  McpServersResponseDto,
  McpToolDescriptorDto,
  PluginBundleDto,
  UpsertSkillInputDto,
  WorkspaceCodeIntelligenceDto,
  WorkspaceTerminalRunResponseDto,
} from "@arbor/api-contracts";

import {
  authHeaders,
  extractError,
  normalizeMcpBody,
  normalizeSkillsBody,
  readOnlyHeaders,
  type SettingsApiResult,
  withWorkspaceQuery,
} from "./mcpHooksTerminalHelpers.js";

export type { SettingsApiResult };

export const fetchMcpServersResult = async (
  token?: string | null,
  workspaceId?: string,
  signal?: AbortSignal,
): Promise<SettingsApiResult<McpServersResponseDto>> => {
  try {
    const res = await fetch(
      withWorkspaceQuery("/api/v1/settings/mcp", workspaceId),
      {
        headers: readOnlyHeaders(token),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: McpServersResponseDto;
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to load MCP servers"),
      };
    }
    return { ok: true, data: normalizeMcpBody(json.body) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchMcpServers = async (
  token?: string | null,
  signal?: AbortSignal,
): Promise<McpServersResponseDto | null> => {
  const res = await fetchMcpServersResult(token, undefined, signal);
  return res.ok ? res.data : null;
};

export const upsertMcpServerResult = async (
  server: McpServerConfigDto,
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<McpServersResponseDto>> => {
  try {
    const res = await fetch("/api/v1/settings/mcp", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({
        action: "upsert",
        server,
        ...(workspaceId ? { workspaceId } : {}),
      }),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: McpServersResponseDto;
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to save MCP server"),
      };
    }
    return { ok: true, data: normalizeMcpBody(json.body) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const upsertMcpServer = async (
  server: McpServerConfigDto,
  token?: string | null,
): Promise<McpServersResponseDto | null> => {
  const res = await upsertMcpServerResult(server, token);
  return res.ok ? res.data : null;
};

export const removeMcpServerResult = async (
  serverId: string,
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<McpServersResponseDto>> => {
  try {
    const res = await fetch("/api/v1/settings/mcp", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({
        action: "remove",
        serverId,
        ...(workspaceId ? { workspaceId } : {}),
      }),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: McpServersResponseDto;
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to remove MCP server"),
      };
    }
    return { ok: true, data: normalizeMcpBody(json.body) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const removeMcpServer = async (
  serverId: string,
  token?: string | null,
): Promise<McpServersResponseDto | null> => {
  const res = await removeMcpServerResult(serverId, token);
  return res.ok ? res.data : null;
};

export const testMcpServerResult = async (
  serverId: string,
  options?: {
    readonly server?: McpServerConfigDto | undefined;
    readonly workspaceId?: string | undefined;
    readonly token?: string | null | undefined;
  },
): Promise<
  SettingsApiResult<{
    readonly status: McpServerStatusDto;
    readonly discoveredTools: ReadonlyArray<McpToolDescriptorDto>;
  }>
> => {
  try {
    const res = await fetch(
      ["/api/v1/settings/mcp", encodeURIComponent(serverId), "test"].join("/"),
      {
        method: "POST",
        headers: authHeaders(options?.token),
        body: JSON.stringify({
          ...(options?.server !== undefined ? { server: options.server } : {}),
          ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
        }),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly status: McpServerStatusDto;
        readonly discoveredTools: ReadonlyArray<McpToolDescriptorDto>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "MCP server test failed"),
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

export const importMcpServersJsonResult = async (
  payload: Readonly<Record<string, unknown>>,
  token?: string | null,
  workspaceId?: string,
): Promise<
  SettingsApiResult<
    McpServersResponseDto & {
      readonly importedIds: ReadonlyArray<string>;
      readonly skipped: ReadonlyArray<{
        readonly id: string;
        readonly reason: string;
      }>;
    }
  >
> => {
  try {
    const res = await fetch("/api/v1/settings/mcp/import", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({
        ...payload,
        ...(workspaceId ? { workspaceId } : {}),
      }),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: McpServersResponseDto & {
        readonly importedIds: ReadonlyArray<string>;
        readonly skipped: ReadonlyArray<{
          readonly id: string;
          readonly reason: string;
        }>;
      };
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to import MCP JSON"),
      };
    }
    return {
      ok: true,
      data: {
        ...normalizeMcpBody(json.body),
        importedIds: Array.isArray(json.body.importedIds)
          ? json.body.importedIds
          : [],
        skipped: Array.isArray(json.body.skipped) ? json.body.skipped : [],
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchManagedSkillsResult = async (
  token?: string | null,
  workspaceId?: string,
  signal?: AbortSignal,
): Promise<SettingsApiResult<ManagedSkillsResponseDto>> => {
  try {
    const res = await fetch(
      withWorkspaceQuery("/api/v1/settings/skills", workspaceId),
      {
        headers: readOnlyHeaders(token),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: ManagedSkillsResponseDto;
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to load skills"),
      };
    }
    return { ok: true, data: normalizeSkillsBody(json.body) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchManagedSkillDetailResult = async (
  skillId: string,
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<ManagedSkillDetailDto>> => {
  try {
    const res = await fetch(
      withWorkspaceQuery(
        `/api/v1/settings/skills/${encodeURIComponent(skillId)}`,
        workspaceId,
      ),
      { headers: readOnlyHeaders(token) },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: { readonly skill: ManagedSkillDetailDto };
    } | null;
    if (!res.ok || json?.ok !== true || json.body?.skill === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to read skill"),
      };
    }
    return { ok: true, data: json.body.skill };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const saveManagedSkillResult = async (
  input: UpsertSkillInputDto,
  token?: string | null,
  isEdit = false,
): Promise<
  SettingsApiResult<
    ManagedSkillsResponseDto & { readonly skill: ManagedSkillDetailDto }
  >
> => {
  try {
    const url = isEdit
      ? `/api/v1/settings/skills/${encodeURIComponent(input.skillId)}`
      : "/api/v1/settings/skills";
    const res = await fetch(url, {
      method: isEdit ? "PUT" : "POST",
      headers: authHeaders(token),
      body: JSON.stringify(input),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: ManagedSkillsResponseDto & {
        readonly skill: ManagedSkillDetailDto;
      };
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to save skill"),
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

export const toggleManagedSkillResult = async (
  skillId: string,
  enabled: boolean,
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<ManagedSkillsResponseDto>> => {
  try {
    const res = await fetch(
      `/api/v1/settings/skills/${encodeURIComponent(skillId)}`,
      {
        method: "PUT",
        headers: authHeaders(token),
        body: JSON.stringify({
          enabled,
          ...(workspaceId ? { workspaceId } : {}),
        }),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: ManagedSkillsResponseDto;
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to toggle skill"),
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

export const deleteManagedSkillResult = async (
  skillId: string,
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<ManagedSkillsResponseDto>> => {
  try {
    const res = await fetch(
      withWorkspaceQuery(
        `/api/v1/settings/skills/${encodeURIComponent(skillId)}`,
        workspaceId,
      ),
      {
        method: "DELETE",
        headers: readOnlyHeaders(token),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: ManagedSkillsResponseDto;
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to delete skill"),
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

export const fetchPluginBundlesResult = async (
  workspaceId?: string,
  token?: string | null,
): Promise<SettingsApiResult<ReadonlyArray<PluginBundleDto>>> => {
  try {
    const res = await fetch("/api/v1/settings/plugins", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify(workspaceId ? { workspaceId } : {}),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: { readonly plugins: ReadonlyArray<PluginBundleDto> };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.plugins)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to load plugins"),
      };
    }
    return { ok: true, data: json.body.plugins };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchPluginBundles = async (
  workspaceId?: string,
  token?: string | null,
): Promise<ReadonlyArray<PluginBundleDto>> => {
  const res = await fetchPluginBundlesResult(workspaceId, token);
  return res.ok ? res.data : [];
};

export const togglePluginBundleResult = async (
  pluginId: string,
  enabled: boolean,
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<ReadonlyArray<PluginBundleDto>>> => {
  try {
    const res = await fetch(
      `/api/v1/settings/plugins/${encodeURIComponent(pluginId)}`,
      {
        method: "PUT",
        headers: authHeaders(token),
        body: JSON.stringify({
          enabled,
          ...(workspaceId ? { workspaceId } : {}),
        }),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: { readonly plugins: ReadonlyArray<PluginBundleDto> };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.plugins)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to toggle plugin"),
      };
    }
    return { ok: true, data: json.body.plugins };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchLifecycleHooksResult = async (
  token?: string | null,
  workspaceId?: string,
): Promise<SettingsApiResult<ReadonlyArray<LifecycleHookRuleDto>>> => {
  try {
    const res = await fetch(
      withWorkspaceQuery("/api/v1/settings/hooks", workspaceId),
      { headers: readOnlyHeaders(token) },
    );
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: { readonly hooks: ReadonlyArray<LifecycleHookRuleDto> };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.hooks)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to load lifecycle hooks"),
      };
    }
    return { ok: true, data: json.body.hooks };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchLifecycleHooks = async (
  token?: string | null,
): Promise<ReadonlyArray<LifecycleHookRuleDto>> => {
  const res = await fetchLifecycleHooksResult(token);
  return res.ok ? res.data : [];
};

export const saveLifecycleHooksResult = async (
  hooks: ReadonlyArray<LifecycleHookRuleDto>,
  token?: string | null,
): Promise<SettingsApiResult<ReadonlyArray<LifecycleHookRuleDto>>> => {
  try {
    const res = await fetch("/api/v1/settings/hooks", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ hooks }),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: { readonly hooks: ReadonlyArray<LifecycleHookRuleDto> };
    } | null;
    if (!res.ok || json?.ok !== true || !Array.isArray(json.body?.hooks)) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Failed to save lifecycle hooks"),
      };
    }
    return { ok: true, data: json.body.hooks };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const saveLifecycleHooks = async (
  hooks: ReadonlyArray<LifecycleHookRuleDto>,
  token?: string | null,
): Promise<ReadonlyArray<LifecycleHookRuleDto> | null> => {
  const res = await saveLifecycleHooksResult(hooks, token);
  return res.ok ? res.data : null;
};

export const testLifecycleHookResult = async (
  input: {
    readonly rule?: LifecycleHookRuleDto;
    readonly event?: LifecycleHookEvent;
    readonly workspaceId?: string;
    readonly toolName?: string;
  },
  token?: string | null,
): Promise<SettingsApiResult<LifecycleHookTestResultDto>> => {
  try {
    const res = await fetch("/api/v1/settings/hooks/test", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify(input),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: LifecycleHookTestResultDto;
    } | null;
    if (!res.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        status: res.status,
        error: extractError(res, json, "Hook test failed"),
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
      headers: readOnlyHeaders(token),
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
        headers: readOnlyHeaders(token),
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

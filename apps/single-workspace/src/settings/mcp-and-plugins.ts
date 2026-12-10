import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  LifecycleHookRuleDto,
  McpServerConfigDto,
  PluginBundleDto,
} from "@arbor/api-contracts";

/**
 * Host & Workspace settings stores for Batch 3 (Issues 214, 215):
 * - MCP server registry (`mcp.json`, scope global + workspace)
 * - Atomic Plugin Bundles (`arbor-plugin.json` in `.arbor/plugins/*` and `~/.arbor/plugins/*`)
 * - Deterministic Lifecycle Hooks (`hooks.json`)
 */

const safeReadJson = <T>(filePath: string, fallback: T): T => {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
};

const atomicWriteJson = (filePath: string, value: unknown): void => {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
};

export interface PersistedMcpConfigFile {
  readonly servers: ReadonlyArray<McpServerConfigDto>;
}

export interface McpConfigStore {
  readonly read: (workspaceRoot?: string) => ReadonlyArray<McpServerConfigDto>;
  readonly upsert: (
    server: McpServerConfigDto,
  ) => ReadonlyArray<McpServerConfigDto>;
  readonly remove: (serverId: string) => ReadonlyArray<McpServerConfigDto>;
}

export const makeMcpConfigStore = (hostConfigDir: string): McpConfigStore => {
  const globalFile = join(hostConfigDir, "mcp.json");

  const readGlobal = (): ReadonlyArray<McpServerConfigDto> => {
    const parsed = safeReadJson<PersistedMcpConfigFile>(globalFile, {
      servers: [],
    });
    return Array.isArray(parsed.servers) ? parsed.servers : [];
  };

  const readWorkspace = (
    workspaceRoot: string | undefined,
  ): ReadonlyArray<McpServerConfigDto> => {
    if (workspaceRoot === undefined) return [];
    const wsFile = join(workspaceRoot, ".arbor", "mcp.json");
    const parsed = safeReadJson<PersistedMcpConfigFile>(wsFile, {
      servers: [],
    });
    return Array.isArray(parsed.servers)
      ? parsed.servers.map((s) => ({ ...s, scope: "workspace" as const }))
      : [];
  };

  return {
    read: (workspaceRoot) => {
      const byId = new Map<string, McpServerConfigDto>();
      for (const s of readGlobal()) byId.set(s.id, s);
      for (const s of readWorkspace(workspaceRoot)) byId.set(s.id, s);
      return [...byId.values()];
    },
    upsert: (server) => {
      const existing = readGlobal().filter((s) => s.id !== server.id);
      const next = [...existing, { ...server, scope: "global" as const }];
      atomicWriteJson(globalFile, { servers: next });
      return next;
    },
    remove: (serverId) => {
      const next = readGlobal().filter((s) => s.id !== serverId);
      atomicWriteJson(globalFile, { servers: next });
      return next;
    },
  };
};

export interface PersistedHooksConfigFile {
  readonly hooks: ReadonlyArray<LifecycleHookRuleDto>;
}

export interface HooksConfigStore {
  readonly read: (
    workspaceRoot?: string,
  ) => ReadonlyArray<LifecycleHookRuleDto>;
  readonly save: (
    hooks: ReadonlyArray<LifecycleHookRuleDto>,
  ) => ReadonlyArray<LifecycleHookRuleDto>;
}

export const makeHooksConfigStore = (
  hostConfigDir: string,
): HooksConfigStore => {
  const globalFile = join(hostConfigDir, "hooks.json");

  const readGlobal = (): ReadonlyArray<LifecycleHookRuleDto> => {
    const parsed = safeReadJson<PersistedHooksConfigFile>(globalFile, {
      hooks: [],
    });
    return Array.isArray(parsed.hooks) ? parsed.hooks : [];
  };

  const readWorkspace = (
    workspaceRoot: string | undefined,
  ): ReadonlyArray<LifecycleHookRuleDto> => {
    if (workspaceRoot === undefined) return [];
    const wsFile = join(workspaceRoot, ".arbor", "hooks.json");
    const parsed = safeReadJson<PersistedHooksConfigFile>(wsFile, {
      hooks: [],
    });
    return Array.isArray(parsed.hooks) ? parsed.hooks : [];
  };

  return {
    read: (workspaceRoot) => {
      const byId = new Map<string, LifecycleHookRuleDto>();
      for (const h of readGlobal()) byId.set(h.id, h);
      for (const h of readWorkspace(workspaceRoot)) byId.set(h.id, h);
      return [...byId.values()];
    },
    save: (hooks) => {
      atomicWriteJson(globalFile, { hooks });
      return hooks;
    },
  };
};

interface RawPluginManifest {
  readonly id?: string;
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly skills?: ReadonlyArray<string>;
  readonly agents?: ReadonlyArray<string>;
  readonly hooks?: ReadonlyArray<LifecycleHookRuleDto>;
  readonly mcpServers?: ReadonlyArray<McpServerConfigDto>;
}

export interface DiscoveredPluginBundle {
  readonly dto: PluginBundleDto;
  readonly hooks: ReadonlyArray<LifecycleHookRuleDto>;
  readonly mcpServers: ReadonlyArray<McpServerConfigDto>;
}

const scanPluginDir = (
  dir: string,
  scope: "global" | "workspace",
): ReadonlyArray<DiscoveredPluginBundle> => {
  if (!existsSync(dir)) return [];
  const results: DiscoveredPluginBundle[] = [];
  let entries: ReadonlyArray<string> = [];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }
  for (const entry of entries) {
    const manifestPath = join(dir, entry, "arbor-plugin.json");
    if (!existsSync(manifestPath)) continue;
    const raw = safeReadJson<RawPluginManifest | null>(manifestPath, null);
    if (raw === null) continue;
    const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : entry;
    const skillsDir = join(dir, entry, "skills");
    const agentsDir = join(dir, entry, "agents");
    const safeCountDir = (targetDir: string): number => {
      if (!existsSync(targetDir)) return 0;
      try {
        return readdirSync(targetDir).length;
      } catch {
        return 0;
      }
    };
    const skillCount = Array.isArray(raw.skills)
      ? raw.skills.length
      : safeCountDir(skillsDir);
    const agentCount = Array.isArray(raw.agents)
      ? raw.agents.length
      : safeCountDir(agentsDir);
    const hooks = Array.isArray(raw.hooks) ? raw.hooks : [];
    const mcpServers = Array.isArray(raw.mcpServers)
      ? raw.mcpServers.map((s) => ({ ...s, scope }))
      : [];
    results.push({
      dto: {
        id,
        name:
          typeof raw.name === "string" && raw.name.length > 0 ? raw.name : id,
        version:
          typeof raw.version === "string" && raw.version.length > 0
            ? raw.version
            : "0.1.0",
        description: typeof raw.description === "string" ? raw.description : "",
        enabled: raw.enabled !== false,
        scope,
        sourcePath: manifestPath,
        skillCount,
        agentCount,
        hookCount: hooks.length,
        mcpServerCount: mcpServers.length,
      },
      hooks,
      mcpServers,
    });
  }
  return results;
};

export const discoverPluginBundles = (options?: {
  readonly globalPluginsDir?: string;
  readonly workspaceRoot?: string;
}): ReadonlyArray<DiscoveredPluginBundle> => {
  const globalDir =
    options?.globalPluginsDir ?? join(homedir(), ".arbor", "plugins");
  const byId = new Map<string, DiscoveredPluginBundle>();
  for (const bundle of scanPluginDir(globalDir, "global")) {
    byId.set(bundle.dto.id, bundle);
  }
  if (options?.workspaceRoot !== undefined) {
    const wsDir = join(options.workspaceRoot, ".arbor", "plugins");
    for (const bundle of scanPluginDir(wsDir, "workspace")) {
      byId.set(bundle.dto.id, bundle);
    }
  }
  return [...byId.values()];
};

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  LifecycleHookRuleDto,
  McpServerConfigDto,
  PluginBundleDto,
} from "@arbor/api-contracts";

/**
 * Host & Workspace settings stores for MCP servers, Atomic Plugin Bundles,
 * and Deterministic Lifecycle Hooks.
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
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmpPath, filePath);
};

export interface PersistedMcpConfigFile {
  readonly servers: ReadonlyArray<McpServerConfigDto>;
}

export interface McpServerSecretEntry {
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
}

interface PersistedMcpSecretsFile {
  readonly secrets?: Readonly<Record<string, McpServerSecretEntry>>;
}

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isSafeRecordKey = (key: string): boolean =>
  key.length > 0 && !FORBIDDEN_PROTO_KEYS.has(key);

const sanitizeStringMap = (
  input: Readonly<Record<string, string>> | undefined,
): Record<string, string> => {
  if (input === undefined || typeof input !== "object" || input === null) {
    return {};
  }
  const entries = new Map<string, string>();
  for (const [rawKey, rawVal] of Object.entries(input)) {
    const key = rawKey.trim();
    if (!isSafeRecordKey(key) || typeof rawVal !== "string") continue;
    entries.set(key, rawVal);
  }
  return Object.fromEntries(entries);
};

const stripMcpSecretFields = (
  server: McpServerConfigDto,
  secretEntry: McpServerSecretEntry | undefined,
): McpServerConfigDto => {
  const headerKeys = Object.keys(secretEntry?.headers ?? {}).sort();
  const envKeys = Object.keys(secretEntry?.env ?? {}).sort();
  const effectiveEnvKeys =
    envKeys.length > 0 ? envKeys : (server.envKeys ?? []);
  const effectiveHeaderKeys =
    headerKeys.length > 0 ? headerKeys : (server.headerKeys ?? []);
  const {
    headers: _dropHeaders,
    env: _dropEnv,
    clearHeaders: _dropClearHeaders,
    clearEnv: _dropClearEnv,
    ...rest
  } = server;
  return {
    ...rest,
    ...(effectiveEnvKeys.length > 0 ? { envKeys: effectiveEnvKeys } : {}),
    ...(effectiveHeaderKeys.length > 0
      ? { headerKeys: effectiveHeaderKeys, headersConfigured: true }
      : rest.headersConfigured === true
        ? { headersConfigured: true }
        : { headersConfigured: false }),
  };
};

export interface McpConfigStore {
  readonly hostConfigDir: string;
  readonly read: (workspaceRoot?: string) => ReadonlyArray<McpServerConfigDto>;
  readonly readSecrets: (serverId: string) => McpServerSecretEntry;
  readonly upsert: (
    server: McpServerConfigDto,
    options?: { readonly workspaceRoot?: string },
  ) => ReadonlyArray<McpServerConfigDto>;
  readonly remove: (
    serverId: string,
    options?: { readonly workspaceRoot?: string },
  ) => ReadonlyArray<McpServerConfigDto>;
}

export const makeMcpConfigStore = (hostConfigDir: string): McpConfigStore => {
  const globalFile = join(hostConfigDir, "mcp.json");
  const secretsFile = join(hostConfigDir, "mcp-secrets.json");

  const readSecretsMap = (): Map<string, McpServerSecretEntry> => {
    const parsed = safeReadJson<PersistedMcpSecretsFile>(secretsFile, {});
    const out = new Map<string, McpServerSecretEntry>();
    if (
      parsed.secrets === undefined ||
      typeof parsed.secrets !== "object" ||
      parsed.secrets === null
    ) {
      return out;
    }
    for (const [k, v] of Object.entries(parsed.secrets)) {
      if (isSafeRecordKey(k) && v !== undefined && v !== null) {
        out.set(k, v);
      }
    }
    return out;
  };

  const writeSecretsMap = (
    secrets: Map<string, McpServerSecretEntry>,
  ): void => {
    atomicWriteJson(secretsFile, { secrets: Object.fromEntries(secrets) });
  };

  const readRawFile = (
    filePath: string,
    scope: "global" | "workspace",
  ): ReadonlyArray<McpServerConfigDto> => {
    const parsed = safeReadJson<PersistedMcpConfigFile>(filePath, {
      servers: [],
    });
    if (!Array.isArray(parsed.servers)) return [];
    const secrets = readSecretsMap();
    return parsed.servers.map((s) =>
      stripMcpSecretFields({ ...s, scope }, secrets.get(s.id)),
    );
  };

  const readGlobal = (): ReadonlyArray<McpServerConfigDto> =>
    readRawFile(globalFile, "global");

  const readWorkspace = (
    workspaceRoot: string | undefined,
  ): ReadonlyArray<McpServerConfigDto> => {
    if (workspaceRoot === undefined) return [];
    return readRawFile(join(workspaceRoot, ".arbor", "mcp.json"), "workspace");
  };

  const readCombined = (
    workspaceRoot?: string,
  ): ReadonlyArray<McpServerConfigDto> => {
    const byId = new Map<string, McpServerConfigDto>();
    for (const s of readGlobal()) byId.set(s.id, s);
    for (const s of readWorkspace(workspaceRoot)) byId.set(s.id, s);
    return [...byId.values()];
  };

  return {
    hostConfigDir,
    read: readCombined,
    readSecrets: (serverId) => readSecretsMap().get(serverId) ?? {},
    upsert: (server, options) => {
      const secrets = readSecretsMap();
      const priorSecret = secrets.get(server.id) ?? {};
      const nextHeaders = server.clearHeaders
        ? {}
        : server.headers !== undefined
          ? sanitizeStringMap(server.headers)
          : (priorSecret.headers ?? {});
      const nextEnv = server.clearEnv
        ? {}
        : server.env !== undefined
          ? sanitizeStringMap(server.env)
          : (priorSecret.env ?? {});

      if (
        isSafeRecordKey(server.id) &&
        (Object.keys(nextHeaders).length > 0 || Object.keys(nextEnv).length > 0)
      ) {
        secrets.set(server.id, {
          ...(Object.keys(nextHeaders).length > 0
            ? { headers: nextHeaders }
            : {}),
          ...(Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
        });
      } else {
        secrets.delete(server.id);
      }
      writeSecretsMap(secrets);

      const useWorkspace =
        server.scope === "workspace" && options?.workspaceRoot !== undefined;
      const targetScope: "global" | "workspace" = useWorkspace
        ? "workspace"
        : "global";
      const targetFile = useWorkspace
        ? join(options.workspaceRoot as string, ".arbor", "mcp.json")
        : globalFile;
      const sanitized = stripMcpSecretFields(
        { ...server, scope: targetScope },
        secrets.get(server.id),
      );
      const existing = (
        useWorkspace ? readWorkspace(options.workspaceRoot) : readGlobal()
      ).filter((s) => s.id !== server.id);
      atomicWriteJson(targetFile, { servers: [...existing, sanitized] });
      return readCombined(options?.workspaceRoot);
    },
    remove: (serverId, options) => {
      const secrets = readSecretsMap();
      if (secrets.delete(serverId)) {
        writeSecretsMap(secrets);
      }
      let removedFromWorkspace = false;
      if (options?.workspaceRoot !== undefined) {
        const wsServers = readWorkspace(options.workspaceRoot);
        if (wsServers.some((s) => s.id === serverId)) {
          atomicWriteJson(join(options.workspaceRoot, ".arbor", "mcp.json"), {
            servers: wsServers.filter((s) => s.id !== serverId),
          });
          removedFromWorkspace = true;
        }
      }
      const globalServers = readGlobal();
      if (
        !removedFromWorkspace ||
        globalServers.some((s) => s.id === serverId)
      ) {
        atomicWriteJson(globalFile, {
          servers: globalServers.filter((s) => s.id !== serverId),
        });
      }
      return readCombined(options?.workspaceRoot);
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

interface PersistedPluginStateFile {
  readonly overrides?: Readonly<Record<string, boolean>>;
}

export interface PluginStateStore {
  readonly readOverrides: () => Readonly<Record<string, boolean>>;
  readonly setEnabled: (
    pluginId: string,
    enabled: boolean,
  ) => Readonly<Record<string, boolean>>;
}

export const makePluginStateStore = (
  hostConfigDir: string,
): PluginStateStore => {
  const stateFile = join(hostConfigDir, "plugins-state.json");

  const readOverridesMap = (): Map<string, boolean> => {
    const parsed = safeReadJson<PersistedPluginStateFile>(stateFile, {});
    const out = new Map<string, boolean>();
    if (
      parsed.overrides === undefined ||
      typeof parsed.overrides !== "object" ||
      parsed.overrides === null
    ) {
      return out;
    }
    for (const [k, v] of Object.entries(parsed.overrides)) {
      if (isSafeRecordKey(k) && typeof v === "boolean") out.set(k, v);
    }
    return out;
  };

  const readOverrides = (): Record<string, boolean> =>
    Object.fromEntries(readOverridesMap());

  return {
    readOverrides,
    setEnabled: (pluginId, enabled) => {
      const next = readOverridesMap();
      if (isSafeRecordKey(pluginId)) {
        next.set(pluginId, enabled === true);
      }
      const record = Object.fromEntries(next);
      atomicWriteJson(stateFile, { overrides: record });
      return record;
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
  readonly skillsDir?: string;
  readonly agentsDir?: string;
}

const scanPluginDir = (
  dir: string,
  scope: "global" | "workspace",
  overrides: Readonly<Record<string, boolean>>,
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
    const hasSkillsDir = existsSync(skillsDir);
    const hasAgentsDir = existsSync(agentsDir);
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
    const enabled =
      id in overrides ? overrides[id] === true : raw.enabled !== false;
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
        enabled,
        scope,
        sourcePath: manifestPath,
        skillCount,
        agentCount,
        hookCount: hooks.length,
        mcpServerCount: mcpServers.length,
      },
      hooks,
      mcpServers,
      ...(hasSkillsDir ? { skillsDir } : {}),
      ...(hasAgentsDir ? { agentsDir } : {}),
    });
  }
  return results;
};

const defaultGlobalPluginDirs = (
  hostConfigDir: string | undefined,
): ReadonlyArray<string> => {
  const dirs: string[] = [];
  const pushUnique = (dir: string): void => {
    const resolved = resolve(dir);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  pushUnique(join(homedir(), ".arbor", "plugins"));
  const xdgConfig =
    process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim() !== ""
      ? resolve(process.env.XDG_CONFIG_HOME)
      : join(homedir(), ".config");
  pushUnique(join(xdgConfig, "arbor", "plugins"));
  if (process.env.ARBOR_DATA_DIR && process.env.ARBOR_DATA_DIR.trim() !== "") {
    pushUnique(join(resolve(process.env.ARBOR_DATA_DIR), "plugins"));
  }
  if (hostConfigDir !== undefined && hostConfigDir.trim().length > 0) {
    pushUnique(join(resolve(hostConfigDir), "plugins"));
  }
  return dirs;
};

export const discoverPluginBundles = (options?: {
  readonly hostConfigDir?: string;
  readonly globalPluginsDir?: string;
  readonly workspaceRoot?: string;
}): ReadonlyArray<DiscoveredPluginBundle> => {
  const overrides =
    options?.hostConfigDir !== undefined
      ? makePluginStateStore(options.hostConfigDir).readOverrides()
      : {};
  const globalDirs =
    options?.globalPluginsDir !== undefined
      ? [options.globalPluginsDir]
      : defaultGlobalPluginDirs(options?.hostConfigDir);
  const byId = new Map<string, DiscoveredPluginBundle>();
  for (const globalDir of globalDirs) {
    for (const bundle of scanPluginDir(globalDir, "global", overrides)) {
      byId.set(bundle.dto.id, bundle);
    }
  }
  if (options?.workspaceRoot !== undefined) {
    const wsDir = join(options.workspaceRoot, ".arbor", "plugins");
    for (const bundle of scanPluginDir(wsDir, "workspace", overrides)) {
      byId.set(bundle.dto.id, bundle);
    }
  }
  return [...byId.values()];
};

export const discoverEnabledPluginSkillRoots = (options?: {
  readonly hostConfigDir?: string;
  readonly workspaceRoot?: string;
}): ReadonlyArray<{ readonly pluginId: string; readonly rootDir: string }> =>
  discoverPluginBundles(options)
    .filter((bundle) => bundle.dto.enabled && bundle.skillsDir !== undefined)
    .map((bundle) => ({
      pluginId: bundle.dto.id,
      rootDir: bundle.skillsDir as string,
    }));

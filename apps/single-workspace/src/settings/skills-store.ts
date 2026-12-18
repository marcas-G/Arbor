import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  ManagedSkillDetailDto,
  ManagedSkillScope,
  ManagedSkillSummaryDto,
  ManagedSkillsResponseDto,
  UpsertSkillInputDto,
} from "@arbor/api-contracts";
import { discoverEnabledPluginSkillRoots } from "./mcp-and-plugins.js";
import { discoverSkillsFromRoots } from "./workspace-customization-loader.js";

const SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const MAX_SKILL_BODY_BYTES = 64 * 1024;

interface PersistedSkillsStateFile {
  readonly disabled?: ReadonlyArray<string>;
}

const isContainedWithin = (rootReal: string, targetReal: string): boolean => {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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

export interface SkillStateStore {
  readonly disabledIds: () => ReadonlySet<string>;
  readonly isEnabled: (skillId: string) => boolean;
  readonly setEnabled: (
    skillId: string,
    enabled: boolean,
  ) => ReadonlySet<string>;
}

export const makeSkillStateStore = (hostConfigDir: string): SkillStateStore => {
  const stateFile = join(hostConfigDir, "skills-state.json");

  const readDisabled = (): Set<string> => {
    if (!existsSync(stateFile)) return new Set();
    try {
      const parsed = JSON.parse(
        readFileSync(stateFile, "utf8"),
      ) as PersistedSkillsStateFile;
      return new Set(
        Array.isArray(parsed.disabled)
          ? parsed.disabled.filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            )
          : [],
      );
    } catch {
      return new Set();
    }
  };

  return {
    disabledIds: readDisabled,
    isEnabled: (skillId) => !readDisabled().has(skillId),
    setEnabled: (skillId, enabled) => {
      const next = readDisabled();
      if (enabled) {
        next.delete(skillId);
      } else {
        next.add(skillId);
      }
      atomicWriteJson(stateFile, { disabled: [...next].sort() });
      return next;
    },
  };
};

export const primaryWritableGlobalSkillRoot = (): string => {
  if (process.env.ARBOR_DATA_DIR && process.env.ARBOR_DATA_DIR.trim() !== "") {
    return join(resolve(process.env.ARBOR_DATA_DIR), "skills");
  }
  const xdgConfig =
    process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim() !== ""
      ? resolve(process.env.XDG_CONFIG_HOME)
      : join(homedir(), ".config");
  return join(xdgConfig, "arbor", "skills");
};

const allGlobalSkillRoots = (): ReadonlyArray<string> => {
  const out: string[] = [];
  const xdgConfig =
    process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim() !== ""
      ? resolve(process.env.XDG_CONFIG_HOME)
      : join(homedir(), ".config");
  const xdgRoot = join(xdgConfig, "arbor", "skills");
  out.push(xdgRoot);
  if (process.env.ARBOR_DATA_DIR && process.env.ARBOR_DATA_DIR.trim() !== "") {
    const dataRoot = join(resolve(process.env.ARBOR_DATA_DIR), "skills");
    if (!out.includes(dataRoot)) out.push(dataRoot);
  }
  return out;
};

const countSkillDirsInRoot = (rootDir: string): number => {
  if (!existsSync(rootDir)) return 0;
  try {
    let count = 0;
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (existsSync(join(rootDir, entry.name, "SKILL.md"))) count += 1;
    }
    return count;
  } catch {
    return 0;
  }
};

const formatSkillMarkdown = (input: {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}): string => {
  const cleanYamlValue = (val: string): string =>
    val.replace(/[\r\n]+/gu, " ").trim();
  const lines = [
    "---",
    `name: ${cleanYamlValue(input.name)}`,
    `description: ${cleanYamlValue(input.description)}`,
    "---",
    "",
    input.body.trim(),
    "",
  ];
  return lines.join("\n");
};

interface InternalDiscoveredSkill {
  readonly summary: ManagedSkillSummaryDto;
  readonly body: string;
}

const collectManagedSkills = (options: {
  readonly hostConfigDir: string;
  readonly workspaceRoot?: string;
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
}): {
  readonly skills: ReadonlyMap<string, InternalDiscoveredSkill>;
  readonly workspaceTrusted?: boolean;
  readonly suppressedWorkspaceSkillCount?: number;
} => {
  const disabled = makeSkillStateStore(options.hostConfigDir).disabledIds();
  const hasWorkspace =
    options.workspaceRoot !== undefined && options.workspaceRoot.length > 0;
  const workspaceTrusted = hasWorkspace
    ? options.isWorkspaceRootTrusted?.(options.workspaceRoot as string) === true
    : undefined;
  const trustedWsRoot =
    workspaceTrusted === true ? options.workspaceRoot : undefined;
  const suppressedWorkspaceSkillCount =
    hasWorkspace && workspaceTrusted === false
      ? countSkillDirsInRoot(
          join(options.workspaceRoot as string, ".arbor", "skills"),
        ) +
        countSkillDirsInRoot(
          join(options.workspaceRoot as string, ".claude", "skills"),
        )
      : 0;

  const byId = new Map<string, InternalDiscoveredSkill>();
  const addFromRoot = (
    rootDir: string,
    scope: ManagedSkillScope,
    pluginId?: string,
  ): void => {
    const discovered = discoverSkillsFromRoots([
      { rootDir, scope: scope === "workspace" ? "workspace" : "global" },
    ]);
    for (const skill of discovered) {
      byId.set(skill.skillId, {
        summary: {
          skillId: skill.skillId,
          name: skill.name,
          description: skill.description,
          scope,
          enabled: !disabled.has(skill.skillId),
          editable: scope !== "plugin",
          sourcePath: skill.skillFilePath,
          ...(pluginId !== undefined ? { pluginId } : {}),
          references: skill.references,
        },
        body: skill.body,
      });
    }
  };

  // Precedence (lowest -> highest): enabled plugins -> global -> trusted workspace
  for (const pluginRoot of discoverEnabledPluginSkillRoots({
    hostConfigDir: options.hostConfigDir,
    ...(trustedWsRoot !== undefined ? { workspaceRoot: trustedWsRoot } : {}),
  })) {
    addFromRoot(pluginRoot.rootDir, "plugin", pluginRoot.pluginId);
  }
  for (const globalRoot of allGlobalSkillRoots()) {
    addFromRoot(globalRoot, "global");
  }
  if (trustedWsRoot !== undefined) {
    addFromRoot(join(trustedWsRoot, ".claude", "skills"), "workspace");
    addFromRoot(join(trustedWsRoot, ".arbor", "skills"), "workspace");
  }

  return {
    skills: byId,
    ...(workspaceTrusted !== undefined ? { workspaceTrusted } : {}),
    ...(hasWorkspace ? { suppressedWorkspaceSkillCount } : {}),
  };
};

export const listManagedSkills = (options: {
  readonly hostConfigDir: string;
  readonly workspaceRoot?: string;
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
}): ManagedSkillsResponseDto => {
  const collected = collectManagedSkills(options);
  return {
    skills: [...collected.skills.values()]
      .map((entry) => entry.summary)
      .sort((a, b) => a.skillId.localeCompare(b.skillId)),
    ...(options.workspaceRoot !== undefined
      ? { workspaceRoot: options.workspaceRoot }
      : {}),
    ...(collected.workspaceTrusted !== undefined
      ? { workspaceTrusted: collected.workspaceTrusted }
      : {}),
    ...(collected.suppressedWorkspaceSkillCount !== undefined
      ? {
          suppressedWorkspaceSkillCount:
            collected.suppressedWorkspaceSkillCount,
        }
      : {}),
  };
};

export const readManagedSkill = (options: {
  readonly skillId: string;
  readonly hostConfigDir: string;
  readonly workspaceRoot?: string;
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
}): ManagedSkillDetailDto | null => {
  const collected = collectManagedSkills(options);
  const found = collected.skills.get(options.skillId);
  if (found === undefined) return null;
  return { ...found.summary, body: found.body };
};

export const upsertManagedSkill = (options: {
  readonly hostConfigDir: string;
  readonly workspaceRoot?: string;
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
  readonly input: UpsertSkillInputDto;
}):
  | { readonly ok: true; readonly skill: ManagedSkillDetailDto }
  | { readonly ok: false; readonly code: string; readonly detail: string } => {
  const skillId = options.input.skillId.trim();
  if (!SKILL_ID_RE.test(skillId)) {
    return {
      ok: false,
      code: "skills/invalid-id",
      detail:
        "skillId must start with alphanumeric and match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/",
    };
  }
  const body = options.input.body.trim();
  if (body.length === 0) {
    return {
      ok: false,
      code: "skills/invalid-body",
      detail: "Skill instructions body is required",
    };
  }
  if (Buffer.byteLength(body, "utf8") > MAX_SKILL_BODY_BYTES) {
    return {
      ok: false,
      code: "skills/body-too-large",
      detail: `Skill body exceeds ${MAX_SKILL_BODY_BYTES} byte limit`,
    };
  }

  const scope = options.input.scope ?? "global";
  let targetRoot: string;
  if (scope === "workspace") {
    if (options.workspaceRoot === undefined || options.workspaceRoot === "") {
      return {
        ok: false,
        code: "skills/workspace-unavailable",
        detail: "No active workspace root available for workspace-scoped skill",
      };
    }
    if (options.isWorkspaceRootTrusted?.(options.workspaceRoot) !== true) {
      return {
        ok: false,
        code: "skills/workspace-untrusted",
        detail:
          "Trust this project directory before creating workspace-scoped skills",
      };
    }
    targetRoot = join(options.workspaceRoot, ".arbor", "skills");
  } else {
    targetRoot = primaryWritableGlobalSkillRoot();
  }

  mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  const rootReal = realpathSync(targetRoot);
  const skillDir = resolve(rootReal, skillId);
  if (!isContainedWithin(rootReal, skillDir)) {
    return {
      ok: false,
      code: "skills/invalid-id",
      detail: "Resolved skill directory escapes root",
    };
  }
  mkdirSync(skillDir, { recursive: true, mode: 0o700 });
  const skillDirReal = realpathSync(skillDir);
  if (!isContainedWithin(rootReal, skillDirReal)) {
    return {
      ok: false,
      code: "skills/invalid-id",
      detail: "Resolved skill directory escapes root",
    };
  }
  const skillFile = join(skillDirReal, "SKILL.md");
  const content = formatSkillMarkdown({
    name: options.input.name?.trim() || skillId,
    description: options.input.description?.trim() || "",
    body,
  });
  writeFileSync(skillFile, content, { encoding: "utf8", mode: 0o600 });

  if (typeof options.input.enabled === "boolean") {
    makeSkillStateStore(options.hostConfigDir).setEnabled(
      skillId,
      options.input.enabled,
    );
  }

  const detail = readManagedSkill({
    skillId,
    hostConfigDir: options.hostConfigDir,
    ...(options.workspaceRoot !== undefined
      ? { workspaceRoot: options.workspaceRoot }
      : {}),
    ...(options.isWorkspaceRootTrusted !== undefined
      ? { isWorkspaceRootTrusted: options.isWorkspaceRootTrusted }
      : {}),
  });
  if (detail === null) {
    return {
      ok: false,
      code: "skills/write-failed",
      detail: "Failed to reload saved skill",
    };
  }
  return { ok: true, skill: detail };
};

export const deleteManagedSkill = (options: {
  readonly skillId: string;
  readonly hostConfigDir: string;
  readonly workspaceRoot?: string;
  readonly isWorkspaceRootTrusted?: (workspaceRoot: string) => boolean;
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly detail: string } => {
  const skillId = options.skillId.trim();
  if (!SKILL_ID_RE.test(skillId)) {
    return {
      ok: false,
      code: "skills/invalid-id",
      detail: "Invalid skillId",
    };
  }
  const detail = readManagedSkill({
    skillId,
    hostConfigDir: options.hostConfigDir,
    ...(options.workspaceRoot !== undefined
      ? { workspaceRoot: options.workspaceRoot }
      : {}),
    ...(options.isWorkspaceRootTrusted !== undefined
      ? { isWorkspaceRootTrusted: options.isWorkspaceRootTrusted }
      : {}),
  });
  if (detail === null) {
    return {
      ok: false,
      code: "skills/not-found",
      detail: `Skill not found: ${skillId}`,
    };
  }
  if (!detail.editable) {
    return {
      ok: false,
      code: "skills/read-only",
      detail:
        "Plugin-bundled skills cannot be deleted; disable the skill or plugin instead",
    };
  }
  const skillDir = dirname(detail.sourcePath);
  const candidateRoots = [
    ...allGlobalSkillRoots(),
    ...(options.workspaceRoot !== undefined &&
    options.isWorkspaceRootTrusted?.(options.workspaceRoot) === true
      ? [
          join(options.workspaceRoot, ".arbor", "skills"),
          join(options.workspaceRoot, ".claude", "skills"),
        ]
      : []),
  ].filter((root) => existsSync(root));

  let allowed = false;
  const skillDirReal = realpathSync(skillDir);
  for (const root of candidateRoots) {
    const rootReal = realpathSync(root);
    if (
      skillDirReal !== rootReal &&
      isContainedWithin(rootReal, skillDirReal)
    ) {
      allowed = true;
      break;
    }
  }
  if (!allowed) {
    return {
      ok: false,
      code: "skills/read-only",
      detail: "Refusing to delete skill outside managed skill roots",
    };
  }
  rmSync(skillDirReal, { recursive: true, force: true });
  makeSkillStateStore(options.hostConfigDir).setEnabled(skillId, true);
  return { ok: true };
};

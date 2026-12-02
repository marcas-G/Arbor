import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { WorkspaceId } from "@arbor/domain";
import {
  type LoadedSkill,
  type ProjectInstructionDocument,
  ProjectInstructionLoader,
  type SkillRef,
  SkillRegistry,
  type SubagentRoleProfile,
} from "@arbor/ports";
import { Effect, Layer } from "effect";

const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const MAX_INSTRUCTION_FILE_BYTES = 32 * 1024;
const MAX_SKILL_FILE_BYTES = 64 * 1024;
const REFERENCE_SUBDIRS = ["references", "examples", "scripts"] as const;

export interface DiscoveredSkill {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly scope: "global" | "workspace";
  readonly skillFilePath: string;
  readonly body: string;
  readonly references: ReadonlyArray<string>;
  readonly sha256: string;
  readonly truncated: boolean;
}

export interface CustomSlashCommandTemplate {
  readonly name: string;
  readonly description: string;
  readonly template: string;
  readonly scope: "global" | "workspace";
  readonly sourcePath: string;
}

const sha256Hex = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

const isContainedWithin = (
  rootReal: string,
  candidateReal: string,
): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const readRegularFileBounded = (
  filePath: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } | null => {
  try {
    const fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile()) return null;
      const buf = readFileSync(fd);
      if (buf.byteLength <= maxBytes) {
        return { text: buf.toString("utf8"), truncated: false };
      }
      return {
        text: `${buf.subarray(0, maxBytes).toString("utf8")}\n[truncated at ${maxBytes} bytes]`,
        truncated: true,
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
};

interface ParsedMarkdownFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly paths?: ReadonlyArray<string>;
  readonly body: string;
}

/** Lightweight, deterministic YAML frontmatter parser supporting string
 * scalars (`name`, `description`) and `paths` lists (inline or dashed). */
export const parseCustomizationFrontmatter = (
  raw: string,
): ParsedMarkdownFrontmatter => {
  const normalized = raw.replace(/^\uFEFF/u, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(normalized);
  if (match === null) {
    return { body: normalized.trim() };
  }
  const fm = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  const lines = fm.split(/\r?\n/u);
  let name: string | undefined;
  let description: string | undefined;
  let paths: string[] | undefined;
  let inPathsList = false;

  for (const line of lines) {
    if (inPathsList) {
      const item = /^\s*-\s+(.+?)\s*$/u.exec(line);
      if (item !== null) {
        const cleaned = (item[1] ?? "").replace(/^["']|["']$/gu, "").trim();
        if (cleaned.length > 0) {
          paths = paths ?? [];
          paths.push(cleaned);
        }
        continue;
      }
      if (/^\s*$/u.test(line)) continue;
      inPathsList = false;
    }
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/u.exec(line);
    if (kv === null) continue;
    const key = kv[1]?.toLowerCase();
    const rest = (kv[2] ?? "").trim();
    if (key === "name" && rest.length > 0) {
      name = rest.replace(/^["']|["']$/gu, "").trim();
    } else if (key === "description" && rest.length > 0) {
      description = rest.replace(/^["']|["']$/gu, "").trim();
    } else if (key === "paths") {
      if (rest.startsWith("[") && rest.endsWith("]")) {
        const inner = rest.slice(1, -1).trim();
        paths =
          inner.length === 0
            ? []
            : inner
                .split(",")
                .map((part) => part.trim().replace(/^["']|["']$/gu, ""))
                .filter((part) => part.length > 0);
      } else if (rest.length === 0) {
        inPathsList = true;
      } else {
        paths = [rest.replace(/^["']|["']$/gu, "").trim()];
      }
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(paths !== undefined ? { paths } : {}),
    body,
  };
};

export const defaultGlobalCustomizationRoots = (): {
  readonly skillRoots: ReadonlyArray<string>;
  readonly agentRoots: ReadonlyArray<string>;
  readonly commandRoots: ReadonlyArray<string>;
} => {
  const bases: string[] = [];
  if (process.env.ARBOR_DATA_DIR && process.env.ARBOR_DATA_DIR.trim() !== "") {
    bases.push(resolve(process.env.ARBOR_DATA_DIR));
  }
  const xdgConfig =
    process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim() !== ""
      ? resolve(process.env.XDG_CONFIG_HOME)
      : join(homedir(), ".config");
  bases.push(join(xdgConfig, "arbor"));
  return {
    skillRoots: bases.map((base) => join(base, "skills")),
    agentRoots: bases.map((base) => join(base, "agents")),
    commandRoots: bases.map((base) => join(base, "commands")),
  };
};

/** Discover target-repository `AGENTS.md`, `CLAUDE.md`, and `.arbor/rules/*.md`
 * strictly confined within `workspaceRoot`. */
export const discoverProjectInstructionsFromRoot = (
  workspaceRoot: string,
): ReadonlyArray<ProjectInstructionDocument> => {
  if (!existsSync(workspaceRoot)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return [];
  }

  const docs: ProjectInstructionDocument[] = [];
  const seenRealPaths = new Set<string>();

  const tryTopLevel = (
    filename: string,
    sourceKind: "AgentsMd" | "ClaudeMd",
  ): void => {
    const candidate = join(rootReal, filename);
    if (!existsSync(candidate)) return;
    try {
      const candidateReal = realpathSync(candidate);
      if (
        !isContainedWithin(rootReal, candidateReal) ||
        seenRealPaths.has(candidateReal)
      ) {
        return;
      }
      const read = readRegularFileBounded(
        candidateReal,
        MAX_INSTRUCTION_FILE_BYTES,
      );
      if (read === null || read.text.trim().length === 0) return;
      seenRealPaths.add(candidateReal);
      docs.push({
        identity: `project-instruction:${filename}`,
        relativePath: filename,
        sourceKind,
        content: read.text,
        sha256: sha256Hex(read.text),
        truncated: read.truncated,
      });
    } catch {
      // Ignore inaccessible instruction file
    }
  };

  tryTopLevel("AGENTS.md", "AgentsMd");
  tryTopLevel("CLAUDE.md", "ClaudeMd");

  const rulesDir = join(rootReal, ".arbor", "rules");
  if (existsSync(rulesDir)) {
    try {
      const rulesDirReal = realpathSync(rulesDir);
      if (isContainedWithin(rootReal, rulesDirReal)) {
        const entries = readdirSync(rulesDirReal, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
          .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          const filePath = join(rulesDirReal, entry.name);
          const fileReal = realpathSync(filePath);
          if (
            !isContainedWithin(rulesDirReal, fileReal) ||
            seenRealPaths.has(fileReal)
          ) {
            continue;
          }
          const read = readRegularFileBounded(
            fileReal,
            MAX_INSTRUCTION_FILE_BYTES,
          );
          if (read === null) continue;
          const parsed = parseCustomizationFrontmatter(read.text);
          if (parsed.body.length === 0) continue;
          seenRealPaths.add(fileReal);
          const relPath = `.arbor/rules/${entry.name}`;
          docs.push({
            identity: `project-instruction:${relPath}`,
            relativePath: relPath,
            sourceKind: "ScopedRule",
            ...(parsed.paths !== undefined ? { paths: parsed.paths } : {}),
            content: parsed.body,
            sha256: sha256Hex(parsed.body),
            truncated: read.truncated,
          });
        }
      }
    } catch {
      // Skip unreadable rules directory
    }
  }

  return docs;
};

const listSkillReferences = (skillDirReal: string): ReadonlyArray<string> => {
  const refs: string[] = [];
  for (const sub of REFERENCE_SUBDIRS) {
    const subPath = join(skillDirReal, sub);
    if (!existsSync(subPath)) continue;
    try {
      const stat = lstatSync(subPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      for (const entry of readdirSync(subPath, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        refs.push(`${sub}/${entry.name}`);
        if (refs.length >= 64) return refs.sort();
      }
    } catch {
      // ignore
    }
  }
  return refs.sort();
};

/** Discover `SKILL.md` bundles across ordered roots. Later roots override
 * earlier roots on duplicate `skillId` (so workspace overrides global). */
export const discoverSkillsFromRoots = (
  roots: ReadonlyArray<{
    readonly rootDir: string;
    readonly scope: "global" | "workspace";
  }>,
): ReadonlyArray<DiscoveredSkill> => {
  const byId = new Map<string, DiscoveredSkill>();
  for (const { rootDir, scope } of roots) {
    if (!existsSync(rootDir)) continue;
    let rootReal: string;
    try {
      rootReal = realpathSync(rootDir);
    } catch {
      continue;
    }
    let entries: ReadonlyArray<import("node:fs").Dirent>;
    try {
      entries = readdirSync(rootReal, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (!SAFE_ID_PATTERN.test(entry.name)) continue;
      const skillDir = join(rootReal, entry.name);
      try {
        const skillDirReal = realpathSync(skillDir);
        if (!isContainedWithin(rootReal, skillDirReal)) continue;
        const skillFile = join(skillDirReal, "SKILL.md");
        if (!existsSync(skillFile)) continue;
        const skillFileReal = realpathSync(skillFile);
        if (!isContainedWithin(skillDirReal, skillFileReal)) continue;
        const read = readRegularFileBounded(
          skillFileReal,
          MAX_SKILL_FILE_BYTES,
        );
        if (read === null) continue;
        const parsed = parseCustomizationFrontmatter(read.text);
        const skillId = entry.name;
        const name = parsed.name ?? skillId;
        const firstLine =
          parsed.body
            .split(/\r?\n/u)
            .map((line) => line.replace(/^#+\s*/u, "").trim())
            .find((line) => line.length > 0) ?? name;
        const description = (parsed.description ?? firstLine).slice(0, 280);
        byId.set(skillId, {
          skillId,
          name,
          description,
          scope,
          skillFilePath: skillFileReal,
          body: parsed.body,
          references: listSkillReferences(skillDirReal),
          sha256: sha256Hex(read.text),
          truncated: read.truncated,
        });
      } catch {
        // Ignore broken skill directory
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.skillId.localeCompare(b.skillId));
};

export const discoverSubagentProfilesFromRoots = (
  roots: ReadonlyArray<string>,
): ReadonlyArray<SubagentRoleProfile> => {
  const byName = new Map<string, SubagentRoleProfile>();
  for (const rootDir of roots) {
    if (!existsSync(rootDir)) continue;
    try {
      const rootReal = realpathSync(rootDir);
      const entries = readdirSync(rootReal, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const filePath = join(rootReal, entry.name);
        const fileReal = realpathSync(filePath);
        if (!isContainedWithin(rootReal, fileReal)) continue;
        const read = readRegularFileBounded(
          fileReal,
          MAX_INSTRUCTION_FILE_BYTES,
        );
        if (read === null) continue;
        const parsed = parseCustomizationFrontmatter(read.text);
        const fallbackName = basename(entry.name, ".md");
        const name = parsed.name ?? fallbackName;
        if (!SAFE_ID_PATTERN.test(name) || parsed.body.length === 0) continue;
        byName.set(name, {
          name,
          description: parsed.description ?? name,
          instructions: parsed.body,
          sourcePath: fileReal,
          sha256: sha256Hex(parsed.body),
        });
      }
    } catch {
      // ignore
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
};

export const discoverCustomSlashCommandsFromRoots = (
  roots: ReadonlyArray<{
    readonly rootDir: string;
    readonly scope: "global" | "workspace";
  }>,
): ReadonlyArray<CustomSlashCommandTemplate> => {
  const byName = new Map<string, CustomSlashCommandTemplate>();
  for (const { rootDir, scope } of roots) {
    if (!existsSync(rootDir)) continue;
    try {
      const rootReal = realpathSync(rootDir);
      const entries = readdirSync(rootReal, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const filePath = join(rootReal, entry.name);
        const fileReal = realpathSync(filePath);
        if (!isContainedWithin(rootReal, fileReal)) continue;
        const read = readRegularFileBounded(
          fileReal,
          MAX_INSTRUCTION_FILE_BYTES,
        );
        if (read === null) continue;
        const parsed = parseCustomizationFrontmatter(read.text);
        const fallbackName = basename(entry.name, ".md").toLowerCase();
        const name = (parsed.name ?? fallbackName).toLowerCase();
        if (!SAFE_ID_PATTERN.test(name) || parsed.body.length === 0) continue;
        byName.set(name, {
          name,
          description: parsed.description ?? `Custom command /${name}`,
          template: parsed.body,
          scope,
          sourcePath: fileReal,
        });
      }
    } catch {
      // ignore
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
};

export interface FilesystemCustomizationOptions {
  readonly resolveWorkspaceRoot?: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<string | undefined>;
  readonly globalSkillRoots?: ReadonlyArray<string>;
  readonly globalAgentRoots?: ReadonlyArray<string>;
}

const toSkillRef = (
  skill: DiscoveredSkill,
  tier: "Summary" | "Body",
): SkillRef => ({
  skillId: skill.skillId,
  revision: 1,
  hash: skill.sha256,
  disclosureTier: tier,
  name: skill.name,
  description: skill.description,
  references: skill.references,
  provenance: {
    provenanceKind: "ImportedArtifact",
    instructionCapability: "DataOnly",
    epistemicStatus: "Unverified",
  },
});

export const buildFilesystemSkillRegistryLayer = (
  options: FilesystemCustomizationOptions = {},
): Layer.Layer<SkillRegistry> => {
  const defaults = defaultGlobalCustomizationRoots();
  const globalRoots = options.globalSkillRoots ?? defaults.skillRoots;
  let lastDiscovered: ReadonlyMap<string, DiscoveredSkill> = new Map();

  const rootsForWorkspace = (
    workspaceRoot?: string,
  ): ReadonlyArray<{
    readonly rootDir: string;
    readonly scope: "global" | "workspace";
  }> => [
    ...globalRoots.map((rootDir) => ({ rootDir, scope: "global" as const })),
    ...(workspaceRoot !== undefined
      ? [
          {
            rootDir: join(workspaceRoot, ".claude", "skills"),
            scope: "workspace" as const,
          },
          {
            rootDir: join(workspaceRoot, ".arbor", "skills"),
            scope: "workspace" as const,
          },
        ]
      : []),
  ];

  return Layer.succeed(SkillRegistry, {
    available: (_binding, workspaceId) =>
      Effect.gen(function* () {
        const workspaceRoot =
          options.resolveWorkspaceRoot !== undefined
            ? yield* options.resolveWorkspaceRoot(workspaceId)
            : undefined;
        const discovered = discoverSkillsFromRoots(
          rootsForWorkspace(workspaceRoot),
        );
        lastDiscovered = new Map(discovered.map((s) => [s.skillId, s]));
        return discovered.map((skill) => toSkillRef(skill, "Summary"));
      }),
    load: (skillId, tier) =>
      Effect.gen(function* () {
        let found = lastDiscovered.get(skillId);
        if (found === undefined) {
          const fallback = discoverSkillsFromRoots(rootsForWorkspace());
          found = fallback.find((skill) => skill.skillId === skillId);
        }
        if (found === undefined) {
          return yield* Effect.fail({
            _tag: "SkillRegistryError" as const,
            cause: `skill not available: ${skillId}`,
          });
        }
        const loaded: LoadedSkill = {
          skillRef: toSkillRef(found, tier),
          content: tier === "Summary" ? found.description : found.body,
        };
        return loaded;
      }),
  });
};

export const buildProjectInstructionLoaderLayer = (
  options: FilesystemCustomizationOptions = {},
): Layer.Layer<ProjectInstructionLoader> => {
  const defaults = defaultGlobalCustomizationRoots();
  const globalAgentRoots = options.globalAgentRoots ?? defaults.agentRoots;

  return Layer.succeed(ProjectInstructionLoader, {
    loadForWorkspace: ({ workspaceId }) =>
      Effect.gen(function* () {
        const workspaceRoot =
          options.resolveWorkspaceRoot !== undefined
            ? yield* options.resolveWorkspaceRoot(workspaceId)
            : undefined;
        if (workspaceRoot === undefined) return [];
        return discoverProjectInstructionsFromRoot(workspaceRoot);
      }),
    loadSubagentProfiles: (workspaceId) =>
      Effect.gen(function* () {
        const workspaceRoot =
          options.resolveWorkspaceRoot !== undefined
            ? yield* options.resolveWorkspaceRoot(workspaceId)
            : undefined;
        const roots = [
          ...globalAgentRoots,
          ...(workspaceRoot !== undefined
            ? [join(workspaceRoot, ".arbor", "agents")]
            : []),
        ];
        return discoverSubagentProfilesFromRoots(roots);
      }),
  });
};

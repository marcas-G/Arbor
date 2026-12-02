import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  ConfigMigrationResultDto,
  ProjectMemoryEntryDto,
} from "@arbor/api-contracts";

/**
 * Project Auto-Memory Store (`/learn`) & External Agent Config Migrator
 * (`.claude/`, `.cursor/`, `.codex/` -> `.arbor/`) (Issue 218).
 */

export interface ProjectMemoryStore {
  readonly list: () => ReadonlyArray<ProjectMemoryEntryDto>;
  readonly upsert: (input: {
    readonly id?: string;
    readonly category: ProjectMemoryEntryDto["category"];
    readonly title: string;
    readonly content: string;
  }) => ProjectMemoryEntryDto;
  readonly remove: (id: string) => ReadonlyArray<ProjectMemoryEntryDto>;
  readonly renderMarkdown: () => string;
}

const renderMemoryMarkdown = (
  entries: ReadonlyArray<ProjectMemoryEntryDto>,
): string => {
  const lines = ["# Arbor Project Memory", ""];
  for (const e of entries) {
    lines.push(`## [${e.category}] ${e.title}`, "", e.content.trim(), "");
  }
  return lines.join("\n");
};

export const makeProjectMemoryStore = (
  storageRoot: string,
): ProjectMemoryStore => {
  const jsonFile = join(storageRoot, ".arbor", "memory.json");
  const mdFile = join(storageRoot, ".arbor", "MEMORY.md");

  const readAll = (): ReadonlyArray<ProjectMemoryEntryDto> => {
    if (!existsSync(jsonFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(jsonFile, "utf8")) as {
        readonly entries?: ReadonlyArray<ProjectMemoryEntryDto>;
      };
      return Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch {
      return [];
    }
  };

  const persist = (entries: ReadonlyArray<ProjectMemoryEntryDto>): void => {
    mkdirSync(dirname(jsonFile), { recursive: true });
    writeFileSync(
      jsonFile,
      `${JSON.stringify({ entries }, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(mdFile, renderMemoryMarkdown(entries), "utf8");
  };

  return {
    list: readAll,
    upsert: (input) => {
      const now = new Date().toISOString();
      const existing = readAll();
      const id = input.id ?? `mem_${randomUUID().slice(0, 10)}`;
      const prior = existing.find((e) => e.id === id);
      const entry: ProjectMemoryEntryDto = {
        id,
        category: input.category,
        title: input.title.trim() || "Untitled memory",
        content: input.content.trim(),
        createdAt: prior?.createdAt ?? now,
        updatedAt: now,
      };
      const next = [...existing.filter((e) => e.id !== id), entry];
      persist(next);
      return entry;
    },
    remove: (id) => {
      const next = readAll().filter((e) => e.id !== id);
      persist(next);
      return next;
    },
    renderMarkdown: () => renderMemoryMarkdown(readAll()),
  };
};

/** One-click non-destructive migration of `.claude/`, `.cursor/`, and `.codex/`
 * rules, skills, and instruction docs into `.arbor/`. */
export const migrateExternalAgentConfigs = (
  workspaceRoot: string,
): ConfigMigrationResultDto => {
  const sourcesScanned: string[] = [];
  const notes: string[] = [];
  let rulesImported = 0;
  let skillsImported = 0;
  let memoriesImported = 0;

  const targetRulesDir = join(workspaceRoot, ".arbor", "rules");
  const targetSkillsDir = join(workspaceRoot, ".arbor", "skills");
  const memoryStore = makeProjectMemoryStore(workspaceRoot);

  // 1. Cursor rules (.cursor/rules/*.mdc or .cursorrules)
  const cursorRulesDir = join(workspaceRoot, ".cursor", "rules");
  if (existsSync(cursorRulesDir)) {
    sourcesScanned.push(".cursor/rules");
    mkdirSync(targetRulesDir, { recursive: true });
    for (const name of readdirSync(cursorRulesDir)) {
      if (!name.endsWith(".md") && !name.endsWith(".mdc")) continue;
      const src = join(cursorRulesDir, name);
      if (!statSync(src).isFile()) continue;
      const destName = `cursor-${name.replace(/\.mdc$/u, ".md")}`;
      copyFileSync(src, join(targetRulesDir, destName));
      rulesImported += 1;
    }
  }
  const legacyCursorRules = join(workspaceRoot, ".cursorrules");
  if (existsSync(legacyCursorRules) && statSync(legacyCursorRules).isFile()) {
    sourcesScanned.push(".cursorrules");
    mkdirSync(targetRulesDir, { recursive: true });
    copyFileSync(legacyCursorRules, join(targetRulesDir, "cursor-legacy.md"));
    rulesImported += 1;
  }

  // 2. Claude skills (.claude/skills/*) & CLAUDE.md
  const claudeSkillsDir = join(workspaceRoot, ".claude", "skills");
  if (existsSync(claudeSkillsDir)) {
    sourcesScanned.push(".claude/skills");
    for (const skillName of readdirSync(claudeSkillsDir)) {
      const skillFile = join(claudeSkillsDir, skillName, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      const destDir = join(targetSkillsDir, skillName);
      mkdirSync(destDir, { recursive: true });
      copyFileSync(skillFile, join(destDir, "SKILL.md"));
      skillsImported += 1;
    }
  }
  const claudeMd = join(workspaceRoot, "CLAUDE.md");
  try {
    const fd = openSync(
      claudeMd,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      if (fstatSync(fd).isFile()) {
        sourcesScanned.push("CLAUDE.md");
        const content = readFileSync(fd, "utf8").trim();
        if (content.length > 0) {
          memoryStore.upsert({
            id: "migrated-claude-md",
            category: "convention",
            title: "Imported from CLAUDE.md",
            content: content.slice(0, 8000),
          });
          memoriesImported += 1;
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // CLAUDE.md not present or unreadable
  }

  // 3. Codex (.codex/instructions.md)
  const codexInstructions = join(workspaceRoot, ".codex", "instructions.md");
  if (existsSync(codexInstructions) && statSync(codexInstructions).isFile()) {
    sourcesScanned.push(".codex/instructions.md");
    mkdirSync(targetRulesDir, { recursive: true });
    copyFileSync(
      codexInstructions,
      join(targetRulesDir, "codex-instructions.md"),
    );
    rulesImported += 1;
  }

  if (sourcesScanned.length === 0) {
    notes.push("No .claude/, .cursor/, or .codex/ configuration files found.");
  } else {
    notes.push(`Migrated from ${sourcesScanned.join(", ")} into .arbor/.`);
  }

  return {
    sourcesScanned,
    rulesImported,
    skillsImported,
    memoriesImported,
    notes,
  };
};

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type {
  ConfigMigrationResultDto,
  ProjectMemoryEntryDto,
} from "@arbor/api-contracts";

const MAX_MIGRATED_CONFIG_BYTES = 1024 * 1024;

const isContainedWithin = (rootReal: string, targetReal: string): boolean => {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const hasSymlinkComponent = (rootReal: string, targetPath: string): boolean => {
  const rel = relative(rootReal, targetPath);
  if (rel.startsWith("..") || isAbsolute(rel)) return true;
  if (rel === "") return false;
  let current = rootReal;
  for (const segment of rel.split("/")) {
    if (segment.length === 0) continue;
    current = join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      return true;
    }
  }
  return false;
};

const readContainedFileUtf8 = (
  rootReal: string,
  filePath: string,
  maxBytes = MAX_MIGRATED_CONFIG_BYTES,
): string | null => {
  if (hasSymlinkComponent(rootReal, filePath)) return null;
  try {
    const fileReal = realpathSync(filePath);
    if (!isContainedWithin(rootReal, fileReal)) return null;
    const fd = openSync(
      fileReal,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) return null;
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
};

const writeContainedFileUtf8 = (
  rootReal: string,
  destDir: string,
  destName: string,
  content: string,
): boolean => {
  if (
    destName.length === 0 ||
    destName.includes("/") ||
    destName.includes("\\") ||
    destName.includes("..")
  ) {
    return false;
  }
  if (hasSymlinkComponent(rootReal, destDir)) return false;
  mkdirSync(destDir, { recursive: true });
  let destDirReal: string;
  try {
    destDirReal = realpathSync(destDir);
  } catch {
    return false;
  }
  if (!isContainedWithin(rootReal, destDirReal)) return false;
  const target = join(destDirReal, destName);
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
  }
  const fd = openSync(
    target,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  return true;
};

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
  const resolvedRoot = resolve(storageRoot);
  const arborDir = join(resolvedRoot, ".arbor");
  const jsonFile = join(arborDir, "memory.json");
  const mdFile = join(arborDir, "MEMORY.md");

  const readAll = (): ReadonlyArray<ProjectMemoryEntryDto> => {
    if (!existsSync(resolvedRoot)) return [];
    let rootReal: string;
    try {
      rootReal = realpathSync(resolvedRoot);
    } catch {
      return [];
    }
    const raw = readContainedFileUtf8(
      rootReal,
      join(rootReal, ".arbor", "memory.json"),
    );
    if (raw === null) return [];
    try {
      const parsed = JSON.parse(raw) as {
        readonly entries?: ReadonlyArray<ProjectMemoryEntryDto>;
      };
      return Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch {
      return [];
    }
  };

  const persist = (entries: ReadonlyArray<ProjectMemoryEntryDto>): void => {
    mkdirSync(resolvedRoot, { recursive: true });
    const rootReal = realpathSync(resolvedRoot);
    if (hasSymlinkComponent(rootReal, join(rootReal, ".arbor"))) {
      throw new Error("Unsafe symlink in .arbor memory directory");
    }
    const destDir = join(rootReal, ".arbor");
    writeContainedFileUtf8(
      rootReal,
      destDir,
      "memory.json",
      `${JSON.stringify({ entries }, null, 2)}\n`,
    );
    writeContainedFileUtf8(
      rootReal,
      destDir,
      "MEMORY.md",
      renderMemoryMarkdown(entries),
    );
    void jsonFile;
    void mdFile;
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

  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return {
      sourcesScanned: [],
      rulesImported: 0,
      skillsImported: 0,
      memoriesImported: 0,
      notes: ["Workspace root not found."],
    };
  }

  const targetRulesDir = join(rootReal, ".arbor", "rules");
  const targetSkillsDir = join(rootReal, ".arbor", "skills");
  const memoryStore = makeProjectMemoryStore(rootReal);

  // 1. Cursor rules (.cursor/rules/*.mdc or .cursorrules)
  const cursorRulesDir = join(rootReal, ".cursor", "rules");
  if (
    existsSync(cursorRulesDir) &&
    !hasSymlinkComponent(rootReal, cursorRulesDir) &&
    isContainedWithin(rootReal, realpathSync(cursorRulesDir))
  ) {
    sourcesScanned.push(".cursor/rules");
    for (const entry of readdirSync(cursorRulesDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!entry.name.endsWith(".md") && !entry.name.endsWith(".mdc")) continue;
      const src = join(cursorRulesDir, entry.name);
      const content = readContainedFileUtf8(rootReal, src);
      if (content === null) continue;
      const destName = `cursor-${entry.name.replace(/\.mdc$/u, ".md")}`;
      if (writeContainedFileUtf8(rootReal, targetRulesDir, destName, content)) {
        rulesImported += 1;
      }
    }
  }
  const legacyCursorRules = join(rootReal, ".cursorrules");
  if (existsSync(legacyCursorRules)) {
    const content = readContainedFileUtf8(rootReal, legacyCursorRules);
    if (content !== null) {
      sourcesScanned.push(".cursorrules");
      if (
        writeContainedFileUtf8(
          rootReal,
          targetRulesDir,
          "cursor-legacy.md",
          content,
        )
      ) {
        rulesImported += 1;
      }
    }
  }

  // 2. Claude skills (.claude/skills/*) & CLAUDE.md
  const claudeSkillsDir = join(rootReal, ".claude", "skills");
  if (
    existsSync(claudeSkillsDir) &&
    !hasSymlinkComponent(rootReal, claudeSkillsDir) &&
    isContainedWithin(rootReal, realpathSync(claudeSkillsDir))
  ) {
    sourcesScanned.push(".claude/skills");
    for (const entry of readdirSync(claudeSkillsDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (
        entry.name.includes("/") ||
        entry.name.includes("\\") ||
        entry.name.includes("..")
      ) {
        continue;
      }
      const skillFile = join(claudeSkillsDir, entry.name, "SKILL.md");
      const content = readContainedFileUtf8(rootReal, skillFile);
      if (content === null) continue;
      const destDir = join(targetSkillsDir, entry.name);
      if (writeContainedFileUtf8(rootReal, destDir, "SKILL.md", content)) {
        skillsImported += 1;
      }
    }
  }
  const claudeMd = join(rootReal, "CLAUDE.md");
  const claudeContent = readContainedFileUtf8(rootReal, claudeMd);
  if (claudeContent !== null) {
    const trimmed = claudeContent.trim();
    if (trimmed.length > 0) {
      sourcesScanned.push("CLAUDE.md");
      memoryStore.upsert({
        id: "migrated-claude-md",
        category: "convention",
        title: "Imported from CLAUDE.md",
        content: trimmed.slice(0, 8000),
      });
      memoriesImported += 1;
    }
  }

  // 3. Codex (.codex/instructions.md)
  const codexInstructions = join(rootReal, ".codex", "instructions.md");
  if (existsSync(codexInstructions)) {
    const content = readContainedFileUtf8(rootReal, codexInstructions);
    if (content !== null) {
      sourcesScanned.push(".codex/instructions.md");
      if (
        writeContainedFileUtf8(
          rootReal,
          targetRulesDir,
          "codex-instructions.md",
          content,
        )
      ) {
        rulesImported += 1;
      }
    }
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

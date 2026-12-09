import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { ConfigMigrationResultDto } from "@arbor/api-contracts";
import {
  makeProjectMemoryStore,
  type ProjectMemoryStore,
} from "@arbor/tool-runtime";

export { makeProjectMemoryStore, type ProjectMemoryStore };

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
  const fd = openSync(
    target,
    constants.O_WRONLY |
      constants.O_CREAT |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
    0o600,
  );
  try {
    if (!fstatSync(fd).isFile()) return false;
    ftruncateSync(fd, 0);
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  return true;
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

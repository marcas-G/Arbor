import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const MAX_MEMORY_FILE_BYTES = 1024 * 1024;

export const PROJECT_MEMORY_CATEGORIES = [
  "architecture",
  "convention",
  "pitfall",
  "command",
  "preference",
] as const;

export type ProjectMemoryCategory = (typeof PROJECT_MEMORY_CATEGORIES)[number];

export interface ProjectMemoryEntry {
  readonly id: string;
  readonly category: ProjectMemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectMemoryStore {
  readonly list: () => ReadonlyArray<ProjectMemoryEntry>;
  readonly upsert: (input: {
    readonly id?: string;
    readonly category: ProjectMemoryCategory;
    readonly title: string;
    readonly content: string;
  }) => ProjectMemoryEntry;
  readonly remove: (id: string) => ReadonlyArray<ProjectMemoryEntry>;
  readonly renderMarkdown: () => string;
}

export const isContainedWithin = (
  rootReal: string,
  targetReal: string,
): boolean => {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export const hasSymlinkComponent = (
  rootReal: string,
  targetPath: string,
): boolean => {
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

export const readContainedFileUtf8 = (
  rootReal: string,
  filePath: string,
  maxBytes = MAX_MEMORY_FILE_BYTES,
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

export const writeContainedFileUtf8 = (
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

const renderMemoryMarkdown = (
  entries: ReadonlyArray<ProjectMemoryEntry>,
): string => {
  const lines = ["# Arbor Project Memory", ""];
  for (const entry of entries) {
    lines.push(
      `## [${entry.category}] ${entry.title}`,
      "",
      entry.content.trim(),
      "",
    );
  }
  return lines.join("\n");
};

export const makeProjectMemoryStore = (
  storageRoot: string,
): ProjectMemoryStore => {
  const resolvedRoot = resolve(storageRoot);

  const readAll = (): ReadonlyArray<ProjectMemoryEntry> => {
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
        readonly entries?: ReadonlyArray<ProjectMemoryEntry>;
      };
      return Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch {
      return [];
    }
  };

  const persist = (entries: ReadonlyArray<ProjectMemoryEntry>): void => {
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
  };

  return {
    list: readAll,
    upsert: (input) => {
      const now = new Date().toISOString();
      const existing = readAll();
      const id = input.id ?? `mem_${randomUUID().slice(0, 10)}`;
      const prior = existing.find((entry) => entry.id === id);
      const entry: ProjectMemoryEntry = {
        id,
        category: input.category,
        title: input.title.trim() || "Untitled memory",
        content: input.content.trim(),
        createdAt: prior?.createdAt ?? now,
        updatedAt: now,
      };
      const next = [...existing.filter((item) => item.id !== id), entry];
      persist(next);
      return entry;
    },
    remove: (id) => {
      const next = readAll().filter((entry) => entry.id !== id);
      persist(next);
      return next;
    },
    renderMarkdown: () => renderMemoryMarkdown(readAll()),
  };
};

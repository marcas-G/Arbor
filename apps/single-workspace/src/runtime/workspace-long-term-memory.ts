import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { WorkspaceId } from "@arbor/domain";
import {
  type WorkspaceLongTermMemoryError,
  WorkspaceLongTermMemoryPort,
  type WorkspaceLongTermMemoryPortService,
  type WorkspaceLongTermMemorySnapshot,
  type WorkspaceLongTermMemoryTopic,
} from "@arbor/ports";
import { Effect, Layer } from "effect";

export const MEMORY_INDEX_FILENAME = "MEMORY.md";
export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_INDEX_MAX_BYTES = 25 * 1024;
export const MEMORY_TOPIC_MAX_BYTES = 256 * 1024;

const WORKSPACE_ID_SAFE_PATTERN = /^ws_[a-zA-Z0-9_-]{1,80}$/u;
const TOPIC_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

const memoryError = (
  reason: string,
  cause?: unknown,
): WorkspaceLongTermMemoryError => ({
  _tag: "WorkspaceLongTermMemoryError",
  reason,
  ...(cause === undefined ? {} : { cause }),
});

export const validateWorkspaceMemoryId = (workspaceId: WorkspaceId): string => {
  const raw = String(workspaceId);
  if (!WORKSPACE_ID_SAFE_PATTERN.test(raw)) {
    throw new Error(`Invalid workspaceId for long-term memory: ${raw}`);
  }
  return raw;
};

export const normalizeTopicSlug = (
  slug: string,
):
  | { readonly kind: "index" }
  | { readonly kind: "topic"; readonly slug: string } => {
  const trimmed = slug.trim();
  const withoutExt = trimmed.endsWith(".md")
    ? trimmed.slice(0, trimmed.length - 3)
    : trimmed;
  if (
    withoutExt === "MEMORY" ||
    withoutExt.toLowerCase() === "memory" ||
    withoutExt.toLowerCase() === "index"
  ) {
    return { kind: "index" };
  }
  const lowered = withoutExt.toLowerCase();
  if (!TOPIC_SLUG_PATTERN.test(lowered)) {
    throw new Error(
      `Invalid memory topic slug "${slug}": must match ${TOPIC_SLUG_PATTERN.source}`,
    );
  }
  return { kind: "topic", slug: lowered };
};

export const clampMemoryIndexMarkdown = (
  markdown: string,
): { readonly text: string; readonly truncated: boolean } => {
  const normalized = markdown.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  let truncated = false;
  let candidate = normalized;
  if (lines.length > MEMORY_INDEX_MAX_LINES) {
    candidate = lines.slice(0, MEMORY_INDEX_MAX_LINES).join("\n");
    truncated = true;
  }
  if (Buffer.byteLength(candidate, "utf8") > MEMORY_INDEX_MAX_BYTES) {
    let bytes = Buffer.from(candidate, "utf8").subarray(
      0,
      MEMORY_INDEX_MAX_BYTES,
    );
    // Avoid splitting a multi-byte UTF-8 sequence at the boundary.
    while (
      bytes.length > 0 &&
      ((bytes[bytes.length - 1] ?? 0) & 0xc0) === 0x80
    ) {
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (bytes.length > 0 && ((bytes[bytes.length - 1] ?? 0) & 0x80) !== 0) {
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    candidate = bytes.toString("utf8");
    truncated = true;
  }
  return { text: candidate, truncated };
};

const atomicWritePrivateFile = (filePath: string, content: string): void => {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.md`,
  );
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
};

/** Resolve workspace-memory root strictly from the same coherent runtime
 * context as `databaseFile` (never falls back to host default when an explicit
 * database path is used). */
export const resolveWorkspaceMemoryDir = (
  databaseFile?: string,
  explicitDataDir?: string,
): string | undefined => {
  if (
    databaseFile !== undefined &&
    databaseFile.trim().length > 0 &&
    databaseFile !== ":memory:" &&
    !databaseFile.startsWith("file::memory:")
  ) {
    return join(dirname(resolve(databaseFile)), "workspace-memory");
  }
  if (explicitDataDir !== undefined && explicitDataDir.trim().length > 0) {
    return join(resolve(explicitDataDir), "workspace-memory");
  }
  const envDataDir = process.env.ARBOR_DATA_DIR?.trim();
  if (envDataDir !== undefined && envDataDir.length > 0) {
    return join(resolve(envDataDir), "workspace-memory");
  }
  return undefined;
};

export const makeFilesystemWorkspaceLongTermMemory = (
  rootDir: string,
): WorkspaceLongTermMemoryPortService => {
  const resolvedRoot = resolve(rootDir);

  const workspaceDirOf = (workspaceId: WorkspaceId): string => {
    const safeId = validateWorkspaceMemoryId(workspaceId);
    const target = resolve(resolvedRoot, safeId);
    if (!target.startsWith(`${resolvedRoot}/`) && target !== resolvedRoot) {
      throw new Error("Workspace memory path escapes root directory");
    }
    return target;
  };

  const guardNoSymlink = (filePath: string): void => {
    try {
      if (lstatSync(filePath).isSymbolicLink()) {
        throw new Error(
          `Refusing symbolic link in workspace memory: ${filePath}`,
        );
      }
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { readonly code?: unknown }).code === "ENOENT"
      ) {
        return;
      }
      throw error;
    }
  };

  /** Atomically open without following symlinks and read from the exact fd (zero TOCTOU). */
  const readRegularFileNoFollow = (filePath: string): string | null => {
    let fd: number;
    try {
      fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { readonly code?: unknown }).code
          : undefined;
      if (code === "ENOENT") return null;
      if (code === "ELOOP") {
        throw new Error(
          `Refusing symbolic link in workspace memory: ${filePath}`,
        );
      }
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return null;
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  };

  return {
    loadIndex: (workspaceId) =>
      Effect.try({
        try: (): WorkspaceLongTermMemorySnapshot => {
          const dir = workspaceDirOf(workspaceId);
          if (!existsSync(dir)) {
            return {
              workspaceId,
              indexMarkdown: "",
              indexTruncated: false,
              topics: [],
            };
          }
          guardNoSymlink(dir);
          const indexPath = join(dir, MEMORY_INDEX_FILENAME);
          let indexMarkdown = "";
          let indexTruncated = false;
          const rawIndex = readRegularFileNoFollow(indexPath);
          if (rawIndex !== null) {
            const clamped = clampMemoryIndexMarkdown(rawIndex);
            indexMarkdown = clamped.text;
            indexTruncated = clamped.truncated;
          }
          const topics: WorkspaceLongTermMemoryTopic[] = [];
          for (const entry of readdirSync(dir).sort()) {
            if (
              entry === MEMORY_INDEX_FILENAME ||
              entry.startsWith(".") ||
              !entry.endsWith(".md")
            ) {
              continue;
            }
            const slug = entry.slice(0, entry.length - 3);
            if (!TOPIC_SLUG_PATTERN.test(slug)) continue;
            const fullPath = join(dir, entry);
            const stat = lstatSync(fullPath);
            if (!stat.isFile() || stat.isSymbolicLink()) continue;
            topics.push({
              slug,
              filename: entry,
              sizeBytes: stat.size,
              updatedAt: stat.mtime.toISOString(),
            });
          }
          return {
            workspaceId,
            indexMarkdown,
            indexTruncated,
            topics,
          };
        },
        catch: (cause) =>
          memoryError(
            cause instanceof Error
              ? cause.message
              : "Failed to load workspace long-term memory index",
            cause,
          ),
      }),

    readTopic: (workspaceId, slug) =>
      Effect.try({
        try: () => {
          const dir = workspaceDirOf(workspaceId);
          const target = normalizeTopicSlug(slug);
          const filename =
            target.kind === "index"
              ? MEMORY_INDEX_FILENAME
              : `${target.slug}.md`;
          const fullPath = join(dir, filename);
          const raw = readRegularFileNoFollow(fullPath);
          if (raw === null) return null;
          return target.kind === "index"
            ? clampMemoryIndexMarkdown(raw).text
            : raw;
        },
        catch: (cause) =>
          memoryError(
            cause instanceof Error
              ? cause.message
              : "Failed to read workspace memory topic",
            cause,
          ),
      }),

    writeIndex: (workspaceId, markdown) =>
      Effect.try({
        try: () => {
          const dir = workspaceDirOf(workspaceId);
          const indexPath = join(dir, MEMORY_INDEX_FILENAME);
          guardNoSymlink(indexPath);
          const { text } = clampMemoryIndexMarkdown(markdown);
          atomicWritePrivateFile(indexPath, text);
        },
        catch: (cause) =>
          memoryError(
            cause instanceof Error
              ? cause.message
              : "Failed to write workspace MEMORY.md index",
            cause,
          ),
      }),

    writeTopic: (workspaceId, slug, markdown) =>
      Effect.try({
        try: () => {
          const dir = workspaceDirOf(workspaceId);
          const target = normalizeTopicSlug(slug);
          if (target.kind === "index") {
            const { text } = clampMemoryIndexMarkdown(markdown);
            atomicWritePrivateFile(join(dir, MEMORY_INDEX_FILENAME), text);
            return;
          }
          if (Buffer.byteLength(markdown, "utf8") > MEMORY_TOPIC_MAX_BYTES) {
            throw new Error(
              `Workspace memory topic "${target.slug}" exceeds max ${MEMORY_TOPIC_MAX_BYTES} bytes`,
            );
          }
          const fullPath = join(dir, `${target.slug}.md`);
          guardNoSymlink(fullPath);
          atomicWritePrivateFile(fullPath, markdown);
        },
        catch: (cause) =>
          memoryError(
            cause instanceof Error
              ? cause.message
              : "Failed to write workspace memory topic",
            cause,
          ),
      }),

    deleteTopic: (workspaceId, slug) =>
      Effect.try({
        try: () => {
          const dir = workspaceDirOf(workspaceId);
          const target = normalizeTopicSlug(slug);
          if (target.kind === "index") {
            throw new Error(
              "Cannot delete MEMORY.md via deleteTopic; use writeIndex with empty string instead",
            );
          }
          const fullPath = join(dir, `${target.slug}.md`);
          if (!existsSync(fullPath)) return false;
          guardNoSymlink(fullPath);
          unlinkSync(fullPath);
          return true;
        },
        catch: (cause) =>
          memoryError(
            cause instanceof Error
              ? cause.message
              : "Failed to delete workspace memory topic",
            cause,
          ),
      }),

    archiveWorkspace: (workspaceId) =>
      Effect.try({
        try: () => {
          const dir = workspaceDirOf(workspaceId);
          if (!existsSync(dir)) return;
          guardNoSymlink(dir);
          const archiveRoot = join(resolvedRoot, ".archived");
          mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
          const safeId = validateWorkspaceMemoryId(workspaceId);
          const dest = join(archiveRoot, `${safeId}-${Date.now()}`);
          try {
            renameSync(dir, dest);
          } catch {
            rmSync(dir, { recursive: true, force: true });
          }
        },
        catch: (cause) =>
          memoryError(
            cause instanceof Error
              ? cause.message
              : "Failed to archive workspace memory directory",
            cause,
          ),
      }),
  };
};

export const makeInMemoryWorkspaceLongTermMemory =
  (): WorkspaceLongTermMemoryPortService => {
    const indexes = new Map<string, string>();
    const topics = new Map<
      string,
      Map<string, { readonly content: string; readonly updatedAt: string }>
    >();

    const topicsOf = (wsId: string) => {
      let map = topics.get(wsId);
      if (map === undefined) {
        map = new Map();
        topics.set(wsId, map);
      }
      return map;
    };

    return {
      loadIndex: (workspaceId) =>
        Effect.sync(() => {
          const wsId = String(workspaceId);
          const raw = indexes.get(wsId) ?? "";
          const clamped = clampMemoryIndexMarkdown(raw);
          const topicMap = topics.get(wsId);
          const topicList: WorkspaceLongTermMemoryTopic[] =
            topicMap === undefined
              ? []
              : [...topicMap.entries()]
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([slug, entry]) => ({
                    slug,
                    filename: `${slug}.md`,
                    sizeBytes: Buffer.byteLength(entry.content, "utf8"),
                    updatedAt: entry.updatedAt,
                  }));
          return {
            workspaceId,
            indexMarkdown: clamped.text,
            indexTruncated: clamped.truncated,
            topics: topicList,
          };
        }),

      readTopic: (workspaceId, slug) =>
        Effect.try({
          try: () => {
            const wsId = String(workspaceId);
            const target = normalizeTopicSlug(slug);
            if (target.kind === "index") {
              const raw = indexes.get(wsId);
              return raw === undefined
                ? null
                : clampMemoryIndexMarkdown(raw).text;
            }
            return topics.get(wsId)?.get(target.slug)?.content ?? null;
          },
          catch: (cause) =>
            memoryError(
              cause instanceof Error ? cause.message : "Invalid topic slug",
              cause,
            ),
        }),

      writeIndex: (workspaceId, markdown) =>
        Effect.sync(() => {
          const { text } = clampMemoryIndexMarkdown(markdown);
          indexes.set(String(workspaceId), text);
        }),

      writeTopic: (workspaceId, slug, markdown) =>
        Effect.try({
          try: () => {
            const wsId = String(workspaceId);
            const target = normalizeTopicSlug(slug);
            if (target.kind === "index") {
              indexes.set(wsId, clampMemoryIndexMarkdown(markdown).text);
              return;
            }
            if (Buffer.byteLength(markdown, "utf8") > MEMORY_TOPIC_MAX_BYTES) {
              throw new Error(
                `Workspace memory topic "${target.slug}" exceeds max ${MEMORY_TOPIC_MAX_BYTES} bytes`,
              );
            }
            topicsOf(wsId).set(target.slug, {
              content: markdown,
              updatedAt: new Date().toISOString(),
            });
          },
          catch: (cause) =>
            memoryError(
              cause instanceof Error ? cause.message : "Invalid topic slug",
              cause,
            ),
        }),

      deleteTopic: (workspaceId, slug) =>
        Effect.try({
          try: () => {
            const target = normalizeTopicSlug(slug);
            if (target.kind === "index") {
              throw new Error("Cannot delete MEMORY.md via deleteTopic");
            }
            return (
              topics.get(String(workspaceId))?.delete(target.slug) ?? false
            );
          },
          catch: (cause) =>
            memoryError(
              cause instanceof Error ? cause.message : "Invalid topic slug",
              cause,
            ),
        }),

      archiveWorkspace: (workspaceId) =>
        Effect.sync(() => {
          const wsId = String(workspaceId);
          indexes.delete(wsId);
          topics.delete(wsId);
        }),
    };
  };

export const makeWorkspaceLongTermMemoryLayer = (input: {
  readonly databaseFile?: string;
  readonly dataDir?: string;
}): Layer.Layer<WorkspaceLongTermMemoryPort> => {
  const dir = resolveWorkspaceMemoryDir(input.databaseFile, input.dataDir);
  return Layer.succeed(
    WorkspaceLongTermMemoryPort,
    dir !== undefined
      ? makeFilesystemWorkspaceLongTermMemory(dir)
      : makeInMemoryWorkspaceLongTermMemory(),
  );
};

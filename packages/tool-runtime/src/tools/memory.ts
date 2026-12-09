import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { boundedJsonObservation } from "../runtime/errors.js";
import type { ToolExecutionResult, ToolExecutor } from "../runtime.js";
import {
  makeProjectMemoryStore,
  PROJECT_MEMORY_CATEGORIES,
  type ProjectMemoryCategory,
  type ProjectMemoryEntry,
} from "./memory-store.js";

const MAX_MEMORY_READ_LIMIT = 100;
const DEFAULT_MEMORY_READ_LIMIT = 50;
const MEMORY_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/u;

const isMemoryCategory = (value: unknown): value is ProjectMemoryCategory =>
  typeof value === "string" &&
  (PROJECT_MEMORY_CATEGORIES as ReadonlyArray<string>).includes(value);

const expectedFailureJson = (
  payload: Record<string, unknown>,
): ToolExecutionResult => {
  const rawText = JSON.stringify(payload);
  return {
    settlement: { _tag: "ExpectedFailure" },
    observation: boundedJsonObservation(
      () => ({ value: payload, truncated: false }),
      { fullRawText: rawText },
    ),
    resultRef: null,
  };
};

const succeedJson = (payload: Record<string, unknown>): ToolExecutionResult => {
  const rawText = JSON.stringify(payload);
  return {
    settlement: { _tag: "Success" },
    observation: boundedJsonObservation(
      () => ({ value: payload, truncated: false }),
      { fullRawText: rawText },
    ),
    resultRef: null,
  };
};

const resolveWorkspaceRoot = (
  sandbox: Parameters<ToolExecutor["execute"]>[0]["sandbox"],
): string =>
  sandbox.mounts?.find((entry) => entry.ref === "workspace")?.rootPath ??
  sandbox.rootPath;

const hasSafeMemoryMarkdown = (workspaceRoot: string): boolean => {
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return false;
  }
  for (const candidate of [
    join(rootReal, ".arbor", "MEMORY.md"),
    join(rootReal, "MEMORY.md"),
  ]) {
    if (!existsSync(candidate)) continue;
    try {
      const st = lstatSync(candidate);
      if (!st.isSymbolicLink() && st.isFile()) return true;
    } catch {
      // Ignore inaccessible candidate
    }
  }
  return false;
};

const parseObjectArgs = (
  toolName: string,
  argumentsJson: string,
):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return { ok: false, reason: `${toolName} arguments are not valid JSON` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: `${toolName} arguments must be a JSON object`,
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
};

export const memoryReadExecutor: ToolExecutor = {
  name: "memory_read",
  write: false,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync((): ToolExecutionResult => {
      const parsed = parseObjectArgs("memory_read", intent.argumentsJson);
      if (!parsed.ok) {
        return expectedFailureJson({ ok: false, error: parsed.reason });
      }
      const obj = parsed.value;
      if (obj.id !== undefined && typeof obj.id !== "string") {
        return expectedFailureJson({ ok: false, error: "id must be a string" });
      }
      if (obj.category !== undefined && !isMemoryCategory(obj.category)) {
        return expectedFailureJson({
          ok: false,
          error: `category must be one of: ${PROJECT_MEMORY_CATEGORIES.join(", ")}`,
        });
      }
      if (obj.query !== undefined && typeof obj.query !== "string") {
        return expectedFailureJson({
          ok: false,
          error: "query must be a string",
        });
      }
      let limit = DEFAULT_MEMORY_READ_LIMIT;
      if (obj.limit !== undefined) {
        if (
          typeof obj.limit !== "number" ||
          !Number.isInteger(obj.limit) ||
          obj.limit < 1 ||
          obj.limit > MAX_MEMORY_READ_LIMIT
        ) {
          return expectedFailureJson({
            ok: false,
            error: `limit must be an integer between 1 and ${MAX_MEMORY_READ_LIMIT}`,
          });
        }
        limit = obj.limit;
      }

      const workspaceRoot = resolveWorkspaceRoot(sandbox);
      const entries = makeProjectMemoryStore(workspaceRoot).list();
      const idFilter = typeof obj.id === "string" ? obj.id.trim() : "";
      const categoryFilter = isMemoryCategory(obj.category)
        ? obj.category
        : undefined;
      const queryLower =
        typeof obj.query === "string" ? obj.query.trim().toLowerCase() : "";

      const filtered: ReadonlyArray<ProjectMemoryEntry> = entries.filter(
        (entry) => {
          if (idFilter.length > 0 && entry.id !== idFilter) return false;
          if (
            categoryFilter !== undefined &&
            entry.category !== categoryFilter
          ) {
            return false;
          }
          if (queryLower.length > 0) {
            const haystack =
              `${entry.id}\n${entry.category}\n${entry.title}\n${entry.content}`.toLowerCase();
            if (!haystack.includes(queryLower)) return false;
          }
          return true;
        },
      );

      const sliced = filtered.slice(0, limit);
      const truncated = filtered.length > sliced.length;
      return succeedJson({
        totalCount: entries.length,
        returnedCount: sliced.length,
        truncated,
        entries: sliced,
        hasMemoryMarkdown: hasSafeMemoryMarkdown(workspaceRoot),
      });
    }),
};

export const memoryWriteExecutor: ToolExecutor = {
  name: "memory_write",
  write: true,
  requiresApproval: () => false,
  execute: ({ intent, sandbox }) =>
    Effect.sync((): ToolExecutionResult => {
      const parsed = parseObjectArgs("memory_write", intent.argumentsJson);
      if (!parsed.ok) {
        return expectedFailureJson({ ok: false, error: parsed.reason });
      }
      const obj = parsed.value;
      const action = obj.action;
      if (action !== "upsert" && action !== "remove") {
        return expectedFailureJson({
          ok: false,
          error: 'action must be "upsert" or "remove"',
        });
      }
      if (obj.id !== undefined) {
        if (
          typeof obj.id !== "string" ||
          !MEMORY_ID_PATTERN.test(obj.id.trim())
        ) {
          return expectedFailureJson({
            ok: false,
            error: "id must match ^[a-zA-Z0-9._-]{1,64}$",
          });
        }
      }

      const workspaceRoot = resolveWorkspaceRoot(sandbox);
      const store = makeProjectMemoryStore(workspaceRoot);

      if (action === "remove") {
        if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
          return expectedFailureJson({
            ok: false,
            error: "remove action requires id",
          });
        }
        const id = obj.id.trim();
        const before = store.list();
        const existed = before.some((entry) => entry.id === id);
        try {
          const remaining = store.remove(id);
          return succeedJson({
            action: "remove",
            id,
            removed: existed,
            remainingCount: remaining.length,
          });
        } catch (cause) {
          return expectedFailureJson({
            ok: false,
            error:
              cause instanceof Error
                ? cause.message
                : "failed to remove project memory entry",
          });
        }
      }

      if (!isMemoryCategory(obj.category)) {
        return expectedFailureJson({
          ok: false,
          error: `upsert action requires category (${PROJECT_MEMORY_CATEGORIES.join(", ")})`,
        });
      }
      if (
        typeof obj.title !== "string" ||
        obj.title.trim().length === 0 ||
        obj.title.trim().length > 200
      ) {
        return expectedFailureJson({
          ok: false,
          error: "upsert action requires title (1..200 chars)",
        });
      }
      if (
        typeof obj.content !== "string" ||
        obj.content.trim().length === 0 ||
        obj.content.trim().length > 8_000
      ) {
        return expectedFailureJson({
          ok: false,
          error: "upsert action requires content (1..8000 chars)",
        });
      }

      try {
        const entry = store.upsert({
          ...(typeof obj.id === "string" ? { id: obj.id.trim() } : {}),
          category: obj.category,
          title: obj.title.trim(),
          content: obj.content.trim(),
        });
        const totalCount = store.list().length;
        return succeedJson({
          action: "upsert",
          id: entry.id,
          entry,
          totalCount,
        });
      } catch (cause) {
        return expectedFailureJson({
          ok: false,
          error:
            cause instanceof Error
              ? cause.message
              : "failed to persist project memory entry",
        });
      }
    }),
};

import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { WorkspaceVerifyRes } from "@arbor/api-contracts";
import type { WorkspaceId } from "@arbor/domain";
import type { WorkspaceVerifySummaryCode } from "./workspace-verify-agent.js";

export type WorkspaceVerifyReport = WorkspaceVerifyRes & {
  readonly summaryCode?: WorkspaceVerifySummaryCode;
  readonly mode?: "agent" | "command";
};

const defaultVerifyCache = new Map<string, WorkspaceVerifyReport>();

const resolveVerifyReportsFilePath = (
  databaseFile: string | undefined,
): string | null => {
  const dbFile = databaseFile?.trim();
  if (
    dbFile === undefined ||
    dbFile.length === 0 ||
    dbFile === ":memory:" ||
    dbFile.startsWith("file::memory:")
  ) {
    return null;
  }
  return join(dirname(resolve(dbFile)), "workspace-verify-reports.json");
};

const readPersistedVerifyReports = (
  filePath: string,
): Map<string, WorkspaceVerifyReport> => {
  const map = new Map<string, WorkspaceVerifyReport>();
  try {
    if (!existsSync(filePath)) return map;
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return map;
    }
    for (const [key, value] of Object.entries(
      parsed as Record<string, WorkspaceVerifyReport>,
    )) {
      if (key.startsWith("ws_")) {
        map.set(key, value);
      }
    }
    return map;
  } catch {
    return map;
  }
};

const persistVerifyReportAtomically = (
  filePath: string,
  workspaceId: WorkspaceId,
  report: WorkspaceVerifyReport,
): void => {
  try {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const existing = readPersistedVerifyReports(filePath);
    existing.set(workspaceId, report);
    const payload = `${JSON.stringify(Object.fromEntries(existing), null, 2)}\n`;
    const tmpPath = join(
      dir,
      `.workspace-verify-reports.${process.pid}.${randomUUID()}.tmp`,
    );
    let fd: number | undefined;
    try {
      fd = openSync(tmpPath, "wx", 0o600);
      writeFileSync(fd, payload, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmpPath, filePath);
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw error;
    }
  } catch {
    // Non-fatal: in-memory cache still preserves the report for this session.
  }
};

export const loadWorkspaceVerifyReport = (
  workspaceId: WorkspaceId,
  options: {
    readonly databaseFile?: string | undefined;
    readonly cache?: Map<string, WorkspaceVerifyRes> | undefined;
  },
): WorkspaceVerifyReport | undefined => {
  const cache = (options.cache ?? defaultVerifyCache) as Map<
    string,
    WorkspaceVerifyReport
  >;
  const cached = cache.get(workspaceId);
  if (cached !== undefined) return cached;
  const filePath = resolveVerifyReportsFilePath(options.databaseFile);
  if (filePath === null) return undefined;
  const persisted = readPersistedVerifyReports(filePath).get(workspaceId);
  if (persisted !== undefined) {
    cache.set(workspaceId, persisted);
  }
  return persisted;
};

export const saveWorkspaceVerifyReport = (
  workspaceId: WorkspaceId,
  report: WorkspaceVerifyReport,
  options: {
    readonly databaseFile?: string | undefined;
    readonly cache?: Map<string, WorkspaceVerifyRes> | undefined;
  },
): void => {
  const cache = (options.cache ?? defaultVerifyCache) as Map<
    string,
    WorkspaceVerifyReport
  >;
  cache.set(workspaceId, report);
  const filePath = resolveVerifyReportsFilePath(options.databaseFile);
  if (filePath !== null) {
    persistVerifyReportAtomically(filePath, workspaceId, report);
  }
};

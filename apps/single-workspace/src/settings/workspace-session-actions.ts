import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { WorkspaceSessionActionKind } from "@arbor/api-contracts";

export interface WorkspaceSessionActionRecord {
  readonly workspaceId: string;
  readonly epoch: number;
  readonly action: WorkspaceSessionActionKind;
  readonly checkpointRef: string;
  readonly focusHint?: string;
  readonly cutoffCreatedAt?: string;
  readonly cutoffMessageId?: string;
  readonly updatedAt: string;
}

const atomicWritePrivateJson = (filePath: string, payload: unknown): void => {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
    mode: 0o600,
    encoding: "utf8",
  });
  const fd = openSync(tempPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tempPath, filePath);
};

export interface WorkspaceSessionActionStore {
  readonly get: (
    workspaceId: string,
  ) => WorkspaceSessionActionRecord | undefined;
  readonly save: (record: WorkspaceSessionActionRecord) => void;
}

export const makeWorkspaceSessionActionStore = (
  dataDir: string,
): WorkspaceSessionActionStore => {
  const filePath = join(dataDir, "workspace-session-actions.json");

  const readAll = (): Record<string, WorkspaceSessionActionRecord> => {
    if (!existsSync(filePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return {};
      }
      return parsed as Record<string, WorkspaceSessionActionRecord>;
    } catch {
      return {};
    }
  };

  return {
    get: (workspaceId) => {
      const all = readAll();
      const entry = Object.hasOwn(all, workspaceId)
        ? all[workspaceId]
        : undefined;
      return entry !== undefined &&
        typeof entry.epoch === "number" &&
        Number.isSafeInteger(entry.epoch) &&
        entry.epoch >= 0
        ? entry
        : undefined;
    },
    save: (record) => {
      const all = readAll();
      all[record.workspaceId] = record;
      atomicWritePrivateJson(filePath, all);
    },
  };
};

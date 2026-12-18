import { existsSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  type CreateManagedBackupInput,
  createManagedBackup,
  listManagedBackups,
  type ManagedBackupRecord,
  pruneAutoBackups,
  verifyManagedBackup,
} from "./backup-manager.js";

export const DEFAULT_AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_AUTO_BACKUP_MAX_COUNT = 5;
export const DEFAULT_AUTO_BACKUP_MAX_AGE_DAYS = 30;
export const DEFAULT_AUTO_BACKUP_RETRY_BACKOFF_MS = 15 * 60 * 1000;

export interface ScheduledAutoBackupOptions {
  readonly enabled?: boolean;
  readonly intervalMs?: number;
  readonly maxCount?: number;
  readonly maxAgeDays?: number;
  readonly retryBackoffMs?: number;
  readonly initialAnchorMs?: number;
  readonly now?: () => number;
  readonly createBackupFn?: (
    input: CreateManagedBackupInput,
  ) => Promise<ManagedBackupRecord>;
  readonly onBackupCreated?: (
    backup: ManagedBackupRecord,
    prunedBackupIds: ReadonlyArray<string>,
  ) => void;
  readonly onBackupError?: (error: unknown) => void;
}

export interface ScheduledAutoBackupControllerConfig
  extends ScheduledAutoBackupOptions {
  readonly databaseFile?: string;
  readonly blobDir?: string;
}

export type ScheduledAutoBackupPollResult =
  | {
      readonly status: "skipped";
      readonly reason:
        | "disabled"
        | "ephemeral-or-missing-database"
        | "in-flight"
        | "backoff";
    }
  | {
      readonly status: "not-due";
      readonly nextDueAtMs: number;
    }
  | {
      readonly status: "created";
      readonly backup: ManagedBackupRecord;
      readonly prunedBackupIds: ReadonlyArray<string>;
    }
  | {
      readonly status: "failed";
      readonly error: unknown;
    };

export interface ScheduledAutoBackupController {
  readonly poll: () => Promise<ScheduledAutoBackupPollResult>;
}

const parseEnvEnabled = (raw: string | undefined): boolean | undefined => {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "0" || normalized === "false" || normalized === "off") {
    return false;
  }
  if (normalized === "1" || normalized === "true" || normalized === "on") {
    return true;
  }
  return undefined;
};

const parseEnvPositiveInt = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/u.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
};

const resolveInitialDatabaseAnchorMs = (
  databaseFile: string,
  fallbackMs: number,
): number => {
  try {
    const stat = statSync(databaseFile);
    if (Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0) {
      return stat.birthtimeMs;
    }
  } catch {
    // Fall back to boot timestamp if stat fails transiently.
  }
  return fallbackMs;
};

const latestAutoBackupTimestampMs = (
  databaseFile: string,
): number | undefined => {
  const latestAuto = listManagedBackups(databaseFile).find(
    (entry) => entry.kind === "auto",
  );
  if (latestAuto === undefined) return undefined;
  const parsed = Date.parse(latestAuto.createdAt);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export const makeScheduledAutoBackupController = (
  config: ScheduledAutoBackupControllerConfig,
): ScheduledAutoBackupController => {
  const now = config.now ?? Date.now;
  const bootMs = now();
  const enabled =
    config.enabled ??
    parseEnvEnabled(process.env.ARBOR_AUTO_BACKUP_ENABLED) ??
    true;
  const intervalMs =
    config.intervalMs ??
    parseEnvPositiveInt(process.env.ARBOR_AUTO_BACKUP_INTERVAL_MS) ??
    DEFAULT_AUTO_BACKUP_INTERVAL_MS;
  const maxCount = config.maxCount ?? DEFAULT_AUTO_BACKUP_MAX_COUNT;
  const maxAgeDays = config.maxAgeDays ?? DEFAULT_AUTO_BACKUP_MAX_AGE_DAYS;
  const retryBackoffMs =
    config.retryBackoffMs ?? DEFAULT_AUTO_BACKUP_RETRY_BACKOFF_MS;
  const createBackup = config.createBackupFn ?? createManagedBackup;

  let inFlight = false;
  let cachedAnchorMs: number | undefined;
  let lastFailureAtMs: number | undefined;

  return {
    poll: async (): Promise<ScheduledAutoBackupPollResult> => {
      if (!enabled) {
        return { status: "skipped", reason: "disabled" };
      }
      const rawDbFile = config.databaseFile;
      if (
        rawDbFile === undefined ||
        rawDbFile.length === 0 ||
        rawDbFile === ":memory:"
      ) {
        return { status: "skipped", reason: "ephemeral-or-missing-database" };
      }
      const databaseFile = resolve(rawDbFile);
      if (!existsSync(databaseFile)) {
        return { status: "skipped", reason: "ephemeral-or-missing-database" };
      }
      if (inFlight) {
        return { status: "skipped", reason: "in-flight" };
      }

      const nowMs = now();
      if (
        lastFailureAtMs !== undefined &&
        nowMs - lastFailureAtMs < retryBackoffMs
      ) {
        return { status: "skipped", reason: "backoff" };
      }

      // Fast in-memory check avoids scanning the backups directory on every 1s daemon tick.
      if (cachedAnchorMs !== undefined && nowMs - cachedAnchorMs < intervalMs) {
        return {
          status: "not-due",
          nextDueAtMs: cachedAnchorMs + intervalMs,
        };
      }

      // Re-check disk before running in case another process (e.g. upgrade) wrote a recent auto backup.
      const diskLatestAutoMs = latestAutoBackupTimestampMs(databaseFile);
      const effectiveAnchorMs =
        diskLatestAutoMs ??
        cachedAnchorMs ??
        config.initialAnchorMs ??
        resolveInitialDatabaseAnchorMs(databaseFile, bootMs);
      cachedAnchorMs = effectiveAnchorMs;

      if (nowMs - effectiveAnchorMs < intervalMs) {
        return {
          status: "not-due",
          nextDueAtMs: effectiveAnchorMs + intervalMs,
        };
      }

      inFlight = true;
      let createdDir: string | undefined;
      try {
        const record = await createBackup({
          databaseFile,
          ...(config.blobDir !== undefined ? { blobDir: config.blobDir } : {}),
          kind: "auto",
          label: "scheduled",
          online: true,
          createdAt: new Date(nowMs).toISOString(),
        });
        createdDir = record.directory;
        verifyManagedBackup(record.directory);
        const pruned = pruneAutoBackups(databaseFile, {
          maxCount,
          maxAgeDays,
          now: nowMs,
        });
        cachedAnchorMs = nowMs;
        lastFailureAtMs = undefined;
        try {
          config.onBackupCreated?.(record, pruned.prunedBackupIds);
        } catch {
          // Observer errors must not fail a committed backup.
        }
        return {
          status: "created",
          backup: record,
          prunedBackupIds: pruned.prunedBackupIds,
        };
      } catch (error) {
        if (createdDir !== undefined) {
          const resolvedDir = resolve(createdDir);
          const metaPath = join(
            dirname(dirname(resolvedDir)),
            "index",
            `${basename(resolvedDir)}.json`,
          );
          rmSync(resolvedDir, { recursive: true, force: true });
          rmSync(metaPath, { force: true });
        }
        lastFailureAtMs = nowMs;
        try {
          config.onBackupError?.(error);
        } catch {
          // Observer errors must not crash the daemon loop.
        }
        return { status: "failed", error };
      } finally {
        inFlight = false;
      }
    },
  };
};

import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect, Fiber } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { runDaemonForever } from "../src/main.js";
import {
  createManagedBackup,
  listManagedBackups,
  restoreManagedBackup,
  verifyManagedBackup,
} from "../src/maintenance/backup-manager.js";
import {
  DEFAULT_AUTO_BACKUP_INTERVAL_MS,
  makeScheduledAutoBackupController,
} from "../src/maintenance/scheduled-auto-backup.js";
import { migrateUserDatabase } from "../src/maintenance/user-db-migrator.js";

const tempDirs: string[] = [];

const makeScratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(process.cwd(), `.tmp-auto-backup-${prefix}-`));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Scheduled periodic automated backups (#86)", () => {
  it("waits until interval elapses on a fresh DB, creates a verified online backup with blobs, and restores cleanly", async () => {
    const dir = makeScratchDir("cadence");
    const dbFile = join(dir, "arbor.db");
    const blobDir = join(dir, "arbor.db.blobs");
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    const blobPayload = Buffer.from("scheduled-backup-memory-blob", "utf8");
    const blobSha = createHash("sha256").update(blobPayload).digest("hex");
    mkdirSync(blobDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(blobDir, blobSha), blobPayload, { mode: 0o600 });

    const bootMs = Date.parse("2026-12-18T00:00:00.000Z");
    let currentMs = bootMs;

    const controller = makeScheduledAutoBackupController({
      databaseFile: dbFile,
      blobDir,
      intervalMs: DEFAULT_AUTO_BACKUP_INTERVAL_MS,
      initialAnchorMs: bootMs,
      now: () => currentMs,
    });

    const firstTick = await controller.poll();
    expect(firstTick.status).toBe("not-due");
    expect(listManagedBackups(dbFile)).toHaveLength(0);

    // Advance 12 hours (< 24h default cadence) — still not due
    currentMs = bootMs + 12 * 60 * 60 * 1000;
    const midTick = await controller.poll();
    expect(midTick.status).toBe("not-due");
    expect(listManagedBackups(dbFile)).toHaveLength(0);

    // Advance to 24 hours — due! Creates online auto backup and verifies it
    currentMs = bootMs + DEFAULT_AUTO_BACKUP_INTERVAL_MS;
    const dueTick = await controller.poll();
    expect(dueTick.status).toBe("created");
    if (dueTick.status !== "created") {
      throw new Error("Expected scheduled backup creation");
    }
    expect(dueTick.backup.kind).toBe("auto");
    expect(dueTick.backup.label).toBe("scheduled");
    expect(dueTick.backup.blobCount).toBe(1);
    expect(() => verifyManagedBackup(dueTick.backup.directory)).not.toThrow();

    // Restore the scheduled auto backup into a clean directory and verify DB + blob
    const restoreDir = join(dir, "restored");
    await restoreManagedBackup(dueTick.backup.directory, restoreDir);
    expect(
      readFileSync(join(restoreDir, "arbor.db.blobs", blobSha), "utf8"),
    ).toBe("scheduled-backup-memory-blob");
    const restoredDb = new DatabaseSync(join(restoreDir, "arbor.db"), {
      readOnly: true,
    });
    try {
      const row = restoredDb.prepare("PRAGMA user_version").get() as {
        user_version: number;
      };
      expect(row.user_version).toBeGreaterThanOrEqual(59);
    } finally {
      restoredDb.close();
    }
  }, 60_000);

  it("deduplicates across daemon restarts and triggers immediately when an existing DB is overdue", async () => {
    const dir = makeScratchDir("restart");
    const dbFile = join(dir, "arbor.db");
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    // Age the DB file mtime to 2 days ago (simulating a user opening Arbor the next day)
    const twoDaysAgoMs = Date.parse("2026-12-16T08:00:00.000Z");
    const nowMs = Date.parse("2026-12-18T09:00:00.000Z");
    const twoDaysAgoDate = new Date(twoDaysAgoMs);
    utimesSync(dbFile, twoDaysAgoDate, twoDaysAgoDate);

    const firstSession = makeScheduledAutoBackupController({
      databaseFile: dbFile,
      intervalMs: 24 * 60 * 60 * 1000,
      initialAnchorMs: twoDaysAgoMs,
      now: () => nowMs,
    });
    const overdueResult = await firstSession.poll();
    expect(overdueResult.status).toBe("created");
    expect(listManagedBackups(dbFile)).toHaveLength(1);

    // Simulate daemon restart 2 hours later: new controller reads existing auto backup from disk and skips
    const restartedSession = makeScheduledAutoBackupController({
      databaseFile: dbFile,
      intervalMs: 24 * 60 * 60 * 1000,
      now: () => nowMs + 2 * 60 * 60 * 1000,
    });
    const afterRestart = await restartedSession.poll();
    expect(afterRestart.status).toBe("not-due");
    expect(listManagedBackups(dbFile)).toHaveLength(1);
  }, 60_000);

  it("prunes excess scheduled auto backups (keeping 5 / 30d) while preserving manual backups", async () => {
    const dir = makeScratchDir("retention");
    const dbFile = join(dir, "arbor.db");
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    const manual = await createManagedBackup({
      databaseFile: dbFile,
      kind: "manual",
      label: "keep-forever",
      createdAt: "2026-08-01T00:00:00.000Z",
    });

    const baseMs = Date.parse("2026-12-10T00:00:00.000Z");
    let clockMs = baseMs;
    const controller = makeScheduledAutoBackupController({
      databaseFile: dbFile,
      intervalMs: 60_000,
      maxCount: 3,
      maxAgeDays: 30,
      initialAnchorMs: baseMs - 60_000,
      now: () => clockMs,
    });

    const createdIds: string[] = [];
    for (let step = 0; step < 5; step += 1) {
      clockMs = baseMs + step * 60_000;
      const res = await controller.poll();
      expect(res.status).toBe("created");
      if (res.status === "created") {
        createdIds.push(res.backup.backupId);
      }
    }

    const all = listManagedBackups(dbFile);
    const autos = all.filter((b) => b.kind === "auto");
    const manuals = all.filter((b) => b.kind === "manual");
    expect(manuals.map((b) => b.backupId)).toEqual([manual.backupId]);
    expect(autos).toHaveLength(3);
    expect(autos.map((b) => b.backupId).sort()).toEqual(
      createdIds.slice(-3).sort(),
    );
  }, 60_000);

  it("isolates transient backup errors with retry backoff without crashing", async () => {
    const dir = makeScratchDir("backoff");
    const dbFile = join(dir, "arbor.db");
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    let clockMs = 1_000_000;
    let shouldFail = true;
    const errors: unknown[] = [];

    const controller = makeScheduledAutoBackupController({
      databaseFile: dbFile,
      intervalMs: 10_000,
      retryBackoffMs: 5_000,
      initialAnchorMs: clockMs - 10_000,
      now: () => clockMs,
      createBackupFn: async (input) => {
        if (shouldFail) {
          throw new Error("ENOSPC: simulated disk full");
        }
        return createManagedBackup(input);
      },
      onBackupError: (err) => {
        errors.push(err);
      },
    });

    const failedTick = await controller.poll();
    expect(failedTick.status).toBe("failed");
    expect(errors).toHaveLength(1);

    // Within retryBackoffMs (2s < 5s), skips without hammering disk
    clockMs += 2_000;
    const backoffTick = await controller.poll();
    expect(backoffTick).toEqual({ status: "skipped", reason: "backoff" });
    expect(errors).toHaveLength(1);

    // After backoff clears and disk recovers, next poll creates backup cleanly
    shouldFail = false;
    clockMs += 4_000;
    const recoveredTick = await controller.poll();
    expect(recoveredTick.status).toBe("created");
    expect(listManagedBackups(dbFile)).toHaveLength(1);
  }, 60_000);

  it("runs automatically inside runDaemonForever periodic loop", async () => {
    const dir = makeScratchDir("daemon-loop");
    const dbFile = join(dir, "arbor.db");
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    const layer = buildSingleWorkspaceLayer({
      databaseFile: dbFile,
      processExecutionMode: "Disabled",
    });

    let resolveCreated: (() => void) | undefined;
    const createdSignal = new Promise<void>((resolvePromise) => {
      resolveCreated = resolvePromise;
    });

    const program = Effect.scoped(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkScoped(
          runDaemonForever({
            databaseFile: dbFile,
            tickIntervalMs: 50,
            autoBackup: {
              enabled: true,
              intervalMs: 50,
              initialAnchorMs: Date.now() - 1_000,
              onBackupCreated: () => {
                resolveCreated?.();
              },
            },
          }),
        );
        yield* Effect.promise(() =>
          Promise.race([
            createdSignal,
            new Promise<void>((_, reject) =>
              setTimeout(
                () =>
                  reject(
                    new Error("Timed out waiting for scheduled auto-backup"),
                  ),
                20_000,
              ),
            ),
          ]),
        );
        yield* Fiber.interrupt(fiber);
      }),
    ).pipe(Effect.provide(layer));

    await Effect.runPromise(program);

    const backups = listManagedBackups(dbFile).filter((b) => b.kind === "auto");
    expect(backups.length).toBeGreaterThanOrEqual(1);
    const latest = backups[0];
    expect(latest).toBeDefined();
    if (latest !== undefined) {
      expect(() => verifyManagedBackup(latest.directory)).not.toThrow();
    }
  }, 60_000);
});

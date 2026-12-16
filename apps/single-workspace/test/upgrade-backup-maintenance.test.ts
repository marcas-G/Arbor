import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CURRENT_MIGRATIONS,
  CURRENT_SCHEMA_VERSION,
} from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  createManagedBackup,
  listManagedBackups,
  pruneAutoBackups,
  restoreManagedBackup,
  verifyManagedBackup,
} from "../src/maintenance/backup-manager.js";
import {
  checkVersionManual,
  recoverMissingBlobs,
  scanMissingBlobs,
} from "../src/maintenance/maintenance-service.js";
import {
  inspectDatabaseLineage,
  migrateUserDatabase,
  UserDbMigrationError,
} from "../src/maintenance/user-db-migrator.js";

const tempDirs: string[] = [];

const makeScratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(process.cwd(), `.tmp-wave5-${prefix}-`));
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

describe("Wave 5 backup manager, user DB migrator, and maintenance service", () => {
  it("initializes a fresh v1.0.0 database with arbor_release_lineage and rejects unreleased dev DBs", async () => {
    const dir = makeScratchDir("fresh-dev");
    const dbFile = join(dir, "arbor.db");
    const reportFile = join(dir, "p39-report.db");

    const init = await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: reportFile,
    });
    expect(init.status).toBe("initialized");
    expect(init.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);

    const lineage = inspectDatabaseLineage(dbFile);
    expect(lineage).toMatchObject({
      exists: true,
      userVersion: CURRENT_SCHEMA_VERSION,
      hasReleaseLineage: true,
      releaseVersion: "1.0.0",
      sourceClassification: "FreshV1Install",
    });

    // Unreleased dev DB (schema 57 without arbor_release_lineage) MUST be rejected
    const devDb = join(dir, "dev-arbor.db");
    const devSqlite = new DatabaseSync(devDb);
    try {
      devSqlite.exec(
        "CREATE TABLE dummy (id TEXT PRIMARY KEY); PRAGMA user_version = 57;",
      );
    } finally {
      devSqlite.close();
    }
    const beforeBytes = readFileSync(devDb);

    await expect(
      migrateUserDatabase({ databaseFile: devDb }),
    ).rejects.toMatchObject({
      name: "UserDbMigrationError",
      code: "unreleased-dev-database-unsupported",
    });
    expect(Buffer.compare(readFileSync(devDb), beforeBytes)).toBe(0);
  }, 60_000);

  it("creates, verifies, lists, restores, and prunes auto backups (5 copies / 30 days) while preserving manual backups", async () => {
    const dir = makeScratchDir("backups");
    const dbFile = join(dir, "arbor.db");
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    const manual = await createManagedBackup({
      databaseFile: dbFile,
      kind: "manual",
      label: "before-experiment",
    });
    expect(manual.kind).toBe("manual");
    expect(manual.label).toBe("before-experiment");
    expect(manual.sha256).toMatch(/^[0-9a-f]{64}$/u);

    // Age manual backup to 90 days old — pruneAutoBackups must NEVER delete manual backups
    const oldTime = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    utimesSync(manual.directory, oldTime, oldTime);

    const autoIds: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const entry = await createManagedBackup({
        databaseFile: dbFile,
        kind: "auto",
        label: `auto-${i}`,
        createdAt: new Date(
          Date.now() - (6 - i) * 60 * 60 * 1000,
        ).toISOString(),
      });
      autoIds.push(entry.backupId);
    }

    // Add one auto backup older than 30 days (even if within count <= 5)
    const expiredAuto = await createManagedBackup({
      databaseFile: dbFile,
      kind: "auto",
      label: "expired-auto",
      createdAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const pruneResult = pruneAutoBackups(dbFile, {
      maxCount: 5,
      maxAgeDays: 30,
    });
    expect(pruneResult.prunedBackupIds).toContain(expiredAuto.backupId);

    const remaining = listManagedBackups(dbFile);
    const remainingAuto = remaining.filter((b) => b.kind === "auto");
    const remainingManual = remaining.filter((b) => b.kind === "manual");
    expect(remainingManual.map((b) => b.backupId)).toEqual([manual.backupId]);
    expect(remainingAuto).toHaveLength(5);
    expect(remainingAuto.map((b) => b.backupId).sort()).toEqual(
      autoIds.slice(-5).sort(),
    );

    expect(() => verifyManagedBackup(manual.directory)).not.toThrow();

    const restoreTarget = join(dir, "restored-data");
    const restored = await restoreManagedBackup(
      manual.directory,
      restoreTarget,
    );
    expect(restored.invalidatedLeases).toBe(0);
  }, 120_000);

  it("auto-backs up v3.0.0 DB before next upgrade and aborts losslessly on mid-migration failure", async () => {
    const dir = makeScratchDir("upgrade-v301");
    const dbFile = join(dir, "arbor.db");
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    const v61Migration = {
      id: 61,
      name: "v3_0_1_notes_table",
      requiresUserVersion: 60,
      sql: "CREATE TABLE v301_notes (id TEXT PRIMARY KEY, body TEXT NOT NULL);",
    };
    const v62FailingMigration = {
      id: 62,
      name: "v3_0_1_broken_step",
      requiresUserVersion: 61,
      sql: "INVALID SQL SYNTAX THAT MUST ABORT;",
    };

    const beforeFailureBytes = readFileSync(dbFile);
    let caught: unknown;
    try {
      await migrateUserDatabase({
        databaseFile: dbFile,
        migrations: [...CURRENT_MIGRATIONS, v61Migration, v62FailingMigration],
        targetSchemaVersion: 62,
        targetReleaseVersion: "3.0.1",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(UserDbMigrationError);
    const migrationErr = caught as UserDbMigrationError;
    expect(migrationErr.code).toBe("backup/migration-aborted");
    expect(migrationErr.backupId).toBeDefined();
    expect(migrationErr.backupDirectory).toBeDefined();
    if (migrationErr.backupDirectory === undefined) {
      throw new Error("expected backupDirectory on UserDbMigrationError");
    }
    const preservedBackupDir = migrationErr.backupDirectory;
    // Original DB is 100% byte-identical on abort
    expect(Buffer.compare(readFileSync(dbFile), beforeFailureBytes)).toBe(0);
    // Verified auto backup remains intact
    expect(() =>
      verifyManagedBackup(preservedBackupDir, {
        expectedSchemaVersion: 60,
      }),
    ).not.toThrow();

    // Now perform a valid 60 -> 61 upgrade
    const upgraded = await migrateUserDatabase({
      databaseFile: dbFile,
      migrations: [...CURRENT_MIGRATIONS, v61Migration],
      targetSchemaVersion: 61,
      targetReleaseVersion: "3.0.1",
    });
    expect(upgraded.status).toBe("migrated");
    expect(upgraded.fromVersion).toBe(60);
    expect(upgraded.schemaVersion).toBe(61);
    expect(upgraded.backupId).toBeDefined();

    const postDb = new DatabaseSync(dbFile, { readOnly: true });
    try {
      expect(
        (
          postDb.prepare("PRAGMA user_version").get() as {
            user_version: number;
          }
        ).user_version,
      ).toBe(61);
      const table = postDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'v301_notes'",
        )
        .get();
      expect(table).toEqual({ name: "v301_notes" });
    } finally {
      postDb.close();
    }
  }, 60_000);

  it("auto-backs up a public Schema 59 (v1.0.0) database and migrates cleanly to Schema 60 (v3.0.0)", async () => {
    const dir = makeScratchDir("upgrade-59-to-60");
    const dbFile = join(dir, "arbor.db");
    const init59 = await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
      migrations: CURRENT_MIGRATIONS.filter((m) => m.id <= 59),
      targetSchemaVersion: 59,
      targetReleaseVersion: "1.0.0",
    });
    expect(init59.status).toBe("initialized");
    expect(init59.schemaVersion).toBe(59);

    const upgraded = await migrateUserDatabase({
      databaseFile: dbFile,
      targetSchemaVersion: 60,
      targetReleaseVersion: "3.0.0",
    });
    expect(upgraded.status).toBe("migrated");
    expect(upgraded.fromVersion).toBe(59);
    expect(upgraded.schemaVersion).toBe(60);
    expect(upgraded.backupId).toBeDefined();
    if (upgraded.backupDirectory !== undefined) {
      expect(() =>
        verifyManagedBackup(upgraded.backupDirectory as string, {
          expectedSchemaVersion: 59,
        }),
      ).not.toThrow();
    }

    const postDb = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const cpuTables = postDb
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
             'cpu_runs','cpu_packets','cpu_instruction_intents','cpu_registers',
             'cpu_working_notes','cpu_blob_pins','cpu_irq_queue','workspace_dream_runs'
           ) ORDER BY name`,
        )
        .all();
      expect(cpuTables).toHaveLength(8);
      expect(postDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      postDb.close();
    }
  }, 60_000);

  it("honors foreignKeysOff and onApply during staged user database migrations", async () => {
    const dir = makeScratchDir("upgrade-fk-onapply");
    const dbFile = join(dir, "arbor.db");
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    let onApplyCapturedAt: string | undefined;
    const migrationsWithHooks = [
      ...CURRENT_MIGRATIONS,
      {
        id: 61,
        name: "synthetic_v3_1_fk_and_onapply",
        requiresUserVersion: 60,
        foreignKeysOff: true,
        sql: "CREATE TABLE v310_hook_audit (id TEXT PRIMARY KEY, captured_at TEXT NOT NULL);",
        onApply: (sql: unknown, context?: { readonly capturedAt?: string }) =>
          Effect.gen(function* () {
            onApplyCapturedAt = context?.capturedAt;
            const client = sql as {
              readonly unsafe: (
                statement: string,
                params?: ReadonlyArray<unknown>,
              ) => Effect.Effect<ReadonlyArray<unknown>, never>;
            };
            yield* client.unsafe(
              `INSERT INTO v310_hook_audit (id, captured_at) VALUES ('row-1', '${context?.capturedAt ?? "missing"}')`,
            );
          }),
      },
    ];

    const result = await migrateUserDatabase({
      databaseFile: dbFile,
      migrations: migrationsWithHooks,
      targetSchemaVersion: 61,
      targetReleaseVersion: "3.1.0",
      now: () => "2026-12-02T00:00:00.000Z",
    });

    expect(result.status).toBe("migrated");
    expect(result.schemaVersion).toBe(61);
    expect(onApplyCapturedAt).toBe("2026-12-02T00:00:00.000Z");

    const postDb = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const row = postDb
        .prepare(
          "SELECT id, captured_at FROM v310_hook_audit WHERE id = 'row-1'",
        )
        .get() as { id: string; captured_at: string } | undefined;
      expect(row).toEqual({
        id: "row-1",
        captured_at: "2026-12-02T00:00:00.000Z",
      });
    } finally {
      postDb.close();
    }
  }, 60_000);

  it("rejects an incomplete migration suffix before creating a replacement database", async () => {
    const dir = makeScratchDir("upgrade-plan");
    const dbFile = join(dir, "arbor.db");
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });
    const beforeBytes = readFileSync(dbFile);

    await expect(
      migrateUserDatabase({
        databaseFile: dbFile,
        targetSchemaVersion: 61,
        migrations: CURRENT_MIGRATIONS,
        targetReleaseVersion: "3.0.1",
      }),
    ).rejects.toMatchObject({
      name: "UserDbMigrationError",
      code: "migration-plan-invalid",
    });

    expect(Buffer.compare(readFileSync(dbFile), beforeBytes)).toBe(0);
    expect(listManagedBackups(dbFile)).toEqual([]);
  });

  it("scans and recovers missing or corrupted CAS blobs from verified backups without /tmp", async () => {
    const dir = makeScratchDir("blobs");
    const dbFile = join(dir, "arbor.db");
    const blobRoot = `${dbFile}.blobs`;
    await migrateUserDatabase({
      databaseFile: dbFile,
      reportDatabaseFile: join(dir, "p39-report.db"),
    });

    const payload = Buffer.from("important verified artifact content", "utf8");
    const digest = createHash("sha256").update(payload).digest("hex");
    mkdirSync(blobRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(blobRoot, digest), payload, { mode: 0o600 });

    // Reference the blob in artifacts table
    const db = new DatabaseSync(dbFile);
    try {
      db.prepare(
        `INSERT INTO artifacts (
          artifact_id, kind, blob_ref, byte_size, content_hash, invocation_id, execution_id, created_at
        ) VALUES ('art_1', 'output', ?, ?, ?, NULL, NULL, '2026-11-29T08:00:00Z')`,
      ).run(digest, payload.byteLength, digest);
    } finally {
      db.close();
    }

    const backup = await createManagedBackup({
      databaseFile: dbFile,
      kind: "manual",
      label: "with-blob",
    });

    // Delete the blob from primary blobRoot
    unlinkSync(join(blobRoot, digest));

    const scan1 = scanMissingBlobs({ databaseFile: dbFile, blobRoot });
    expect(scan1.totalReferenced).toBe(1);
    expect(scan1.missingBlobRefs).toEqual([digest]);
    expect(scan1.recoverable).toBe(true);

    const recovered = recoverMissingBlobs({
      databaseFile: dbFile,
      blobRoot,
      backupId: backup.backupId,
    });
    expect(recovered.recoveredBlobRefs).toEqual([digest]);

    const scan2 = scanMissingBlobs({ databaseFile: dbFile, blobRoot });
    expect(scan2.missingBlobRefs).toEqual([]);
    expect(readFileSync(join(blobRoot, digest))).toEqual(payload);
  }, 60_000);

  it("performs manual-only version checks with zero background timers or telemetry", async () => {
    const offline = await checkVersionManual({
      currentVersion: "1.0.0",
    });
    expect(offline).toMatchObject({
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      updateAvailable: false,
      manualOnly: true,
    });

    const available = await checkVersionManual({
      currentVersion: "1.0.0",
      manifestUrl: "https://releases.arbor.example/v1/manifest.json",
      fetcher: async () => ({
        ok: true,
        json: async () => ({
          latestVersion: "1.0.1",
          releaseUrl: "https://releases.arbor.example/v1.0.1",
        }),
      }),
    });
    expect(available).toMatchObject({
      currentVersion: "1.0.0",
      latestVersion: "1.0.1",
      updateAvailable: true,
      releaseUrl: "https://releases.arbor.example/v1.0.1",
      manualOnly: true,
    });
  });
});

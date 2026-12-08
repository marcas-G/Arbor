import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import {
  CURRENT_MIGRATIONS,
  CURRENT_SCHEMA_VERSION,
  type MigrationFile,
  runMigrations,
  runV39SqliteMaintenance,
  layer as sqliteLayer,
  V38_MIGRATIONS,
} from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import {
  createManagedBackup,
  pruneAutoBackups,
  verifyManagedBackup,
} from "./backup-manager.js";
import { withMaintenance } from "./user-data-backup.js";

export const PUBLIC_RELEASE_BASELINE_SCHEMA_VERSION = 59 as const;

export type UserDbMigrationErrorCode =
  | "unreleased-dev-database-unsupported"
  | "database-newer-than-binary"
  | "migration-plan-invalid"
  | "backup/migration-aborted";

export class UserDbMigrationError extends Error {
  readonly code: UserDbMigrationErrorCode;
  readonly fromVersion?: number;
  readonly targetSchemaVersion?: number;
  readonly backupId?: string;
  readonly backupDirectory?: string;
  readonly recoveryGuidance: {
    readonly en: string;
    readonly "zh-CN": string;
  };

  constructor(
    code: UserDbMigrationErrorCode,
    details: {
      readonly message: string;
      readonly fromVersion?: number;
      readonly targetSchemaVersion?: number;
      readonly backupId?: string;
      readonly backupDirectory?: string;
      readonly recoveryGuidance: {
        readonly en: string;
        readonly "zh-CN": string;
      };
      readonly cause?: unknown;
    },
  ) {
    super(details.message, { cause: details.cause });
    this.name = "UserDbMigrationError";
    this.code = code;
    if (details.fromVersion !== undefined) {
      this.fromVersion = details.fromVersion;
    }
    if (details.targetSchemaVersion !== undefined) {
      this.targetSchemaVersion = details.targetSchemaVersion;
    }
    if (details.backupId !== undefined) {
      this.backupId = details.backupId;
    }
    if (details.backupDirectory !== undefined) {
      this.backupDirectory = details.backupDirectory;
    }
    this.recoveryGuidance = details.recoveryGuidance;
  }
}

export interface DatabaseLineageInspection {
  readonly exists: boolean;
  readonly userVersion: number;
  readonly hasReleaseLineage: boolean;
  readonly releaseVersion?: string;
  readonly baselineSchemaVersion?: number;
  readonly establishedAt?: string;
  readonly sourceClassification?: string;
}

export interface MigrateUserDatabaseOptions {
  readonly databaseFile: string;
  readonly blobDir?: string;
  readonly reportDatabaseFile?: string;
  readonly migrations?: ReadonlyArray<MigrationFile>;
  readonly targetSchemaVersion?: number;
  readonly targetReleaseVersion?: string;
  readonly now?: () => string;
  readonly maxAutoBackups?: number;
  readonly maxAutoBackupAgeDays?: number;
  readonly beforeApplyMigration?: (migration: MigrationFile) => void;
}

export interface MigrateUserDatabaseResult {
  readonly status: "initialized" | "up-to-date" | "migrated";
  readonly fromVersion: number;
  readonly schemaVersion: number;
  readonly releaseVersion: string;
  readonly migratedSteps: number;
  readonly backupId?: string;
  readonly backupDirectory?: string;
}

const syncDirectory = (dir: string): void => {
  const fd = openSync(dir, 0);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

export const inspectDatabaseLineage = (
  databaseFile: string,
): DatabaseLineageInspection => {
  const target = resolve(databaseFile);
  if (!existsSync(target)) {
    return {
      exists: false,
      userVersion: 0,
      hasReleaseLineage: false,
    };
  }
  const db = new DatabaseSync(target, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  try {
    const versionRow = db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    const userVersion = Number(versionRow?.user_version ?? 0);
    const hasTable =
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'arbor_release_lineage' LIMIT 1",
        )
        .get() !== undefined;
    if (!hasTable) {
      return {
        exists: true,
        userVersion,
        hasReleaseLineage: false,
      };
    }
    const row = db
      .prepare(
        "SELECT release_version, baseline_schema_version, established_at, source_classification FROM arbor_release_lineage WHERE lineage_id = 1",
      )
      .get() as
      | {
          release_version: string;
          baseline_schema_version: number;
          established_at: string;
          source_classification: string;
        }
      | undefined;
    if (row === undefined) {
      return {
        exists: true,
        userVersion,
        hasReleaseLineage: false,
      };
    }
    return {
      exists: true,
      userVersion,
      hasReleaseLineage: true,
      releaseVersion: row.release_version,
      baselineSchemaVersion: Number(row.baseline_schema_version),
      establishedAt: row.established_at,
      sourceClassification: row.source_classification,
    };
  } finally {
    db.close();
  }
};

const stampFreshLineage = (
  databaseFile: string,
  releaseVersion: string,
  schemaVersion: number,
  establishedAt: string,
): void => {
  const db = new DatabaseSync(databaseFile);
  db.exec("PRAGMA busy_timeout = 5000;");
  try {
    db.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
    db.prepare(
      `INSERT INTO arbor_release_lineage (
        lineage_id, release_version, baseline_schema_version, established_at, source_classification
      ) VALUES (1, ?, ?, ?, 'FreshV1Install')
      ON CONFLICT(lineage_id) DO NOTHING`,
    ).run(releaseVersion, schemaVersion, establishedAt);
    db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
};

const initializeFreshDatabase = async (input: {
  readonly databaseFile: string;
  readonly reportDatabaseFile: string;
  readonly migrations: ReadonlyArray<MigrationFile>;
  readonly targetSchemaVersion: number;
  readonly targetReleaseVersion: string;
  readonly establishedAt: string;
}): Promise<MigrateUserDatabaseResult> => {
  const dir = dirname(input.databaseFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stagingDb = join(dir, `.pending-init-${randomUUID()}.db`);
  const reportDb = input.reportDatabaseFile;
  closeSync(openSync(stagingDb, "wx", 0o600));

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          runMigrations(V38_MIGRATIONS),
          sqliteLayer({ filename: stagingDb }),
        ),
      ),
    );
    await Effect.runPromise(
      runV39SqliteMaintenance({
        primaryFilename: stagingDb,
        sidecarFilename: reportDb,
        protectedStoreFilenames: [],
      }),
    );
    const suffix = input.migrations.filter(
      (m) => m.id >= 40 && m.id <= input.targetSchemaVersion,
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          runMigrations(suffix, { allowOfflineOnly: true }),
          sqliteLayer({ filename: stagingDb }),
        ),
      ),
    );
    stampFreshLineage(
      stagingDb,
      input.targetReleaseVersion,
      input.targetSchemaVersion,
      input.establishedAt,
    );
    renameSync(stagingDb, input.databaseFile);
    syncDirectory(dir);
    return {
      status: "initialized",
      fromVersion: 0,
      schemaVersion: input.targetSchemaVersion,
      releaseVersion: input.targetReleaseVersion,
      migratedSteps: input.targetSchemaVersion,
    };
  } catch (cause) {
    rmSync(stagingDb, { force: true });
    rmSync(`${stagingDb}-wal`, { force: true });
    rmSync(`${stagingDb}-shm`, { force: true });
    throw cause;
  }
};

const applyStagedMigrations = async (input: {
  readonly databaseFile: string;
  readonly pending: ReadonlyArray<MigrationFile>;
  readonly targetReleaseVersion: string;
  readonly now: string;
  readonly beforeApplyMigration?: (migration: MigrationFile) => void;
}): Promise<void> => {
  const dir = dirname(input.databaseFile);
  const stagingDb = join(dir, `.pending-migrate-${randomUUID()}.db`);
  try {
    const source = new DatabaseSync(input.databaseFile, { readOnly: true });
    source.exec("PRAGMA busy_timeout = 5000;");
    try {
      await backup(source, stagingDb);
    } finally {
      source.close();
    }

    for (const migration of input.pending) {
      input.beforeApplyMigration?.(migration);
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            runMigrations([migration], {
              allowOfflineOnly: true,
              migrationContext: { capturedAt: input.now },
            }),
            sqliteLayer({ filename: stagingDb }),
          ),
        ),
      );
    }

    const db = new DatabaseSync(stagingDb);
    db.exec("PRAGMA busy_timeout = 5000;");
    try {
      db.exec(
        "PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE",
      );
      db.prepare(
        `UPDATE arbor_release_lineage
            SET release_version = ?
          WHERE lineage_id = 1`,
      ).run(input.targetReleaseVersion);
      if (
        db
          .prepare("PRAGMA integrity_check")
          .all()
          .some((row) => row.integrity_check !== "ok") ||
        db.prepare("PRAGMA foreign_key_check").all().length !== 0
      ) {
        throw new Error(
          "post-migration integrity_check or foreign_key_check failed",
        );
      }
      db.exec("COMMIT");
      const finalVersion = Number(
        (db.prepare("PRAGMA user_version").get() as { user_version: number })
          .user_version,
      );
      const expectedVersion = input.pending.at(-1)?.id ?? Number.NaN;
      if (finalVersion !== expectedVersion) {
        throw new Error(
          `staged migration ended at schema ${finalVersion}, expected ${expectedVersion}`,
        );
      }
    } catch (cause) {
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure before discarding staging file.
      }
      throw cause;
    } finally {
      db.close();
    }

    const fd = openSync(stagingDb, 0);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(stagingDb, input.databaseFile);
    rmSync(`${input.databaseFile}-wal`, { force: true });
    rmSync(`${input.databaseFile}-shm`, { force: true });
    syncDirectory(dir);
  } finally {
    rmSync(stagingDb, { force: true });
    rmSync(`${stagingDb}-wal`, { force: true });
    rmSync(`${stagingDb}-shm`, { force: true });
  }
};

export const migrateUserDatabase = async (
  options: MigrateUserDatabaseOptions,
): Promise<MigrateUserDatabaseResult> => {
  const databaseFile = resolve(options.databaseFile);
  const migrations = options.migrations ?? CURRENT_MIGRATIONS;
  const targetSchemaVersion =
    options.targetSchemaVersion ?? CURRENT_SCHEMA_VERSION;
  const targetReleaseVersion = options.targetReleaseVersion ?? "1.0.0";
  const now = options.now?.() ?? new Date().toISOString();

  const inspection = inspectDatabaseLineage(databaseFile);
  if (!inspection.exists || inspection.userVersion === 0) {
    return initializeFreshDatabase({
      databaseFile,
      reportDatabaseFile:
        options.reportDatabaseFile ??
        `${databaseFile}.initialization-report.db`,
      migrations,
      targetSchemaVersion,
      targetReleaseVersion,
      establishedAt: now,
    });
  }

  if (!inspection.hasReleaseLineage) {
    throw new UserDbMigrationError("unreleased-dev-database-unsupported", {
      message: `Database at ${databaseFile} (schema ${inspection.userVersion}) lacks v1.0.0 arbor_release_lineage and cannot be auto-upgraded.`,
      fromVersion: inspection.userVersion,
      targetSchemaVersion,
      recoveryGuidance: {
        en: "Unreleased development databases are unsupported for public v1.0.0 upgrades. Export needed files and initialize a fresh v1.0.0 data directory.",
        "zh-CN":
          "未公开发布的开发期数据库不支持直接升级至 v1.0.0；请先导出所需文件后使用全新的 v1.0.0 数据目录启动。",
      },
    });
  }

  if (
    inspection.baselineSchemaVersion === undefined ||
    inspection.baselineSchemaVersion < PUBLIC_RELEASE_BASELINE_SCHEMA_VERSION ||
    inspection.baselineSchemaVersion > inspection.userVersion
  ) {
    throw new UserDbMigrationError("migration-plan-invalid", {
      message: `Database release lineage is inconsistent with schema ${inspection.userVersion}.`,
      fromVersion: inspection.userVersion,
      targetSchemaVersion,
      recoveryGuidance: {
        en: "The database release marker is inconsistent. Keep the database unchanged and restore a verified backup or initialize a fresh Arbor data directory.",
        "zh-CN":
          "数据库发布标记与当前 schema 不一致。请保留数据库原样，恢复已校验的备份，或初始化全新的 Arbor 数据目录。",
      },
    });
  }

  if (inspection.userVersion > targetSchemaVersion) {
    throw new UserDbMigrationError("database-newer-than-binary", {
      message: `Database schema ${inspection.userVersion} is newer than supported target schema ${targetSchemaVersion}.`,
      fromVersion: inspection.userVersion,
      targetSchemaVersion,
      recoveryGuidance: {
        en: "Upgrade Arbor to a newer release before opening this database.",
        "zh-CN":
          "当前数据库版本高于此 Arbor 程序版本，请先升级 Arbor 后再打开。",
      },
    });
  }

  if (inspection.userVersion === targetSchemaVersion) {
    return {
      status: "up-to-date",
      fromVersion: inspection.userVersion,
      schemaVersion: inspection.userVersion,
      releaseVersion: inspection.releaseVersion ?? targetReleaseVersion,
      migratedSteps: 0,
    };
  }

  const pending = migrations
    .filter((m) => m.id > inspection.userVersion && m.id <= targetSchemaVersion)
    .sort((left, right) => left.id - right.id);
  let expectedMigrationId = inspection.userVersion + 1;
  for (const migration of pending) {
    if (migration.id !== expectedMigrationId) {
      throw new UserDbMigrationError("migration-plan-invalid", {
        message: `Migration plan skips schema ${expectedMigrationId} before reaching ${targetSchemaVersion}.`,
        fromVersion: inspection.userVersion,
        targetSchemaVersion,
        recoveryGuidance: {
          en: "This Arbor binary does not contain a contiguous migration path. Keep the database unchanged and install a compatible release.",
          "zh-CN":
            "此 Arbor 程序缺少连续的数据库升级路径。请保留数据库原样并安装包含完整迁移路径的兼容版本。",
        },
      });
    }
    expectedMigrationId += 1;
  }
  if (expectedMigrationId - 1 !== targetSchemaVersion) {
    throw new UserDbMigrationError("migration-plan-invalid", {
      message: `Migration plan ended at schema ${expectedMigrationId - 1}, expected ${targetSchemaVersion}.`,
      fromVersion: inspection.userVersion,
      targetSchemaVersion,
      recoveryGuidance: {
        en: "This Arbor binary does not contain the requested migration target. Keep the database unchanged and install a compatible release.",
        "zh-CN":
          "此 Arbor 程序没有到达目标 schema 的完整迁移计划。请保留数据库原样并安装兼容版本。",
      },
    });
  }

  let backupRecord: Awaited<ReturnType<typeof createManagedBackup>> | undefined;
  try {
    await withMaintenance(databaseFile, async () => {
      const createdBackup = await createManagedBackup({
        databaseFile,
        ...(options.blobDir !== undefined ? { blobDir: options.blobDir } : {}),
        kind: "auto",
        fromVersion:
          inspection.releaseVersion ?? String(inspection.userVersion),
        expectedSchemaVersion: inspection.userVersion,
        label: `pre-upgrade-s${inspection.userVersion}-to-s${targetSchemaVersion}`,
        createdAt: now,
        online: true,
      });
      backupRecord = createdBackup;
      verifyManagedBackup(createdBackup.directory, {
        expectedSchemaVersion: inspection.userVersion,
      });
      pruneAutoBackups(databaseFile, {
        maxCount: options.maxAutoBackups ?? 5,
        maxAgeDays: options.maxAutoBackupAgeDays ?? 30,
      });
      await applyStagedMigrations({
        databaseFile,
        pending,
        targetReleaseVersion,
        now,
        ...(options.beforeApplyMigration !== undefined
          ? { beforeApplyMigration: options.beforeApplyMigration }
          : {}),
      });
    });
  } catch (cause) {
    if (backupRecord !== undefined) {
      throw new UserDbMigrationError("backup/migration-aborted", {
        message: `Database migration aborted safely; original database and backup ${backupRecord.backupId} were preserved.`,
        fromVersion: inspection.userVersion,
        targetSchemaVersion,
        backupId: backupRecord.backupId,
        backupDirectory: backupRecord.directory,
        cause,
        recoveryGuidance: {
          en: `Migration failed and aborted losslessly. Original database is unchanged and verified backup ${backupRecord.backupId} is preserved at ${backupRecord.directory}.`,
          "zh-CN": `数据库升级已安全中止，原数据库保持不变，已校验备份 ${backupRecord.backupId} 保留在 ${backupRecord.directory}。`,
        },
      });
    }
    throw cause;
  }
  if (backupRecord === undefined) {
    throw new UserDbMigrationError("backup/migration-aborted", {
      message: "Pre-upgrade backup did not complete.",
      fromVersion: inspection.userVersion,
      targetSchemaVersion,
      recoveryGuidance: {
        en: "Pre-upgrade backup did not complete; original database was left unchanged.",
        "zh-CN": "升级前备份未完成，原数据库保持不变。",
      },
    });
  }

  return {
    status: "migrated",
    fromVersion: inspection.userVersion,
    schemaVersion: targetSchemaVersion,
    releaseVersion: targetReleaseVersion,
    migratedSteps: pending.length,
    backupId: backupRecord.backupId,
    backupDirectory: backupRecord.directory,
  };
};

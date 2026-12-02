import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createV39PrivateTestFile,
  makeV39PrivateTestDirectory,
  removeV39PrivateTestDirectory,
  windowsTestEnvironment,
} from "../../../tests/support/windows-deployment-qualification.js";
import {
  databaseWriterLockFilename,
  preparePrimaryDatabasePath,
  sameOperatingSystemIdentity,
  validateProtectedDirectory,
  validateProtectedFile,
} from "../src/database-writer-lock.js";
import {
  readV39BlockReports,
  requireV39RuntimeSchema,
  V39_REPORT_DATABASE_DDL,
  validateMigrationPrefix,
  writeV39BlockReportAndReadBack,
} from "../src/maintenance.js";
import { splitStatements } from "../src/migrate.js";
import * as migrations from "../src/migrations.js";
import {
  validateReportSidecarDatabase,
  validateReportSidecarPath,
} from "../src/report-database.js";
import { validateWindowsProtectedPaths } from "../src/windows-security.js";
import {
  addEveryoneWriterAce,
  createMaintenanceClientRunner,
  crossPlatformPathQualificationAvailable,
  executorWithScriptTransform,
  getReconciliationMigration,
  inheritedTempQualificationAvailable,
  windowsAclQualificationReady,
  withClient,
} from "./reality-proof-migration-support.js";

const runner = createMaintenanceClientRunner();

beforeAll(() => runner.prepareTemplate(), 120_000);
afterAll(() => runner.cleanupTemplate());

describe("migration module boundary", () => {
  it("defines one isolated 0039 migration without registering a -only runtime", async () => {
    const migration = getReconciliationMigration();
    expect(migration, "P39 migration module is missing").toBeDefined();
    if (!migration) return;
    expect(migration.id).toBe(39);
    expect(migration.name).toBe("ah7_reconciliation_attempts");
    expect(migrations.V36_MIGRATIONS.map(({ id }) => id).at(-1)).toBe(36);
    const maintenanceMigrations = migrations.V39_MAINTENANCE_MIGRATIONS;
    expect(maintenanceMigrations.map(({ id }) => id)).toEqual([37, 38, 39]);
    expect(Object.isFrozen(maintenanceMigrations)).toBe(true);
    expect(Object.isFrozen(migration)).toBe(true);
    for (const approved of maintenanceMigrations) {
      const pin = migrations.V39_MAINTENANCE_MIGRATION_MANIFEST[approved.id];
      expect(Object.isFrozen(pin)).toBe(true);
      expect(pin).toEqual({
        name: approved.name,
        sha256: sha256Hex(approved.sql),
      });
    }
  });

  it("keeps the operator sidecar report immutable and rejects replacement", async () => {
    const result = await withClient(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        for (const statement of splitStatements(V39_REPORT_DATABASE_DDL)) {
          yield* sql.unsafe(statement);
        }
        const databaseFingerprint = "f".repeat(64);
        const body = JSON.stringify({
          schema: "p39-migration-block-report/v1",
          kind: "LegacyActiveNotAdmitted",
          observedUserVersion: 36,
          targetUserVersion: 39,
          databaseFingerprint,
          blockerStateFingerprint: "a".repeat(64),
          blockedInvocationIds: ["tin_legacy"],
        });
        const report = {
          reportKey: sha256Hex(
            JSON.stringify({
              schema: "p39-migration-block-report/v1",
              targetUserVersion: 39,
              databaseFingerprint,
            }),
          ),
          contentHash: sha256Hex(body),
          reportJson: body,
          observedUserVersion: 36,
          targetUserVersion: 39 as const,
          databaseFingerprint,
          blockedInvocationIds: ["tin_legacy"],
          blockerStateFingerprint: "a".repeat(64),
        };
        const stored = yield* writeV39BlockReportAndReadBack(report);
        const duplicate = yield* writeV39BlockReportAndReadBack(report);
        const update = yield* Effect.exit(
          sql.unsafe(
            "UPDATE p39_migration_block_reports SET report_json = '{}' WHERE report_key = ?",
            [report.reportKey],
          ),
        );
        const remove = yield* Effect.exit(
          sql.unsafe(
            "DELETE FROM p39_migration_block_reports WHERE report_key = ?",
            [report.reportKey],
          ),
        );
        const rows = yield* sql.unsafe<{ report_key: string }>(
          "SELECT report_key FROM p39_migration_block_reports",
        );
        return {
          stored,
          duplicate,
          update,
          remove,
          rows,
          reportKey: report.reportKey,
        };
      }),
    );
    expect(result.stored).toEqual({
      reportKey: result.reportKey,
      contentHash: expect.any(String),
    });
    expect(result.duplicate).toEqual(result.stored);
    expect(result.update._tag).toBe("Failure");
    expect(result.remove._tag).toBe("Failure");
    expect(result.rows.map(({ report_key }) => report_key)).toEqual([
      result.reportKey,
    ]);
  });

  it("reads back verified blocker report JSON for the operator", async () => {
    const result = await withClient(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        for (const statement of splitStatements(V39_REPORT_DATABASE_DDL)) {
          yield* sql.unsafe(statement);
        }
        const databaseFingerprint = "f".repeat(64);
        const body = JSON.stringify({
          schema: "p39-migration-block-report/v1",
          kind: "LegacyActiveNotAdmitted",
          observedUserVersion: 38,
          targetUserVersion: 39,
          databaseFingerprint,
          blockerStateFingerprint: "a".repeat(64),
          blockedInvocationIds: ["tin_legacy"],
        });
        const report = {
          reportKey: sha256Hex(
            JSON.stringify({
              schema: "p39-migration-block-report/v1",
              targetUserVersion: 39,
              databaseFingerprint,
            }),
          ),
          contentHash: sha256Hex(body),
          reportJson: body,
          observedUserVersion: 38,
          targetUserVersion: 39 as const,
          databaseFingerprint,
          blockedInvocationIds: ["tin_legacy"],
          blockerStateFingerprint: "a".repeat(64),
        };
        yield* writeV39BlockReportAndReadBack(report);
        return yield* readV39BlockReports();
      }),
    );

    expect(result).toHaveLength(1);
    expect(JSON.parse(result[0]?.reportJson ?? "{}")).toMatchObject({
      kind: "LegacyActiveNotAdmitted",
      observedUserVersion: 38,
      blockedInvocationIds: ["tin_legacy"],
    });
    expect(result[0]?.contentHash).toBe(sha256Hex(result[0]?.reportJson ?? ""));
  });

  it.skipIf(!crossPlatformPathQualificationAvailable)(
    "initializes and revalidates only the exact reserved sidecar schema",
    async () => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".p39-sidecar-test-",
      );
      const primary = join(directory, "primary.sqlite");
      const sidecar = join(directory, "reports.sqlite");
      try {
        createV39PrivateTestFile(primary);
        const normalized = await Effect.runPromise(
          validateReportSidecarPath(primary, sidecar),
        );
        expect(normalized.endsWith("reports.sqlite")).toBe(true);
        await Effect.runPromise(
          validateReportSidecarDatabase(primary, sidecar),
        );
        const sidecarIdentityBefore = statSync(sidecar, { bigint: true });
        await Effect.runPromise(
          validateReportSidecarDatabase(primary, sidecar),
        );
        const sidecarIdentityAfter = statSync(sidecar, { bigint: true });
        expect(sidecarIdentityAfter.dev).toBe(sidecarIdentityBefore.dev);
        expect(sidecarIdentityAfter.ino).toBe(sidecarIdentityBefore.ino);
        const samePath = await Effect.runPromise(
          Effect.flip(validateReportSidecarPath(primary, primary)),
        );
        expect(samePath.code).toBe("P39_REPORT_DB_PATH_INVALID");
      } finally {
        removeV39PrivateTestDirectory(directory);
      }
    },
    120_000,
  );

  it.skipIf(!crossPlatformPathQualificationAvailable)(
    "rejects temporary sidecars and hard-linked database identities",
    async () => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".p39-alias-test-",
      );
      const primary = join(directory, "primary.sqlite");
      const localReport = join(directory, "reports.sqlite");
      const hardLink = join(directory, "primary-hardlink.sqlite");
      try {
        createV39PrivateTestFile(primary);
        const tempDenied = await Effect.runPromise(
          Effect.flip(
            validateReportSidecarPath(
              primary,
              join(tmpdir(), "p39-report-sidecar.sqlite"),
            ),
          ),
        );
        const otherStore = join(directory, "other-store.sqlite");
        createV39PrivateTestFile(otherStore);
        const otherStoreAliasDenied = await Effect.runPromise(
          Effect.flip(
            validateReportSidecarPath(primary, otherStore, [otherStore]),
          ),
        );
        linkSync(primary, hardLink);
        const hardLinkDenied = await Effect.runPromise(
          Effect.flip(validateReportSidecarPath(primary, localReport)),
        );

        expect(hardLinkDenied.code).toBe("P39_UNSUPPORTED_DEPLOYMENT");
        expect(tempDenied.code).toBe("P39_REPORT_DB_PATH_INVALID");
        expect(otherStoreAliasDenied.code).toBe("P39_REPORT_DB_PATH_INVALID");
      } finally {
        removeV39PrivateTestDirectory(directory);
      }
    },
    120_000,
  );

  it.skipIf(!crossPlatformPathQualificationAvailable)(
    "derives one shared writer-lock identity and rejects primary hard links",
    () => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".database-writer-lock-test-",
      );
      const primary = join(directory, "primary.sqlite");
      const hardLink = join(directory, "primary-hardlink.sqlite");
      try {
        const prepared = preparePrimaryDatabasePath(primary);
        expect("databaseFilename" in prepared).toBe(true);
        if (!("databaseFilename" in prepared)) return;
        expect(databaseWriterLockFilename(primary)).toBe(
          prepared.writerLockFilename,
        );
        linkSync(primary, hardLink);
        expect(databaseWriterLockFilename(hardLink)).toMatchObject({
          code: "P39_WRITER_LOCK_PATH_INVALID",
        });
      } finally {
        removeV39PrivateTestDirectory(directory);
      }
    },
    120_000,
  );

  it.skipIf(!crossPlatformPathQualificationAvailable)(
    "uses a primary-shared lock path across user-root settings and rejects symlink aliases",
    () => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".p39-writer-alias-test-",
      );
      const primary = join(directory, "primary.sqlite");
      const alias = join(directory, "primary-alias.sqlite");
      const savedLocalAppData = process.env.LOCALAPPDATA;
      const savedXdgStateHome = process.env.XDG_STATE_HOME;
      try {
        const prepared = preparePrimaryDatabasePath(primary);
        expect("databaseFilename" in prepared).toBe(true);
        if (!("databaseFilename" in prepared)) return;
        process.env.LOCALAPPDATA = join(directory, "account-a-state");
        process.env.XDG_STATE_HOME = join(directory, "account-a-state");
        const accountAPath = databaseWriterLockFilename(primary);
        process.env.LOCALAPPDATA = join(directory, "account-b-state");
        process.env.XDG_STATE_HOME = join(directory, "account-b-state");
        const accountBPath = databaseWriterLockFilename(primary);
        expect(accountBPath).toBe(accountAPath);
        expect(accountAPath).toBe(prepared.writerLockFilename);

        if (process.platform === "win32") linkSync(primary, alias);
        else symlinkSync(primary, alias);
        expect(typeof databaseWriterLockFilename(alias)).not.toBe("string");
      } finally {
        if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = savedLocalAppData;
        if (savedXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = savedXdgStateHome;
        removeV39PrivateTestDirectory(directory);
      }
    },
    120_000,
  );

  it("fails closed when a lock or sidecar parent is world-writable", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const directory = mkdtempSync(
      join(process.cwd(), ".p39-unprotected-parent-test-"),
    );
    try {
      chmodSync(directory, 0o777);
      expect(validateProtectedDirectory(directory)).toBe(false);
    } finally {
      chmodSync(directory, 0o700);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(!inheritedTempQualificationAvailable)(
    "inherits the invocation-wide private TEMP ACL for worker-created directories",
    () => {
      const directory = mkdtempSync(
        join(tmpdir(), "arbor-p39-inherited-temp-"),
      );
      try {
        expect(validateProtectedDirectory(directory)).toBe(true);
      } finally {
        removeV39PrivateTestDirectory(directory);
      }
    },
  );

  it.skipIf(!crossPlatformPathQualificationAvailable)(
    "retains single-path directory and file validation entrypoints",
    () => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".p39-single-path-validation-test-",
      );
      const filename = join(directory, "primary.sqlite");
      try {
        createV39PrivateTestFile(filename);
        expect(validateProtectedDirectory(directory)).toBe(true);
        expect(validateProtectedFile(filename)).toBe(true);
      } finally {
        removeV39PrivateTestDirectory(directory);
      }
    },
    120_000,
  );

  it.skipIf(!windowsAclQualificationReady)(
    "fails closed when a real protected file grants a foreign principal write access",
    () => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".p39-foreign-writer-test-",
      );
      const filename = join(directory, "primary.sqlite");
      try {
        createV39PrivateTestFile(filename);
        addEveryoneWriterAce(filename);
        expect(
          validateWindowsProtectedPaths([
            { path: directory, kind: "directory" },
            { path: filename, kind: "file" },
          ]),
        ).toBe(false);
      } finally {
        try {
          if (existsSync(filename)) {
            execFileSync("icacls.exe", [filename, "/reset", "/C", "/Q"], {
              encoding: "utf8",
              timeout: 30_000,
              windowsHide: true,
              env: windowsTestEnvironment(),
            });
          }
        } finally {
          removeV39PrivateTestDirectory(directory);
        }
      }
    },
    120_000,
  );

  it.skipIf(!windowsAclQualificationReady)(
    "fails closed on a mismatched ACL owner in a controlled PowerShell probe",
    () => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".p39-wrong-owner-probe-test-",
      );
      const filename = join(directory, "primary.sqlite");
      const paths = [{ path: filename, kind: "file" as const }];
      try {
        createV39PrivateTestFile(filename);
        const executor = executorWithScriptTransform((script) =>
          script.replace(
            "$a=$i.GetAccessControl()",
            "$a=$i.GetAccessControl();$a.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-18'))",
          ),
        );
        expect(validateWindowsProtectedPaths(paths, executor)).toBe(false);
        expect(validateProtectedFile(filename)).toBe(true);
      } finally {
        removeV39PrivateTestDirectory(directory);
      }
    },
    120_000,
  );

  it.skipIf(!windowsAclQualificationReady).each([
    { driveType: "Network", driveFormat: "NTFS" },
    { driveType: "Fixed", driveFormat: "UNKNOWN" },
  ])(
    "fails closed on controlled unsupported volume facts: $driveType/$driveFormat",
    ({ driveType, driveFormat }) => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".p39-unsupported-volume-test-",
      );
      const filename = join(directory, "primary.sqlite");
      const paths = [{ path: filename, kind: "file" as const }];
      try {
        createV39PrivateTestFile(filename);
        const executor = executorWithScriptTransform((script) =>
          script.replace(
            "$d=[IO.DriveInfo]::new($r)",
            `$d=[pscustomobject]@{DriveType='${driveType}';DriveFormat='${driveFormat}'}`,
          ),
        );
        expect(validateWindowsProtectedPaths(paths, executor)).toBe(false);
        expect(validateProtectedFile(filename)).toBe(true);
      } finally {
        removeV39PrivateTestDirectory(directory);
      }
    },
    120_000,
  );

  it("checks a primary parent before creating a missing database file", (c) => {
    if (process.platform === "win32") c.skip();
    const directory = mkdtempSync(
      join(process.cwd(), ".p39-primary-parent-preflight-test-"),
    );
    const primary = join(directory, "primary.sqlite");
    try {
      chmodSync(directory, 0o777);
      const prepared = preparePrimaryDatabasePath(primary);
      expect("databaseFilename" in prepared).toBe(false);
      expect(existsSync(primary)).toBe(false);
    } finally {
      chmodSync(directory, 0o700);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("accepts same-owner deployment identity and rejects another OS account", () => {
    expect(
      sameOperatingSystemIdentity("sid:S-1-5-21-100", "sid:S-1-5-21-100"),
    ).toBe(true);
    expect(
      sameOperatingSystemIdentity("sid:S-1-5-21-100", "sid:S-1-5-21-200"),
    ).toBe(false);
    expect(sameOperatingSystemIdentity("uid:1000", "uid:1001")).toBe(false);
  });

  it("requires the exact 0037→0038→0039 suffix and refuses service at user_version 39", async () => {
    const exact = await Effect.runPromise(
      validateMigrationPrefix(36, [{ id: 37 }, { id: 38 }, { id: 39 }]),
    );
    const skipped = await Effect.runPromise(
      Effect.flip(validateMigrationPrefix(36, [{ id: 39 }])),
    );
    const service = await Effect.runPromise(
      Effect.flip(requireV39RuntimeSchema(39)),
    );
    const v40ServiceOnV39Runtime = await Effect.runPromise(
      Effect.flip(requireV39RuntimeSchema(40)),
    );

    expect(exact.map(({ id }) => id)).toEqual([37, 38, 39]);
    expect(skipped.code).toBe("P39_MIGRATION_PREFIX_INVALID");
    expect(service.code).toBe("P39_RUNTIME_START_REFUSED");
    expect(v40ServiceOnV39Runtime.code).toBe("P39_RUNTIME_START_REFUSED");
  });

  it("creates the immutable fact ledger and defers selected-fact provenance to COMMIT", async () => {
    const result = await runner.withMaintenanceClient(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const version = yield* sql.unsafe<{ user_version: number }>(
          "PRAGMA user_version",
        );
        const tables = yield* sql.unsafe<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table'
           AND name IN ('tool_invocation_recovery_bindings',
                        'tool_invocation_effect_attempts',
                        'tool_reconciliation_facts') ORDER BY name`,
        );
        const columns = yield* sql.unsafe<{ name: string }>(
          'PRAGMA table_info("tool_invocations")',
        );
        const foreignKeys = yield* sql.unsafe<{
          readonly table: string;
          readonly from: string;
          readonly to: string;
        }>('PRAGMA foreign_key_list("tool_invocations")');
        return {
          version: Number(version[0]?.user_version),
          tables: tables.map(({ name }) => name),
          columns: columns.map(({ name }) => name),
          selectedFactForeignKey: foreignKeys.filter(
            ({ table }) => table === "tool_reconciliation_facts",
          ),
        };
      }),
    );

    expect(result.version).toBe(39);
    expect(result.tables).toEqual([
      "tool_invocation_effect_attempts",
      "tool_invocation_recovery_bindings",
      "tool_reconciliation_facts",
    ]);
    expect(result.columns).toEqual(
      expect.arrayContaining([
        "recovery_binding_state",
        "recovery_binding_sha256",
        "settlement_provenance",
        "selected_attempt_no",
        "selected_fact_id",
      ]),
    );
    expect(result.selectedFactForeignKey).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "tool_reconciliation_facts",
          from: "invocation_id",
          to: "invocation_id",
        }),
        expect.objectContaining({
          table: "tool_reconciliation_facts",
          from: "selected_attempt_no",
          to: "attempt_no",
        }),
        expect.objectContaining({
          table: "tool_reconciliation_facts",
          from: "selected_fact_id",
          to: "fact_id",
        }),
      ]),
    );
  }, 120_000);
});

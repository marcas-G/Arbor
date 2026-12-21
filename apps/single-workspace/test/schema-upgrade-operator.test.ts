import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  layer,
  runMigrations,
  V45_RETRY_VERIFICATION_ORIGIN_MIGRATION,
  V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION,
  V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION,
  V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION,
  V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION,
} from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSchema42TestDatabase,
  createSchema44TestDatabaseFactory,
  createSchema50TestDatabase,
  createSchema51TestDatabase,
  type Schema44TestDatabase,
  type Schema44TestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import {
  makeV39PrivateTestDirectory,
  removeV39PrivateTestDirectory,
} from "../../../tests/support/windows-deployment-qualification.js";
import {
  descriptorHashesThrough,
  logicalSqliteDigest,
  readSchemaUpgradeManifest,
  readUserVersion,
  sqliteSchemaSignature,
} from "../src/maintenance/schema-upgrade-manifest.js";
import {
  runSchemaUpgrade,
  type SchemaUpgradeArguments,
  type SchemaUpgradePreviewTemplate,
  schemaUpgradeDescriptorPinKats,
} from "../src/schema-upgrade.js";
import {
  runBlockedCopyIsolationQualification,
  runCompetingCliResumeRaceQualification,
  runExhaustiveResumeAndTamperQualification,
  runSchema51BackfillQualification,
  runSchema57InterruptedResumeQualification,
} from "./schema-upgrade-operator-qualification-support.js";
import {
  CLI_PROCESS_TIMEOUT_MS,
  copyArgs,
  corruptSourceError,
  lastManifestRecord,
  schema48CopyArgs,
  seedVersion38,
  upgradeHistoricalCopy,
  withReadOnlyTarget,
} from "./schema-upgrade-operator-support.js";

const EXHAUSTIVE_SCHEMA_UPGRADE =
  process.env.ARBOR_EXHAUSTIVE_SCHEMA_UPGRADE === "1";
const exhaustiveIt = EXHAUSTIVE_SCHEMA_UPGRADE ? it : it.skip;

let schema44Factory: Schema44TestDatabaseFactory | undefined;

beforeAll(async () => {
  schema44Factory = await createSchema44TestDatabaseFactory({
    prefix: ".schema-upgrade-operator-schema44-template-",
  });
}, 120_000);

afterAll(() => {
  schema44Factory?.cleanup();
  schema44Factory = undefined;
}, 120_000);

const createHistoricalSchemaClone = async (
  targetVersion: 44 | 45 | 46 | 47 | 48,
): Promise<Schema44TestDatabase> => {
  if (schema44Factory === undefined)
    throw new Error("Schema-44 upgrade template is not ready.");
  const fixture = schema44Factory.create();
  const suffix = [
    V45_RETRY_VERIFICATION_ORIGIN_MIGRATION,
    V46_VERIFICATION_EVIDENCE_SNAPSHOT_MIGRATION,
    V47_Case14_LEGACY_ADOPTION_ATTENTION_MIGRATION,
    V48_Case19_CONVERSATION_CHECKPOINT_OWNER_MIGRATION,
  ].filter(({ id }) => id <= targetVersion);
  try {
    if (suffix.length > 0) {
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            runMigrations(suffix, { allowOfflineOnly: true }),
            layer({ filename: fixture.databaseFilename }),
          ),
        ),
      );
    }
    const actualVersion = readUserVersion(fixture.databaseFilename);
    if (actualVersion !== targetVersion) {
      throw new Error(
        `Historical clone reached schema ${actualVersion}; expected ${targetVersion}.`,
      );
    }
    return fixture;
  } catch (cause) {
    fixture.cleanup();
    throw cause;
  }
};

// The exact schema-38 prefix preview produced by the resume qualification can
// also serve later copy cases in this file. runSchemaUpgrade accepts it only
// after matching the live target's logical digest and migration signature.
const version38PreviewCache: {
  template: SchemaUpgradePreviewTemplate | undefined;
} = { template: undefined };

describe("offline –schema-upgrade CLI", () => {
  it("validates every migration predecessor and accepted descriptor hash in-process", () => {
    const kats = schemaUpgradeDescriptorPinKats();
    expect(kats.map(({ version }) => version)).toEqual([
      37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54,
      55, 56, 57, 58, 59,
    ]);
    expect(kats.map(({ requiresUserVersion }) => requiresUserVersion)).toEqual([
      36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53,
      54, 55, 56, 57, 58,
    ]);
    expect(kats.map(({ sha256 }) => sha256)).toEqual(
      descriptorHashesThrough(59),
    );
  });

  exhaustiveIt(
    "[exhaustive] resumes exact prefixes and rejects provenance tampering",
    async () => {
      await runExhaustiveResumeAndTamperQualification(version38PreviewCache);
    },
    CLI_PROCESS_TIMEOUT_MS,
  );

  it(
    "serializes two competing CLI resumes at the prepared schema 58 commit boundary",
    async () => {
      await runCompetingCliResumeRaceQualification();
    },
    CLI_PROCESS_TIMEOUT_MS,
  );

  it("creates a fresh target without accepting a source", async () => {
    const directory = makeV39PrivateTestDirectory(
      process.cwd(),
      ".schema-upgrade-fresh-",
    );
    const args: SchemaUpgradeArguments = {
      mode: "fresh",
      database: join(directory, "fresh.sqlite"),
      p39ReportDatabase: join(directory, "fresh-report.sqlite"),
      copyManifest: join(directory, "fresh-manifest.jsonl"),
    };
    try {
      let reopenedEvidence:
        | { readonly userVersion: 62; readonly reopenedReadOnly: true }
        | undefined;
      await runSchemaUpgrade(args, {
        afterLatestVersionNoOpVerification: (evidence) => {
          reopenedEvidence = evidence;
        },
      });
      expect(reopenedEvidence).toEqual({
        userVersion: 62,
        reopenedReadOnly: true,
      });
      expect(readUserVersion(args.database)).toBe(62);
      expect(readSchemaUpgradeManifest(args.copyManifest).header.mode).toBe(
        "fresh",
      );
      expect(lastManifestRecord(args)).toMatchObject({
        kind: "Committed",
        step: "0062",
        fromVersion: 61,
        toVersion: 62,
      });
    } finally {
      removeV39PrivateTestDirectory(directory);
    }
  }, 600_000);

  it("upgrades a disposable schema-50 copy through 0058 and resumes as an exact no-op", async () => {
    const directory = makeV39PrivateTestDirectory(
      process.cwd(),
      ".schema-upgrade-50-to-51-",
    );
    const sourceFixture = await createSchema50TestDatabase();
    const args = schema48CopyArgs(directory, sourceFixture.databaseFilename);
    try {
      expect(readUserVersion(sourceFixture.databaseFilename)).toBe(50);
      const committedVersions: number[] = [];
      const preparedVersions: number[] = [];
      await runSchemaUpgrade(args, {
        afterDatabaseCommit: (version) => committedVersions.push(version),
        beforeDatabaseTransaction: (version) => preparedVersions.push(version),
      });
      expect(
        readUserVersion(args.database),
        `prepared=${JSON.stringify(preparedVersions)}; committed=${JSON.stringify(committedVersions)}; records=${JSON.stringify(readSchemaUpgradeManifest(args.copyManifest).records.map(({ record }) => record))}`,
      ).toBe(62);
      expect(readUserVersion(sourceFixture.databaseFilename)).toBe(50);
      const committed = lastManifestRecord(args);
      expect(committed).toMatchObject({
        kind: "Committed",
        step: "0062",
        fromVersion: 61,
        toVersion: 62,
      });
      const digest = logicalSqliteDigest(args.database);
      await runSchemaUpgrade({ ...args, mode: "resume-copy" });
      expect(readUserVersion(args.database)).toBe(62);
      expect(logicalSqliteDigest(args.database)).toBe(digest);
      expect(lastManifestRecord(args)).toMatchObject({
        kind: "Committed",
        step: "0062",
      });
    } finally {
      sourceFixture.cleanup();
      removeV39PrivateTestDirectory(directory);
    }
  }, 600_000);

  it("upgrades an exact schema-48 copy through pinned 0049–0058 prefixes", async () => {
    const directory = makeV39PrivateTestDirectory(
      process.cwd(),
      ".schema-upgrade-48-to-50-",
    );
    const sourceFixture = await createHistoricalSchemaClone(48);
    const args = schema48CopyArgs(directory, sourceFixture.databaseFilename);
    try {
      expect(sqliteSchemaSignature(sourceFixture.databaseFilename)).toBe(
        "f4333689c6f854362a985bd95153e9141f9c6ed443289a224185fe0a30e95a50",
      );
      expect(descriptorHashesThrough(50).slice(-2)).toEqual([
        "b8145e3a49f1de191544bd2598eea250910f2d54f9f56e497dd9e49e03cf22dc",
        "9f1bd851506ca468098c56f2efd6db3b277f443f1ed65ea910b3370db45bdf98",
      ]);
      const committedVersions: number[] = [];
      await runSchemaUpgrade(args, {
        afterDatabaseCommit: (version) => committedVersions.push(version),
      });
      expect(committedVersions.slice(-14)).toEqual([
        49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,
      ]);
      expect(readUserVersion(sourceFixture.databaseFilename)).toBe(48);
      expect(readUserVersion(args.database)).toBe(62);
      expect(sqliteSchemaSignature(args.database)).toBe(
        "df687caff2e892ba7471949838bb70c5609cabb05fd7f7a566f1033d1c386953",
      );
      withReadOnlyTarget(args.database, (target) => {
        expect(target.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      });
      const records = readSchemaUpgradeManifest(args.copyManifest).records.map(
        ({ record }) => record,
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          kind: "Committed",
          step: "0049",
          fromVersion: 48,
          toVersion: 49,
        }),
      );
      expect(records.at(-1)).toMatchObject({
        kind: "Committed",
        step: "0062",
        fromVersion: 61,
        toVersion: 62,
      });
    } finally {
      sourceFixture.cleanup();
      removeV39PrivateTestDirectory(directory);
    }
  }, 600_000);

  it.each([
    [
      "unexpected schema object",
      "CREATE TABLE unaccepted_schema48_object(value TEXT)",
    ],
    [
      "missing P43 object",
      "PRAGMA foreign_keys = OFF; DROP TABLE work_blockers",
    ],
    [
      "changed P44 trigger",
      "DROP TRIGGER tool_invocations_observation_insert_guard",
    ],
  ])(
    "rejects schema-48 prefix corruption before copying (%s)",
    async (_caseName, mutation) => {
      const failure = await corruptSourceError(
        createHistoricalSchemaClone,
        48,
        "48-corrupt",
        (sourceFixture) => {
          const before = new DatabaseSync(sourceFixture.databaseFilename);
          try {
            before.exec(mutation);
          } finally {
            before.close();
          }
        },
      );
      expect(String(failure)).toMatch(
        /schema 48 source does not match the trusted cumulative descriptor prefix/u,
      );
    },
    600_000,
  );

  it("refuses a schema-48 copy with an unreconciled NULL grant revision before persistent migration writes", async () => {
    const directory = makeV39PrivateTestDirectory(
      process.cwd(),
      ".schema-upgrade-48-null-grant-",
    );
    const sourceFixture = await createHistoricalSchemaClone(48);
    const args = schema48CopyArgs(directory, sourceFixture.databaseFilename);
    try {
      const seed = new DatabaseSync(sourceFixture.databaseFilename);
      try {
        seed
          .prepare(
            `INSERT INTO permission_grants (
             permission_grant_id, project_id, scope, issuer, lifetime,
             state, subject_kind, subject_ref, capability, revision
           ) VALUES ('pgr_schema48_invalid_null', 'prj_migration_preflight',
             'SandboxPolicy', 'user:test', 'PT1H', 'Active',
             'WorkspaceAgent', 'ws_bound', 'SandboxPolicy', NULL)`,
          )
          .run();
      } finally {
        seed.close();
      }
      const sourceDigest = logicalSqliteDigest(sourceFixture.databaseFilename);
      await expect(runSchemaUpgrade(args)).rejects.toThrow();
      expect(readUserVersion(sourceFixture.databaseFilename)).toBe(48);
      expect(logicalSqliteDigest(sourceFixture.databaseFilename)).toBe(
        sourceDigest,
      );
      expect(readUserVersion(args.database)).toBe(48);
      withReadOnlyTarget(args.database, (target) => {
        expect(
          target
            .prepare(
              "SELECT name FROM sqlite_schema WHERE name = 'sandbox_policy_decisions'",
            )
            .all(),
        ).toEqual([]);
        expect(
          target
            .prepare(
              "SELECT revision FROM permission_grants WHERE permission_grant_id = 'pgr_schema48_invalid_null'",
            )
            .get(),
        ).toEqual({ revision: null });
      });
    } finally {
      sourceFixture.cleanup();
      removeV39PrivateTestDirectory(directory);
    }
  }, 600_000);

  it("rejects a schema-49 source whose exact 0049 signature is altered before 0050", async () => {
    const failure = await corruptSourceError(
      createHistoricalSchemaClone,
      48,
      "49-corrupt",
      async (sourceFixture) => {
        await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              runMigrations(
                [V49_SANDBOX_POLICY_AND_GRANT_PROVENANCE_MIGRATION],
                {
                  allowOfflineOnly: true,
                },
              ),
              layer({ filename: sourceFixture.databaseFilename }),
            ),
          ),
        );
        expect(readUserVersion(sourceFixture.databaseFilename)).toBe(49);
        const corrupt = new DatabaseSync(sourceFixture.databaseFilename);
        try {
          corrupt.exec("DROP TRIGGER sandbox_policy_decisions_no_update");
        } finally {
          corrupt.close();
        }
      },
    );
    expect(String(failure)).toMatch(
      /schema 49 source does not match the trusted cumulative descriptor prefix/u,
    );
  }, 600_000);

  exhaustiveIt.each(["before commit", "after commit"])(
    "[exhaustive] rolls back or resumes migration 0049 %s and completes schema 58",
    async (boundary) => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".schema-upgrade-49-reentry-",
      );
      const sourceFixture = await createHistoricalSchemaClone(48);
      const args = schema48CopyArgs(directory, sourceFixture.databaseFilename);
      try {
        await expect(
          runSchemaUpgrade(args, {
            ...(boundary === "before commit"
              ? {
                  beforeDatabaseTransaction: (version) => {
                    if (version === 49)
                      throw new Error("stop before 0049 commit");
                  },
                }
              : {
                  afterDatabaseCommit: (version) => {
                    if (version === 49)
                      throw new Error("stop after 0049 commit");
                  },
                }),
          }),
        ).rejects.toThrow(
          new RegExp(
            `stop ${boundary === "before commit" ? "before" : "after"} 0049 commit`,
            "u",
          ),
        );
        expect(readUserVersion(args.database)).toBe(
          boundary === "before commit" ? 48 : 49,
        );
        await runSchemaUpgrade({ ...args, mode: "resume-copy" });
        expect(readUserVersion(args.database)).toBe(62);
        expect(readUserVersion(sourceFixture.databaseFilename)).toBe(48);
      } finally {
        sourceFixture.cleanup();
        removeV39PrivateTestDirectory(directory);
      }
    },
    600_000,
  );

  it("upgrades an exact schema-51 source through backfill and accepts schema-62 exact no-op", async () => {
    const sourceFixture = await createSchema51TestDatabase();
    await runSchema51BackfillQualification(sourceFixture, () =>
      createSchema42TestDatabase({ targetSchemaVersion: 62 }),
    );
  }, 600_000);

  it.each(["before", "after"] as const)(
    "resumes a disposable schema57 copy interrupted %s the schema58 commit",
    async (boundary) => {
      const source = await createSchema42TestDatabase({
        targetSchemaVersion: 57,
      });
      await runSchema57InterruptedResumeQualification(source, boundary);
    },
    180_000,
  );

  it("upgrades an exact disposable schema44 copy through offline migrations 0045–0058", async () => {
    await upgradeHistoricalCopy(
      createHistoricalSchemaClone,
      44,
      "44-to-48",
      ({ args, sourceFilename, manifestRecords }) => {
        expect(sqliteSchemaSignature(sourceFilename)).toBe(
          "3cbae01c8835a1b4e40d62660725f15f746b04f06e2b08aca94eedc66c9d6ce7",
        );
        withReadOnlyTarget(args.database, (target) => {
          expect(target.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
          const inboxColumns = target
            .prepare("PRAGMA table_info(inbox_entries)")
            .all() as Array<{ name: string }>;
          expect(inboxColumns.map(({ name }) => name)).toContain("revision");
          expect(inboxColumns.map(({ name }) => name)).toContain("updated_at");
        });
        expect(
          manifestRecords.some(
            (record) =>
              record.kind === "Committed" &&
              record.step === "0047" &&
              record.fromVersion === 46 &&
              record.toVersion === 47,
          ),
        ).toBe(true);
        expect(
          manifestRecords.some(
            (record) =>
              record.kind === "Committed" &&
              record.step === "0046" &&
              record.fromVersion === 45 &&
              record.toVersion === 46,
          ),
        ).toBe(true);
      },
    );
  }, 600_000);

  it("upgrades an exact disposable schema46 copy through offline migrations 0047–0058", async () => {
    await upgradeHistoricalCopy(createHistoricalSchemaClone, 46, "46-to-48");
  }, 600_000);

  it("upgrades an exact disposable schema47 copy through offline migrations 0048–0058 and resumes as a no-op", async () => {
    await upgradeHistoricalCopy(
      createHistoricalSchemaClone,
      47,
      "47-to-48",
      async ({ args }) => {
        const targetDigest = logicalSqliteDigest(args.database);
        await runSchemaUpgrade({ ...args, mode: "resume-copy" });
        expect(logicalSqliteDigest(args.database)).toBe(targetDigest);
        expect(readUserVersion(args.database)).toBe(62);
      },
    );
  }, 600_000);

  exhaustiveIt(
    "[exhaustive] upgrades an exact disposable schema45 copy through offline migrations 0046–0058",
    async () => {
      await upgradeHistoricalCopy(
        createHistoricalSchemaClone,
        45,
        "45-to-48",
        ({ args, sourceFilename, manifestRecords }) => {
          expect(sqliteSchemaSignature(sourceFilename)).toBe(
            "38c6e9348dab9dbbea21b92b2b6a0bd7b92d9a66cbda404753ac64b526a2e938",
          );
          withReadOnlyTarget(args.database, (target) => {
            expect(target.prepare("PRAGMA foreign_key_check").all()).toEqual(
              [],
            );
            const columns = target
              .prepare("PRAGMA table_info(verifications)")
              .all() as Array<{ name: string }>;
            expect(columns.map(({ name }) => name)).toContain(
              "criteria_results",
            );
            expect(columns.map(({ name }) => name)).toContain(
              "snapshot_status",
            );
            const guards = target
              .prepare(
                `SELECT name FROM sqlite_master WHERE type='trigger'
               AND name IN ('verifications_snapshot_shape_insert',
                            'verifications_snapshot_shape_update')`,
              )
              .all();
            expect(guards).toHaveLength(2);
          });
          expect(
            manifestRecords.some(
              (record) =>
                record.kind === "Committed" &&
                record.step === "0046" &&
                record.fromVersion === 45 &&
                record.toVersion === 46,
            ),
          ).toBe(true);
        },
      );
    },
    600_000,
  );

  exhaustiveIt(
    "[exhaustive] closes and read-only reopens a copied target before successful return",
    async () => {
      const directory = makeV39PrivateTestDirectory(
        process.cwd(),
        ".schema-upgrade-copy-reopen-",
      );
      const args = copyArgs(directory);
      try {
        await seedVersion38(args.sourceDatabase as string);
        let reopenedEvidence:
          | { readonly userVersion: 62; readonly reopenedReadOnly: true }
          | undefined;
        await runSchemaUpgrade(args, {
          ...(version38PreviewCache.template === undefined
            ? {}
            : { previewTemplate: version38PreviewCache.template }),
          afterLatestVersionNoOpVerification: (evidence) => {
            reopenedEvidence = evidence;
          },
        });
        expect(reopenedEvidence).toEqual({
          userVersion: 62,
          reopenedReadOnly: true,
        });
        expect(readUserVersion(args.database)).toBe(62);
        expect(readUserVersion(args.sourceDatabase as string)).toBe(38);
        expect(lastManifestRecord(args)).toMatchObject({
          kind: "Committed",
          step: "0062",
          fromVersion: 61,
          toVersion: 62,
        });
      } finally {
        removeV39PrivateTestDirectory(directory);
      }
    },
    1_200_000,
  );

  exhaustiveIt(
    "[exhaustive] makes a P39-blocked copy permanently audit-only and refuses every resume",
    async () => {
      await runBlockedCopyIsolationQualification();
    },
    600_000,
  );
});

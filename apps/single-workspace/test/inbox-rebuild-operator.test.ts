import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSchema48TestDatabaseFactory,
  type Schema48TestDatabase,
  type Schema48TestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { windowsTestEnvironment } from "../../../tests/support/windows-deployment-qualification.js";
import {
  canonicalP6InboxJson,
  inboxManifestEnvelope,
  validateP6InboxManifestText,
} from "../src/maintenance/inbox-rebuild-operator.js";
import {
  descriptorHashesThrough,
  logicalSqliteDigest,
} from "../src/maintenance/schema-upgrade-manifest.js";
import {
  assertUnboundLegacyReadSurface,
  maintenanceWriterLockPath,
  manifestRecordKinds,
  raceOperatorSidecar,
  runOperatorCli,
  seedFailAfterFirstCandidate,
  setFixtureWorkRevision,
  stopOperatorCliAtBoundary,
  waitForOutput,
  withReadOnlyDatabase,
} from "./inbox-rebuild-operator-support.js";
import { seedInboxRebuildFixture } from "./support/inbox-rebuild-fixture.js";

let schema48Factory: Schema48TestDatabaseFactory | undefined;

beforeAll(async () => {
  schema48Factory = await createSchema48TestDatabaseFactory({
    prefix: "p6-schema48-template-",
  });
}, 120_000);

afterAll(() => schema48Factory?.cleanup(), 120_000);

describe("Inbox operator rebuild CLI contract", () => {
  const repositoryRoot = resolve(
    process.cwd(),
    process
      .cwd()
      .replaceAll("\\", "/")
      .toLowerCase()
      .endsWith("apps/single-workspace")
      ? "../.."
      : ".",
  );
  const productionCli = resolve(
    repositoryRoot,
    "apps/single-workspace/dist/maintenance/inbox-rebuild-operator.js",
  );
  const processCli = resolve(
    repositoryRoot,
    "apps/single-workspace/test/inbox-rebuild-process-child.mjs",
  );
  const caseTimeoutMs = 105_000;

  interface InboxRebuildFixtureContext {
    readonly fixture: Schema48TestDatabase;
    readonly manifest: string;
  }

  const withInboxRebuildFixture = async (
    run: (context: InboxRebuildFixtureContext) => Promise<void>,
  ): Promise<void> => {
    if (schema48Factory === undefined)
      throw new Error("Inbox rebuild schema-48 template was not initialized");
    const fixture = schema48Factory.create();
    seedInboxRebuildFixture(fixture.databaseFilename);
    let qualificationFailure: unknown;
    try {
      await run({
        fixture,
        manifest: join(fixture.directory, "p6-rebuild.jsonl"),
      });
    } catch (cause) {
      qualificationFailure = cause;
    }
    let cleanupFailure: unknown;
    try {
      fixture.cleanup();
    } catch (cause) {
      cleanupFailure = cause;
    }
    if (qualificationFailure !== undefined) {
      if (cleanupFailure !== undefined)
        throw new AggregateError(
          [qualificationFailure, cleanupFailure],
          "Inbox rebuild qualification failed and fixture cleanup also failed",
        );
      throw qualificationFailure;
    }
    if (cleanupFailure !== undefined) throw cleanupFailure;
  };

  const commitInitialProjection = async ({
    fixture,
    manifest,
  }: InboxRebuildFixtureContext): Promise<string> => {
    const committed = await runOperatorCli(
      processCli,
      fixture.databaseFilename,
      fixture.p39ReportFilename,
      manifest,
      false,
    );
    expect(committed.code, committed.output).toBe(0);
    return readFileSync(manifest, "utf8");
  };

  it(
    "qualifies one production CLI ACL path and resumes database-committed",
    () =>
      withInboxRebuildFixture(async ({ fixture, manifest }) => {
        const interrupted = await stopOperatorCliAtBoundary(
          productionCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          "database-committed",
        );
        expect(interrupted.code).not.toBe(0);
        const preparedText = readFileSync(manifest, "utf8");
        expect(manifestRecordKinds(preparedText)).toEqual([
          "Created",
          "Prepared",
        ]);
        withReadOnlyDatabase(fixture.databaseFilename, (readback) => {
          expect(
            readback
              .prepare(
                "SELECT workspace_id,kind,summary,correlation_id,admitted_at,consumed_at,revision FROM inbox_entries WHERE entry_key = ?",
              )
              .get(
                "retry-verification-unbound:cmd_018f2b3c-4d5e-7abc-8def-01234567a459",
              ),
          ).toMatchObject({
            workspace_id: "ws_018f2b3c-4d5e-7abc-8def-01234567a457",
            kind: "Governance",
            summary:
              "A historical RetryVerification receipt has incomplete origin evidence.",
            correlation_id: "cmd_018f2b3c-4d5e-7abc-8def-01234567a459",
            admitted_at: "2026-10-18T00:00:00.000Z",
            consumed_at: null,
            revision: 1,
          });
          expect(readback.prepare("PRAGMA foreign_key_check").all()).toEqual(
            [],
          );
        });
        await assertUnboundLegacyReadSurface(fixture.databaseFilename);
        const resumed = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          true,
        );
        expect(resumed.code, resumed.output).toBe(0);
        const committedText = readFileSync(manifest, "utf8");
        expect(committedText.startsWith(preparedText)).toBe(true);
        const records = validateP6InboxManifestText(committedText);
        expect(records.map(({ record }) => record.kind)).toEqual([
          "Created",
          "Prepared",
          "Committed",
        ]);
        expect(records[0]?.record.descriptors).toEqual(
          descriptorHashesThrough(48),
        );
        expect(records[1]?.record.canonicalInputDigest).toBe(
          records[2]?.record.canonicalInputDigest,
        );
        expect(records[2]?.record).toMatchObject({
          inserted: 0,
          moved: 0,
          noOp: 1,
        });
      }),
    caseTimeoutMs,
  );

  it(
    "rejects evidence aliases and permits the exact protected app target",
    () =>
      withInboxRebuildFixture(async ({ fixture }) => {
        const aliasPath = `${fixture.p39ReportFilename}-journal`;
        const primaryBefore = logicalSqliteDigest(fixture.databaseFilename);
        const reportBefore = logicalSqliteDigest(fixture.p39ReportFilename);
        const alias = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          aliasPath,
          false,
        );
        expect(alias.code, alias.output).not.toBe(0);
        expect(existsSync(aliasPath)).toBe(false);
        expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(
          primaryBefore,
        );
        expect(logicalSqliteDigest(fixture.p39ReportFilename)).toBe(
          reportBefore,
        );
        const sameTarget = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          join(fixture.directory, "p6-same-target-report.sqlite"),
          join(fixture.directory, "p6-same-target-application.jsonl"),
          false,
          { ARBOR_DB: fixture.databaseFilename },
        );
        expect(sameTarget.code, sameTarget.output).toBe(0);
      }),
    caseTimeoutMs,
  );

  it(
    "does not let stale prepared route replay undo a later move",
    () =>
      withInboxRebuildFixture(async (context) => {
        const { fixture } = context;
        await commitInitialProjection(context);
        const entryKey =
          "retry-verification-unbound:cmd_018f2b3c-4d5e-7abc-8def-01234567a459";
        const moved = new DatabaseSync(fixture.databaseFilename);
        try {
          moved
            .prepare(
              "UPDATE inbox_entries SET workspace_id = 'ws_018f2b3c-4d5e-7abc-8def-01234567a458', revision = 2, updated_at = 'projection-preimage' WHERE entry_key = ?",
            )
            .run(entryKey);
        } finally {
          moved.close();
        }
        const firstManifest = join(
          fixture.directory,
          "p6-first-route-move.jsonl",
        );
        const first = await stopOperatorCliAtBoundary(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          firstManifest,
          "prepared",
        );
        expect(first.code).not.toBe(0);
        const secondManifest = join(
          fixture.directory,
          "p6-second-route-move.jsonl",
        );
        const second = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          secondManifest,
          false,
        );
        expect(second.code, second.output).toBe(0);
        expect(
          validateP6InboxManifestText(readFileSync(secondManifest, "utf8"))[2]
            ?.record,
        ).toMatchObject({ inserted: 0, moved: 1, noOp: 0 });
        let updatedAt = "";
        withReadOnlyDatabase(fixture.databaseFilename, (after) => {
          const row = after
            .prepare(
              "SELECT workspace_id,revision,updated_at FROM inbox_entries WHERE entry_key = ?",
            )
            .get(entryKey) as {
            workspace_id: string;
            revision: number;
            updated_at: string;
          };
          expect(row).toMatchObject({
            workspace_id: "ws_018f2b3c-4d5e-7abc-8def-01234567a457",
            revision: 3,
          });
          updatedAt = row.updated_at;
        });
        const digest = logicalSqliteDigest(fixture.databaseFilename);
        const replay = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          firstManifest,
          true,
        );
        expect(replay.code, replay.output).toBe(0);
        expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(digest);
        withReadOnlyDatabase(fixture.databaseFilename, (finalRead) => {
          expect(
            finalRead
              .prepare(
                "SELECT workspace_id,revision,updated_at FROM inbox_entries WHERE entry_key = ?",
              )
              .get(entryKey),
          ).toEqual({
            workspace_id: "ws_018f2b3c-4d5e-7abc-8def-01234567a457",
            revision: 3,
            updated_at: updatedAt,
          });
        });
        expect(
          validateP6InboxManifestText(readFileSync(firstManifest, "utf8"))[2]
            ?.record,
        ).toMatchObject({ inserted: 0, moved: 0, noOp: 1 });
      }),
    caseTimeoutMs,
  );

  it(
    "fails Created resume on input drift then resumes after restoration",
    () =>
      withInboxRebuildFixture(async ({ fixture }) => {
        const manifest = join(fixture.directory, "p6-created-drift.jsonl");
        const stopped = await stopOperatorCliAtBoundary(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          "created",
        );
        expect(stopped.code).not.toBe(0);
        expect(manifestRecordKinds(readFileSync(manifest, "utf8"))).toEqual([
          "Created",
        ]);
        setFixtureWorkRevision(fixture.databaseFilename, 1, "drift");
        const drift = logicalSqliteDigest(fixture.databaseFilename);
        const refused = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          true,
        );
        expect(refused.code, refused.output).not.toBe(0);
        expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(drift);
        setFixtureWorkRevision(fixture.databaseFilename, 0, "t0");
        const resumed = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          true,
        );
        expect(resumed.code, resumed.output).toBe(0);
      }),
    caseTimeoutMs,
  );

  it(
    "rejects a Created manifest with a changed descriptor prefix",
    () =>
      withInboxRebuildFixture(async ({ fixture }) => {
        const manifest = join(fixture.directory, "p6-descriptor-drift.jsonl");
        const stopped = await stopOperatorCliAtBoundary(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          "created",
        );
        expect(stopped.code).not.toBe(0);
        const created = validateP6InboxManifestText(
          readFileSync(manifest, "utf8"),
        )[0];
        const changed = inboxManifestEnvelope(0, null, {
          ...created?.record,
          descriptors: descriptorHashesThrough(48).slice(0, -1),
        });
        writeFileSync(manifest, `${canonicalP6InboxJson(changed)}\n`, {
          flag: "w",
          mode: 0o600,
        });
        const digest = logicalSqliteDigest(fixture.databaseFilename);
        const refused = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          true,
        );
        expect(refused.code, refused.output).not.toBe(0);
        expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(digest);
      }),
    caseTimeoutMs,
  );

  it(
    "fails Prepared resume on input drift then resumes after restoration",
    () =>
      withInboxRebuildFixture(async (context) => {
        const { fixture } = context;
        await commitInitialProjection(context);
        const manifest = join(fixture.directory, "p6-prepared-drift.jsonl");
        const stopped = await stopOperatorCliAtBoundary(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          "prepared",
        );
        expect(stopped.code).not.toBe(0);
        setFixtureWorkRevision(fixture.databaseFilename, 1, "drift");
        const drift = logicalSqliteDigest(fixture.databaseFilename);
        const refused = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          true,
        );
        expect(refused.code, refused.output).not.toBe(0);
        expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(drift);
        setFixtureWorkRevision(fixture.databaseFilename, 0, "t0");
        const beforeResume = logicalSqliteDigest(fixture.databaseFilename);
        const resumed = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          true,
        );
        expect(resumed.code, resumed.output).toBe(0);
        expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(
          beforeResume,
        );
        expect(manifestRecordKinds(readFileSync(manifest, "utf8"))).toEqual([
          "Created",
          "Prepared",
          "Committed",
        ]);
      }),
    caseTimeoutMs,
  );

  it(
    "rejects missing and tampered resume manifests without mutation",
    () =>
      withInboxRebuildFixture(async (context) => {
        const { fixture } = context;
        const committed = await commitInitialProjection(context);
        const digest = logicalSqliteDigest(fixture.databaseFilename);
        const missing = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          join(fixture.directory, "missing.jsonl"),
          true,
        );
        expect(missing.code, missing.output).not.toBe(0);
        const tampered = join(fixture.directory, "tampered.jsonl");
        writeFileSync(
          tampered,
          committed.replace('"kind":"Committed"', '"kind":"Forged"'),
          { flag: "wx", mode: 0o600 },
        );
        const forged = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          tampered,
          true,
        );
        expect(forged.code, forged.output).not.toBe(0);
        expect(existsSync(tampered)).toBe(true);
        expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(digest);
      }),
    caseTimeoutMs,
  );

  it.each(["schema47", "schema49", "pseudo48"] as const)(
    "rejects the %s migration prefix without evidence mutation",
    (invalidPrefix) =>
      withInboxRebuildFixture(async ({ fixture }) => {
        const invalidDatabase = join(
          fixture.directory,
          `${invalidPrefix}.sqlite`,
        );
        copyFileSync(fixture.databaseFilename, invalidDatabase);
        const db = new DatabaseSync(invalidDatabase);
        try {
          if (invalidPrefix === "schema47") db.exec("PRAGMA user_version=47");
          else if (invalidPrefix === "schema49")
            db.exec("PRAGMA user_version=49");
          else db.exec("CREATE TABLE p6_schema_tamper(id TEXT PRIMARY KEY)");
        } finally {
          db.close();
        }
        const before = logicalSqliteDigest(invalidDatabase);
        const manifest = join(fixture.directory, `${invalidPrefix}.jsonl`);
        const refused = await runOperatorCli(
          processCli,
          invalidDatabase,
          fixture.p39ReportFilename,
          manifest,
          false,
        );
        expect(refused.code, refused.output).not.toBe(0);
        expect(existsSync(manifest)).toBe(false);
        expect(logicalSqliteDigest(invalidDatabase)).toBe(before);
      }),
    caseTimeoutMs,
  );

  it(
    "serializes competing rebuild processes through the SQLite writer lock",
    () =>
      withInboxRebuildFixture(async ({ fixture }) => {
        await raceOperatorSidecar(
          repositoryRoot,
          processCli,
          fixture.databaseFilename,
          fixture.directory,
          fixture.p39ReportFilename,
        );
      }),
    caseTimeoutMs,
  );

  it(
    "rolls back all Inbox rows when a later candidate fails",
    () =>
      withInboxRebuildFixture(async ({ fixture }) => {
        seedFailAfterFirstCandidate(fixture.databaseFilename);
        const before = logicalSqliteDigest(fixture.databaseFilename);
        const manifest = join(fixture.directory, "p6-rollback.jsonl");
        const result = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          fixture.p39ReportFilename,
          manifest,
          false,
        );
        expect(result.code, result.output).not.toBe(0);
        expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(before);
        expect(manifestRecordKinds(readFileSync(manifest, "utf8"))).toEqual([
          "Created",
          "Prepared",
        ]);
        withReadOnlyDatabase(fixture.databaseFilename, (db) => {
          expect(
            db
              .prepare(
                "SELECT entry_key FROM inbox_entries WHERE entry_key LIKE 'retry-verification-unbound:%'",
              )
              .all(),
          ).toEqual([]);
        });
      }),
    caseTimeoutMs,
  );

  it(
    "rejects protected app, WAL and hard-link evidence aliases",
    () =>
      withInboxRebuildFixture(async (context) => {
        const { fixture } = context;
        await commitInitialProjection(context);
        const protectedApp = join(
          fixture.directory,
          "protected-empty-application.sqlite",
        );
        new DatabaseSync(protectedApp).close();
        const appDigest = logicalSqliteDigest(protectedApp);
        const appManifest = join(fixture.directory, "p6-protected-app.jsonl");
        const appAlias = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          protectedApp,
          appManifest,
          false,
          { ARBOR_DB: protectedApp },
        );
        expect(appAlias.code, appAlias.output).not.toBe(0);
        expect(existsSync(appManifest)).toBe(false);
        expect(logicalSqliteDigest(protectedApp)).toBe(appDigest);
        const protectedWal = join(
          fixture.directory,
          "protected-wal-application.sqlite",
        );
        const walDb = new DatabaseSync(protectedWal);
        try {
          walDb.exec(
            "PRAGMA journal_mode=WAL; CREATE TABLE protected_data(value TEXT)",
          );
          walDb
            .prepare("INSERT INTO protected_data VALUES ('protected')")
            .run();
          const digest = logicalSqliteDigest(protectedWal);
          const walManifest = join(fixture.directory, "p6-protected-wal.jsonl");
          const walAlias = await runOperatorCli(
            processCli,
            fixture.databaseFilename,
            `${protectedWal}-wal`,
            walManifest,
            false,
            { ARBOR_DB: protectedWal },
          );
          expect(walAlias.code, walAlias.output).not.toBe(0);
          expect(existsSync(walManifest)).toBe(false);
          expect(logicalSqliteDigest(protectedWal)).toBe(digest);
          const hardlink = join(fixture.directory, "p6-wal-hardlink.sqlite");
          linkSync(`${protectedWal}-wal`, hardlink);
          try {
            const hardlinkManifest = join(
              fixture.directory,
              "p6-wal-hardlink.jsonl",
            );
            const hardlinkAlias = await runOperatorCli(
              processCli,
              fixture.databaseFilename,
              hardlink,
              hardlinkManifest,
              false,
              { ARBOR_DB: protectedWal },
            );
            expect(hardlinkAlias.code, hardlinkAlias.output).not.toBe(0);
            expect(existsSync(hardlinkManifest)).toBe(false);
          } finally {
            if (existsSync(hardlink)) unlinkSync(hardlink);
          }
        } finally {
          walDb.close();
        }
      }),
    caseTimeoutMs,
  );

  it(
    "rejects the exact writer-lock file as an evidence sidecar",
    () =>
      withInboxRebuildFixture(async (context) => {
        const { fixture } = context;
        await commitInitialProjection(context);
        const lock = maintenanceWriterLockPath(
          fixture.databaseFilename,
          fixture.directory,
        );
        expect(existsSync(lock)).toBe(true);
        const before = logicalSqliteDigest(fixture.databaseFilename);
        const manifest = join(fixture.directory, "p6-writer-lock-alias.jsonl");
        const alias = await runOperatorCli(
          processCli,
          fixture.databaseFilename,
          lock,
          manifest,
          false,
        );
        expect(alias.code, alias.output).not.toBe(0);
        expect(existsSync(manifest)).toBe(false);
        expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(before);
      }),
    caseTimeoutMs,
  );

  it(
    "refuses while another process owns the writer lock",
    () =>
      withInboxRebuildFixture(async (context) => {
        const { fixture } = context;
        await commitInitialProjection(context);
        const lock = maintenanceWriterLockPath(
          fixture.databaseFilename,
          fixture.directory,
        );
        const holder = spawn(
          process.execPath,
          [
            join(
              repositoryRoot,
              "apps/single-workspace/test/writer-lock-holder.mjs",
            ),
            lock,
          ],
          {
            cwd: repositoryRoot,
            windowsHide: true,
            env: {
              ...windowsTestEnvironment(),
              ARBOR_P6_LOCK_DIAGNOSTIC: join(
                fixture.directory,
                "lock-holder-diagnostic.txt",
              ),
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let output = "";
        holder.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          output += chunk;
        });
        holder.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          output += chunk;
        });
        const closed = new Promise<number | null>((resolveClose) =>
          holder.once("close", resolveClose),
        );
        try {
          await waitForOutput(holder, "READY\n", 30_000);
          const before = logicalSqliteDigest(fixture.databaseFilename);
          const manifest = join(fixture.directory, "p6-shared-refused.jsonl");
          const refused = await runOperatorCli(
            processCli,
            fixture.databaseFilename,
            fixture.p39ReportFilename,
            manifest,
            false,
            { ARBOR_P6_TEST_LOCK_BUSY_TIMEOUT_MS: "3000" },
          );
          expect(refused.code, refused.output).not.toBe(0);
          expect(existsSync(manifest)).toBe(false);
          expect(logicalSqliteDigest(fixture.databaseFilename)).toBe(before);
        } finally {
          if (holder.exitCode === null && holder.stdin.writable)
            holder.stdin.end("release\n");
        }
        expect(await closed, output).toBe(0);
      }),
    caseTimeoutMs,
  );
});

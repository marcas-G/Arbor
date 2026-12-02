import { spawn } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import {
  layer,
  runMigrations,
  V38_MIGRATIONS,
} from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import { expect } from "vitest";
import {
  createV39PrivateTestFile,
  makeV39PrivateTestDirectory,
  removeV39PrivateTestDirectory,
} from "../../../tests/support/windows-deployment-qualification.js";
import {
  descriptorHashesThrough,
  logicalSqliteDigest,
  prefixSignature,
  readSchemaUpgradeManifest,
  readUserVersion,
} from "../src/maintenance/schema-upgrade-manifest.js";
import {
  runSchemaUpgrade,
  type SchemaUpgradeArguments,
  type SchemaUpgradeTestHooks,
} from "../src/schema-upgrade.js";

export const CLI_PROCESS_TIMEOUT_MS = 1_800_000;

export interface DisposableDatabaseFixture {
  readonly databaseFilename: string;
  readonly cleanup: () => void;
}

export const seedVersion38 = async (filename: string): Promise<void> => {
  createV39PrivateTestFile(filename);
  await Effect.runPromise(
    Effect.scoped(
      Effect.provide(runMigrations(V38_MIGRATIONS), layer({ filename })),
    ),
  );
};

export const copyArgs = (directory: string): SchemaUpgradeArguments => ({
  mode: "copy",
  sourceDatabase: join(directory, "source.sqlite"),
  database: join(directory, "target.sqlite"),
  p39ReportDatabase: join(directory, "report.sqlite"),
  copyManifest: join(directory, "provenance.jsonl"),
});

export const seedSchema51WorkForOfflineQualification = (
  filename: string,
): void => {
  const database = new DatabaseSync(filename);
  try {
    database.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
    database
      .prepare(
        `INSERT INTO projects (
           project_id, name, root_workspace_id, project_policy,
           project_policy_revision, default_configuration, environment_ref,
           lifecycle, revision, created_at, updated_at
         ) VALUES (?, 'P52 offline fixture', ?, '{}', 0, '{}', 'local',
                   'Open', 0, 't0', 't0')`,
      )
      .run("prj_p52_offline", "ws_p52_offline");
    database
      .prepare(
        `INSERT INTO sessions (
           session_id, binding_kind, workspace_id, execution_id,
           context_epoch, created_at
         ) VALUES (?, 'WorkspacePrimary', ?, NULL, 0, 't0')`,
      )
      .run("ses_p52_offline", "ws_p52_offline");
    database
      .prepare(
        `INSERT INTO workspaces (
           workspace_id, project_id, parent_workspace_id, name,
           responsibility_definition, responsibility_revision,
           resource_boundary, resource_boundary_revision, agent_binding,
           primary_session_id, current_work_id, workspace_policy,
           workspace_policy_revision, revision, lifecycle, created_at,
           updated_at
         ) VALUES (?, ?, NULL, 'root', '{}', 0, '{}', 0, '{}', ?, ?, '{}',
                   0, 0, 'Active', 't0', 't0')`,
      )
      .run(
        "ws_p52_offline",
        "prj_p52_offline",
        "ses_p52_offline",
        "wrk_p52_offline",
      );
    database
      .prepare(
        `INSERT INTO works (
           work_id, project_id, workspace_id, objective, why, constraints,
           completion_expectation, verification_mission, provenance,
           lifecycle, revision, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', 4, 't0', 't4')`,
      )
      .run(
        "wrk_p52_offline",
        "prj_p52_offline",
        "ws_p52_offline",
        "offline legacy objective",
        "offline legacy why",
        JSON.stringify(["immutable S2 backfill"]),
        "offline legacy expectation",
        JSON.stringify({
          goal: "offline legacy mission",
          criteria: [
            {
              criterionId: "offline",
              requirement: "the backfill preserves this mission",
              required: true,
            },
          ],
          riskRequirements: [],
        }),
        JSON.stringify({ predecessorWorkId: null, reason: "offline source" }),
      );
    database.exec("COMMIT");
  } catch (cause) {
    try {
      if (database.isTransaction) database.exec("ROLLBACK");
    } catch {
      /* connection close rolls back the disposable fixture transaction */
    }
    throw cause;
  } finally {
    database.close();
  }
};

export const schema48CopyArgs = (
  directory: string,
  sourceDatabase: string,
): SchemaUpgradeArguments => ({
  mode: "copy",
  sourceDatabase,
  database: join(directory, "schema50-copy.sqlite"),
  p39ReportDatabase: join(directory, "schema50-p39-report.sqlite"),
  copyManifest: join(directory, "schema50-copy-manifest.jsonl"),
});

export const copyReportSidecar = async (
  source: string,
  destination: string,
): Promise<void> => {
  createV39PrivateTestFile(destination);
  const sourceDatabase = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(sourceDatabase, destination);
  } finally {
    sourceDatabase.close();
  }
};

export const moveSqliteFiles = (source: string, destination: string): void => {
  for (const suffix of ["", "-wal", "-shm"]) {
    const sourcePath = `${source}${suffix}`;
    if (existsSync(sourcePath)) {
      renameSync(sourcePath, `${destination}${suffix}`);
    }
  }
};

export const resumeInChildProcess = (
  args: SchemaUpgradeArguments,
): Promise<{ readonly code: number | null; readonly output: string }> =>
  new Promise((resolve, reject) => {
    const cli = join(
      process.cwd(),
      "apps/single-workspace/dist/schema-upgrade.js",
    );
    const child = spawn(
      process.execPath,
      [
        cli,
        "--mode",
        "resume-copy",
        "--source-database",
        args.sourceDatabase as string,
        "--database",
        args.database,
        "--p39-report-db",
        args.p39ReportDatabase,
        "--copy-manifest",
        args.copyManifest,
      ],
      { cwd: process.cwd(), env: process.env, windowsHide: true },
    );
    let output = "";
    const timeout = setTimeout(() => child.kill(), CLI_PROCESS_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    child.once("error", (cause) => {
      clearTimeout(timeout);
      reject(cause);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve({ code, output });
    });
  });

// Injected migration-boundary stop: interrupt exactly at `version`, either
// before its transaction or after its commit, and assert the run failed with
// the injected message.
export const runWithStopAt = (
  run: (hooks: SchemaUpgradeTestHooks) => Promise<unknown>,
  boundary: "before" | "after",
  version: number,
) => {
  const suffix = boundary === "before" ? "before" : "after";
  const message =
    version === 39
      ? `injected stop ${suffix} migration 39`
      : `injected stop ${suffix} migration ${version} commit`;
  return expect(
    run(
      boundary === "before"
        ? {
            beforeDatabaseTransaction: (candidate) => {
              if (candidate === version) throw new Error(message);
            },
          }
        : {
            afterDatabaseCommit: (candidate) => {
              if (candidate === version) throw new Error(message);
            },
          },
    ),
  ).rejects.toThrow(message);
};

export const lastManifestRecord = (args: SchemaUpgradeArguments) =>
  readSchemaUpgradeManifest(args.copyManifest).records.at(-1)?.record;

// Shared harness for the historical-copy matrix (44/45/46/47): create a
// pinned clone, point a copy run at it, run the upgrade and assert the
// common invariants — target reaches 58, source stays at its pinned version
// with unchanged digest and prefix signature, manifest records a Committed
// 0058. The caller's per-version assertions run while the fixture is still
// alive.
export const upgradeHistoricalCopy = async (
  createClone: (
    targetVersion: 44 | 45 | 46 | 47 | 48,
  ) => Promise<DisposableDatabaseFixture>,
  sourceVersion: 44 | 45 | 46 | 47,
  label: string,
  extraAssertions?: (context: {
    args: SchemaUpgradeArguments;
    sourceFilename: string;
    manifestRecords: Array<Record<string, unknown>>;
  }) => Promise<void> | void,
): Promise<void> => {
  const directory = makeV39PrivateTestDirectory(
    process.cwd(),
    `.schema-upgrade-${label}-`,
  );
  const sourceFixture = await createClone(sourceVersion);
  const args: SchemaUpgradeArguments = {
    mode: "copy",
    sourceDatabase: sourceFixture.databaseFilename,
    database: join(directory, "schema48-copy.sqlite"),
    p39ReportDatabase: join(directory, "schema48-p39-report.sqlite"),
    copyManifest: join(directory, "schema48-copy-manifest.jsonl"),
  };
  try {
    const sourceDigest = logicalSqliteDigest(sourceFixture.databaseFilename);
    const sourcePrefix = prefixSignature(
      sourceFixture.databaseFilename,
      sourceVersion,
      descriptorHashesThrough(sourceVersion),
    );
    await runSchemaUpgrade(args);
    expect(readUserVersion(args.database)).toBe(59);
    expect(readUserVersion(sourceFixture.databaseFilename)).toBe(sourceVersion);
    expect(logicalSqliteDigest(sourceFixture.databaseFilename)).toBe(
      sourceDigest,
    );
    expect(
      prefixSignature(
        sourceFixture.databaseFilename,
        sourceVersion,
        descriptorHashesThrough(sourceVersion),
      ),
    ).toBe(sourcePrefix);
    const manifestRecords = readSchemaUpgradeManifest(
      args.copyManifest,
    ).records.map(({ record }) => record);
    expect(lastManifestRecord(args)).toMatchObject({
      kind: "Committed",
      step: "0059",
      fromVersion: 58,
      toVersion: 59,
    });
    await extraAssertions?.({
      args,
      sourceFilename: sourceFixture.databaseFilename,
      manifestRecords,
    });
  } finally {
    sourceFixture.cleanup();
    removeV39PrivateTestDirectory(directory);
  }
};

// Shared harness for corrupt-source rejection cases: clone a pinned schema,
// mutate it, and assert the copy fails before creating a target, leaving the
// source byte-identical.
export const corruptSourceError = async (
  createClone: (
    targetVersion: 44 | 45 | 46 | 47 | 48,
  ) => Promise<DisposableDatabaseFixture>,
  cloneVersion: 44 | 45 | 46 | 47 | 48,
  label: string,
  mutate: (sourceFixture: DisposableDatabaseFixture) => void | Promise<void>,
): Promise<unknown> => {
  let failure: unknown;
  const directory = makeV39PrivateTestDirectory(
    process.cwd(),
    `.schema-upgrade-${label}-`,
  );
  const sourceFixture = await createClone(cloneVersion);
  const args = schema48CopyArgs(directory, sourceFixture.databaseFilename);
  try {
    await mutate(sourceFixture);
    const sourceDigest = logicalSqliteDigest(sourceFixture.databaseFilename);
    try {
      await runSchemaUpgrade(args);
    } catch (cause) {
      failure = cause;
    }
    expect(logicalSqliteDigest(sourceFixture.databaseFilename)).toBe(
      sourceDigest,
    );
    expect(existsSync(args.database)).toBe(false);
  } finally {
    sourceFixture.cleanup();
    removeV39PrivateTestDirectory(directory);
  }
  if (failure === undefined) throw new Error("expected the copy to fail");
  return failure;
};

// Open a read-only target connection, run assertions against it, close.
export const withReadOnlyTarget = (
  filename: string,
  assert: (target: DatabaseSync) => void,
): void => {
  const target = new DatabaseSync(filename, { readOnly: true });
  try {
    assert(target);
  } finally {
    target.close();
  }
};

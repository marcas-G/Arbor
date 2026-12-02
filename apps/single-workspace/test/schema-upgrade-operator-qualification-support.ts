import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import {
  makeP39PrivateTestDirectory,
  removeP39PrivateTestDirectory,
} from "../../../tests/support/windows-deployment-qualification.js";
import {
  existingPathIdentity,
  logicalSqliteDigest,
  readSchemaUpgradeManifest,
  readUserVersion,
  sqliteSchemaSignature,
  verifyP39ReportEvidence,
} from "../src/maintenance/schema-upgrade-manifest.js";
import {
  runSchemaUpgrade,
  type SchemaUpgradeArguments,
  type SchemaUpgradePreviewTemplate,
  type SchemaUpgradeTestHooks,
} from "../src/schema-upgrade.js";
import {
  copyArgs,
  copyReportSidecar,
  type DisposableDatabaseFixture,
  lastManifestRecord,
  moveSqliteFiles,
  resumeInChildProcess,
  runWithStopAt,
  schema48CopyArgs,
  seedSchema51WorkForOfflineQualification,
  seedVersion38,
  withReadOnlyTarget,
} from "./schema-upgrade-operator-support.js";

export const runExhaustiveResumeAndTamperQualification = async (previewCache: {
  template: SchemaUpgradePreviewTemplate | undefined;
}): Promise<void> => {
  const directory = makeP39PrivateTestDirectory(
    process.cwd(),
    ".schema-upgrade-cli-",
  );
  const args = copyArgs(directory);
  const resumeArgs = { ...args, mode: "resume-copy" as const };
  let previewTemplate = previewCache.template;
  const runPreparedUpgrade = (
    input: SchemaUpgradeArguments,
    hooks: SchemaUpgradeTestHooks = {},
  ) =>
    runSchemaUpgrade(input, {
      ...hooks,
      ...(previewTemplate === undefined ? {} : { previewTemplate }),
      onPreviewTemplate: (template) => {
        previewTemplate ??= template;
        previewCache.template ??= template;
        hooks.onPreviewTemplate?.(template);
      },
    });
  try {
    await seedVersion38(args.sourceDatabase as string);
    const sourceDigest = logicalSqliteDigest(args.sourceDatabase as string);
    // First run: copy mode, stopped before the P39 transaction.
    await runWithStopAt(
      (hooks) => runPreparedUpgrade(args, hooks),
      "before",
      39,
    );
    expect(readUserVersion(args.sourceDatabase as string)).toBe(38);
    expect(logicalSqliteDigest(args.sourceDatabase as string)).toBe(
      sourceDigest,
    );
    expect(readUserVersion(args.database)).toBe(38);
    expect(lastManifestRecord(args)).toMatchObject({
      kind: "Prepared",
      step: "p39-0037-0039",
    });
    // Resume matrix 39-45: stop before or after each migration's commit;
    // the boundary is recorded Prepared and the version stays behind.
    for (const [version, step] of [
      [39, "p39-0037-0039"],
      [40, "0040"],
      [41, "0041"],
      [42, "0042"],
      [43, "0043"],
      [44, "0044"],
      [45, "0045"],
    ] as const) {
      await runWithStopAt(
        (hooks) => runPreparedUpgrade(resumeArgs, hooks),
        "before",
        version,
      );
      expect(readUserVersion(args.database)).toBe(version - 1);
      expect(lastManifestRecord(args)).toMatchObject({
        kind: "Prepared",
        step,
      });
      await runWithStopAt(
        (hooks) => runPreparedUpgrade(resumeArgs, hooks),
        "after",
        version,
      );
      expect(readUserVersion(args.database)).toBe(version);
      expect(lastManifestRecord(args)).toMatchObject({
        kind: "Prepared",
        step,
      });
    }
    await runPreparedUpgrade(resumeArgs);
    expect(readUserVersion(args.database)).toBe(59);
    const beforeNoOpDigest = logicalSqliteDigest(args.database);
    let version59ReopenedNoOp = false;
    await runPreparedUpgrade(resumeArgs, {
      afterLatestVersionNoOpVerification: () => {
        version59ReopenedNoOp = true;
      },
    });
    expect(version59ReopenedNoOp).toBe(true);
    expect(logicalSqliteDigest(args.database)).toBe(beforeNoOpDigest);
    const completeHeadLength = readSchemaUpgradeManifest(args.copyManifest)
      .records.length;
    const expectRefusalWithoutTargetChange = async (
      altered: SchemaUpgradeArguments,
      message: RegExp,
      hooks: SchemaUpgradeTestHooks = {},
    ) => {
      const targetDigest = logicalSqliteDigest(args.database);
      await expect(runPreparedUpgrade(altered, hooks)).rejects.toThrow(message);
      expect(readUserVersion(args.database)).toBe(59);
      expect(logicalSqliteDigest(args.database)).toBe(targetDigest);
      expect(readSchemaUpgradeManifest(args.copyManifest).records).toHaveLength(
        completeHeadLength,
      );
    };
    await expectRefusalWithoutTargetChange(
      {
        ...resumeArgs,
        sourceDatabase: join(directory, "missing-source.sqlite"),
      },
      /canonical|path|identity/u,
    );
    await expectRefusalWithoutTargetChange(
      {
        ...resumeArgs,
        p39ReportDatabase: join(directory, "missing-report.sqlite"),
      },
      /canonical|path|identity/u,
    );
    await expectRefusalWithoutTargetChange(
      {
        ...resumeArgs,
        copyManifest: join(directory, "missing-manifest.jsonl"),
      },
      /canonical|path|identity/u,
    );

    const deletedReportPath = join(directory, "report-deleted.sqlite");
    let reportDeleted = false;
    try {
      await expectRefusalWithoutTargetChange(
        resumeArgs,
        /report|identity|path/u,
        {
          beforeMaintenancePermitAcquire: () => {
            reportDeleted = true;
            moveSqliteFiles(args.p39ReportDatabase, deletedReportPath);
          },
        },
      );
    } finally {
      if (reportDeleted) {
        moveSqliteFiles(deletedReportPath, args.p39ReportDatabase);
      }
    }

    const replacementReportPath = join(directory, "report-replacement.sqlite");
    const displacedReportPath = join(directory, "report-original.sqlite");
    await copyReportSidecar(args.p39ReportDatabase, replacementReportPath);
    let reportReplaced = false;
    try {
      await expectRefusalWithoutTargetChange(
        resumeArgs,
        /report|identity|path/u,
        {
          beforeMaintenancePermitAcquire: () => {
            reportReplaced = true;
            moveSqliteFiles(args.p39ReportDatabase, displacedReportPath);
            moveSqliteFiles(replacementReportPath, args.p39ReportDatabase);
          },
        },
      );
    } finally {
      if (reportReplaced) {
        moveSqliteFiles(args.p39ReportDatabase, replacementReportPath);
        moveSqliteFiles(displacedReportPath, args.p39ReportDatabase);
      }
    }

    const originalVersion = new DatabaseSync(args.database);
    try {
      originalVersion.exec("PRAGMA user_version = 41");
    } finally {
      originalVersion.close();
    }
    await expect(runPreparedUpgrade(resumeArgs)).rejects.toThrow(
      /target|boundary|prefix|version|duplicate column/u,
    );
    const restoredVersion = new DatabaseSync(args.database);
    try {
      restoredVersion.exec("PRAGMA user_version = 50");
    } finally {
      restoredVersion.close();
    }
    expect(readUserVersion(args.database)).toBe(50);

    const targetBeforeTamper = logicalSqliteDigest(args.database);
    const tamperTarget = new DatabaseSync(args.database);
    try {
      tamperTarget.exec("CREATE TABLE schema_upgrade_tamper(value TEXT)");
    } finally {
      tamperTarget.close();
    }
    await expect(runPreparedUpgrade(resumeArgs)).rejects.toThrow(
      /content|boundary|manifest/u,
    );
    const restoreTarget = new DatabaseSync(args.database);
    try {
      restoreTarget.exec("DROP TABLE schema_upgrade_tamper");
    } finally {
      restoreTarget.close();
    }
    expect(logicalSqliteDigest(args.database)).toBe(targetBeforeTamper);

    const badReport = new DatabaseSync(args.p39ReportDatabase);
    try {
      badReport
        .prepare(
          "INSERT INTO p39_migration_block_reports(report_key,content_hash,report_json) VALUES(?,?,?)",
        )
        .run("a".repeat(64), "b".repeat(64), "{}");
    } finally {
      badReport.close();
    }
    await expectRefusalWithoutTargetChange(resumeArgs, /report|hash|schema/u);

    const manifestText = readFileSync(args.copyManifest, "utf8");
    const lines = manifestText.trimEnd().split("\n");
    const last = lines.at(-1);
    if (last === undefined) throw new Error("manifest unexpectedly empty");
    const finalEnvelope = JSON.parse(last) as { hash: string };
    finalEnvelope.hash = `${finalEnvelope.hash[0] === "0" ? "1" : "0"}${finalEnvelope.hash.slice(1)}`;
    lines[lines.length - 1] = JSON.stringify(finalEnvelope);
    writeFileSync(args.copyManifest, `${lines.join("\n")}\n`);
    await expect(runPreparedUpgrade(resumeArgs)).rejects.toThrow(/hash chain/u);
    expect(readUserVersion(args.sourceDatabase as string)).toBe(38);
    expect(logicalSqliteDigest(args.sourceDatabase as string)).toBe(
      sourceDigest,
    );
  } finally {
    removeP39PrivateTestDirectory(directory);
  }
};

export const runCompetingCliResumeRaceQualification =
  async (): Promise<void> => {
    const directory = makeP39PrivateTestDirectory(
      process.cwd(),
      ".schema-upgrade-race-",
    );
    const args = copyArgs(directory);
    let failure: unknown;
    try {
      await seedVersion38(args.sourceDatabase as string);
      await expect(
        runSchemaUpgrade(args, {
          beforeDatabaseTransaction: (version) => {
            if (version === 59) throw new Error("stop before schema 59 commit");
          },
        }),
      ).rejects.toThrow("stop before schema 59 commit");
      const complete = readSchemaUpgradeManifest(args.copyManifest);
      const preparedIndex = complete.records.findIndex(
        ({ record }) => record.kind === "Prepared" && record.step === "0059",
      );
      if (preparedIndex < 0)
        throw new Error("schema 59 Prepared boundary was not recorded");
      const lines = readFileSync(args.copyManifest, "utf8")
        .trimEnd()
        .split("\n");
      const pendingManifest = `${lines.slice(0, preparedIndex + 1).join("\n")}\n`;
      writeFileSync(args.copyManifest, pendingManifest);
      const baseline = await resumeInChildProcess(args);
      expect(baseline.code, baseline.output).toBe(0);
      expect(baseline.output).toContain(
        `Schema upgrade completed at version ${readUserVersion(args.database)}.`,
      );
      expect(
        readSchemaUpgradeManifest(args.copyManifest).records.filter(
          ({ record }) => record.kind === "Committed" && record.step === "0059",
        ),
      ).toHaveLength(1);

      writeFileSync(args.copyManifest, pendingManifest);
      const before = preparedIndex + 1;
      const concurrent = await Promise.all([
        resumeInChildProcess(args),
        resumeInChildProcess(args),
      ]);
      expect(
        concurrent.map(({ code }) => code),
        JSON.stringify(concurrent.map(({ output }) => output)),
      ).toEqual([0, 0]);
      expect(readUserVersion(args.database)).toBe(59);
      const completed = readSchemaUpgradeManifest(args.copyManifest);
      expect(
        completed.records.filter(
          ({ record }) => record.kind === "Committed" && record.step === "0059",
        ),
      ).toHaveLength(1);
      expect(completed.records.length).toBe(before + 1);
    } catch (cause) {
      failure = cause;
    }
    try {
      removeP39PrivateTestDirectory(directory);
    } catch (cleanupCause) {
      failure =
        failure === undefined
          ? cleanupCause
          : new AggregateError(
              [failure, cleanupCause],
              "CLI resume race and fixture cleanup both failed",
            );
    }
    if (failure !== undefined) throw failure;
  };

export const runSchema51BackfillQualification = async (
  sourceFixture: DisposableDatabaseFixture,
  createSchema58Source: () => Promise<DisposableDatabaseFixture>,
): Promise<void> => {
  const directory = makeP39PrivateTestDirectory(
    process.cwd(),
    ".schema-upgrade-50-noop-",
  );
  const args = schema48CopyArgs(directory, sourceFixture.databaseFilename);
  try {
    expect(readUserVersion(sourceFixture.databaseFilename)).toBe(51);
    seedSchema51WorkForOfflineQualification(sourceFixture.databaseFilename);
    const sourceDigest = logicalSqliteDigest(sourceFixture.databaseFilename);
    let reopened = false;
    await expect(
      runSchemaUpgrade(args, {
        beforeDatabaseTransaction: (version) => {
          if (version === 52) throw new Error("stop before P52 commit");
        },
      }),
    ).rejects.toThrow("stop before P52 commit");
    expect(readUserVersion(args.database)).toBe(51);
    expect(lastManifestRecord(args)).toMatchObject({
      kind: "Prepared",
      step: "0052",
      fromVersion: 51,
    });
    await expect(
      runSchemaUpgrade(
        { ...args, mode: "resume-copy" },
        {
          afterDatabaseCommit: (version) => {
            if (version === 52) throw new Error("stop after P52 commit");
          },
        },
      ),
    ).rejects.toThrow("stop after P52 commit");
    expect(readUserVersion(args.database)).toBe(52);
    expect(lastManifestRecord(args)).toMatchObject({
      kind: "Prepared",
      step: "0052",
      fromVersion: 51,
    });
    await runSchemaUpgrade(
      { ...args, mode: "resume-copy" },
      {
        afterLatestVersionNoOpVerification: (evidence) => {
          reopened = evidence.userVersion === 59 && evidence.reopenedReadOnly;
        },
      },
    );
    expect(reopened).toBe(true);
    expect(readUserVersion(sourceFixture.databaseFilename)).toBe(51);
    expect(logicalSqliteDigest(sourceFixture.databaseFilename)).toBe(
      sourceDigest,
    );
    expect(readUserVersion(args.database)).toBe(59);
    withReadOnlyTarget(args.database, (target) => {
      const backfill = target
        .prepare(
          `SELECT work_id, work_revision, contract_json, contract_sha256,
                  record_kind, source_command_id, actor, provenance_json,
                  recorded_at
             FROM work_contract_revisions`,
        )
        .get() as Record<string, unknown> | undefined;
      expect(backfill).toMatchObject({
        work_id: "wrk_p52_offline",
        work_revision: 4,
        record_kind: "LegacyCurrentSnapshot",
        source_command_id: null,
        actor: null,
        recorded_at: "t4",
      });
      expect(JSON.parse(String(backfill?.contract_json))).toMatchObject({
        objective: "offline legacy objective",
        verificationMission: {
          goal: "offline legacy mission",
        },
      });
      expect(String(backfill?.contract_sha256)).toMatch(/^[0-9a-f]{64}$/u);
      expect(target.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    });
    const targetDigest = logicalSqliteDigest(args.database);
    await runSchemaUpgrade({ ...args, mode: "resume-copy" });
    expect(readUserVersion(args.database)).toBe(59);
    expect(logicalSqliteDigest(args.database)).toBe(targetDigest);
    const schema59Source = await createSchema58Source();
    try {
      const schema59Args = {
        ...schema48CopyArgs(directory, schema59Source.databaseFilename),
        database: join(directory, "schema59-source-copy.sqlite"),
        p39ReportDatabase: join(directory, "schema59-source-report.sqlite"),
        copyManifest: join(directory, "schema59-source-manifest.jsonl"),
      };
      expect(readUserVersion(schema59Source.databaseFilename)).toBe(59);
      const source59Digest = logicalSqliteDigest(
        schema59Source.databaseFilename,
      );
      await runSchemaUpgrade(schema59Args);
      expect(readUserVersion(schema59Args.database)).toBe(59);
      expect(logicalSqliteDigest(schema59Args.database)).toBe(source59Digest);
      expect(
        readSchemaUpgradeManifest(schema59Args.copyManifest).header
          .sourceUserVersion,
      ).toBe(59);
      expect(
        readSchemaUpgradeManifest(schema59Args.copyManifest).records.some(
          ({ record }) => record.kind === "Prepared",
        ),
      ).toBe(false);
    } finally {
      schema59Source.cleanup();
    }
  } finally {
    sourceFixture.cleanup();
    removeP39PrivateTestDirectory(directory);
  }
};

export const runSchema57InterruptedResumeQualification = async (
  source: DisposableDatabaseFixture,
  boundary: "before" | "after",
): Promise<void> => {
  const directory = makeP39PrivateTestDirectory(
    process.cwd(),
    ".schema58-copy-resume-",
  );
  const args = {
    ...copyArgs(directory),
    sourceDatabase: source.databaseFilename,
  };
  try {
    const sourceDigest = logicalSqliteDigest(source.databaseFilename);
    const interrupt = (version: number) => {
      if (version === 58) throw new Error("schema 58 interruption");
    };
    await expect(
      runSchemaUpgrade(
        args,
        boundary === "before"
          ? { beforeDatabaseTransaction: interrupt }
          : { afterDatabaseCommit: interrupt },
      ),
    ).rejects.toThrow("schema 58 interruption");
    expect(readUserVersion(args.database)).toBe(
      boundary === "before" ? 57 : 58,
    );
    withReadOnlyTarget(args.database, (interrupted) => {
      expect(
        interrupted
          .prepare(
            "SELECT name FROM sqlite_master WHERE name='workspace_permission_modes'",
          )
          .all(),
      ).toHaveLength(boundary === "before" ? 0 : 1);
      expect(interrupted.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    });
    await runSchemaUpgrade({ ...args, mode: "resume-copy" });
    expect(readUserVersion(args.database)).toBe(59);
    expect(sqliteSchemaSignature(args.database)).toBe(
      "09fcbbffa188957e9a833c28c351a8d83282afd82387440158938735bf71f4b7",
    );
    expect(lastManifestRecord(args)).toMatchObject({
      kind: "Committed",
      step: "0059",
      fromVersion: 58,
      toVersion: 59,
    });
    const targetDigest = logicalSqliteDigest(args.database);
    await runSchemaUpgrade({ ...args, mode: "resume-copy" });
    expect(logicalSqliteDigest(args.database)).toBe(targetDigest);
    expect(readUserVersion(source.databaseFilename)).toBe(57);
    expect(logicalSqliteDigest(source.databaseFilename)).toBe(sourceDigest);
  } finally {
    source.cleanup();
    removeP39PrivateTestDirectory(directory);
  }
};

export const runBlockedCopyIsolationQualification = async (): Promise<void> => {
  const directory = makeP39PrivateTestDirectory(
    process.cwd(),
    ".schema-upgrade-isolated-",
  );
  const args = copyArgs(directory);
  try {
    await seedVersion38(args.sourceDatabase as string);
    const source = new DatabaseSync(args.sourceDatabase as string);
    try {
      source.exec("PRAGMA foreign_keys = OFF");
      source
        .prepare(
          `INSERT INTO tool_invocations (
         invocation_id, execution_id, workspace_id, tool_name, tool_version,
         side_effect_semantics, arguments_json, resolved_regions_json,
         approval_id, effect_admission_state, intent_at, settled_at,
         settlement_kind, settlement_json, result_ref
       ) VALUES (?, 'exe_legacy_orphan', 'ws_legacy_orphan', 'read', '1',
                 'ReadOnly', '{}', '[]', NULL, 'NotAdmitted', 't1', NULL,
                 NULL, NULL, NULL)`,
        )
        .run("tin_cli_blocker");
    } finally {
      source.close();
    }
    const sourceDigest = logicalSqliteDigest(args.sourceDatabase as string);
    await expect(runSchemaUpgrade(args)).rejects.toThrow(
      /permanently isolated/u,
    );
    expect(readUserVersion(args.database)).toBe(38);
    expect(logicalSqliteDigest(args.sourceDatabase as string)).toBe(
      sourceDigest,
    );
    const reportRows = verifyP39ReportEvidence(
      args.p39ReportDatabase,
      existingPathIdentity(args.p39ReportDatabase),
    );
    expect(reportRows).toHaveLength(1);
    expect(lastManifestRecord(args)?.kind).toBe("Isolated");
    const targetDigest = logicalSqliteDigest(args.database);
    await expect(
      runSchemaUpgrade({ ...args, mode: "resume-copy" }),
    ).rejects.toThrow(/permanently isolates/u);
    expect(readUserVersion(args.database)).toBe(38);
    expect(logicalSqliteDigest(args.database)).toBe(targetDigest);
  } finally {
    removeP39PrivateTestDirectory(directory);
  }
};

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readRuntime } from "../user-runtime.mjs";
import { formatCliMessage } from "./i18n-cli.mjs";

export const readTargetVersion = (root) => {
  for (const filename of ["RELEASE_MANIFEST.json", "package.json"]) {
    try {
      const raw = JSON.parse(readFileSync(resolve(root, filename), "utf8"));
      if (
        typeof raw?.version === "string" &&
        raw.version.length > 0 &&
        raw.version !== "0.0.0"
      ) {
        return raw.version;
      }
    } catch {
      // Installed bundles omit repo-root package.json; checkouts omit RELEASE_MANIFEST.json.
    }
  }
  return "1.0.0";
};

export const resolvePersistenceSqliteDistPath = (root) => {
  const candidates = [
    resolve(
      root,
      "apps/single-workspace/node_modules/@arbor/persistence-sqlite/dist/index.js",
    ),
    resolve(root, "adapters/persistence-sqlite/dist/index.js"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
};

export const runUpgradeCli = async ({
  root,
  databaseFile,
  url,
  locale = "en",
  checkOnly = false,
  stopIfRunning = false,
  prepareBuild,
  stopRunningDaemon,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
}) => {
  const targetVersion = readTargetVersion(root);
  const running = await readRuntime(url, databaseFile);
  if (running !== null) {
    if (stopIfRunning && typeof stopRunningDaemon === "function") {
      const stopped = await stopRunningDaemon();
      if (!stopped || (await readRuntime(url, databaseFile)) !== null) {
        stderr(`${formatCliMessage("cli.upgrade.daemonRunning", locale)}\n`);
        return 1;
      }
    } else {
      stderr(`${formatCliMessage("cli.upgrade.daemonRunning", locale)}\n`);
      return 1;
    }
  }

  if (typeof prepareBuild === "function" && prepareBuild() === null) {
    stderr(`${formatCliMessage("cli.upgrade.buildFailed", locale)}\n`);
    return 1;
  }

  const migratorPath = resolve(
    root,
    "apps/single-workspace/dist/user-db-migrator.js",
  );
  const sqliteDistPath = resolvePersistenceSqliteDistPath(root);
  if (!existsSync(migratorPath) || sqliteDistPath === null) {
    stderr(`${formatCliMessage("cli.upgrade.buildFailed", locale)}\n`);
    return 1;
  }

  const migrator = await import(pathToFileURL(migratorPath).href);
  const sqlite = await import(pathToFileURL(sqliteDistPath).href);
  const targetSchemaVersion = sqlite.CURRENT_SCHEMA_VERSION;

  stdout(
    `${formatCliMessage("cli.upgrade.checking", locale, {
      currentVersion: targetVersion,
    })}\n`,
  );

  if (checkOnly) {
    const lineage = migrator.inspectDatabaseLineage(databaseFile);
    if (!lineage.exists || lineage.userVersion === 0) {
      stdout(
        `${formatCliMessage("cli.upgrade.checkFresh", locale, {
          targetVersion,
        })}\n`,
      );
      return 0;
    }
    if (!lineage.hasReleaseLineage) {
      stderr(`${formatCliMessage("cli.upgrade.unreleasedDev", locale)}\n`);
      return 1;
    }
    if (lineage.userVersion > targetSchemaVersion) {
      stderr(
        `${formatCliMessage("cli.upgrade.newerThanBinary", locale, {
          fromSchema: lineage.userVersion,
          targetSchema: targetSchemaVersion,
        })}\n`,
      );
      return 1;
    }
    if (lineage.userVersion < targetSchemaVersion) {
      stdout(
        `${formatCliMessage("cli.upgrade.checkAvailable", locale, {
          fromSchema: lineage.userVersion,
          targetSchema: targetSchemaVersion,
        })}\n`,
      );
      return 0;
    }
    stdout(
      `${formatCliMessage("cli.upgrade.upToDate", locale, {
        version: lineage.releaseVersion ?? targetVersion,
        schema: lineage.userVersion,
      })}\n`,
    );
    return 0;
  }

  try {
    const result = await migrator.migrateUserDatabase({
      databaseFile,
      targetReleaseVersion: targetVersion,
    });
    if (result.status === "up-to-date") {
      stdout(
        `${formatCliMessage("cli.upgrade.upToDate", locale, {
          version: result.releaseVersion,
          schema: result.schemaVersion,
        })}\n`,
      );
    } else {
      stdout(
        `${formatCliMessage("cli.upgrade.completed", locale, {
          targetVersion: result.releaseVersion,
        })}\n`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof migrator.UserDbMigrationError) {
      if (error.code === "backup/migration-aborted") {
        stderr(
          `${formatCliMessage("cli.upgrade.aborted", locale, {
            backupId: error.backupId ?? "unknown",
          })}\n`,
        );
      }
      stderr(
        `${error.recoveryGuidance[locale] ?? error.recoveryGuidance.en}\n`,
      );
      return 1;
    }
    stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
};

export const runBackupCli = async ({
  root,
  command,
  databaseFile,
  locale,
  from,
  to,
  explicitDataDir,
  prepareBuild,
}) => {
  if (process.platform !== "linux") {
    console.error(formatCliMessage("cli.backup.linuxOnly", locale));
    return 1;
  }
  if (
    (command === "backup" && (!to || to.startsWith("--"))) ||
    (command !== "backup" && (!from || from.startsWith("--"))) ||
    (command === "restore" &&
      (!explicitDataDir || explicitDataDir.startsWith("--")))
  ) {
    console.error(formatCliMessage("cli.backup.missingArgs", locale));
    return 1;
  }
  if (prepareBuild() === null) {
    console.error(formatCliMessage("cli.backup.buildNotReady", locale));
    return 1;
  }
  try {
    const operator = await import(
      pathToFileURL(
        resolve(root, "apps/single-workspace/dist/user-data-backup.js"),
      ).href
    );
    if (command === "backup") {
      const report = await operator.createUserDataBackup(databaseFile, to);
      console.log(
        formatCliMessage("cli.backup.created", locale, {
          backupId: resolve(to),
          sha256: report.files.find((f) => f.path === "arbor.db")?.sha256 ?? "",
        }),
      );
      if (report.symbolicEnvironmentSnapshotReferences > 0)
        console.log(
          `注意：${report.symbolicEnvironmentSnapshotReferences} 条环境快照记录只有引用标记，未据此恢复内容字节。`,
        );
    } else if (command === "verify-backup") {
      const report = operator.verifyUserDataBackup(from);
      console.log(
        formatCliMessage("cli.backup.verified", locale, {
          count: report.files.length,
        }),
      );
      if (report.symbolicEnvironmentSnapshotReferences > 0)
        console.log(
          `注意：${report.symbolicEnvironmentSnapshotReferences} 条环境快照记录只有引用标记，校验不代表这些字节已保存。`,
        );
    } else {
      const report = await operator.restoreUserDataBackup(
        from,
        explicitDataDir,
      );
      console.log(
        formatCliMessage("cli.backup.restored", locale, {
          target: resolve(explicitDataDir),
          leases: report.invalidatedLeases,
        }),
      );
      console.log(formatCliMessage("cli.backup.restoreNote", locale));
    }
    return 0;
  } catch (cause) {
    const code =
      cause instanceof Error && "code" in cause
        ? String(cause.code)
        : "invalid-or-incomplete-backup";
    console.error(
      formatCliMessage("cli.backup.failed", locale, {
        code: code.replace(/[^a-zA-Z0-9-]/gu, "?").slice(0, 100),
      }),
    );
    return 1;
  }
};

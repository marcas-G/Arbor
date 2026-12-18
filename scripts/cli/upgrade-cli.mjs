import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { EXIT_CODES } from "./cli-parser.mjs";
import { formatCliMessage } from "./i18n-cli.mjs";
import { readRuntime } from "./user-runtime.mjs";

const pathExists = (p) => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};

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
  return candidates.find((candidate) => pathExists(candidate)) ?? null;
};

export const runUpgradeCli = async ({
  root,
  databaseFile,
  blobDir,
  url,
  locale = "en",
  checkOnly = false,
  stopIfRunning = false,
  json = false,
  prepareBuild,
  stopRunningDaemon,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
}) => {
  const emitJson = (payload) => stdout(`${JSON.stringify(payload, null, 2)}\n`);
  const targetVersion = readTargetVersion(root);
  const running = await readRuntime(url, databaseFile);
  if (running !== null) {
    if (stopIfRunning && typeof stopRunningDaemon === "function") {
      const stopped = await stopRunningDaemon();
      if (!stopped || (await readRuntime(url, databaseFile)) !== null) {
        const msg = formatCliMessage("cli.upgrade.daemonRunning", locale);
        if (json) emitJson({ ok: false, error: msg });
        else stderr(`${msg}\n`);
        return EXIT_CODES.RUNTIME_ERROR;
      }
    } else {
      const msg = formatCliMessage("cli.upgrade.daemonRunning", locale);
      if (json) emitJson({ ok: false, error: msg });
      else stderr(`${msg}\n`);
      return EXIT_CODES.RUNTIME_ERROR;
    }
  }

  if (typeof prepareBuild === "function" && prepareBuild() === null) {
    const msg = formatCliMessage("cli.upgrade.buildFailed", locale);
    if (json) emitJson({ ok: false, error: msg });
    else stderr(`${msg}\n`);
    return EXIT_CODES.ENV_NOT_READY;
  }

  const migratorPath = resolve(
    root,
    "apps/single-workspace/dist/maintenance/user-db-migrator.js",
  );
  const sqliteDistPath = resolvePersistenceSqliteDistPath(root);
  if (!pathExists(migratorPath) || sqliteDistPath === null) {
    const msg = formatCliMessage("cli.upgrade.buildFailed", locale);
    if (json) emitJson({ ok: false, error: msg });
    else stderr(`${msg}\n`);
    return EXIT_CODES.ENV_NOT_READY;
  }

  const migrator = await import(pathToFileURL(migratorPath).href);
  const sqlite = await import(pathToFileURL(sqliteDistPath).href);
  const targetSchemaVersion = sqlite.CURRENT_SCHEMA_VERSION;

  if (!json) {
    stdout(
      `${formatCliMessage("cli.upgrade.checking", locale, {
        currentVersion: targetVersion,
      })}\n`,
    );
  }

  if (checkOnly) {
    const lineage = migrator.inspectDatabaseLineage(databaseFile);
    if (!lineage.exists || lineage.userVersion === 0) {
      const msg = formatCliMessage("cli.upgrade.checkFresh", locale, {
        targetVersion,
      });
      if (json)
        emitJson({ ok: true, status: "fresh", targetVersion, message: msg });
      else stdout(`${msg}\n`);
      return EXIT_CODES.SUCCESS;
    }
    if (!lineage.hasReleaseLineage) {
      const msg = formatCliMessage("cli.upgrade.unreleasedDev", locale);
      if (json) emitJson({ ok: false, status: "unreleased-dev", error: msg });
      else stderr(`${msg}\n`);
      return EXIT_CODES.RUNTIME_ERROR;
    }
    if (lineage.userVersion > targetSchemaVersion) {
      const msg = formatCliMessage("cli.upgrade.newerThanBinary", locale, {
        fromSchema: lineage.userVersion,
        targetSchema: targetSchemaVersion,
      });
      if (json)
        emitJson({ ok: false, status: "newer-than-binary", error: msg });
      else stderr(`${msg}\n`);
      return EXIT_CODES.RUNTIME_ERROR;
    }
    if (lineage.userVersion < targetSchemaVersion) {
      const msg = formatCliMessage("cli.upgrade.checkAvailable", locale, {
        fromSchema: lineage.userVersion,
        targetSchema: targetSchemaVersion,
      });
      if (json) {
        emitJson({
          ok: true,
          status: "upgrade-available",
          fromSchema: lineage.userVersion,
          targetSchema: targetSchemaVersion,
          message: msg,
        });
      } else stdout(`${msg}\n`);
      return EXIT_CODES.SUCCESS;
    }
    const msg = formatCliMessage("cli.upgrade.upToDate", locale, {
      version: lineage.releaseVersion ?? targetVersion,
      schema: lineage.userVersion,
    });
    if (json) {
      emitJson({
        ok: true,
        status: "up-to-date",
        version: lineage.releaseVersion ?? targetVersion,
        schema: lineage.userVersion,
        message: msg,
      });
    } else stdout(`${msg}\n`);
    return EXIT_CODES.SUCCESS;
  }

  try {
    const result = await migrator.migrateUserDatabase({
      databaseFile,
      ...(blobDir !== undefined ? { blobDir } : {}),
      targetReleaseVersion: targetVersion,
    });
    if (json) {
      emitJson({ ok: true, ...result });
      return EXIT_CODES.SUCCESS;
    }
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
    return EXIT_CODES.SUCCESS;
  } catch (error) {
    if (error instanceof migrator.UserDbMigrationError) {
      if (json) {
        emitJson({
          ok: false,
          code: error.code,
          backupId: error.backupId ?? null,
          error: error.recoveryGuidance[locale] ?? error.recoveryGuidance.en,
        });
        return EXIT_CODES.RUNTIME_ERROR;
      }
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
      return EXIT_CODES.RUNTIME_ERROR;
    }
    const detail = error instanceof Error ? error.message : String(error);
    if (json) emitJson({ ok: false, error: detail });
    else stderr(`${detail}\n`);
    return EXIT_CODES.RUNTIME_ERROR;
  }
};

const listManagedBackups = (dataDir) => {
  const backupsRoot = resolve(dataDir, "backups");
  const snapshots = [];
  const scanDir = (dir, category) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = join(dir, entry.name);
      let manifest = null;
      for (const name of [
        "backup.json",
        "backup-manifest.json",
        "manifest.json",
      ]) {
        try {
          manifest = JSON.parse(readFileSync(join(fullPath, name), "utf8"));
          break;
        } catch {
          // Not present under this filename.
        }
      }
      if (manifest !== null) {
        snapshots.push({
          id: entry.name,
          category,
          path: fullPath,
          createdAt: manifest.createdAt ?? manifest.timestamp ?? null,
          schemaVersion: manifest.schemaVersion ?? manifest.schema ?? null,
          fileCount: Array.isArray(manifest.files)
            ? manifest.files.length
            : null,
        });
      }
    }
  };
  for (const category of ["manual", "auto", "pre-upgrade"]) {
    scanDir(join(backupsRoot, category), category);
  }
  scanDir(backupsRoot, "root");
  snapshots.sort((a, b) =>
    String(b.createdAt ?? b.id).localeCompare(String(a.createdAt ?? a.id)),
  );
  return { backupsRoot, snapshots };
};

export const runBackupCli = async ({
  root,
  command,
  databaseFile,
  blobDir,
  locale = "en",
  from,
  to,
  explicitDataDir,
  json = false,
  prepareBuild,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
}) => {
  const normalizedCommand =
    command === "create"
      ? "backup"
      : command === "verify"
        ? "verify-backup"
        : command;

  if (normalizedCommand === "list") {
    const { backupsRoot, snapshots } = listManagedBackups(
      dirname(databaseFile),
    );
    if (json) {
      stdout(
        `${JSON.stringify({ ok: true, backupsRoot, snapshots }, null, 2)}\n`,
      );
      return EXIT_CODES.SUCCESS;
    }
    if (snapshots.length === 0) {
      stdout(
        `${formatCliMessage("cli.backup.listEmpty", locale, { dir: backupsRoot })}\n`,
      );
      return EXIT_CODES.SUCCESS;
    }
    for (const snap of snapshots) {
      stdout(
        `${snap.id}  [${snap.category}]  ${snap.createdAt ?? "unknown-time"}  ${snap.path}\n`,
      );
    }
    return EXIT_CODES.SUCCESS;
  }

  if (process.platform !== "linux") {
    const msg = formatCliMessage("cli.backup.linuxOnly", locale);
    if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else stderr(`${msg}\n`);
    return EXIT_CODES.ENV_NOT_READY;
  }
  if (
    (normalizedCommand === "backup" && (!to || to.startsWith("--"))) ||
    (normalizedCommand !== "backup" && (!from || from.startsWith("--"))) ||
    (normalizedCommand === "restore" &&
      (!explicitDataDir || explicitDataDir.startsWith("--")))
  ) {
    const msg = formatCliMessage("cli.backup.missingArgs", locale);
    if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else stderr(`${msg}\n`);
    return EXIT_CODES.USAGE_ERROR;
  }
  if (typeof prepareBuild === "function" && prepareBuild() === null) {
    const msg = formatCliMessage("cli.backup.buildNotReady", locale);
    if (json) stdout(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else stderr(`${msg}\n`);
    return EXIT_CODES.ENV_NOT_READY;
  }
  try {
    const operator = await import(
      pathToFileURL(
        resolve(
          root,
          "apps/single-workspace/dist/maintenance/user-data-backup.js",
        ),
      ).href
    );
    if (normalizedCommand === "backup") {
      const report = await operator.createUserDataBackup(
        databaseFile,
        to,
        blobDir !== undefined ? { blobDir } : {},
      );
      const sha256 =
        report.files.find((f) => f.path === "arbor.db")?.sha256 ?? "";
      if (json) {
        stdout(
          `${JSON.stringify({ ok: true, target: resolve(to), sha256, ...report }, null, 2)}\n`,
        );
      } else {
        stdout(
          `${formatCliMessage("cli.backup.created", locale, {
            backupId: resolve(to),
            sha256,
          })}\n`,
        );
        if (report.symbolicEnvironmentSnapshotReferences > 0)
          stdout(
            `注意：${report.symbolicEnvironmentSnapshotReferences} 条环境快照记录只有引用标记，未据此恢复内容字节。\n`,
          );
      }
    } else if (normalizedCommand === "verify-backup") {
      let backupSchemaVersion;
      try {
        const meta = JSON.parse(
          readFileSync(join(resolve(from), "backup.json"), "utf8"),
        );
        if (typeof meta?.schemaVersion === "number") {
          backupSchemaVersion = meta.schemaVersion;
        }
      } catch {
        // verifyUserDataBackup reports manifest issues with typed codes
      }
      const report = operator.verifyUserDataBackup(
        from,
        backupSchemaVersion !== undefined
          ? { expectedSchemaVersion: backupSchemaVersion }
          : undefined,
      );
      if (json) {
        stdout(
          `${JSON.stringify({ ok: true, source: resolve(from), ...report }, null, 2)}\n`,
        );
      } else {
        stdout(
          `${formatCliMessage("cli.backup.verified", locale, {
            count: report.files.length,
          })}\n`,
        );
        if (report.symbolicEnvironmentSnapshotReferences > 0)
          stdout(
            `注意：${report.symbolicEnvironmentSnapshotReferences} 条环境快照记录只有引用标记，校验不代表这些字节已保存。\n`,
          );
      }
    } else {
      const targetBlobDir =
        blobDir !== undefined
          ? blobDir
          : join(resolve(explicitDataDir), "blobs");
      let backupSchemaVersion;
      try {
        const meta = JSON.parse(
          readFileSync(join(resolve(from), "backup.json"), "utf8"),
        );
        if (typeof meta?.schemaVersion === "number") {
          backupSchemaVersion = meta.schemaVersion;
        }
      } catch {
        // restoreUserDataBackup reports manifest issues with typed codes
      }
      const report = await operator.restoreUserDataBackup(
        from,
        explicitDataDir,
        {
          blobDir: targetBlobDir,
          ...(backupSchemaVersion !== undefined
            ? { expectedSchemaVersion: backupSchemaVersion }
            : {}),
        },
      );
      if (json) {
        stdout(
          `${JSON.stringify({ ok: true, target: resolve(explicitDataDir), ...report }, null, 2)}\n`,
        );
      } else {
        stdout(
          `${formatCliMessage("cli.backup.restored", locale, {
            target: resolve(explicitDataDir),
            leases: report.invalidatedLeases,
          })}\n`,
        );
        stdout(`${formatCliMessage("cli.backup.restoreNote", locale)}\n`);
      }
    }
    return EXIT_CODES.SUCCESS;
  } catch (cause) {
    const code =
      cause instanceof Error && "code" in cause
        ? String(cause.code)
        : "invalid-or-incomplete-backup";
    const safeCode = code.replace(/[^a-zA-Z0-9-]/gu, "?").slice(0, 100);
    const msg = formatCliMessage("cli.backup.failed", locale, {
      code: safeCode,
    });
    if (json)
      stdout(`${JSON.stringify({ ok: false, code: safeCode, error: msg })}\n`);
    else stderr(`${msg}\n`);
    return EXIT_CODES.RUNTIME_ERROR;
  }
};

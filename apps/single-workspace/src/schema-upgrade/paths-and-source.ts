import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import {
  databaseWriterLockFilename,
  layer,
  P36_MIGRATIONS,
  P37_MIGRATIONS,
  P38_MIGRATIONS,
  runMigrations,
  validateProtectedDirectory,
} from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  assertDistinctPaths,
  canonicalExistingPath,
  canonicalNewPath,
  createSchemaUpgradeManifest,
  descriptorHashesThrough,
  existingPathIdentity,
  logicalSqliteDigest,
  prefixSignature,
  readUserVersion,
  reserveNewFile,
  type SchemaUpgradeManifest,
  type SchemaUpgradePathIdentity,
  SchemaUpgradeRefusal,
  sameIdentity,
  sqliteSchemaSignature,
} from "../schema-upgrade-manifest.js";
import { PINNED_SCHEMA_SIGNATURES } from "../schema-upgrade-pins.js";
import { validateWorkContractRevisionState } from "./descriptors.js";
import {
  type CreatedTargetContext,
  readVersionWithOpenSource,
  type SchemaUpgradeArguments,
  type SourceSnapshot,
  SUPPORTED_SOURCE_VERSIONS,
  type ValidatedPathSet,
} from "./types.js";

const runOnDatabase = <A>(
  filename: string,
  program: Effect.Effect<A, unknown, SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(Effect.provide(program, layer({ filename }))),
  );

export const protectedApplicationDatabases = (): ReadonlyArray<string> => {
  const configured = process.env.ARBOR_DB;
  const candidate =
    configured === undefined
      ? resolve("./arbor-slice.db")
      : resolve(configured);
  return existsSync(candidate) ? [canonicalExistingPath(candidate)] : [];
};

const identityOrNull = (
  path: string | undefined,
): SchemaUpgradePathIdentity | null =>
  path === undefined ? null : existingPathIdentity(path);

const ensureNoDatabaseSidecars = (filename: string): void => {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (existsSync(`${filename}${suffix}`))
      throw new SchemaUpgradeRefusal(
        `SQLite sidecar already exists: ${filename}${suffix}`,
      );
  }
};

export const rejectSqliteArtifactAliases = (
  databasePaths: ReadonlyArray<string>,
  evidencePaths: ReadonlyArray<string>,
): void => {
  const dbSidecars = databasePaths.flatMap((database) =>
    ["-wal", "-shm", "-journal"].map((suffix) =>
      resolve(`${database}${suffix}`).toLowerCase(),
    ),
  );
  for (const path of [...databasePaths, ...evidencePaths]) {
    if (dbSidecars.includes(resolve(path).toLowerCase())) {
      throw new SchemaUpgradeRefusal(`path aliases a SQLite sidecar: ${path}`);
    }
  }
};

const validateResumePathSet = (
  args: SchemaUpgradeArguments,
): ValidatedPathSet => {
  const sourcePath = canonicalExistingPath(args.sourceDatabase as string);
  const targetPath = canonicalExistingPath(args.database);
  const reportPath = canonicalExistingPath(args.p39ReportDatabase);
  const manifestPath = canonicalExistingPath(args.copyManifest);
  rejectSqliteArtifactAliases(
    [sourcePath, targetPath, reportPath],
    [manifestPath],
  );
  const sourceIdentity = existingPathIdentity(sourcePath);
  const targetIdentity = existingPathIdentity(targetPath);
  const reportIdentity = existingPathIdentity(reportPath);
  const manifestIdentity = existingPathIdentity(manifestPath);
  const lockPath = databaseWriterLockFilename(targetPath);
  if (typeof lockPath !== "string")
    throw new SchemaUpgradeRefusal(
      `P39 writer lock path is unsupported: ${lockPath.code}`,
    );
  const lockIdentity = existingPathIdentity(lockPath);
  assertDistinctPaths([
    ["source", sourceIdentity],
    ["target", targetIdentity],
    ["P39 report", reportIdentity],
    ["copy manifest", manifestIdentity],
    ["writer lock", lockIdentity],
  ]);
  rejectSqliteArtifactAliases(
    [sourcePath, targetPath, reportPath, lockPath],
    [manifestPath],
  );
  return { targetPath, reportPath, manifestPath, sourceIdentity };
};

export const validatePathSet = (
  args: SchemaUpgradeArguments,
): ValidatedPathSet => {
  if (args.mode === "resume-copy") {
    return validateResumePathSet(args);
  }
  const sourcePath =
    args.mode === "copy"
      ? canonicalExistingPath(args.sourceDatabase as string)
      : undefined;
  const targetPath = canonicalNewPath(args.database);
  const reportPath = canonicalNewPath(args.p39ReportDatabase);
  const manifestPath = canonicalNewPath(args.copyManifest);
  const sourceIdentity = identityOrNull(sourcePath);
  const identities = [
    ["source", sourceIdentity],
    ["target", null],
    ["P39 report", null],
    ["copy manifest", null],
  ] as const;
  assertDistinctPaths(identities);
  const newOutputs = [
    ["target", targetPath],
    ["P39 report", reportPath],
    ["copy manifest", manifestPath],
  ] as const;
  for (const [leftName, leftPath] of newOutputs) {
    for (const [rightName, rightPath] of newOutputs) {
      if (
        leftName !== rightName &&
        resolve(leftPath).toLowerCase() === resolve(rightPath).toLowerCase()
      ) {
        throw new SchemaUpgradeRefusal(`${leftName} aliases ${rightName}`);
      }
    }
  }
  if (
    sourceIdentity !== null &&
    [targetPath, reportPath, manifestPath].some(
      (path) =>
        resolve(path).toLowerCase() ===
        resolve(sourceIdentity.canonicalPath).toLowerCase(),
    )
  ) {
    throw new SchemaUpgradeRefusal(
      "source aliases a new target or evidence path",
    );
  }
  for (const protectedPath of protectedApplicationDatabases()) {
    const protectedIdentity = existingPathIdentity(protectedPath);
    if (
      [targetPath, reportPath, manifestPath].some(
        (path) =>
          resolve(path).toLowerCase() ===
          resolve(protectedIdentity.canonicalPath).toLowerCase(),
      )
    ) {
      throw new SchemaUpgradeRefusal(
        "new target or evidence path aliases the configured application database",
      );
    }
  }
  for (const path of [targetPath, reportPath, manifestPath])
    ensureNoDatabaseSidecars(path);
  rejectSqliteArtifactAliases(
    [...(sourcePath === undefined ? [] : [sourcePath]), targetPath, reportPath],
    [manifestPath],
  );
  return { targetPath, reportPath, manifestPath, sourceIdentity };
};

export const assertSourcePrefix = (version: number): void => {
  if (!SUPPORTED_SOURCE_VERSIONS.includes(version))
    throw new SchemaUpgradeRefusal(
      `copy source schema ${version} is unsupported; expected 36–38 or 44–59`,
    );
};

const verifySourcePrefixSchema = async (
  filename: string,
  version: number,
): Promise<void> => {
  if (version >= 44 && version <= 59) {
    const expected = PINNED_SCHEMA_SIGNATURES[version] ?? "";
    if (
      expected.length !== 64 ||
      readUserVersion(filename) !== version ||
      sqliteSchemaSignature(filename) !== expected
    )
      throw new SchemaUpgradeRefusal(
        `schema ${version} source does not match the trusted cumulative descriptor prefix`,
      );
    if (version >= 52) validateWorkContractRevisionState(filename);
    return;
  }
  const directory = mkdtempSync(
    join(dirname(filename), ".arbor-schema-prefix-check-"),
  );
  try {
    if (!validateProtectedDirectory(directory))
      throw new SchemaUpgradeRefusal(
        "source-prefix verification directory failed the P39 protected ACL/local-volume checks",
      );
    const expectedDatabase = join(directory, "expected.sqlite");
    reserveNewFile(expectedDatabase);
    const migrations =
      version === 36
        ? P36_MIGRATIONS
        : version === 37
          ? P37_MIGRATIONS
          : P38_MIGRATIONS;
    await runOnDatabase(expectedDatabase, runMigrations(migrations));
    const actualVersion = readUserVersion(filename);
    const expectedVersion = readUserVersion(expectedDatabase);
    if (
      actualVersion !== version ||
      expectedVersion !== version ||
      sqliteSchemaSignature(filename) !==
        sqliteSchemaSignature(expectedDatabase)
    )
      throw new SchemaUpgradeRefusal(
        `schema ${version} source does not match the trusted cumulative descriptor prefix (actual=${sqliteSchemaSignature(filename)}, expected=${sqliteSchemaSignature(expectedDatabase)})`,
      );
  } finally {
    const canonicalDirectory = realpathSync.native(directory);
    if (
      resolve(dirname(canonicalDirectory)).toLowerCase() !==
        resolve(dirname(filename)).toLowerCase() ||
      !basename(canonicalDirectory).startsWith(".arbor-schema-prefix-check-")
    ) {
      // A mismatch means the generated private scratch path was replaced by
      // the trusted OS identity. Leave it untouched for operator review.
    } else {
      rmSync(canonicalDirectory, { recursive: true, force: false });
    }
  }
};

const runFreshPrefix = async (targetPath: string): Promise<void> => {
  await runOnDatabase(targetPath, runMigrations(P38_MIGRATIONS));
  if (readUserVersion(targetPath) !== 38)
    throw new SchemaUpgradeRefusal(
      "fresh target did not reach the exact P38 prefix",
    );
};

export const assertSourceUnchanged = (source: SourceSnapshot): void => {
  if (
    !sameIdentity(existingPathIdentity(source.path), source.identity) ||
    readUserVersion(source.path) !== source.version ||
    logicalSqliteDigest(source.path) !== source.digest
  )
    throw new SchemaUpgradeRefusal(
      "read-only copy source identity or logical content changed during offline upgrade",
    );
};

export const createOrCopyTarget = async (
  args: SchemaUpgradeArguments,
  paths: ValidatedPathSet,
): Promise<CreatedTargetContext> => {
  let source: SchemaUpgradePathIdentity | null = null;
  let sourceVersion: number | null = null;
  let sourceDigest: string | null = null;
  if (args.mode === "copy") {
    source = paths.sourceIdentity;
    if (source === null)
      throw new SchemaUpgradeRefusal("copy source identity is missing");
    const sourceDb = new DatabaseSync(source.canonicalPath, { readOnly: true });
    try {
      sourceVersion = readVersionWithOpenSource(sourceDb);
      assertSourcePrefix(sourceVersion);
      await verifySourcePrefixSchema(source.canonicalPath, sourceVersion);
      sourceDigest = logicalSqliteDigest(source.canonicalPath);
      reserveNewFile(paths.targetPath);
      await backup(sourceDb, paths.targetPath);
      const copiedTarget = new DatabaseSync(paths.targetPath);
      try {
        const journal = copiedTarget
          .prepare("PRAGMA journal_mode = WAL")
          .get() as { journal_mode: string };
        if (journal.journal_mode.toLowerCase() !== "wal")
          throw new SchemaUpgradeRefusal(
            "new copy target could not enter the P39-required WAL mode",
          );
        copiedTarget.exec(
          "PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON",
        );
      } finally {
        copiedTarget.close();
      }
      if (logicalSqliteDigest(paths.targetPath) !== sourceDigest)
        throw new SchemaUpgradeRefusal(
          "SQLite backup target digest differs from read-only source snapshot",
        );
      if (
        readVersionWithOpenSource(sourceDb) !== sourceVersion ||
        logicalSqliteDigest(source.canonicalPath) !== sourceDigest
      ) {
        throw new SchemaUpgradeRefusal(
          "copy source changed during the SQLite backup operation",
        );
      }
    } finally {
      sourceDb.close();
    }
  } else {
    reserveNewFile(paths.targetPath);
    await runFreshPrefix(paths.targetPath);
  }
  const target = existingPathIdentity(paths.targetPath);
  const report = reserveNewFile(paths.reportPath);
  const lockPath = databaseWriterLockFilename(target.canonicalPath);
  if (typeof lockPath !== "string")
    throw new SchemaUpgradeRefusal(
      `P39 writer lock path is unsupported: ${lockPath.code}`,
    );
  if (
    resolve(lockPath).toLowerCase() ===
    resolve(paths.manifestPath).toLowerCase()
  ) {
    throw new SchemaUpgradeRefusal(
      "copy manifest aliases the P39 writer-lock database",
    );
  }
  const lockIdentity = existingPathIdentity(lockPath);
  assertDistinctPaths([
    ["target", target],
    ["P39 report", report],
    ["writer lock", lockIdentity],
    ["source", source],
  ]);
  return {
    target,
    report,
    lock: lockIdentity,
    manifestPath: paths.manifestPath,
    source,
    sourceVersion,
    sourceDigest,
  };
};

export const createInitialManifest = (
  args: SchemaUpgradeArguments,
  values: CreatedTargetContext,
): SchemaUpgradeManifest => {
  const initialUserVersion = readUserVersion(values.target.canonicalPath);
  if (args.mode === "fresh" && initialUserVersion !== 38)
    throw new SchemaUpgradeRefusal("fresh manifest may only bind a P38 target");
  if (args.mode === "copy" && initialUserVersion !== values.sourceVersion)
    throw new SchemaUpgradeRefusal(
      "copied target version differs from the source snapshot",
    );
  const version = initialUserVersion;
  const digest = logicalSqliteDigest(values.target.canonicalPath);
  if (values.sourceDigest !== null && digest !== values.sourceDigest)
    throw new SchemaUpgradeRefusal("initial copied target digest mismatch");
  const report = values.report;
  const manifest = createSchemaUpgradeManifest(values.manifestPath, {
    mode: args.mode === "resume-copy" ? "copy" : args.mode,
    target: values.target,
    source: values.source,
    sourceUserVersion: values.sourceVersion,
    sourceDigest: values.sourceDigest,
    backupCompleted: args.mode === "copy",
    initialUserVersion: version,
    initialPrefixSignature: prefixSignature(
      values.target.canonicalPath,
      version,
      descriptorHashesThrough(version),
    ),
    initialSchemaSignature: sqliteSchemaSignature(values.target.canonicalPath),
    initialTargetDigest: digest,
    report,
  });
  assertDistinctPaths([
    ["target", values.target],
    ["report", values.report],
    ["writer lock", values.lock],
    ["source", values.source],
    ["manifest", manifest.identity],
  ]);
  for (const protectedPath of protectedApplicationDatabases()) {
    const protectedIdentity = existingPathIdentity(protectedPath);
    assertDistinctPaths([
      ["application database", protectedIdentity],
      ["manifest", manifest.identity],
    ]);
  }
  return manifest;
};

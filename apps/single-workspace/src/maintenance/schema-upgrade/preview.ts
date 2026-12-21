import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import {
  makeLegacyCurrentWorkContractRevision,
  makeV51ActivationHighwaterFact,
  preflightVerificationEvidenceSnapshot,
  runV39SqliteMaintenance,
  splitStatements,
  V39_MAINTENANCE_MIGRATIONS,
  validateProtectedDirectory,
} from "@arbor/persistence-sqlite";
import { sha256Hex } from "@arbor/ports";
import { Effect } from "effect";
import { backfillRetryVerificationOrigins } from "../../retry-verification-origin-backfill.js";
import {
  descriptorHashesThrough,
  existingPathIdentity,
  logicalSqliteDigest,
  prefixSignature,
  prefixSignatureForDigest,
  reserveNewFile,
  SchemaUpgradeRefusal,
  verifyP39ReportEvidence,
} from "../schema-upgrade-manifest.js";
import {
  migrationDescriptorByVersion,
  validateDescriptorPin,
} from "./descriptors.js";
import {
  POST_MAINTENANCE_VERSIONS,
  type PreviewPlan,
  type PreviewPrefix,
  readVersionWithOpenSource,
  type SchemaUpgradeTestHooks,
} from "./types.js";

const backfillActivationHighwaters = (
  database: DatabaseSync,
  activationCapturedAt: string,
): void => {
  const projects = database
    .prepare(
      `SELECT p.project_id,
              COALESCE(s.last_sequence, 0) AS max_event_sequence
         FROM projects AS p
         LEFT JOIN project_event_sequences AS s
           ON s.project_id = p.project_id
        ORDER BY p.project_id`,
    )
    .all() as Array<{
    project_id: string;
    max_event_sequence: number;
  }>;
  const insert = database.prepare(
    `INSERT INTO verification_conclusion_v2_activation_highwaters
       (project_id, max_event_sequence, captured_at, fact_digest)
     VALUES (?, ?, ?, ?)`,
  );
  for (const project of projects) {
    const fact = makeV51ActivationHighwaterFact(
      project.project_id,
      Number(project.max_event_sequence),
      activationCapturedAt,
    );
    insert.run(
      fact.projectId,
      fact.maxEventSequence,
      fact.capturedAt,
      fact.factDigest,
    );
  }
};

const backfillWorkContractRevisions = (database: DatabaseSync): void => {
  const works = database
    .prepare(
      `SELECT work_id, revision, objective, why, constraints,
              completion_expectation, verification_mission,
              provenance, updated_at
         FROM works ORDER BY work_id`,
    )
    .all() as unknown as Array<{
    readonly work_id: string;
    readonly revision: number;
    readonly objective: string;
    readonly why: string;
    readonly constraints: string;
    readonly completion_expectation: string;
    readonly verification_mission: string;
    readonly provenance: string;
    readonly updated_at: string;
  }>;
  const insert = database.prepare(
    `INSERT INTO work_contract_revisions (
       work_id, work_revision, contract_json, contract_sha256,
       record_kind, source_command_id, actor, provenance_json,
       recorded_at
     ) VALUES (?, ?, ?, ?, 'LegacyCurrentSnapshot', NULL, NULL, ?, ?)`,
  );
  for (const work of works) {
    const revision = makeLegacyCurrentWorkContractRevision(work);
    insert.run(
      revision.workId,
      revision.workRevision,
      revision.contractJson,
      revision.contractSha256,
      revision.provenanceJson,
      revision.recordedAt,
    );
  }
};

const runMaintenancePreviewStep = async (
  directory: string,
  previewPath: string,
  startVersion: number,
  database: DatabaseSync,
): Promise<{ readonly blocked: boolean; readonly database: DatabaseSync }> => {
  const maintenanceSuffix = V39_MAINTENANCE_MIGRATIONS.filter(
    ({ id }) => id > startVersion && id <= 39,
  );
  if (
    startVersion < 36 ||
    startVersion > 38 ||
    maintenanceSuffix.length !== 39 - startVersion ||
    maintenanceSuffix.some(({ id }, index) => id !== startVersion + index + 1)
  )
    throw new SchemaUpgradeRefusal(
      "preview rejected a non-canonical P39 migration prefix",
    );
  const walMode = database.prepare("PRAGMA journal_mode = WAL").get() as {
    journal_mode: string;
  };
  if (walMode.journal_mode.toLowerCase() !== "wal")
    throw new SchemaUpgradeRefusal(
      "private P39 preview could not enter WAL mode",
    );
  database.close();
  const reportPath = join(directory, "preview-report.sqlite");
  reserveNewFile(reportPath);
  let blocked = false;
  try {
    await Effect.runPromise(
      runV39SqliteMaintenance({
        primaryFilename: previewPath,
        sidecarFilename: reportPath,
        protectedStoreFilenames: [],
      }),
    );
  } catch (cause) {
    let reports: ReturnType<typeof verifyP39ReportEvidence>;
    try {
      reports = verifyP39ReportEvidence(
        reportPath,
        existingPathIdentity(reportPath),
      );
    } catch {
      throw cause;
    }
    const fingerprint = sha256Hex(resolve(previewPath));
    blocked = reports.some((report) => {
      try {
        return (
          (
            JSON.parse(report.reportJson) as {
              databaseFingerprint?: string;
            }
          ).databaseFingerprint === fingerprint
        );
      } catch {
        return true;
      }
    });
    if (!blocked) throw cause;
  }
  return { blocked, database: new DatabaseSync(previewPath) };
};

const applyPreviewMigrationStep = (
  database: DatabaseSync,
  previewPath: string,
  version: number,
  activationCapturedAt: string,
): PreviewPrefix | undefined => {
  const current = readVersionWithOpenSource(database);
  if (current >= version) return undefined;
  if (current !== version - 1)
    throw new SchemaUpgradeRefusal(
      `private preview of ${version} requires version ${version - 1}, found ${current}`,
    );
  validateDescriptorPin(version);
  const descriptor = migrationDescriptorByVersion(version);
  if (descriptor === undefined || descriptor.requiresUserVersion !== current)
    throw new SchemaUpgradeRefusal(
      `private preview ${version} descriptor precondition is invalid`,
    );
  if (descriptor.foreignKeysOff === true) {
    database.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;");
  }
  database.exec("BEGIN IMMEDIATE");
  try {
    if (version === 46) preflightVerificationEvidenceSnapshot(database);
    for (const statement of splitStatements(descriptor.sql))
      database.exec(statement);
    if (version === 45) backfillRetryVerificationOrigins(database);
    if (version === 51)
      backfillActivationHighwaters(database, activationCapturedAt);
    if (version === 52) backfillWorkContractRevisions(database);
    database.exec(`PRAGMA user_version = ${version}`);
    database.exec("COMMIT");
  } catch (cause) {
    try {
      database.exec("ROLLBACK");
    } catch {
      /* connection close rolls back */
    }
    throw cause;
  } finally {
    if (descriptor.foreignKeysOff === true) {
      database.exec(
        "PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;",
      );
    }
  }
  const violations = database.prepare("PRAGMA foreign_key_check").all();
  if (violations.length > 0)
    throw new SchemaUpgradeRefusal(
      `private preview ${version} failed foreign_key_check`,
    );
  const digest = logicalSqliteDigest(previewPath);
  return {
    digest,
    signature: prefixSignatureForDigest(
      version,
      descriptorHashesThrough(version),
      digest,
    ),
  };
};

/** Compute exact post-transaction logical digests against a private SQLite
 * backup. Prepared records can then distinguish a rolled-back step from a
 * database commit whose manifest acknowledgement was interrupted. */
export const previewCommittedPrefixes = async (
  targetPath: string,
  activationCapturedAt: string,
): Promise<PreviewPlan> => {
  const directory = mkdtempSync(
    join(dirname(targetPath), ".arbor-schema-preview-"),
  );
  let database: DatabaseSync | undefined;
  try {
    if (!validateProtectedDirectory(directory))
      throw new SchemaUpgradeRefusal(
        "private schema preview directory failed the P39 protected ACL/local-volume checks",
      );
    const previewPath = join(directory, basename(targetPath));
    reserveNewFile(previewPath);
    const source = new DatabaseSync(targetPath, { readOnly: true });
    try {
      await backup(source, previewPath);
    } finally {
      source.close();
    }
    database = new DatabaseSync(previewPath);
    const startVersion = readVersionWithOpenSource(database);
    const sourceDigest = logicalSqliteDigest(previewPath);
    if (sourceDigest !== logicalSqliteDigest(targetPath))
      throw new SchemaUpgradeRefusal(
        "private SQLite backup differs from the target's logical snapshot",
      );
    const results = new Map<number, PreviewPrefix>();
    const hasMaintenanceSteps = V39_MAINTENANCE_MIGRATIONS.some(
      ({ id }) => id > startVersion && id <= 39,
    );
    let maintenanceBlocked = false;
    if (hasMaintenanceSteps) {
      const outcome = await runMaintenancePreviewStep(
        directory,
        previewPath,
        startVersion,
        database,
      );
      database = outcome.database;
      maintenanceBlocked = outcome.blocked;
      if (maintenanceBlocked)
        return {
          prefixes: results,
          p39Blocked: maintenanceBlocked,
          sourceDigest,
          sourceVersion: startVersion,
        };
      const digest = logicalSqliteDigest(previewPath);
      results.set(39, {
        digest,
        signature: prefixSignatureForDigest(
          39,
          descriptorHashesThrough(39),
          digest,
        ),
      });
    }
    for (const version of POST_MAINTENANCE_VERSIONS) {
      const prefix = applyPreviewMigrationStep(
        database,
        previewPath,
        version,
        activationCapturedAt,
      );
      if (prefix !== undefined) results.set(version, prefix);
    }
    return {
      prefixes: results,
      p39Blocked: maintenanceBlocked,
      sourceDigest,
      sourceVersion: startVersion,
    };
  } finally {
    database?.close();
    const canonicalDirectory = realpathSync.native(directory);
    if (
      resolve(dirname(canonicalDirectory)).toLowerCase() !==
        resolve(dirname(targetPath)).toLowerCase() ||
      !basename(canonicalDirectory).startsWith(".arbor-schema-preview-")
    ) {
      // A mismatch means the generated private scratch path was replaced by
      // the trusted OS identity. Leave it untouched for operator review.
    } else {
      rmSync(canonicalDirectory, { recursive: true, force: false });
    }
  }
};

export const resolvePreviewPlan = async (
  targetPath: string,
  previewVersion: number,
  activationCapturedAt: string,
  hooks: SchemaUpgradeTestHooks,
): Promise<PreviewPlan> => {
  try {
    const previews =
      hooks.previewTemplate ??
      (previewVersion === 62
        ? {
            prefixes: new Map(),
            p39Blocked: false,
            sourceDigest: logicalSqliteDigest(targetPath),
            sourceVersion: previewVersion,
          }
        : await previewCommittedPrefixes(targetPath, activationCapturedAt));
    if (hooks.previewTemplate !== undefined) {
      const currentDigest = logicalSqliteDigest(targetPath);
      const expectedDigest =
        previewVersion === previews.sourceVersion
          ? previews.sourceDigest
          : previews.prefixes.get(previewVersion)?.digest;
      if (expectedDigest === undefined || currentDigest !== expectedDigest)
        throw new SchemaUpgradeRefusal(
          "target content differs from the offline preview template digest",
        );
      if (previewVersion !== previews.sourceVersion) {
        const expected = previews.prefixes.get(previewVersion);
        if (
          expected === undefined ||
          prefixSignature(
            targetPath,
            previewVersion,
            descriptorHashesThrough(previewVersion),
          ) !== expected.signature
        ) {
          throw new SchemaUpgradeRefusal(
            "target prefix differs from the offline preview template signature",
          );
        }
      }
    }
    hooks.onPreviewTemplate?.(previews);
    return previews;
  } catch (cause) {
    hooks.onMaintenanceFailure?.("schema-prefix-preview", cause);
    throw cause;
  }
};

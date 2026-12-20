import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type MigrationFile,
  preflightVerificationEvidenceSnapshot,
  runV39SqliteMaintenanceWithPermit,
  splitStatements,
  V39_MAINTENANCE_MIGRATIONS,
} from "@arbor/persistence-sqlite";
import { sha256Hex } from "@arbor/ports";
import { Effect } from "effect";
import { backfillRetryVerificationOrigins } from "../../retry-verification-origin-backfill.js";
import {
  appendSchemaUpgradeRecord,
  descriptorHashesThrough,
  existingPathIdentity,
  logicalSqliteDigest,
  prefixSignature,
  prefixSignatureForDigest,
  readSchemaUpgradeManifest,
  readUserVersion,
  type SchemaUpgradeMaintenancePhase,
  type SchemaUpgradeManifest,
  SchemaUpgradeRefusal,
  sqliteSchemaSignature,
  verifyP39ReportEvidence,
} from "../schema-upgrade-manifest.js";
import { PINNED_SCHEMA_SIGNATURES } from "../schema-upgrade-pins.js";
import { findMaintenanceFailureCode } from "./arguments.js";
import {
  migrationDescriptorByVersion,
  pinnedDescriptorHash,
  validateDescriptorPin,
} from "./descriptors.js";
import {
  appendCommitted,
  appendPrepared,
  manifestStepState,
  validateResume,
} from "./manifest-state.js";
import {
  assertSourceUnchanged,
  createInitialManifest,
  createOrCopyTarget,
  protectedApplicationDatabases,
  validatePathSet,
} from "./paths-and-source.js";
import {
  verifyFinalSchema62Invariants,
  verifyReadOnlyNoOpTarget,
} from "./post-checks.js";
import { resolvePreviewPlan } from "./preview.js";
import {
  POST_MAINTENANCE_VERSIONS,
  type PostMaintenanceMigrationVersion,
  type PreviewPrefix,
  type SchemaUpgradeArguments,
  type SchemaUpgradeTestHooks,
  type SourceSnapshot,
} from "./types.js";

/** Offline resume may hold the permit while checking trusted file provenance
 * and applying several schema transactions. Lock timeout still fails closed;
 * runtime callers retain the P39 default. */
const CLI_MAINTENANCE_PERMIT_BUSY_TIMEOUT_MS = 1_200_000;

type PrimarySqlClient = Parameters<
  Parameters<typeof runV39SqliteMaintenanceWithPermit>[1]
>[0];

const applySyncMigrationTransaction = (
  targetPath: string,
  version: PostMaintenanceMigrationVersion,
  current: number,
  descriptor: MigrationFile,
): void => {
  const database = new DatabaseSync(targetPath);
  try {
    database.exec(
      descriptor.foreignKeysOff === true ||
        version === 57 ||
        version === 61 ||
        version === 62
        ? "PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON; BEGIN IMMEDIATE"
        : "PRAGMA foreign_keys = ON; BEGIN IMMEDIATE",
    );
    const check = Number(
      (
        database.prepare("PRAGMA user_version").get() as {
          user_version: number;
        }
      ).user_version,
    );
    if (check !== current)
      throw new SchemaUpgradeRefusal(
        `migration ${version} prefix changed before transaction`,
      );
    if (version === 46) preflightVerificationEvidenceSnapshot(database);
    for (const statement of splitStatements(descriptor.sql))
      database.exec(statement);
    if (version === 45) backfillRetryVerificationOrigins(database);
    database.exec(`PRAGMA user_version = ${version}`);
    if (database.prepare("PRAGMA foreign_key_check").all().length > 0)
      throw new SchemaUpgradeRefusal(
        `migration ${version} produced foreign-key violations`,
      );
    database.exec("COMMIT");
    if (
      descriptor.foreignKeysOff === true ||
      version === 57 ||
      version === 61 ||
      version === 62
    ) {
      database.exec(
        "PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;",
      );
    }
  } catch (cause) {
    try {
      if (database.isTransaction) database.exec("ROLLBACK");
    } catch {
      /* connection close rolls back an interrupted transaction */
    }
    throw cause;
  } finally {
    database.close();
  }
};

const applyPrimaryMigrationTransaction = (
  primary: PrimarySqlClient,
  version: PostMaintenanceMigrationVersion,
  current: number,
  descriptor: MigrationFile,
  activationCapturedAt: string,
) =>
  primary.withTransaction(
    Effect.gen(function* () {
      const check = yield* primary.unsafe<{ user_version: number }>(
        "PRAGMA user_version",
      );
      if (Number(check[0]?.user_version) !== current)
        throw new SchemaUpgradeRefusal(
          `migration ${version} prefix changed before transaction`,
        );
      for (const statement of splitStatements(descriptor.sql))
        yield* primary.unsafe(statement);
      if (descriptor.onApply !== undefined) {
        yield* descriptor.onApply(
          primary,
          version === 51 ? { capturedAt: activationCapturedAt } : undefined,
        );
      }
      yield* primary.unsafe(`PRAGMA user_version = ${version}`);
      if (version >= 49 && version <= 62) {
        const violations = yield* primary.unsafe("PRAGMA foreign_key_check");
        if (violations.length > 0)
          throw new SchemaUpgradeRefusal(
            `migration ${version} produced foreign-key violations`,
          );
      }
    }),
  );

const runPostMaintenanceMigrations = (
  primary: PrimarySqlClient,
  initialManifest: SchemaUpgradeManifest,
  targetPath: string,
  previews: ReadonlyMap<number, PreviewPrefix>,
  hooks: SchemaUpgradeTestHooks,
  activationCapturedAt: string,
  source?: SourceSnapshot,
) =>
  Effect.gen(function* () {
    let manifest = initialManifest;
    const startingVersion = Number(
      (yield* primary.unsafe<{ user_version: number }>(
        "PRAGMA user_version",
      ))[0]?.user_version,
    );
    if (startingVersion < 39 || startingVersion > 62)
      throw new SchemaUpgradeRefusal(
        `schema suffix 40–62 expected version 39–62, found ${startingVersion}`,
      );
    for (const version of POST_MAINTENANCE_VERSIONS) {
      const currentRows = yield* primary.unsafe<{ user_version: number }>(
        "PRAGMA user_version",
      );
      const current = Number(currentRows[0]?.user_version);
      if (current >= version) continue;
      if (current !== version - 1)
        throw new SchemaUpgradeRefusal(
          `migration ${version} requires user_version ${version - 1}, found ${current}`,
        );
      validateDescriptorPin(version);
      const descriptor = migrationDescriptorByVersion(version);
      if (
        descriptor === undefined ||
        descriptor.requiresUserVersion !== current
      )
        throw new SchemaUpgradeRefusal(
          `migration ${version} prefix precondition failed`,
        );
      const descriptorHash = pinnedDescriptorHash(version);
      const preview = previews.get(version);
      if (preview === undefined)
        throw new SchemaUpgradeRefusal(
          `migration ${version} lacks an exact preview prefix`,
        );
      manifest = appendPrepared(
        manifest,
        targetPath,
        `${String(version).padStart(4, "0")}`,
        current,
        version,
        [descriptorHash],
        preview.digest,
        preview.signature,
        version === 51 ? activationCapturedAt : undefined,
      );
      hooks.beforeDatabaseTransaction?.(version);
      if (
        version === 45 ||
        version === 46 ||
        version === 57 ||
        version === 61 ||
        version === 62 ||
        descriptor.foreignKeysOff === true
      ) {
        yield* Effect.sync(() =>
          applySyncMigrationTransaction(
            targetPath,
            version,
            current,
            descriptor,
          ),
        );
      } else {
        yield* applyPrimaryMigrationTransaction(
          primary,
          version,
          current,
          descriptor,
          activationCapturedAt,
        );
      }
      hooks.afterDatabaseCommit?.(version);
      if (version >= 53 && version <= 62) {
        const expectedSchemaSignature = PINNED_SCHEMA_SIGNATURES[version] ?? "";
        const actualSchemaSignature = sqliteSchemaSignature(targetPath);
        if (actualSchemaSignature !== expectedSchemaSignature) {
          throw new SchemaUpgradeRefusal(
            `migration ${version} schema signature differs from its accepted pin (actual=${actualSchemaSignature})`,
          );
        }
      }
      if (
        logicalSqliteDigest(targetPath) !== preview.digest ||
        prefixSignature(
          targetPath,
          version,
          descriptorHashesThrough(version),
        ) !== preview.signature
      ) {
        throw new SchemaUpgradeRefusal(
          `migration ${version} result differs from its prepared logical digest/schema prefix`,
        );
      }
      manifest = appendCommitted(
        manifest,
        targetPath,
        `${String(version).padStart(4, "0")}`,
        current,
        version,
        [descriptorHash],
      );
      if (source !== undefined) {
        assertSourceUnchanged(source);
      }
    }
    yield* verifyFinalSchema62Invariants(primary, manifest, targetPath, source);
    return manifest;
  });

const resolveActivationCapturedAt = (manifestPath: string): string => {
  let activationCapturedAt = new Date().toISOString();
  if (existsSync(manifestPath)) {
    const previous = readSchemaUpgradeManifest(manifestPath);
    const pendingActivationStep = [...previous.records]
      .reverse()
      .map(({ record }) => record)
      .find((record) => record.kind === "Prepared" && record.step === "0051");
    if (typeof pendingActivationStep?.activationCapturedAt === "string") {
      activationCapturedAt = pendingActivationStep.activationCapturedAt;
    }
  }
  return activationCapturedAt;
};

const rethrowMaintenanceFailure = (
  cause: unknown,
  failurePhase: SchemaUpgradeMaintenancePhase,
  isolationReportKey: string | undefined,
): never => {
  const maintenanceFailure = findMaintenanceFailureCode(cause);
  if (isolationReportKey !== undefined) {
    if (maintenanceFailure?.code === "P39_WRITER_LOCK_RELEASE_FAILED") {
      throw new SchemaUpgradeRefusal("P39 maintenance permit release failed", {
        phase: failurePhase,
        code: maintenanceFailure.code,
      });
    }
    throw new SchemaUpgradeRefusal(
      `P39 permanently isolated this disposable target (report ${isolationReportKey})`,
      {
        phase: failurePhase,
        code: "P39_LEGACY_DB_ISOLATED",
        ...(maintenanceFailure?.code === undefined
          ? {}
          : { reasonCode: maintenanceFailure.code }),
      },
    );
  }
  if (maintenanceFailure !== undefined) {
    throw new SchemaUpgradeRefusal(
      `P39 maintenance failed (${maintenanceFailure.code})`,
      {
        phase: failurePhase,
        code: maintenanceFailure.code,
        ...(maintenanceFailure.reasonCode === undefined
          ? {}
          : { reasonCode: maintenanceFailure.reasonCode }),
      },
    );
  }
  throw cause;
};

const recordIsolationBlocker = (
  prepared: SchemaUpgradeManifest | undefined,
  targetPath: string,
  reportPath: string,
  stepId: string,
): string => {
  if (prepared === undefined) {
    throw new SchemaUpgradeRefusal(
      "P39 blocker has no prepared provenance record",
    );
  }
  const reportIdentity = existingPathIdentity(reportPath);
  const reports = verifyP39ReportEvidence(reportPath, reportIdentity);
  const fingerprint = sha256Hex(resolve(targetPath));
  const blocker = reports.find((report) => {
    try {
      return (
        (
          JSON.parse(report.reportJson) as {
            databaseFingerprint?: string;
          }
        ).databaseFingerprint === fingerprint
      );
    } catch {
      return false;
    }
  });
  if (blocker === undefined) {
    throw new SchemaUpgradeRefusal(
      "P39 returned isolation without a matching durable report",
    );
  }
  appendSchemaUpgradeRecord(prepared, {
    kind: "Isolated",
    step: stepId,
    observedUserVersion: readUserVersion(targetPath),
    reportKey: blocker.reportKey,
    reportContentHash: blocker.contentHash,
    target: existingPathIdentity(targetPath),
  });
  return blocker.reportKey;
};

const runMaintenanceAndMigrations = async (
  targetPath: string,
  reportPath: string,
  manifestPath: string,
  prepareUnderPermit: () => Promise<{
    readonly manifest: SchemaUpgradeManifest;
    readonly source?: SourceSnapshot;
  }>,
  hooks: SchemaUpgradeTestHooks = {},
  reportMustAlreadyExist = false,
): Promise<void> => {
  const previewVersion = readUserVersion(targetPath);
  const activationCapturedAt = resolveActivationCapturedAt(manifestPath);
  const previews = await resolvePreviewPlan(
    targetPath,
    previewVersion,
    activationCapturedAt,
    hooks,
  );
  const maintenanceHashes = V39_MAINTENANCE_MIGRATIONS.filter(
    ({ id }) => id > previewVersion && id <= 39,
  ).map(({ id }) => {
    validateDescriptorPin(id);
    return pinnedDescriptorHash(id);
  });
  if (previewVersion > 62) {
    throw new SchemaUpgradeRefusal(
      `offline schema version ${previewVersion} is unsupported`,
    );
  }
  let prepared: SchemaUpgradeManifest | undefined;
  let source: SourceSnapshot | undefined;
  let versionAtPermit: number | undefined;
  let skipMaintenance = false;
  let isolationReportKey: string | undefined;
  let failurePhase: SchemaUpgradeMaintenancePhase =
    "writer-lock-initialization";
  const stepId = "p39-0037-0039";
  try {
    await Effect.runPromise(
      runV39SqliteMaintenanceWithPermit(
        {
          primaryFilename: targetPath,
          sidecarFilename: reportPath,
          protectedStoreFilenames: protectedApplicationDatabases(),
          writerLockBusyTimeoutMs: CLI_MAINTENANCE_PERMIT_BUSY_TIMEOUT_MS,
        },
        (primary) => {
          if (prepared === undefined || versionAtPermit === undefined) {
            throw new SchemaUpgradeRefusal(
              "manifest preparation did not complete under MaintenanceExclusive",
            );
          }
          if (!skipMaintenance) {
            const preview = previews.prefixes.get(39);
            if (preview === undefined)
              throw new SchemaUpgradeRefusal(
                "P39 preview disappeared before commit",
              );
            if (source !== undefined) assertSourceUnchanged(source);
            hooks.afterDatabaseCommit?.(39);
            if (
              logicalSqliteDigest(targetPath) !== preview.digest ||
              prefixSignature(targetPath, 39, descriptorHashesThrough(39)) !==
                preview.signature
            ) {
              throw new SchemaUpgradeRefusal(
                "P39 target differs from the exact prepared prefix digest/schema signature",
              );
            }
            prepared = appendCommitted(
              prepared,
              targetPath,
              stepId,
              versionAtPermit,
              39,
              maintenanceHashes,
            );
          }
          return runPostMaintenanceMigrations(
            primary,
            prepared,
            targetPath,
            previews.prefixes,
            hooks,
            activationCapturedAt,
            source,
          ).pipe(
            Effect.tap((nextManifest) =>
              Effect.sync(() => {
                prepared = nextManifest;
              }),
            ),
            Effect.asVoid,
          );
        },
        {
          expectedLatestSchemaVersion: 62,
          reportMustAlreadyExist,
          onPhase: (phase) => {
            failurePhase = phase;
            if (phase === "writer-lock-acquisition") {
              hooks.beforeMaintenancePermitAcquire?.();
            }
          },
          afterPrimaryClosedNoOp: () =>
            Effect.promise(() =>
              verifyReadOnlyNoOpTarget(
                prepared,
                targetPath,
                reportPath,
                hooks,
                source,
              ),
            ),
          beforeMaintenance: () =>
            Effect.promise(async () => {
              failurePhase = "manifest-validation";
              const context = await prepareUnderPermit();
              prepared = context.manifest;
              source = context.source;
              versionAtPermit = readUserVersion(targetPath);
              const digestAtPermit = logicalSqliteDigest(targetPath);
              const progress = manifestStepState(prepared);
              if (
                progress.isolated ||
                versionAtPermit !== progress.version ||
                digestAtPermit !== progress.lastDigest
              ) {
                throw new SchemaUpgradeRefusal(
                  "target prefix differs from its validated manifest head under MaintenanceExclusive",
                );
              }
              const expectedStartingDigest =
                previewVersion === previews.sourceVersion
                  ? previews.sourceDigest
                  : previews.prefixes.get(previewVersion)?.digest;
              if (
                versionAtPermit === previewVersion &&
                digestAtPermit !== expectedStartingDigest
              ) {
                throw new SchemaUpgradeRefusal(
                  "target logical digest changed while waiting for MaintenanceExclusive",
                );
              }
              skipMaintenance = versionAtPermit >= 39;
              if (process.env.F18_SCHEMA_DEBUG === "1")
                process.stderr.write(
                  `f18 beforeMaintenance version=${versionAtPermit} skip=${skipMaintenance}\n`,
                );
              return skipMaintenance;
            }),
          ...(previewVersion >= 39
            ? {}
            : {
                beforeP39: () =>
                  Effect.sync(() => {
                    if (
                      prepared === undefined ||
                      versionAtPermit !== previewVersion ||
                      logicalSqliteDigest(targetPath) !== previews.sourceDigest
                    )
                      throw new SchemaUpgradeRefusal(
                        "target prefix/manifest changed before P39 preparation",
                      );
                    const preview = previews.prefixes.get(39) ?? {
                      digest: previews.sourceDigest,
                      signature: prefixSignatureForDigest(
                        39,
                        descriptorHashesThrough(39),
                        previews.sourceDigest,
                      ),
                    };
                    prepared = appendPrepared(
                      prepared,
                      targetPath,
                      stepId,
                      previewVersion,
                      39,
                      maintenanceHashes,
                      preview.digest,
                      preview.signature,
                    );
                    hooks.beforeDatabaseTransaction?.(39);
                  }),
              }),
          ...(previewVersion >= 39
            ? {}
            : {
                onP39Blocked: () =>
                  Effect.sync(() => {
                    isolationReportKey = recordIsolationBlocker(
                      prepared,
                      targetPath,
                      reportPath,
                      stepId,
                    );
                  }),
              }),
        },
      ),
    );
  } catch (cause) {
    hooks.onMaintenanceFailure?.(failurePhase, cause);
    if (source !== undefined) assertSourceUnchanged(source);
    rethrowMaintenanceFailure(cause, failurePhase, isolationReportKey);
  }
  if (prepared === undefined) {
    throw new SchemaUpgradeRefusal(
      "schema upgrade completed without provenance evidence",
    );
  }
};

export const runSchemaUpgrade = async (
  args: SchemaUpgradeArguments,
  testHooks: SchemaUpgradeTestHooks = {},
): Promise<void> => {
  const paths = validatePathSet(args);
  if (args.mode === "resume-copy") {
    await runMaintenanceAndMigrations(
      paths.targetPath,
      paths.reportPath,
      paths.manifestPath,
      async () => {
        const resumed = await validateResume(args, paths);
        return {
          manifest: resumed.manifest,
          source: {
            path: resumed.source.canonicalPath,
            identity: resumed.source,
            version: Number(resumed.manifest.header.sourceUserVersion),
            digest: String(resumed.manifest.header.sourceDigest),
          },
        };
      },
      testHooks,
      true,
    );
    return;
  }

  const created = await createOrCopyTarget(args, paths);
  await runMaintenanceAndMigrations(
    created.target.canonicalPath,
    created.report.canonicalPath,
    created.manifestPath,
    async () => {
      let manifest = createInitialManifest(args, created);
      if (args.mode === "copy") {
        const source = created.source;
        if (
          source === null ||
          created.sourceVersion === null ||
          created.sourceDigest === null
        ) {
          throw new SchemaUpgradeRefusal(
            "copy source evidence was not captured",
          );
        }
        manifest = appendSchemaUpgradeRecord(manifest, {
          kind: "BackupCompleted",
          sourceDigest: created.sourceDigest,
          targetDigest: logicalSqliteDigest(created.target.canonicalPath),
          source: created.source,
          target: created.target,
        });
      }
      const source =
        created.source === null ||
        created.sourceVersion === null ||
        created.sourceDigest === null
          ? undefined
          : {
              path: created.source.canonicalPath,
              identity: created.source,
              version: created.sourceVersion,
              digest: created.sourceDigest,
            };
      return { manifest, ...(source === undefined ? {} : { source }) };
    },
    testHooks,
  );
};

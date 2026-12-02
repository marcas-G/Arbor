import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  realpathSync,
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  databaseWriterLockFilename,
  type MaintenanceFailure,
  makeTransactionPortLive,
  RetryVerificationOriginRepositoryLive,
  runV39SqliteMaintenanceWithPermit,
} from "@arbor/persistence-sqlite";
import {
  RetryVerificationOriginRepository,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import {
  protectedApplicationDatabases,
  rejectSqliteArtifactAliases,
} from "../schema-upgrade.js";
import {
  findSafeFailureCode,
  type InboxRebuildArguments,
  type InboxRebuildDependencies,
  InboxRebuildRefusal,
  inboxRebuildUsage,
  parseInboxRebuildArguments,
  refuse,
  safeCauseCode,
  waitAtTestBoundary,
} from "./inbox-rebuild/arguments.js";
import {
  appendRecord,
  canonicalInboxJson,
  inboxManifestEnvelope,
  manifestRecords,
  sha256HexString,
  validateInboxManifestText,
} from "./inbox-rebuild/manifest.js";
import {
  CANONICAL_INPUT_TABLES,
  decodeProjectionBefore,
  deriveTrustedSchema48Signature,
  type InboxProjectionRow,
  inboxProjectionSnapshot,
  logicalDigest,
  projectionSnapshotEntries,
  schemaSignature,
  sqlLayerFor,
  verifyRebuiltProjection,
} from "./inbox-rebuild/sql-digest.js";
import {
  assertDistinctPaths,
  canonicalExistingPath,
  canonicalNewPath,
  descriptorHashesThrough,
  existingPathIdentity,
  sameIdentity,
} from "./schema-upgrade-manifest.js";

export {
  canonicalInboxJson as canonicalP6InboxJson,
  deriveTrustedSchema48Signature,
  type InboxRebuildArguments,
  type InboxRebuildDependencies,
  InboxRebuildRefusal,
  inboxManifestEnvelope,
  inboxRebuildUsage,
  parseInboxRebuildArguments,
  validateInboxManifestText as validateP6InboxManifestText,
};

const productionInboxRebuildDependencies: InboxRebuildDependencies = {
  writerLockFilename: databaseWriterLockFilename,
  runMaintenanceWithPermit: runV39SqliteMaintenanceWithPermit,
};

export const runInboxRebuild = async (
  args: InboxRebuildArguments,
  dependencies: InboxRebuildDependencies = productionInboxRebuildDependencies,
): Promise<void> => {
  if (
    !existsSync(args.database) ||
    realpathSync.native(args.database) !== args.database
  )
    refuse("database must exist at its canonical path");
  const manifestExistedAtStart = existsSync(args.manifest);
  if (args.resume && !manifestExistedAtStart)
    refuse("resume requires the existing operation manifest");
  const manifestPath = manifestExistedAtStart
    ? canonicalExistingPath(args.manifest)
    : canonicalNewPath(args.manifest);
  const targetIdentity = existingPathIdentity(args.database);
  const protectedApplications = protectedApplicationDatabases().filter(
    (path) => !sameIdentity(targetIdentity, existingPathIdentity(path)),
  );
  const lockFilename = dependencies.writerLockFilename(args.database);
  const lockPath =
    typeof lockFilename === "string"
      ? lockFilename
      : refuse("primary writer-lock path is invalid");
  const protectedDatabases = [
    args.database,
    ...protectedApplications,
    lockPath,
  ];
  const evidencePaths = [args.p39Sidecar, manifestPath];
  const protectedArtifactDatabases = [...protectedDatabases, args.p39Sidecar];
  rejectSqliteArtifactAliases(protectedDatabases, evidencePaths);
  rejectSqliteArtifactAliases(protectedArtifactDatabases, [manifestPath]);
  const protectedArtifactPaths = protectedArtifactDatabases.flatMap((path) =>
    existsSync(path)
      ? [
          path,
          ...["-wal", "-shm", "-journal"]
            .map((suffix) => `${path}${suffix}`)
            .filter((sidecar) => existsSync(sidecar)),
        ]
      : [
          ...["-wal", "-shm", "-journal"]
            .map((suffix) => `${path}${suffix}`)
            .filter((sidecar) => existsSync(sidecar)),
        ],
  );
  const protectedIdentities = protectedArtifactPaths.map((path) =>
    existingPathIdentity(path),
  );
  const manifestIdentity = existsSync(manifestPath)
    ? existingPathIdentity(manifestPath)
    : null;
  assertDistinctPaths([
    ...protectedIdentities.map(
      (identity, index) =>
        [`protected database artifact ${index}`, identity] as const,
    ),
    ["manifest", manifestIdentity],
  ]);
  let activeRecords = manifestRecords(manifestPath);
  if ((activeRecords.length > 0 || manifestExistedAtStart) && !args.resume)
    refuse("existing manifest requires --resume");
  if (
    activeRecords.some(({ record }) => record.kind === "Committed") &&
    !args.resume
  )
    refuse("manifest is already committed");
  const startedAt = new Date().toISOString();
  await waitAtTestBoundary("before-p39");
  let canonicalInputDigest = "";
  let preparedDatabaseDigest = "";
  let preparedProjectionBefore: ReadonlyMap<string, InboxProjectionRow> =
    new Map();
  let currentPhase = "writer-lock path and sidecar validation";
  try {
    await Effect.runPromise(
      dependencies.runMaintenanceWithPermit(
        {
          primaryFilename: args.database,
          sidecarFilename: args.p39Sidecar,
          protectedStoreFilenames: [...protectedApplications, lockPath].filter(
            (path) => path !== args.database,
          ),
        },
        (primary) =>
          Effect.gen(function* () {
            if (activeRecords.at(-1)?.record.kind === "Committed") {
              const committed = activeRecords.at(-1)?.record;
              const currentInputDigest = yield* logicalDigest(
                primary,
                CANONICAL_INPUT_TABLES,
              );
              const currentProjectionDigest = yield* logicalDigest(primary, [
                "inbox_entries",
              ]);
              const currentDatabaseDigest = yield* logicalDigest(primary);
              if (
                committed?.canonicalInputDigest !== currentInputDigest ||
                committed?.projectionDigest !== currentProjectionDigest ||
                committed?.finalDatabaseDigest !== currentDatabaseDigest
              )
                return yield* Effect.fail(
                  new InboxRebuildRefusal(
                    "committed manifest is superseded by current database state",
                  ),
                );
              return;
            }
            if (activeRecords.length === 0)
              return yield* Effect.fail(
                new InboxRebuildRefusal(
                  "Prepared manifest was not durably created under permit",
                ),
              );
            const primaryLayer = sqlLayerFor(primary);
            const services = Layer.mergeAll(
              Layer.provide(makeTransactionPortLive(), primaryLayer),
              Layer.provide(
                RetryVerificationOriginRepositoryLive,
                primaryLayer,
              ),
            );
            const outcome = yield* Effect.scoped(
              Effect.provide(
                Effect.gen(function* () {
                  const tx = yield* TransactionPort;
                  const repository = yield* RetryVerificationOriginRepository;
                  return yield* tx.transact(
                    Effect.gen(function* () {
                      yield* repository.rebuildUnboundLegacyInboxProjections(
                        startedAt,
                      );
                      return yield* verifyRebuiltProjection(
                        primary,
                        preparedProjectionBefore,
                        canonicalInputDigest,
                      );
                    }),
                  );
                }),
                services,
              ),
            );
            const committedDigest = yield* logicalDigest(primary);
            const committedProjectionDigest = yield* logicalDigest(primary, [
              "inbox_entries",
            ]);
            if (
              committedDigest !== outcome.finalDatabaseDigest ||
              committedProjectionDigest !== outcome.projectionDigest
            )
              return yield* Effect.fail(
                new InboxRebuildRefusal(
                  "SQLite COMMIT did not preserve the observed projection state",
                ),
              );
            process.stdout.write("INBOX_REBUILD_DATABASE_COMMITTED\n");
            yield* Effect.promise(() =>
              waitAtTestBoundary("database-committed"),
            );
            appendRecord(manifestPath, activeRecords, {
              kind: "Committed",
              nonce: activeRecords[0]?.record.nonce,
              binding: activeRecords[0]?.record.binding,
              schemaVersion: 48,
              preWriteDatabaseDigest: preparedDatabaseDigest,
              finalDatabaseDigest: outcome.finalDatabaseDigest,
              canonicalInputDigest,
              projectionDigest: outcome.projectionDigest,
              inserted: outcome.inserted,
              moved: outcome.moved,
              noOp: outcome.noOp,
              committedAt: new Date().toISOString(),
            });
          }).pipe(
            Effect.mapError(
              (cause) =>
                ({
                  _tag: "MaintenanceFailure",
                  code: "P39_MIGRATION_PREFIX_INVALID",
                  cause: {
                    _tag: "InboxRebuildOperatorDiagnostic",
                    code: safeCauseCode(cause),
                  },
                }) as MaintenanceFailure,
            ),
          ),
        {
          onPhase: (phase) => {
            currentPhase = phase;
            if (
              process.env.NODE_ENV === "test" &&
              process.env.ARBOR_P6_TEST_CRASH_P39_PHASE === phase
            ) {
              process.stdout.write(`P6_P39_TEST_CRASH_PHASE:${phase}\n`);
              process.kill(process.pid, "SIGTERM");
            }
          },
          beforeMaintenance: (primary) =>
            Effect.gen(function* () {
              const versionRows = yield* primary.unsafe<{
                user_version: number;
              }>("PRAGMA user_version");
              if (Number(versionRows[0]?.user_version) !== 48)
                return yield* Effect.fail({
                  _tag: "MaintenanceFailure",
                  code: "P39_MIGRATION_PREFIX_INVALID",
                } as MaintenanceFailure);
              const fk = yield* primary.unsafe("PRAGMA foreign_key_check");
              if (fk.length > 0)
                return yield* Effect.fail({
                  _tag: "MaintenanceFailure",
                  code: "P39_MIGRATION_PREFIX_INVALID",
                } as MaintenanceFailure);
              const required = yield* primary.unsafe<{ name: string }>(
                "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('retry_verification_legacy_dispositions','retry_verification_origins','inbox_entries','works','verifications','projects','workspaces') ORDER BY name",
              );
              if (required.length !== 7)
                return yield* Effect.fail({
                  _tag: "MaintenanceFailure",
                  code: "P39_MIGRATION_PREFIX_INVALID",
                } as MaintenanceFailure);
              const actualSignature = yield* schemaSignature(primary);
              const expectedSignature = yield* Effect.promise(
                deriveTrustedSchema48Signature,
              );
              if (actualSignature !== expectedSignature)
                return yield* Effect.fail({
                  _tag: "MaintenanceFailure",
                  code: "P39_MIGRATION_PREFIX_INVALID",
                } as MaintenanceFailure);
              const currentDatabaseDigest = yield* logicalDigest(primary);
              canonicalInputDigest = yield* logicalDigest(
                primary,
                CANONICAL_INPUT_TABLES,
              );
              const latestRecords = manifestRecords(manifestPath);
              if (activeRecords.length === 0 && latestRecords.length > 0) {
                if (!args.resume)
                  return yield* Effect.fail({
                    _tag: "MaintenanceFailure",
                    code: "P39_MIGRATION_PREFIX_INVALID",
                  } as MaintenanceFailure);
                activeRecords = latestRecords;
              }
              if (activeRecords.length === 0) {
                try {
                  const descriptor = openSync(manifestPath, "wx", 0o600);
                  try {
                    fsyncSync(descriptor);
                  } finally {
                    closeSync(descriptor);
                  }
                } catch (error) {
                  if (
                    typeof error !== "object" ||
                    error === null ||
                    !("code" in error) ||
                    error.code !== "EEXIST"
                  ) {
                    throw error;
                  }
                }
                const binding = {
                  target: existingPathIdentity(args.database),
                  sidecar: existingPathIdentity(args.p39Sidecar),
                  manifest: existingPathIdentity(manifestPath),
                };
                const header = appendRecord(manifestPath, activeRecords, {
                  kind: "Created",
                  schema: "arbor-p6-unbound-legacy-inbox-rebuild-manifest/v1",
                  nonce: randomBytes(32).toString("hex"),
                  operation: "rebuild-unbound-legacy-inbox-projections",
                  binding,
                  schemaVersion: 48,
                  schemaSignature: actualSignature,
                  descriptors: descriptorHashesThrough(48),
                  initialDatabaseDigest: currentDatabaseDigest,
                  createdAt: startedAt,
                });
                activeRecords = [header];
                yield* Effect.promise(() => waitAtTestBoundary("created"));
              } else {
                const expectedBinding = activeRecords[0]?.record.binding as
                  | Record<string, unknown>
                  | undefined;
                const currentBinding = {
                  target: existingPathIdentity(args.database),
                  sidecar: existingPathIdentity(args.p39Sidecar),
                  manifest: existingPathIdentity(manifestPath),
                };
                if (
                  expectedBinding === undefined ||
                  canonicalInboxJson(currentBinding) !==
                    canonicalInboxJson(expectedBinding)
                )
                  return yield* Effect.fail({
                    _tag: "MaintenanceFailure",
                    code: "P39_MIGRATION_PREFIX_INVALID",
                  } as MaintenanceFailure);
              }
              if (
                activeRecords.length === 1 &&
                activeRecords[0]?.record.initialDatabaseDigest !==
                  currentDatabaseDigest
              )
                return yield* Effect.fail({
                  _tag: "MaintenanceFailure",
                  code: "P39_MIGRATION_PREFIX_INVALID",
                } as MaintenanceFailure);
              if (activeRecords.at(-1)?.record.kind === "Committed")
                return true;
              if (activeRecords.at(-1)?.record.kind !== "Prepared") {
                const snapshotRows = yield* inboxProjectionSnapshot(primary);
                const projectionBefore =
                  projectionSnapshotEntries(snapshotRows);
                const prepared = appendRecord(manifestPath, activeRecords, {
                  kind: "Prepared",
                  nonce: activeRecords[0]?.record.nonce,
                  binding: activeRecords[0]?.record.binding,
                  schemaVersion: 48,
                  schemaSignature: actualSignature,
                  preWriteDatabaseDigest: currentDatabaseDigest,
                  canonicalInputDigest,
                  projectionBefore,
                  projectionBeforeDigest: sha256HexString(
                    canonicalInboxJson(projectionBefore),
                  ),
                  operationId: sha256HexString(
                    `${activeRecords[0]?.hash}:${startedAt}`,
                  ),
                  preparedAt: startedAt,
                });
                activeRecords = [...activeRecords, prepared];
                preparedDatabaseDigest = currentDatabaseDigest;
                preparedProjectionBefore = snapshotRows;
                process.stdout.write("INBOX_REBUILD_PREPARED\n");
                yield* Effect.promise(() => waitAtTestBoundary("prepared"));
              } else {
                const prepared = activeRecords.at(-1)?.record;
                if (
                  prepared?.canonicalInputDigest !== canonicalInputDigest ||
                  prepared?.schemaSignature !== actualSignature
                )
                  return yield* Effect.fail({
                    _tag: "MaintenanceFailure",
                    code: "P39_MIGRATION_PREFIX_INVALID",
                  } as MaintenanceFailure);
                preparedDatabaseDigest = String(
                  prepared.preWriteDatabaseDigest,
                );
                const projectionBefore = decodeProjectionBefore(
                  prepared.projectionBefore,
                );
                if (
                  prepared.projectionBeforeDigest !==
                  sha256HexString(
                    canonicalInboxJson(
                      projectionSnapshotEntries(projectionBefore),
                    ),
                  )
                )
                  return yield* Effect.fail({
                    _tag: "MaintenanceFailure",
                    code: "P39_MIGRATION_PREFIX_INVALID",
                  } as MaintenanceFailure);
                preparedProjectionBefore =
                  yield* inboxProjectionSnapshot(primary);
              }
              return true;
            }).pipe(
              Effect.mapError(
                (cause) =>
                  ({
                    _tag: "MaintenanceFailure",
                    code: "P39_MIGRATION_PREFIX_INVALID",
                    cause: {
                      _tag: "InboxRebuildOperatorDiagnostic",
                      code: safeCauseCode(cause),
                    },
                  }) as MaintenanceFailure,
              ),
            ),
        },
      ),
    );
  } catch (cause) {
    if (cause instanceof InboxRebuildRefusal) throw cause;
    throw new InboxRebuildRefusal(
      `Inbox rebuild failed at ${currentPhase} (${findSafeFailureCode(cause)})`,
    );
  }
};

const main = async (): Promise<void> => {
  if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
    process.stdout.write(`${inboxRebuildUsage()}\n`);
    return;
  }
  try {
    await runInboxRebuild(parseInboxRebuildArguments(process.argv.slice(2)));
    process.stdout.write("P6 Inbox projection rebuild committed.\n");
  } catch (cause) {
    if (cause instanceof InboxRebuildRefusal) {
      process.stderr.write(`${cause.message}\n`);
      process.exitCode = 1;
      return;
    }
    const outerCode =
      typeof cause === "object" && cause !== null && "code" in cause
        ? String((cause as { code?: unknown }).code)
        : "INBOX_REBUILD_FAILED";
    const nestedCause =
      typeof cause === "object" && cause !== null && "cause" in cause
        ? (cause as { cause?: unknown }).cause
        : undefined;
    const diagnosticCode =
      typeof nestedCause === "object" &&
      nestedCause !== null &&
      "code" in nestedCause
        ? String((nestedCause as { code?: unknown }).code)
        : "INBOX_REBUILD_FAILED";
    const reasonCode =
      typeof nestedCause === "object" &&
      nestedCause !== null &&
      "reasonCode" in nestedCause
        ? String((nestedCause as { reasonCode?: unknown }).reasonCode)
        : "unspecified";
    process.stderr.write(
      `Inbox rebuild refused or failed (${outerCode}/${diagnosticCode}/${reasonCode}).\n`,
    );
    process.exitCode = 1;
  }
};

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
)
  void main();

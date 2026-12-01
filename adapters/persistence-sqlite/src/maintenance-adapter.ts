import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { sha256Hex } from "@arbor/ports";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import type {
  DatabaseWriterLockClientService,
  DatabaseWriterLockFailure,
  DatabaseWriterPermit,
} from "./database-writer-lock.js";
import {
  DatabaseWriterLockClient,
  databaseWriterLockFilename,
  databaseWriterLockLayer,
} from "./database-writer-lock.js";
import type { SqliteAdapterError } from "./errors.js";
import {
  type MaintenanceFailure,
  type MaintenancePort,
  type MigrationBlockReport,
  type PreflightSnapshot,
  p39UnsupportedDeployment,
  readP39BlockReports,
  runP39MaintenanceGateWithLease,
  validateMigrationPrefix,
  type WriterExclusionLease,
  writeP39BlockReportAndReadBack,
} from "./maintenance.js";
import { splitStatements } from "./migrate.js";
import {
  CURRENT_SCHEMA_VERSION,
  P39_MAINTENANCE_MIGRATION_MANIFEST,
  P39_MAINTENANCE_MIGRATIONS,
} from "./migrations.js";
import {
  type ReportSidecarValidationPhase,
  validateExistingReportSidecarDatabase,
  validateReportSidecarDatabase,
  validateReportSidecarPath,
} from "./report-database.js";

/** The subset of Effect SQL used by the maintenance adapter. Concrete
 * SqlClient services from the primary and operator-selected sidecar databases
 * satisfy this interface. */
export interface MaintenanceSqlClient {
  readonly unsafe: <A = unknown>(
    statement: string,
    params?: ReadonlyArray<unknown>,
  ) => Effect.Effect<ReadonlyArray<A>, SqlError>;
  readonly withTransaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SqlError, R>;
}

interface SqliteMaintenanceAdapterOptions {
  readonly primary: MaintenanceSqlClient;
  readonly writerLock: DatabaseWriterLockClientService;
  readonly primaryFilename: string;
  readonly writerLockFilename: string;
  readonly maintenancePermit?: DatabaseWriterPermit;
  readonly writeAndReadBackSidecarReport: (
    report: MigrationBlockReport,
  ) => Effect.Effect<
    { readonly reportKey: string; readonly contentHash: string },
    MaintenanceFailure | SqlError
  >;
}

class PrimarySqlClient extends Context.Service<
  PrimarySqlClient,
  MaintenanceSqlClient
>()("arbor/PrimarySqlClient") {}

export interface SqliteMaintenanceCommandOptions {
  readonly primaryFilename: string;
  readonly sidecarFilename: string;
  /** Other canonical databases owned by the application, used to reject an
   * audit path that aliases a different store. */
  readonly protectedStoreFilenames: ReadonlyArray<string>;
  readonly writerLockBusyTimeoutMs?: number;
}

/** Operator maintenance entry point. It validates/initializes the selected
 * audit sidecar before opening the primary, then holds the cross-process
 * maintenance lock and one primary BEGIN IMMEDIATE reservation across the
 * complete 0037→0038→0039 suffix. It exits in maintenance-only mode at version
 * 39 and never constructs Agent/P4 Runtime services. */
export const runP39SqliteMaintenance = (
  options: SqliteMaintenanceCommandOptions,
): Effect.Effect<void, MaintenanceFailure | SqliteAdapterError | SqlError> =>
  runP39SqliteMaintenanceWithPermit(options, () => Effect.void);

/** Executes P39 and then the supplied continuation while retaining the exact
 * P39 MaintenanceExclusive permit. The continuation runs only after P39 has
 * committed; the P39 primary reservation has already been released, but its
 * cross-process writer exclusion remains held until the continuation finishes.
 * Release failure is returned as a typed failure and cannot be reported as
 * successful maintenance. */
export const runP39SqliteMaintenanceWithPermit = (
  options: SqliteMaintenanceCommandOptions,
  continuation: (
    primary: MaintenanceSqlClient,
    permit: DatabaseWriterPermit,
  ) => Effect.Effect<void, MaintenanceFailure | SqliteAdapterError | SqlError>,
  settings: {
    readonly onPhase?: (
      phase:
        | ReportSidecarValidationPhase
        | "primary-path-validation"
        | "writer-lock-path-validation"
        | "report-path-validation"
        | "report-database-validation"
        | "writer-lock-initialization"
        | "writer-lock-initialized-before-permit"
        | "writer-lock-acquisition"
        | "manifest-validation"
        | "p39-reservation-and-gate"
        | "p40-p57-continuation"
        | "p40-p58-continuation"
        | "version45-closed-readonly-no-op"
        | "version46-closed-readonly-no-op"
        | "version47-closed-readonly-no-op"
        | "version48-closed-readonly-no-op"
        | "version57-closed-readonly-no-op"
        | "version58-closed-readonly-no-op",
    ) => void;
    readonly p39AlreadyCommitted?: boolean;
    /** The schema version that this maintenance operation is expected to
     * finish at. Runtime callers use CURRENT_SCHEMA_VERSION; disposable
     * offline qualification may deliberately stop at its pinned target. */
    readonly expectedLatestSchemaVersion?: number;
    readonly reportMustAlreadyExist?: boolean;
    /** After the current-schema primary client has been closed, perform an explicit
     * read-only no-op verification while MaintenanceExclusive is still held. */
    readonly afterPrimaryClosedNoOp?: (
      permit: DatabaseWriterPermit,
    ) => Effect.Effect<
      void,
      MaintenanceFailure | SqliteAdapterError | SqlError
    >;
    /** Runs after acquiring MaintenanceExclusive and before deciding whether
     * the P39 gate is needed. Used by resume-copy to validate and reconcile
     * the provenance head under the same cross-process permit as migrations. */
    readonly beforeMaintenance?: (
      primary: MaintenanceSqlClient,
      permit: DatabaseWriterPermit,
    ) => Effect.Effect<
      boolean,
      MaintenanceFailure | SqliteAdapterError | SqlError
    >;
    readonly beforeP39?: (
      primary: MaintenanceSqlClient,
      permit: DatabaseWriterPermit,
    ) => Effect.Effect<
      void,
      MaintenanceFailure | SqliteAdapterError | SqlError
    >;
    /** Called after the immutable P39 blocker report is durable/read back and
     * while the exclusive permit remains held, so the terminal provenance
     * record is serialized with every resume attempt. */
    readonly onP39Blocked?: (
      primary: MaintenanceSqlClient,
      permit: DatabaseWriterPermit,
    ) => Effect.Effect<
      void,
      MaintenanceFailure | SqliteAdapterError | SqlError
    >;
  } = {},
): Effect.Effect<void, MaintenanceFailure | SqliteAdapterError | SqlError> =>
  Effect.gen(function* () {
    const expectedLatestSchemaVersion =
      settings.expectedLatestSchemaVersion ?? CURRENT_SCHEMA_VERSION;
    if (
      !Number.isSafeInteger(expectedLatestSchemaVersion) ||
      expectedLatestSchemaVersion < 39 ||
      expectedLatestSchemaVersion > CURRENT_SCHEMA_VERSION
    ) {
      return yield* Effect.fail(failure("P39_MIGRATION_PREFIX_INVALID"));
    }
    settings.onPhase?.("primary-path-validation");
    if (options.primaryFilename === ":memory:") {
      return yield* Effect.fail({
        _tag: "MaintenanceFailure" as const,
        code: "P39_UNSUPPORTED_DEPLOYMENT" as const,
      });
    }
    const resolvedPrimaryPath = resolve(options.primaryFilename);
    if (!existsSync(resolvedPrimaryPath)) {
      return yield* Effect.fail({
        _tag: "MaintenanceFailure" as const,
        code: "P39_MIGRATION_PREFIX_INVALID" as const,
      });
    }
    const primaryPath = realpathSync.native(resolvedPrimaryPath);
    settings.onPhase?.("writer-lock-path-validation");
    const lockPath = databaseWriterLockFilename(primaryPath);
    if (typeof lockPath !== "string") {
      return yield* Effect.fail(
        failure(
          lockPath.code === "P39_WRITER_LOCK_UNSUPPORTED_DEPLOYMENT"
            ? "P39_UNSUPPORTED_DEPLOYMENT"
            : "P39_WRITER_LOCK_PATH_INVALID",
          lockPath,
        ),
      );
    }
    settings.onPhase?.("report-path-validation");
    const sidecarPath = yield* validateReportSidecarPath(
      resolvedPrimaryPath,
      options.sidecarFilename,
      options.protectedStoreFilenames,
      (phase) => settings.onPhase?.(phase),
    );
    settings.onPhase?.("report-database-validation");
    const validateReportSidecar =
      settings.reportMustAlreadyExist === true
        ? validateExistingReportSidecarDatabase
        : validateReportSidecarDatabase;
    yield* validateReportSidecar(
      primaryPath,
      sidecarPath,
      options.protectedStoreFilenames,
      (phase) => settings.onPhase?.(phase),
    );
    const primaryService = Layer.provide(
      Layer.effect(
        PrimarySqlClient,
        Effect.map(
          SqlClient,
          (service) => service as unknown as MaintenanceSqlClient,
        ),
      ),
      SqliteClient.layer({ filename: primaryPath, disableWAL: true }),
    );
    const reportSidecarLayer = Layer.provideMerge(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient;
          yield* sql.unsafe("PRAGMA foreign_keys = ON");
          yield* sql.unsafe("PRAGMA busy_timeout = 5000");
          yield* sql.unsafe("PRAGMA synchronous = FULL");
        }),
      ),
      SqliteClient.layer({ filename: sidecarPath, disableWAL: true }),
    );
    const writeReport = (report: MigrationBlockReport) =>
      Effect.scoped(
        Effect.provide(
          writeP39BlockReportAndReadBack(report),
          reportSidecarLayer,
        ),
      ).pipe(
        Effect.mapError((cause) =>
          typeof cause === "object" &&
          cause !== null &&
          "_tag" in cause &&
          cause._tag === "MaintenanceFailure"
            ? (cause as MaintenanceFailure)
            : failure("P39_REPORT_COMMIT_UNRESOLVED", cause),
        ),
      );
    const readReports = () =>
      Effect.scoped(Effect.provide(readP39BlockReports(), reportSidecarLayer));
    settings.onPhase?.("writer-lock-initialization");
    const maintenance = Effect.gen(function* () {
      const writerLock = yield* DatabaseWriterLockClient;
      if (process.env.NODE_ENV === "test")
        settings.onPhase?.("writer-lock-initialized-before-permit");
      settings.onPhase?.("writer-lock-acquisition");
      const permit = yield* writerLock
        .acquire("MaintenanceExclusive")
        .pipe(
          Effect.mapError((cause) =>
            failure("P39_WRITER_LOCK_ACQUIRE_FAILED", cause),
          ),
        );
      const operation = yield* Effect.exit(
        Effect.gen(function* () {
          const verifyLatestSchemaAfterClose = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const primary = yield* PrimarySqlClient;
                const port = makeSqliteMaintenancePort({
                  primary,
                  writerLock,
                  primaryFilename: primaryPath,
                  writerLockFilename: lockPath,
                  maintenancePermit: permit,
                  writeAndReadBackSidecarReport: (report) =>
                    Effect.gen(function* () {
                      const attempted = yield* Effect.result(
                        writeReport(report),
                      );
                      if (attempted._tag === "Success")
                        return attempted.success;
                      if (
                        attempted.failure.code !==
                        "P39_REPORT_COMMIT_UNRESOLVED"
                      ) {
                        return yield* Effect.fail(attempted.failure);
                      }

                      // The write connection's scope is closed before this fresh
                      // connection resolves an uncertain COMMIT acknowledgement.
                      yield* validateReportSidecar(
                        primaryPath,
                        sidecarPath,
                        options.protectedStoreFilenames,
                        (phase) => settings.onPhase?.(phase),
                      );
                      const reports = yield* readReports().pipe(
                        Effect.mapError((cause) =>
                          failure("P39_REPORT_COMMIT_UNRESOLVED", cause),
                        ),
                      );
                      const winner = reports.find(
                        ({ reportKey }) => reportKey === report.reportKey,
                      );
                      if (
                        winner !== undefined &&
                        winner.contentHash === report.contentHash &&
                        winner.reportJson === report.reportJson
                      ) {
                        return {
                          reportKey: winner.reportKey,
                          contentHash: winner.contentHash,
                        };
                      }
                      if (
                        reports.some(
                          ({ reportKey, contentHash }) =>
                            reportKey === report.reportKey ||
                            contentHash === report.contentHash,
                        )
                      ) {
                        return yield* Effect.fail(
                          failure("P39_REPORT_KEY_CONFLICT"),
                        );
                      }
                      return yield* Effect.fail(
                        failure(
                          "P39_REPORT_COMMIT_UNRESOLVED",
                          attempted.failure,
                        ),
                      );
                    }).pipe(
                      Effect.mapError((cause) =>
                        typeof cause === "object" &&
                        cause !== null &&
                        "_tag" in cause &&
                        cause._tag === "MaintenanceFailure"
                          ? (cause as MaintenanceFailure)
                          : failure("P39_REPORT_COMMIT_UNRESOLVED", cause),
                      ),
                    ),
                });
                settings.onPhase?.("manifest-validation");
                const p39AlreadyCommitted =
                  settings.beforeMaintenance === undefined
                    ? settings.p39AlreadyCommitted === true
                    : yield* settings.beforeMaintenance(primary, permit);
                let userVersion: number | undefined;
                if (p39AlreadyCommitted) {
                  const version = yield* primary.unsafe<UserVersionRow>(
                    "PRAGMA user_version",
                  );
                  userVersion = Number(version[0]?.user_version);
                  if (
                    userVersion < 39 ||
                    userVersion > expectedLatestSchemaVersion
                  ) {
                    return yield* Effect.fail(
                      failure("P39_MIGRATION_PREFIX_INVALID"),
                    );
                  }
                } else {
                  if (settings.beforeP39 !== undefined) {
                    yield* settings.beforeP39(primary, permit);
                  }
                  settings.onPhase?.("p39-reservation-and-gate");
                  const p39Gate = yield* Effect.result(
                    runP39MaintenanceGateWithLease(port, {
                      token: permit.token,
                    }),
                  );
                  if (p39Gate._tag === "Failure") {
                    const cause = p39Gate.failure;
                    if (
                      typeof cause === "object" &&
                      cause !== null &&
                      "_tag" in cause &&
                      cause._tag === "MaintenanceFailure" &&
                      (cause as MaintenanceFailure).code ===
                        "P39_LEGACY_DB_ISOLATED" &&
                      settings.onP39Blocked !== undefined
                    ) {
                      yield* settings.onP39Blocked(primary, permit);
                    }
                    return yield* Effect.fail(cause);
                  }
                }
                if (
                  p39AlreadyCommitted &&
                  userVersion === expectedLatestSchemaVersion &&
                  settings.afterPrimaryClosedNoOp !== undefined
                ) {
                  return true;
                }
                settings.onPhase?.("p40-p58-continuation");
                yield* continuation(primary, permit);
                const completedVersion = yield* primary.unsafe<UserVersionRow>(
                  "PRAGMA user_version",
                );
                if (
                  Number(completedVersion[0]?.user_version) ===
                    expectedLatestSchemaVersion &&
                  settings.afterPrimaryClosedNoOp !== undefined
                ) {
                  return true;
                }
                return false;
              }),
              primaryService,
            ),
          );
          if (verifyLatestSchemaAfterClose) {
            settings.onPhase?.("version58-closed-readonly-no-op");
            if (settings.afterPrimaryClosedNoOp === undefined) {
              return yield* Effect.fail(
                failure("P39_MIGRATION_PREFIX_INVALID"),
              );
            }
            yield* settings.afterPrimaryClosedNoOp(permit);
          }
        }),
      );
      const released = yield* Effect.exit(writerLock.release(permit));
      if (released._tag === "Failure") {
        return yield* Effect.fail(
          failure("P39_WRITER_LOCK_RELEASE_FAILED", released.cause),
        );
      }
      if (operation._tag === "Failure") {
        return yield* Effect.failCause(operation.cause);
      }
    });
    yield* Effect.scoped(
      Effect.provide(
        maintenance,
        databaseWriterLockLayer(
          lockPath,
          options.writerLockBusyTimeoutMs ?? 30_000,
        ),
      ),
    ).pipe(
      Effect.mapError((cause) => {
        if (
          typeof cause === "object" &&
          cause !== null &&
          "_tag" in cause &&
          cause._tag === "DatabaseWriterLockFailure"
        ) {
          const lockFailure = cause as DatabaseWriterLockFailure;
          const { code, ...detail } = lockFailure;
          return failure(
            code === "P39_WRITER_LOCK_UNSUPPORTED_DEPLOYMENT"
              ? "P39_UNSUPPORTED_DEPLOYMENT"
              : code,
            detail,
          );
        }
        return cause;
      }),
    );
  }).pipe(Effect.mapError(normalizeMaintenanceDeploymentFailure));

interface LegacyBlockedInvocationRow {
  readonly invocation_id: string;
  readonly execution_id: string;
  readonly side_effect_semantics: string;
  readonly effect_admission_state: "NotAdmitted";
  readonly settled_at: null;
  readonly approval_id: string | null;
}

interface UserVersionRow {
  readonly user_version: number;
}

interface SnapshotState {
  readonly reservation: string;
  committed: boolean;
  released: boolean;
}

const failure = (
  code: MaintenanceFailure["code"],
  cause?: unknown,
): MaintenanceFailure => ({
  _tag: "MaintenanceFailure",
  code,
  ...(cause === undefined ? {} : { cause }),
});

const normalizeMaintenanceDeploymentFailure = (
  cause:
    | MaintenanceFailure
    | DatabaseWriterLockFailure
    | SqliteAdapterError
    | SqlError,
): MaintenanceFailure | SqliteAdapterError | SqlError => {
  if (
    typeof cause === "object" &&
    cause !== null &&
    "_tag" in cause &&
    cause._tag === "DatabaseWriterLockFailure"
  ) {
    const lockFailure = cause as DatabaseWriterLockFailure;
    if (
      lockFailure.code === "P39_WRITER_LOCK_PATH_INVALID" ||
      lockFailure.code === "P39_WRITER_LOCK_UNSUPPORTED_DEPLOYMENT"
    ) {
      return p39UnsupportedDeployment(lockFailure.code);
    }
  }
  if (
    typeof cause === "object" &&
    cause !== null &&
    "_tag" in cause &&
    cause._tag === "MaintenanceFailure"
  ) {
    const maintenanceFailure = cause as MaintenanceFailure;
    if (
      maintenanceFailure.code === "P39_UNSUPPORTED_DEPLOYMENT" ||
      maintenanceFailure.code === "P39_REPORT_DB_PATH_INVALID" ||
      maintenanceFailure.code === "P39_WRITER_LOCK_PATH_INVALID"
    ) {
      return p39UnsupportedDeployment(maintenanceFailure.code);
    }
  }
  return cause as MaintenanceFailure | SqliteAdapterError | SqlError;
};

const toBlocker = (row: LegacyBlockedInvocationRow) => ({
  invocationId: row.invocation_id,
  executionId: row.execution_id,
  sideEffectSemantics: row.side_effect_semantics,
  effectAdmissionState: row.effect_admission_state,
  unsettled: true as const,
  approvalId: row.approval_id,
});

/** Concrete SQLite maintenance adapter. The P1 preflight holds BEGIN IMMEDIATE
 * on the primary connection; this VFS reservation blocks all competing
 * primary writers across processes and remains open through the exact ordered
 * suffix. A blocker report commits/readbacks on the already validated sidecar
 * before the primary transaction is rolled back. */
const makeSqliteMaintenancePort = (
  options: SqliteMaintenanceAdapterOptions,
): MaintenancePort => {
  let snapshotState: SnapshotState | undefined;
  let writerLockPermit: DatabaseWriterPermit | undefined =
    options.maintenancePermit;
  const sql = options.primary;
  return {
    acquireWriterExclusion: () =>
      options.writerLock.acquire("MaintenanceExclusive").pipe(
        Effect.mapError((cause) =>
          failure("P39_WRITER_LOCK_ACQUIRE_FAILED", cause),
        ),
        Effect.map((permit) => {
          writerLockPermit = permit;
          return { token: permit.token };
        }),
      ),
    releaseWriterExclusion: (lease: WriterExclusionLease) => {
      const permit = writerLockPermit;
      if (permit === undefined || permit.token !== lease.token) {
        return Effect.fail(failure("P39_WRITER_LOCK_RELEASE_FAILED"));
      }
      writerLockPermit = undefined;
      return options.writerLock
        .release(permit)
        .pipe(
          Effect.mapError((cause) =>
            failure("P39_WRITER_LOCK_RELEASE_FAILED", cause),
          ),
        );
    },
    reservePrimarySnapshot: (lease) =>
      Effect.gen(function* () {
        if (lease.token !== writerLockPermit?.token) {
          return yield* Effect.fail(failure("P39_WRITER_LOCK_ACQUIRE_FAILED"));
        }
        const currentLockPath = databaseWriterLockFilename(
          options.primaryFilename,
        );
        if (
          typeof currentLockPath !== "string" ||
          currentLockPath !== options.writerLockFilename
        ) {
          return yield* Effect.fail(
            failure("P39_UNSUPPORTED_DEPLOYMENT", currentLockPath),
          );
        }
        const acquireSnapshot = Effect.gen(function* () {
          const journal = yield* sql.unsafe<{ journal_mode: string }>(
            "PRAGMA journal_mode",
          );
          if (journal[0]?.journal_mode?.toLowerCase() !== "wal") {
            return yield* Effect.fail(
              failure("P39_PRIMARY_JOURNAL_MODE_UNSUPPORTED"),
            );
          }
          yield* sql.unsafe("PRAGMA foreign_keys = OFF");
          yield* sql.unsafe("PRAGMA legacy_alter_table = ON");
          yield* sql.unsafe("BEGIN IMMEDIATE");
          const versions = yield* sql.unsafe<UserVersionRow>(
            "PRAGMA user_version",
          );
          const userVersion = Number(versions[0]?.user_version);
          if (userVersion !== 36 && userVersion !== 37 && userVersion !== 38) {
            return yield* Effect.fail(failure("P39_MIGRATION_PREFIX_INVALID"));
          }
          const blockedRows = yield* sql.unsafe<LegacyBlockedInvocationRow>(
            `SELECT invocation_id, execution_id, side_effect_semantics,
              effect_admission_state, settled_at, approval_id
         FROM tool_invocations
        WHERE settled_at IS NULL AND effect_admission_state = 'NotAdmitted'
        ORDER BY invocation_id`,
          );
          const snapshot: PreflightSnapshot = {
            userVersion,
            databaseFingerprint: sha256Hex(resolve(options.primaryFilename)),
            activeNotAdmittedInvocations: blockedRows.map(toBlocker),
          };
          const reservation = `p39-primary-${userVersion}-${snapshot.databaseFingerprint}`;
          snapshotState = { reservation, committed: false, released: false };
          return { reservation, snapshot };
        });
        const acquired = yield* Effect.exit(acquireSnapshot);
        if (acquired._tag === "Failure") {
          yield* sql.unsafe("ROLLBACK").pipe(Effect.ignore);
          yield* sql
            .unsafe("PRAGMA legacy_alter_table = OFF")
            .pipe(Effect.ignore);
          yield* sql.unsafe("PRAGMA foreign_keys = ON").pipe(Effect.ignore);
          return yield* Effect.failCause(acquired.cause);
        }
        return acquired.value;
      }).pipe(
        Effect.mapError((cause: SqlError | MaintenanceFailure) =>
          typeof cause === "object" &&
          cause !== null &&
          "_tag" in cause &&
          cause._tag === "MaintenanceFailure"
            ? (cause as MaintenanceFailure)
            : failure("P39_REPORT_DB_IO_FAILURE", cause),
        ),
      ),
    releasePrimarySnapshot: (_lease, reservation) => {
      const state = snapshotState;
      if (
        state === undefined ||
        state.reservation !== reservation.reservation
      ) {
        return Effect.fail(failure("P39_REPORT_DB_IO_FAILURE"));
      }
      if (state.released) return Effect.void;
      state.released = true;
      const rollback = state.committed
        ? Effect.void
        : sql.unsafe("ROLLBACK").pipe(Effect.asVoid);
      return rollback.pipe(
        Effect.flatMap(() => sql.unsafe("PRAGMA legacy_alter_table = OFF")),
        Effect.flatMap(() => sql.unsafe("PRAGMA foreign_keys = ON")),
        Effect.asVoid,
        Effect.mapError((cause) => failure("P39_REPORT_DB_IO_FAILURE", cause)),
      );
    },
    writeAndReadBackSidecarReport: (_lease, reservation, report) => {
      if (snapshotState?.reservation !== reservation.reservation) {
        return Effect.fail(failure("P39_REPORT_COMMIT_UNRESOLVED"));
      }
      return options
        .writeAndReadBackSidecarReport(report)
        .pipe(
          Effect.mapError((cause) =>
            typeof cause === "object" &&
            cause !== null &&
            "_tag" in cause &&
            cause._tag === "MaintenanceFailure"
              ? (cause as MaintenanceFailure)
              : failure("P39_REPORT_COMMIT_UNRESOLVED", cause),
          ),
        );
    },
    applyOrderedMigrations: (_lease, reservation) => {
      const state = snapshotState;
      if (
        state === undefined ||
        state.reservation !== reservation.reservation ||
        state.released
      ) {
        return Effect.fail(failure("P39_MIGRATION_PREFIX_INVALID"));
      }
      return Effect.gen(function* () {
        const versions = yield* sql.unsafe<UserVersionRow>(
          "PRAGMA user_version",
        );
        const currentVersion = Number(versions[0]?.user_version);
        const suffix = P39_MAINTENANCE_MIGRATIONS.filter(
          ({ id }) => id > currentVersion,
        );
        yield* validateMigrationPrefix(currentVersion, suffix);
        for (const migration of suffix) {
          const approved = P39_MAINTENANCE_MIGRATION_MANIFEST[migration.id];
          if (
            approved === undefined ||
            approved.name !== migration.name ||
            approved.sha256 !== sha256Hex(migration.sql)
          ) {
            return yield* Effect.fail(failure("P39_MIGRATION_PREFIX_INVALID"));
          }
          for (const statement of splitStatements(migration.sql)) {
            yield* sql.unsafe(statement);
          }
          yield* sql.unsafe(`PRAGMA user_version = ${migration.id}`);
        }
        const violations = yield* sql.unsafe("PRAGMA foreign_key_check");
        if (violations.length > 0) {
          return yield* Effect.fail(
            failure("P39_MIGRATION_PREFIX_INVALID", violations),
          );
        }
        yield* sql.unsafe("COMMIT");
        state.committed = true;
      }).pipe(
        Effect.mapError(
          (cause: SqlError | SqliteAdapterError | MaintenanceFailure) =>
            typeof cause === "object" &&
            cause !== null &&
            "_tag" in cause &&
            cause._tag === "MaintenanceFailure"
              ? (cause as MaintenanceFailure)
              : failure("P39_MIGRATION_PREFIX_INVALID", cause),
        ),
      );
    },
  };
};

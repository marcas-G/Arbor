import {
  acquireRuntimeWriterPermit,
  type DatabaseWriterLockFailure,
  databaseWriterLockLayer,
  type MaintenanceFailure,
  p39UnsupportedDeployment,
  preparePrimaryDatabasePath,
  releaseDatabaseWriterPermit,
  type SqliteAdapterError,
} from "@arbor/persistence-sqlite";
import type { Scope } from "effect";
import { Effect } from "effect";
import { reportStartupPhase } from "./config.js";

/** Hold the shared SQLite lock database read transaction for the whole daemon
 * lifetime. A maintenance process takes the corresponding EXCLUSIVE lock,
 * waits for existing daemons to exit, then prevents another daemon from
 * opening the primary database until its ordered migration transaction ends. */
export const withRuntimeWriterPermit = <A, E, R>(
  primaryDatabaseFilename: string,
  startupDiagnosticProbe: ((phase: string) => void) | undefined,
  use: Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E | MaintenanceFailure | DatabaseWriterLockFailure | SqliteAdapterError,
  Exclude<R, Scope.Scope>
> => {
  reportStartupPhase(
    startupDiagnosticProbe,
    "p39.runtime-path-validation.before",
  );
  const prepared = preparePrimaryDatabasePath(primaryDatabaseFilename);
  reportStartupPhase(
    startupDiagnosticProbe,
    "p39.runtime-path-validation.after",
  );
  if (!("databaseFilename" in prepared)) {
    return Effect.fail(p39UnsupportedDeployment(prepared.code));
  }
  return Effect.scoped(
    Effect.provide(
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          reportStartupPhase(
            startupDiagnosticProbe,
            "p39.writer-permit-acquire.before",
          );
          const permit = yield* acquireRuntimeWriterPermit();
          reportStartupPhase(
            startupDiagnosticProbe,
            "p39.writer-permit-acquire.after",
          );
          return permit;
        }),
        () => use,
        releaseDatabaseWriterPermit,
      ),
      databaseWriterLockLayer(prepared.writerLockFilename),
    ),
  ).pipe(
    Effect.mapError((cause) =>
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "DatabaseWriterLockFailure" &&
      (cause.code === "P39_WRITER_LOCK_PATH_INVALID" ||
        cause.code === "P39_WRITER_LOCK_UNSUPPORTED_DEPLOYMENT")
        ? p39UnsupportedDeployment(cause.code)
        : cause,
    ),
  );
};

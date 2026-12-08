import {
  type TransactionOperationalFailure,
  TransactionPort,
  type TransactionPortService,
  TransactionScope,
} from "@arbor/ports";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Semaphore,
} from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";

const operationalFailure = (
  message: string,
  cause?: unknown,
): TransactionOperationalFailure => ({
  _tag: "TransactionOperationalFailure",
  cause: cause === undefined ? message : { message, cause },
});

export type TransactionBeginQualificationProbe = (event: {
  readonly boundary: "BeforeBegin";
}) => Promise<void>;

const connectionSemaphores = new WeakMap<object, Semaphore.Semaphore>();

/**
 * Returns the single process-wide serialization semaphore associated with a
 * `SqlClient` instance so all SQLite reads, writes, and transactions sharing
 * one underlying connection never interleave mid-transaction.
 */
export const getSqliteConnectionSemaphore = (
  sql: SqlClient,
): Semaphore.Semaphore => {
  let semaphore = connectionSemaphores.get(sql);
  if (semaphore === undefined) {
    semaphore = Semaphore.makeUnsafe(1);
    connectionSemaphores.set(sql, semaphore);
  }
  return semaphore;
};

const SqliteConnectionLockHeld = Context.Reference<SqlClient | null>(
  "arbor/SqliteConnectionLockHeld",
  { defaultValue: () => null },
);

const SqliteReadTransactionHeld = Context.Reference<SqlClient | null>(
  "arbor/SqliteReadTransactionHeld",
  { defaultValue: () => null },
);

/**
 * Runs `body` while holding the single-connection serialization lock for `sql`.
 * Re-entrant when the current fiber already holds the lock for the same `sql`
 * instance.
 */
export const withSqliteConnectionLock = <A, E, R>(
  sql: SqlClient,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const held = yield* SqliteConnectionLockHeld;
    if (held === sql) {
      return yield* body;
    }
    const semaphore = getSqliteConnectionSemaphore(sql);
    return yield* semaphore.withPermits(1)(
      Effect.provideService(body, SqliteConnectionLockHeld, sql),
    );
  });

const runSqlStatement = (
  sql: SqlClient,
  statement: string,
): Effect.Effect<void, TransactionOperationalFailure> =>
  sql.unsafe(statement).pipe(
    Effect.asVoid,
    Effect.mapError((cause) => operationalFailure(statement, cause)),
  );

const isLockTimeout = (cause: unknown): boolean => {
  let current: unknown = cause;
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      typeof current === "object" &&
      current !== null &&
      "_tag" in current &&
      current._tag === "LockTimeoutError"
    ) {
      return true;
    }
    if (
      typeof current !== "object" ||
      current === null ||
      !("cause" in current)
    ) {
      return false;
    }
    current = current.cause;
  }
  return false;
};

const executeWriteTransaction = <A, E, R>(
  sql: SqlClient,
  body: Effect.Effect<A, E, R | TransactionScope>,
  qualificationProbe?: TransactionBeginQualificationProbe,
): Effect.Effect<
  A,
  E | TransactionOperationalFailure,
  Exclude<R, TransactionScope>
> =>
  withSqliteConnectionLock(
    sql,
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (qualificationProbe !== undefined) {
          yield* restore(
            Effect.promise(async () => {
              try {
                await qualificationProbe({ boundary: "BeforeBegin" });
              } catch {
                // Qualification observers never alter transaction behavior.
              }
            }),
          );
        }
        /**
         * SQLite's busy timeout covers one BEGIN attempt. A second daemon may
         * still be finishing its startup recovery transaction when that
         * timeout expires, so retry only the side-effect-free BEGIN boundary.
         * The BEGIN statement itself stays uninterruptible so we never leak
         * an untracked open transaction on fiber interruption.
         */
        const begin = (
          remainingAttempts: number,
        ): Effect.Effect<void, TransactionOperationalFailure> =>
          runSqlStatement(sql, "BEGIN IMMEDIATE").pipe(
            Effect.catch((cause) => {
              if (!isLockTimeout(cause) || remainingAttempts <= 0) {
                return Effect.fail(cause);
              }
              return restore(Effect.sleep(Duration.millis(100))).pipe(
                Effect.flatMap(() => begin(remainingAttempts - 1)),
              );
            }),
          );
        yield* begin(5);
        const providedBody = Effect.provideService(body, TransactionScope, {
          session: { id: "sqlite" },
        }) as Effect.Effect<A, E, Exclude<R, TransactionScope>>;
        const exit = yield* Effect.exit(restore(providedBody));
        if (Exit.isSuccess(exit)) {
          const commitExit = yield* Effect.uninterruptible(
            Effect.exit(runSqlStatement(sql, "COMMIT")),
          );
          if (Exit.isFailure(commitExit)) {
            // PB1 (P9 `02` §11): COMMIT failure must roll back explicitly —
            // WAL all-or-nothing either way, but the connection never stays
            // inside an open transaction.
            yield* Effect.uninterruptible(
              runSqlStatement(sql, "ROLLBACK"),
            ).pipe(Effect.ignore);
            return yield* Effect.failCause(commitExit.cause).pipe(
              Effect.mapError(
                (cause): TransactionOperationalFailure => ({
                  _tag: "TransactionOperationalFailure",
                  cause,
                }),
              ),
            );
          }
          return exit.value;
        }
        yield* Effect.uninterruptible(runSqlStatement(sql, "ROLLBACK")).pipe(
          Effect.ignore,
        );
        return yield* Effect.failCause(exit.cause);
      }),
    ),
  );

/**
 * Serializes direct `SqlClient` reads on the shared single-connection lock and
 * wraps standalone multi-statement reads in a `BEGIN DEFERRED` snapshot
 * transaction so concurrent fibers cannot interleave into an active write
 * transaction or observe uncommitted dirty state.
 */
export const withSerializedSqliteRead = <A, E, R>(
  sql: SqlClient,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | TransactionOperationalFailure, R> =>
  Effect.gen(function* () {
    const existingScope = yield* Effect.serviceOption(TransactionScope);
    const readHeld = yield* SqliteReadTransactionHeld;
    const lockHeld = yield* SqliteConnectionLockHeld;
    if (Option.isSome(existingScope)) {
      return lockHeld === sql
        ? yield* body
        : yield* withSqliteConnectionLock(sql, body);
    }
    if (readHeld === sql && lockHeld === sql) {
      return yield* body;
    }
    return yield* withSqliteConnectionLock(
      sql,
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* runSqlStatement(sql, "BEGIN DEFERRED");
          const exit = yield* Effect.exit(
            restore(
              Effect.provideService(body, SqliteReadTransactionHeld, sql),
            ),
          );
          if (Exit.isSuccess(exit)) {
            const commitExit = yield* Effect.uninterruptible(
              Effect.exit(runSqlStatement(sql, "COMMIT")),
            );
            if (Exit.isFailure(commitExit)) {
              yield* Effect.uninterruptible(
                runSqlStatement(sql, "ROLLBACK"),
              ).pipe(Effect.ignore);
              return yield* Effect.failCause(commitExit.cause).pipe(
                Effect.mapError(
                  (cause): TransactionOperationalFailure => ({
                    _tag: "TransactionOperationalFailure",
                    cause,
                  }),
                ),
              );
            }
            return exit.value;
          }
          yield* Effect.uninterruptible(runSqlStatement(sql, "ROLLBACK")).pipe(
            Effect.ignore,
          );
          return yield* Effect.failCause(exit.cause);
        }),
      ),
    );
  });

/**
 * Executes `body` inside an atomic `BEGIN IMMEDIATE` write transaction on `sql`
 * serialized by the connection lock, or joins the ambient `TransactionScope`
 * if already inside an active transaction.
 */
export const withSerializedSqliteWrite = <A, E, R>(
  sql: SqlClient,
  body: Effect.Effect<A, E, R | TransactionScope>,
): Effect.Effect<
  A,
  E | TransactionOperationalFailure,
  Exclude<R, TransactionScope>
> =>
  Effect.gen(function* () {
    const existingScope = yield* Effect.serviceOption(TransactionScope);
    if (Option.isSome(existingScope)) {
      const provided = Effect.provideService(
        body,
        TransactionScope,
        existingScope.value,
      ) as Effect.Effect<A, E, Exclude<R, TransactionScope>>;
      const lockHeld = yield* SqliteConnectionLockHeld;
      return lockHeld === sql
        ? yield* provided
        : yield* withSqliteConnectionLock(sql, provided);
    }
    return yield* executeWriteTransaction(sql, body);
  });

export const makeTransactionPortLive = (
  qualificationProbe?: TransactionBeginQualificationProbe,
): Layer.Layer<TransactionPort, never, SqlClient> =>
  Layer.effect(
    TransactionPort,
    Effect.gen(function* () {
      const sql = yield* SqlClient;

      const transact: TransactionPortService["transact"] = <A, E, R>(
        body: Effect.Effect<A, E, R | TransactionScope>,
      ) =>
        Effect.gen(function* () {
          const existing = yield* Effect.serviceOption(TransactionScope);
          if (Option.isSome(existing)) {
            return yield* Effect.fail(
              operationalFailure("nested transaction rejected"),
            );
          }
          return yield* executeWriteTransaction(sql, body, qualificationProbe);
        });

      return TransactionPort.of({ transact });
    }),
  );

export const TransactionPortLive: Layer.Layer<
  TransactionPort,
  never,
  SqlClient
> = makeTransactionPortLive();

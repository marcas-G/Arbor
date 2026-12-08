import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TransactionPort, TransactionScope } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect } from "vitest";
import {
  checkpointWalTruncate,
  DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES,
  layer,
  makeTransactionPortLive,
  runMigrations,
  sqliteAdapterError,
  TransactionPortLive,
  V1_MIGRATIONS,
  withSerializedSqliteRead,
} from "../src/index.js";

const app = Layer.provideMerge(
  TransactionPortLive,
  layer({ filename: ":memory:" }),
);

const program = Effect.gen(function* () {
  yield* runMigrations(V1_MIGRATIONS);
  const tx = yield* TransactionPort;

  const scopeId = yield* tx.transact(
    Effect.gen(function* () {
      const scope = yield* TransactionScope;
      const sql = yield* SqlClient;
      yield* sql.unsafe(
        "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES ('p1', 1)",
      );
      return scope.session.id;
    }),
  );

  const nested = yield* Effect.exit(
    tx.transact(
      Effect.gen(function* () {
        yield* tx.transact(Effect.succeed(1));
        return 0;
      }),
    ),
  );

  const rolledBack = yield* Effect.exit(
    tx.transact(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* sql.unsafe(
          "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES ('p2', 1)",
        );
        return yield* Effect.fail(sqliteAdapterError("boom"));
      }),
    ),
  );

  const sql = yield* SqlClient;
  const rows = yield* sql.unsafe<{ project_id: string }>(
    "SELECT project_id FROM project_event_sequences ORDER BY project_id",
  );
  return {
    scopeId,
    nested,
    rolledBack,
    ids: rows.map((row) => row.project_id),
  };
});

describe("transaction port", () => {
  it.effect(
    "runs a body in one scope, rejects nesting, and rolls back on failure",
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.provide(program, app);
        expect(result.scopeId).toBe("sqlite");
        expect(Exit.isFailure(result.nested)).toBe(true);
        expect(Exit.isFailure(result.rolledBack)).toBe(true);
        expect(result.ids).toEqual(["p1"]);
        if (Exit.isFailure(result.nested)) {
          expect(JSON.stringify(result.nested.cause)).toContain(
            "nested transaction rejected",
          );
        }
      }),
  );

  it.live(
    "serializes independent concurrent transactions on the shared connection",
    () =>
      Effect.gen(function* () {
        const concurrent = Effect.gen(function* () {
          yield* runMigrations(V1_MIGRATIONS);
          const tx = yield* TransactionPort;
          const write = (projectId: string, delayMs: number) =>
            tx.transact(
              Effect.gen(function* () {
                if (delayMs > 0) yield* Effect.sleep(Duration.millis(delayMs));
                const sql = yield* SqlClient;
                yield* sql.unsafe(
                  "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES (?, 1)",
                  [projectId],
                );
              }),
            );
          yield* Effect.all(
            [write("concurrent-a", 25), write("concurrent-b", 0)],
            {
              concurrency: "unbounded",
            },
          );
          const sql = yield* SqlClient;
          return yield* sql.unsafe<{ project_id: string }>(
            "SELECT project_id FROM project_event_sequences ORDER BY project_id",
          );
        });

        const rows = yield* Effect.provide(concurrent, app);
        expect(rows.map((row) => row.project_id)).toEqual([
          "concurrent-a",
          "concurrent-b",
        ]);
      }),
  );

  it.effect("keeps the qualification probe pre-BEGIN and fail-silent", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const qualificationApp = Layer.provideMerge(
        makeTransactionPortLive(async (event) => {
          events.push(event.boundary);
          throw new Error("test-only observer failure");
        }),
        layer({ filename: ":memory:" }),
      );
      const qualification = Effect.gen(function* () {
        yield* runMigrations(V1_MIGRATIONS);
        const tx = yield* TransactionPort;
        yield* tx.transact(
          Effect.gen(function* () {
            events.push("body");
            const sql = yield* SqlClient;
            yield* sql.unsafe(
              "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES ('probe-fail-silent', 1)",
            );
          }),
        );
        const sql = yield* SqlClient;
        return yield* sql.unsafe<{ project_id: string }>(
          "SELECT project_id FROM project_event_sequences WHERE project_id = 'probe-fail-silent'",
        );
      });

      const rows = yield* Effect.provide(qualification, qualificationApp);
      expect(events).toEqual(["BeforeBegin", "body"]);
      expect(rows).toEqual([{ project_id: "probe-fail-silent" }]);
    }),
  );

  it.live(
    "rolls back cleanly on fiber interruption without leaving an open transaction (R2.1)",
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.provide(
          Effect.gen(function* () {
            yield* runMigrations(V1_MIGRATIONS);
            const tx = yield* TransactionPort;
            const started = yield* Deferred.make<void>();
            const fiber = yield* Effect.forkChild(
              tx.transact(
                Effect.gen(function* () {
                  const sql = yield* SqlClient;
                  yield* sql.unsafe(
                    "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES ('interrupted-tx', 1)",
                  );
                  yield* Deferred.succeed(started, undefined);
                  yield* Effect.sleep(Duration.seconds(10));
                }),
              ),
            );
            yield* Deferred.await(started);
            yield* Fiber.interrupt(fiber);
            const interruptExit = yield* Fiber.await(fiber);
            // Subsequent transaction must acquire the lock and commit cleanly.
            yield* tx.transact(
              Effect.gen(function* () {
                const sql = yield* SqlClient;
                yield* sql.unsafe(
                  "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES ('after-interrupt', 1)",
                );
              }),
            );
            const sql = yield* SqlClient;
            const rows = yield* sql.unsafe<{ project_id: string }>(
              "SELECT project_id FROM project_event_sequences ORDER BY project_id",
            );
            return {
              interruptExit,
              ids: rows.map((row) => row.project_id),
            };
          }),
          app,
        );
        expect(Exit.isFailure(result.interruptExit)).toBe(true);
        expect(result.ids).toEqual(["after-interrupt"]);
      }),
  );

  it.live(
    "serializes direct SqlClient reads against active write transactions via withSerializedSqliteRead (R6.1)",
    () =>
      Effect.gen(function* () {
        const observed = yield* Effect.provide(
          Effect.gen(function* () {
            yield* runMigrations(V1_MIGRATIONS);
            const tx = yield* TransactionPort;
            const sql = yield* SqlClient;
            const insideTx = yield* Deferred.make<void>();
            const writer = yield* Effect.forkChild(
              tx
                .transact(
                  Effect.gen(function* () {
                    yield* sql.unsafe(
                      "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES ('uncommitted-phantom', 99)",
                    );
                    yield* Deferred.succeed(insideTx, undefined);
                    yield* Effect.sleep(Duration.millis(40));
                    return yield* Effect.fail(sqliteAdapterError("abort"));
                  }),
                )
                .pipe(Effect.exit),
            );
            yield* Deferred.await(insideTx);
            const rows = yield* withSerializedSqliteRead(
              sql,
              sql.unsafe<{ project_id: string }>(
                "SELECT project_id FROM project_event_sequences ORDER BY project_id",
              ),
            );
            yield* Fiber.await(writer);
            return rows;
          }),
          app,
        );
        expect(observed).toEqual([]);
      }),
  );

  it.effect(
    "configures PRAGMA journal_size_limit on open and checkpoints WAL cleanly (R2.4a)",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "arbor-sqlite-wal-"));
        const dbFile = join(dir, "wal.sqlite");
        try {
          const fileApp = Layer.provideMerge(
            TransactionPortLive,
            layer({ filename: dbFile }),
          );
          const result = yield* Effect.provide(
            Effect.gen(function* () {
              yield* runMigrations(V1_MIGRATIONS);
              const sql = yield* SqlClient;
              const limitRows = yield* sql.unsafe<{
                readonly journal_size_limit: number;
              }>("PRAGMA journal_size_limit");
              const tx = yield* TransactionPort;
              yield* tx.transact(
                sql.unsafe(
                  "INSERT INTO project_event_sequences (project_id, last_sequence) VALUES ('wal-1', 1)",
                ),
              );
              const insideTxExit = yield* Effect.exit(
                tx.transact(checkpointWalTruncate),
              );
              const checkpoint = yield* checkpointWalTruncate;
              const walSize = statSync(`${dbFile}-wal`).size;
              return {
                journalSizeLimit: Number(
                  limitRows[0]?.journal_size_limit ?? -1,
                ),
                insideTxExit,
                checkpoint,
                walSize,
              };
            }),
            fileApp,
          );
          expect(result.journalSizeLimit).toBe(
            DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES,
          );
          expect(Exit.isFailure(result.insideTxExit)).toBe(true);
          expect(result.checkpoint.busy).toBe(0);
          expect(result.walSize).toBe(0);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
  );
});

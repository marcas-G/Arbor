import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { invalidateSchemaProbeCache } from "./client.js";
import { type SqliteAdapterError, sqliteAdapterError } from "./errors.js";
import { withSqliteConnectionLock } from "./transaction.js";

export interface MigrationFile {
  readonly id: number;
  readonly name: string;
  readonly sql: string;
  readonly foreignKeysOff?: boolean;
  readonly requiresUserVersion?: number;
  readonly offlineOnly?: boolean;
  /** Same-transaction data initialization for migrations whose canonical
   * facts require a deterministic runtime digest. */
  readonly onApply?: (
    sql: unknown,
    context?: MigrationApplyContext,
  ) => Effect.Effect<void, SqlError>;
}

export interface MigrationApplyContext {
  readonly capturedAt?: string;
}

const stripSqlCommentsForTriggerCheck = (statement: string): string => {
  let out = "";
  let quote: "'" | '"' | "`" | "[" | null = null;
  for (let index = 0; index < statement.length; index += 1) {
    const ch = statement[index];
    if (ch === undefined) continue;
    if (quote !== null) {
      out += ch;
      const closing = quote === "[" ? "]" : quote;
      if (ch === closing) {
        if (statement[index + 1] === closing && quote !== "[") {
          out += statement[index + 1];
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "-" && statement[index + 1] === "-") {
      index += 2;
      while (index < statement.length && statement[index] !== "\n") {
        index += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "/" && statement[index + 1] === "*") {
      index += 2;
      while (
        index < statement.length &&
        !(statement[index] === "*" && statement[index + 1] === "/")
      ) {
        index += 1;
      }
      if (index < statement.length) {
        index += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      quote = ch;
    }
    out += ch;
  }
  return out.trim();
};

export const splitStatements = (sql: string): ReadonlyArray<string> => {
  const statements: string[] = [];
  let current = "";
  let hasCode = false;
  let quote: "'" | '"' | "`" | "[" | null = null;
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index];
    if (character === undefined) continue;
    if (quote !== null) {
      current += character;
      const closing = quote === "[" ? "]" : quote;
      if (character === closing) {
        if (sql[index + 1] === closing && quote !== "[") {
          current += sql[index + 1];
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (character === "-" && sql[index + 1] === "-") {
      current += "--";
      index += 2;
      while (index < sql.length) {
        const commentChar = sql[index];
        if (commentChar === undefined) break;
        current += commentChar;
        if (commentChar === "\n") break;
        index += 1;
      }
      continue;
    }
    if (character === "/" && sql[index + 1] === "*") {
      current += "/*";
      index += 2;
      while (index < sql.length) {
        const commentChar = sql[index];
        if (commentChar === undefined) break;
        current += commentChar;
        if (commentChar === "*" && sql[index + 1] === "/") {
          current += "/";
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
      hasCode = true;
      current += character;
      continue;
    }
    if (character === "[") {
      quote = "[";
      hasCode = true;
      current += character;
      continue;
    }
    if (character !== ";") {
      if (!/\s/u.test(character)) {
        hasCode = true;
      }
      current += character;
      continue;
    }
    const trimmed = current.trim();
    const codeOnly = stripSqlCommentsForTriggerCheck(trimmed);
    const isTrigger = /^CREATE\s+TRIGGER\b/i.test(codeOnly);
    if (isTrigger && !/\bEND$/i.test(codeOnly)) {
      current += character;
      continue;
    }
    if (hasCode && trimmed.length > 0) {
      statements.push(trimmed);
    }
    current = "";
    hasCode = false;
  }
  const trailing = current.trim();
  if (hasCode && trailing.length > 0) {
    statements.push(trailing);
  }
  return statements;
};

/**
 * Forward-only migration runner keyed on `PRAGMA user_version`.
 *
 * - refuses to start when the stored version is newer than the latest known
 *   migration;
 * - applies pending migrations in ascending id order;
 * - each migration runs in one transaction (statements + version bump + pre-commit FK check).
 */
export const runMigrations = (
  migrations: ReadonlyArray<MigrationFile>,
  options: {
    readonly allowOfflineOnly?: boolean;
    readonly migrationContext?: MigrationApplyContext;
  } = {},
): Effect.Effect<number, SqlError | SqliteAdapterError, SqlClient> =>
  Effect.gen(function* () {
    // Migration 0039 is only executable through the trusted P39 maintenance
    // coordinator. The generic runner must refuse it before it reads the
    // database version or executes any part of a caller-supplied chain.
    if (migrations.some(({ id }) => id === 39)) {
      return yield* Effect.fail(
        sqliteAdapterError(
          "migration 39 requires the trusted P39 maintenance coordinator",
        ),
      );
    }
    const sql = yield* SqlClient;
    return yield* withSqliteConnectionLock(
      sql,
      Effect.gen(function* () {
        const versionRows = yield* sql.unsafe<{ user_version: number }>(
          "PRAGMA user_version",
        );
        const current = Number(versionRows[0]?.user_version ?? 0);
        if (
          options.allowOfflineOnly !== true &&
          current > 0 &&
          migrations.some(
            (migration) =>
              migration.offlineOnly === true && migration.id > current,
          )
        ) {
          const offlineStep = migrations.find(
            (migration) => migration.offlineOnly === true,
          )?.id;
          return yield* Effect.fail(
            sqliteAdapterError(
              "database user_version " +
                String(current) +
                " requires an offline upgrade before migration " +
                String(offlineStep ?? "unknown"),
            ),
          );
        }
        const latest = migrations.reduce(
          (max, migration) => Math.max(max, migration.id),
          0,
        );
        if (current > latest) {
          return yield* Effect.fail(
            sqliteAdapterError(
              `database user_version ${current} is newer than latest migration ${latest}`,
            ),
          );
        }
        const pending = [...migrations]
          .filter((migration) => migration.id > current)
          .sort((a, b) => a.id - b.id);
        for (const migration of pending) {
          const requiredVersion =
            migration.requiresUserVersion ?? migration.id - 1;
          const actualRows = yield* sql.unsafe<{ user_version: number }>(
            "PRAGMA user_version",
          );
          const actual = Number(actualRows[0]?.user_version ?? 0);
          if (actual !== requiredVersion) {
            return yield* Effect.fail(
              sqliteAdapterError(
                `migration ${migration.id} requires database user_version ${requiredVersion}, found ${actual}`,
              ),
            );
          }
          const apply = Effect.gen(function* () {
            for (const statement of splitStatements(migration.sql)) {
              yield* sql.unsafe(statement);
            }
            if (migration.onApply !== undefined) {
              yield* migration.onApply(sql, options.migrationContext);
            }
            yield* sql.unsafe(`PRAGMA user_version = ${migration.id}`);
            if (migration.foreignKeysOff === true) {
              const violations = yield* sql.unsafe("PRAGMA foreign_key_check");
              if (violations.length > 0) {
                return yield* Effect.fail(
                  sqliteAdapterError(
                    `migration ${migration.id} produced foreign-key violations`,
                    violations,
                  ),
                );
              }
            }
          });
          if (migration.foreignKeysOff === true) {
            yield* sql.unsafe("PRAGMA foreign_keys = OFF");
            yield* sql.unsafe("PRAGMA legacy_alter_table = ON");
            yield* sql.withTransaction(apply).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  yield* sql.unsafe("PRAGMA legacy_alter_table = OFF");
                  yield* sql.unsafe("PRAGMA foreign_keys = ON");
                }).pipe(Effect.orDie),
              ),
            );
          } else {
            yield* sql.withTransaction(apply);
          }
          invalidateSchemaProbeCache(sql);
        }
        return pending.length;
      }),
    );
  });

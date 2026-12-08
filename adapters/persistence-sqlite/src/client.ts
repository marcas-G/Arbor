import { TransactionScope } from "@arbor/ports";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { type SqliteAdapterError, sqliteAdapterError } from "./errors.js";
import { withSqliteConnectionLock } from "./transaction.js";

export const DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES = 67_108_864; // 64 MiB
export const SQLITE_IN_CHUNK_SIZE = 500;

export interface SqliteAdapterConfig {
  readonly filename: string;
  readonly journalSizeLimitBytes?: number;
}

export interface WalCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

/**
 * Connection settings from `04-sqlite-schema.md` §1. WAL is enabled by
 * `disableWAL: false`; the remaining PRAGMAs are applied on open.
 */
const applyPragmas = (journalSizeLimitBytes: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.unsafe("PRAGMA foreign_keys = ON");
    yield* sql.unsafe("PRAGMA busy_timeout = 5000");
    yield* sql.unsafe("PRAGMA synchronous = FULL");
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${journalSizeLimitBytes}`);
  }).pipe(
    Effect.mapError((cause) =>
      sqliteAdapterError("failed to apply sqlite pragmas", cause),
    ),
  );

export const layer = (
  config: SqliteAdapterConfig,
): Layer.Layer<SqlClient | SqliteClient.SqliteClient, SqliteAdapterError> => {
  const limit =
    config.journalSizeLimitBytes ?? DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES;
  const safeLimit =
    Number.isSafeInteger(limit) && limit >= 0
      ? limit
      : DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES;
  return Layer.provideMerge(
    Layer.effectDiscard(applyPragmas(safeLimit)),
    SqliteClient.layer({ filename: config.filename, disableWAL: false }),
  );
};

/**
 * Runs `PRAGMA wal_checkpoint(TRUNCATE)` serialized under the single-connection
 * lock so WAL growth stays bounded without racing an open transaction.
 */
export const checkpointWalTruncateForClient = (
  sql: SqlClient,
): Effect.Effect<WalCheckpointResult, SqliteAdapterError> =>
  Effect.gen(function* () {
    const existingScope = yield* Effect.serviceOption(TransactionScope);
    if (Option.isSome(existingScope)) {
      return yield* Effect.fail(
        sqliteAdapterError(
          "cannot run wal_checkpoint(TRUNCATE) inside an active transaction",
        ),
      );
    }
    const rows = yield* withSqliteConnectionLock(
      sql,
      sql.unsafe<{
        readonly busy: number;
        readonly log: number;
        readonly checkpointed: number;
      }>("PRAGMA wal_checkpoint(TRUNCATE)"),
    ).pipe(
      Effect.mapError((cause) =>
        sqliteAdapterError("failed to checkpoint sqlite WAL", cause),
      ),
    );
    const row = rows[0];
    return {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  });

export const checkpointWalTruncate: Effect.Effect<
  WalCheckpointResult,
  SqliteAdapterError,
  SqlClient
> = Effect.flatMap(SqlClient, checkpointWalTruncateForClient);

interface SchemaProbeEntry {
  readonly columnsByTable: Map<string, ReadonlySet<string>>;
  readonly tablesPresent: Map<string, boolean>;
}

const schemaProbeCache = new WeakMap<object, SchemaProbeEntry>();

const getSchemaProbeEntry = (sql: SqlClient): SchemaProbeEntry => {
  let entry = schemaProbeCache.get(sql);
  if (entry === undefined) {
    entry = {
      columnsByTable: new Map(),
      tablesPresent: new Map(),
    };
    schemaProbeCache.set(sql, entry);
  }
  return entry;
};

export const invalidateSchemaProbeCache = (sql: SqlClient): void => {
  schemaProbeCache.delete(sql);
};

const assertSafeSqlIdentifier = (identifier: string): string => {
  if (!/^[a-zA-Z0-9_]+$/u.test(identifier)) {
    throw new Error(`unsafe SQLite identifier: ${identifier}`);
  }
  return identifier;
};

export const getCachedTableColumns = (
  sql: SqlClient,
  tableName: string,
): Effect.Effect<ReadonlySet<string>, SqlError> =>
  Effect.gen(function* () {
    const safeName = assertSafeSqlIdentifier(tableName);
    const entry = getSchemaProbeEntry(sql);
    const cached = entry.columnsByTable.get(safeName);
    if (cached !== undefined) {
      return cached;
    }
    const rows = yield* sql.unsafe<{ readonly name: string }>(
      `PRAGMA table_info(${safeName})`,
    );
    const columnSet = new Set(rows.map((row) => row.name));
    if (columnSet.size > 0) {
      entry.columnsByTable.set(safeName, columnSet);
    }
    return columnSet;
  });

export const hasCachedTableColumn = (
  sql: SqlClient,
  tableName: string,
  columnName: string,
): Effect.Effect<boolean, SqlError> =>
  Effect.map(getCachedTableColumns(sql, tableName), (columns) =>
    columns.has(columnName),
  );

export const hasCachedTable = (
  sql: SqlClient,
  tableName: string,
): Effect.Effect<boolean, SqlError> =>
  Effect.gen(function* () {
    const safeName = assertSafeSqlIdentifier(tableName);
    const entry = getSchemaProbeEntry(sql);
    const cached = entry.tablesPresent.get(safeName);
    if (cached !== undefined) {
      return cached;
    }
    const rows = yield* sql.unsafe<{ readonly name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
      [safeName],
    );
    const present = rows.length > 0;
    if (present) {
      entry.tablesPresent.set(safeName, true);
    }
    return present;
  });

export const chunkSqlParams = <T>(
  items: ReadonlyArray<T>,
  chunkSize: number = SQLITE_IN_CHUNK_SIZE,
): ReadonlyArray<ReadonlyArray<T>> => {
  if (items.length === 0) return [];
  const size = Math.max(1, Math.floor(chunkSize));
  const chunks: Array<ReadonlyArray<T>> = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
};

const RUNTIME_PERFORMANCE_INDEXES: ReadonlyArray<{
  readonly table: string;
  readonly ddl: string;
}> = [
  {
    table: "domain_events",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_domain_events_type_agg ON domain_events(event_type, aggregate_ref)",
  },
  {
    table: "domain_events",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_domain_events_project_type ON domain_events(project_id, event_type)",
  },
  {
    table: "provider_turns",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_provider_turns_exec_session ON provider_turns(execution_id, session_id)",
  },
  {
    table: "provider_turns",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_provider_turns_unsettled ON provider_turns(settled_at) WHERE settled_at IS NULL",
  },
  {
    table: "conversation_response_jobs",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_conv_jobs_response_exec ON conversation_response_jobs(response_execution_id)",
  },
  {
    table: "conversation_response_jobs",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_conv_jobs_project_state ON conversation_response_jobs(project_id, state, created_at, message_id)",
  },
  {
    table: "conversation_response_jobs",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_conv_jobs_workspace ON conversation_response_jobs(root_workspace_id, created_at, message_id)",
  },
  {
    table: "verification_executions",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_verification_executions_exec ON verification_executions(execution_id)",
  },
  {
    table: "verifications",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_verifications_work_rev_state ON verifications(work_id, target_work_revision, state)",
  },
  {
    table: "verifications",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_verifications_state ON verifications(state)",
  },
  {
    table: "messages",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_messages_recipient ON messages(recipient_workspace_id, message_id)",
  },
  {
    table: "inbox_entries",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_inbox_entries_key ON inbox_entries(entry_key)",
  },
  {
    table: "executions",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_executions_claims ON executions(project_id, workspace_id, binding_kind, settlement_kind)",
  },
  {
    table: "execution_leases",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_execution_leases_expires ON execution_leases(expires_at)",
  },
  {
    table: "session_entries",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_session_entries_item_seq ON session_entries(session_id, item_type, sequence)",
  },
  {
    table: "works",
    ddl: "CREATE INDEX IF NOT EXISTS idx_perf_works_project_workspace ON works(project_id, workspace_id)",
  },
];

/**
 * Ensures runtime secondary indexes on live databases without mutating the
 * pinned Schema 59 migration DDL or `sqliteSchemaSignature`.
 */
export const ensureRuntimePerformanceIndexes = (
  sql: SqlClient,
): Effect.Effect<number, SqliteAdapterError> =>
  withSqliteConnectionLock(
    sql,
    Effect.gen(function* () {
      const tableRows = yield* sql.unsafe<{ readonly name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      );
      const presentTables = new Set(tableRows.map((row) => row.name));
      let created = 0;
      for (const spec of RUNTIME_PERFORMANCE_INDEXES) {
        if (!presentTables.has(spec.table)) continue;
        yield* sql.unsafe(spec.ddl);
        created += 1;
      }
      return created;
    }),
  ).pipe(
    Effect.mapError((cause) =>
      sqliteAdapterError("failed to create runtime performance indexes", cause),
    ),
  );

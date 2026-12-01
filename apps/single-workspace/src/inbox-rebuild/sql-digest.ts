import { createHash } from "node:crypto";
import {
  CURRENT_MIGRATIONS,
  type MaintenanceSqlClient,
  P38_MIGRATIONS,
  P39_MAINTENANCE_MIGRATIONS,
  runMigrations,
  splitStatements,
  layer as sqliteLayer,
} from "@arbor/persistence-sqlite";
import { RETRY_VERIFICATION_UNBOUND_LEGACY_SUMMARY } from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { InboxRebuildRefusal, refuse } from "./arguments.js";
import { canonicalInboxJson, sha256HexString } from "./manifest.js";

export const sqlLayerFor = (primary: MaintenanceSqlClient) =>
  Layer.succeed(SqlClient, primary as never);

interface SchemaObject {
  readonly type: string;
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
}

interface SchemaColumn {
  readonly cid: number;
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
  readonly hidden: number;
}

export const schemaSignature = (
  primary: MaintenanceSqlClient,
): Effect.Effect<string, unknown> =>
  Effect.gen(function* () {
    const app = yield* primary.unsafe<{ application_id: number }>(
      "PRAGMA application_id",
    );
    const version = yield* primary.unsafe<{ user_version: number }>(
      "PRAGMA user_version",
    );
    const objects =
      yield* primary.unsafe<SchemaObject>(`SELECT type,name,tbl_name,sql FROM sqlite_schema
      WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type COLLATE BINARY,name COLLATE BINARY,tbl_name COLLATE BINARY`);
    const tables = objects
      .filter(
        ({ type, name }) =>
          type === "table" &&
          name !== "sqlite_sequence" &&
          !name.startsWith("sqlite_stat"),
      )
      .map(({ name }) => name)
      .sort();
    const columnShape: Array<{ table: string; columns: Array<SchemaColumn> }> =
      [];
    for (const table of tables) {
      const escaped = table.replaceAll('"', '""');
      const columns = yield* primary.unsafe<SchemaColumn>(
        `PRAGMA table_xinfo("${escaped}")`,
      );
      columnShape.push({
        table,
        columns: [...columns].sort((a, b) => a.cid - b.cid),
      });
    }
    return sha256HexString(
      JSON.stringify({
        applicationId: Number(app[0]?.application_id ?? 0),
        userVersion: Number(version[0]?.user_version ?? 0),
        objects,
        columnShape,
      }),
    );
  });

const digestValue = (value: unknown): unknown => {
  if (typeof value === "bigint") return { integer: value.toString() };
  if (value instanceof Uint8Array)
    return { blob: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(digestValue);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, digestValue(entry)]),
    );
  return value;
};

export const logicalDigest = (
  primary: MaintenanceSqlClient,
  onlyTables?: ReadonlyArray<string>,
): Effect.Effect<string, unknown> =>
  Effect.gen(function* () {
    const version = yield* primary.unsafe<{ application_id: number }>(
      "PRAGMA application_id",
    );
    const userVersion = yield* primary.unsafe<{ user_version: number }>(
      "PRAGMA user_version",
    );
    const schema =
      yield* primary.unsafe<SchemaObject>(`SELECT type,name,tbl_name,sql FROM sqlite_schema
    WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type COLLATE BINARY,name COLLATE BINARY,tbl_name COLLATE BINARY`);
    const hash = createHash("sha256");
    hash.update(
      canonicalInboxJson({
        applicationId: version[0]?.application_id ?? 0,
        userVersion: userVersion[0]?.user_version ?? 0,
        schema,
      }),
    );
    const tables = schema
      .filter(
        ({ type, name }) =>
          type === "table" &&
          name !== "sqlite_sequence" &&
          !name.startsWith("sqlite_stat") &&
          (onlyTables === undefined || onlyTables.includes(name)),
      )
      .map(({ name }) => name)
      .sort();
    for (const table of tables) {
      const quotedTable = `"${table.replaceAll('"', '""')}"`;
      const columns = yield* primary.unsafe<SchemaColumn>(
        `PRAGMA table_xinfo(${quotedTable})`,
      );
      const ordinary = columns
        .filter(({ hidden }) => hidden === 0)
        .sort((a, b) => a.cid - b.cid);
      const selected = ordinary.flatMap(({ name }, index) => {
        const column = `"${name.replaceAll('"', '""')}"`;
        return [
          `typeof(${column}) AS type_${index}`,
          `${column} AS value_${index}`,
        ];
      });
      const ordering = ordinary
        .map(({ name }) => `"${name.replaceAll('"', '""')}"`)
        .join(",");
      const rows = yield* primary.unsafe<Record<string, unknown>>(
        `SELECT ${selected.join(",")} FROM ${quotedTable}${ordering.length === 0 ? "" : ` ORDER BY ${ordering}`}`,
      );
      hash.update(canonicalInboxJson({ table, columns: ordinary }));
      for (const row of rows) hash.update(canonicalInboxJson(digestValue(row)));
    }
    if (
      onlyTables === undefined &&
      schema.some(({ name }) => name === "sqlite_sequence")
    ) {
      const sequence = yield* primary.unsafe(
        "SELECT name,seq FROM sqlite_sequence ORDER BY name COLLATE BINARY",
      );
      hash.update(canonicalInboxJson(digestValue(sequence)));
    }
    return hash.digest("hex");
  });

export const CANONICAL_INPUT_TABLES = [
  "projects",
  "workspaces",
  "works",
  "verifications",
  "commands",
  "domain_events",
  "retry_verification_origins",
  "retry_verification_legacy_dispositions",
] as const;

export interface InboxProjectionRow {
  readonly workspace_id: string;
  readonly kind: string;
  readonly summary: string;
  readonly correlation_id: string | null;
  readonly admitted_at: string;
  readonly consumed_at: string | null;
  readonly revision: number;
  readonly updated_at: string;
}

export interface InboxProjectionSnapshotEntry {
  readonly entryKey: string;
  readonly row: InboxProjectionRow;
}

export const decodeProjectionBefore = (
  raw: unknown,
): ReadonlyMap<string, InboxProjectionRow> => {
  if (!Array.isArray(raw)) refuse("Prepared projection snapshot is malformed");
  const snapshot = new Map<string, InboxProjectionRow>();
  for (const item of raw as Array<InboxProjectionSnapshotEntry>) {
    if (
      typeof item?.entryKey !== "string" ||
      typeof item.row?.workspace_id !== "string" ||
      typeof item.row?.admitted_at !== "string" ||
      typeof item.row?.updated_at !== "string" ||
      !Number.isInteger(item.row?.revision) ||
      snapshot.has(item.entryKey)
    )
      refuse("Prepared projection snapshot is malformed");
    snapshot.set(item.entryKey, item.row);
  }
  return snapshot;
};

export const inboxProjectionSnapshot = (
  primary: MaintenanceSqlClient,
  requireComplete = false,
): Effect.Effect<ReadonlyMap<string, InboxProjectionRow>, unknown> =>
  Effect.gen(function* () {
    const dispositions = yield* primary.unsafe<{ command_id: string }>(
      "SELECT command_id FROM retry_verification_legacy_dispositions ORDER BY command_id",
    );
    const rows = new Map<string, InboxProjectionRow>();
    for (const { command_id } of dispositions) {
      const key = `retry-verification-unbound:${command_id}`;
      const found = yield* primary.unsafe<InboxProjectionRow>(
        "SELECT workspace_id, kind, summary, correlation_id, admitted_at, consumed_at, revision, updated_at FROM inbox_entries WHERE entry_key = ?",
        [key],
      );
      if (found.length > 1 || (requireComplete && found.length !== 1))
        return yield* Effect.fail(
          new InboxRebuildRefusal(
            "disposition does not have exactly one stable-key Inbox projection",
          ),
        );
      if (found[0] !== undefined) rows.set(key, found[0]);
    }
    return rows;
  });

export const projectionSnapshotEntries = (
  snapshot: ReadonlyMap<string, InboxProjectionRow>,
): InboxProjectionSnapshotEntry[] =>
  [...snapshot]
    .map(([entryKey, row]) => ({ entryKey, row }))
    .sort((left, right) =>
      left.entryKey < right.entryKey
        ? -1
        : left.entryKey > right.entryKey
          ? 1
          : 0,
    );

export interface InboxProjectionOutcome {
  readonly inserted: number;
  readonly moved: number;
  readonly noOp: number;
  readonly finalDatabaseDigest: string;
  readonly projectionDigest: string;
}

export const verifyRebuiltProjection = (
  primary: MaintenanceSqlClient,
  projectionBefore: ReadonlyMap<string, InboxProjectionRow>,
  canonicalInputDigest: string,
): Effect.Effect<InboxProjectionOutcome, unknown> =>
  Effect.gen(function* () {
    const postFk = yield* primary.unsafe("PRAGMA foreign_key_check");
    if (postFk.length > 0)
      return yield* Effect.fail(
        new InboxRebuildRefusal("post-rebuild foreign_key_check failed"),
      );
    const inboxAfter = yield* inboxProjectionSnapshot(primary, true);
    let inserted = 0;
    let moved = 0;
    let noOp = 0;
    for (const [key, after] of inboxAfter) {
      const commandId = key.slice("retry-verification-unbound:".length);
      const dispositionRows = yield* primary.unsafe<{ created_at: string }>(
        "SELECT created_at FROM retry_verification_legacy_dispositions WHERE command_id = ?",
        [commandId],
      );
      if (
        after.kind !== "Governance" ||
        after.summary !== RETRY_VERIFICATION_UNBOUND_LEGACY_SUMMARY ||
        after.correlation_id !== commandId ||
        after.consumed_at !== null ||
        after.admitted_at !== dispositionRows[0]?.created_at
      )
        return yield* Effect.fail(
          new InboxRebuildRefusal(
            "Inbox projection does not match its immutable disposition",
          ),
        );
      const before = projectionBefore.get(key);
      if (before === undefined) {
        inserted += 1;
        if (Number(after.revision) !== 1)
          return yield* Effect.fail(
            new InboxRebuildRefusal(
              "inserted Inbox projection has an invalid initial revision",
            ),
          );
      } else if (before.workspace_id !== after.workspace_id) {
        moved += 1;
        if (
          before.admitted_at !== after.admitted_at ||
          Number(after.revision) !== Number(before.revision) + 1
        )
          return yield* Effect.fail(
            new InboxRebuildRefusal(
              "moved Inbox projection did not preserve admission and increment once",
            ),
          );
      } else {
        noOp += 1;
        if (
          before.admitted_at !== after.admitted_at ||
          Number(after.revision) !== Number(before.revision)
        )
          return yield* Effect.fail(
            new InboxRebuildRefusal("exact Inbox projection was not a no-op"),
          );
      }
    }
    if (inboxAfter.size !== projectionBefore.size + inserted)
      return yield* Effect.fail(
        new InboxRebuildRefusal(
          "projection key cardinality changed unexpectedly",
        ),
      );
    const canonicalAfter = yield* logicalDigest(
      primary,
      CANONICAL_INPUT_TABLES,
    );
    if (canonicalAfter !== canonicalInputDigest)
      return yield* Effect.fail(
        new InboxRebuildRefusal(
          "canonical facts changed during projection rebuild",
        ),
      );
    return {
      inserted,
      moved,
      noOp,
      finalDatabaseDigest: yield* logicalDigest(primary),
      projectionDigest: yield* logicalDigest(primary, ["inbox_entries"]),
    };
  });

let trustedSchema48Signature: Promise<string> | undefined;
export const deriveTrustedSchema48Signature = (): Promise<string> => {
  trustedSchema48Signature ??= Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const client = yield* SqlClient;
          yield* runMigrations(P38_MIGRATIONS, { allowOfflineOnly: true });
          const writerLockMigration = P39_MAINTENANCE_MIGRATIONS.find(
            ({ id }) => id === 39,
          );
          if (writerLockMigration === undefined)
            throw new Error("trusted schema 39 descriptor is unavailable");
          yield* client.unsafe("PRAGMA foreign_keys = OFF");
          yield* client.unsafe("PRAGMA legacy_alter_table = ON");
          yield* client.unsafe("BEGIN IMMEDIATE");
          for (const statement of splitStatements(writerLockMigration.sql))
            yield* client.unsafe(statement);
          yield* client.unsafe("PRAGMA user_version = 39");
          yield* client.unsafe("COMMIT");
          yield* client.unsafe("PRAGMA legacy_alter_table = OFF");
          yield* client.unsafe("PRAGMA foreign_keys = ON");
          // Exact historical schema-48 maintenance operation. Rebuild the same
          // prefix accepted by the operator instead of the whole current catalog.
          yield* runMigrations(
            CURRENT_MIGRATIONS.filter(({ id }) => id <= 48),
            { allowOfflineOnly: true },
          );
          const primary = {
            unsafe: client.unsafe,
            withTransaction: client.withTransaction,
          } as MaintenanceSqlClient;
          return yield* schemaSignature(primary);
        }),
        sqliteLayer({ filename: ":memory:" }),
      ),
    ),
  );
  return trustedSchema48Signature;
};

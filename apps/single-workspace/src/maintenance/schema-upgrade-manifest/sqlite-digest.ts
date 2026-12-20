import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { V39_MAINTENANCE_MIGRATION_MANIFEST } from "@arbor/persistence-sqlite";
import { PINNED_DESCRIPTOR_HASHES } from "../schema-upgrade-pins.js";
import { digestBytes, refuse } from "./types.js";

const utf8 = (value: string): Uint8Array => Buffer.from(value, "utf8");
const u64 = (length: number): Uint8Array => {
  if (!Number.isSafeInteger(length) || length < 0)
    refuse("invalid digest frame length");
  const result = Buffer.alloc(8);
  result.writeBigUInt64BE(BigInt(length));
  return result;
};
const frame = (tag: string, payload: Uint8Array): Uint8Array =>
  Buffer.concat([
    u64(Buffer.byteLength(tag)),
    utf8(tag),
    u64(payload.byteLength),
    payload,
  ]);
const textFrame = (tag: string, value: string | null): Uint8Array =>
  value === null
    ? frame(`${tag}:null`, Buffer.alloc(0))
    : frame(tag, utf8(value));

type SqliteValue = null | number | bigint | string | Uint8Array;

const encodeValue = (value: SqliteValue): Uint8Array => {
  if (value === null) return frame("null", Buffer.alloc(0));
  if (typeof value === "bigint") {
    const bytes = Buffer.alloc(8);
    bytes.writeBigInt64BE(value);
    return frame("integer", bytes);
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      refuse("SQLite REAL NaN has no stable binding representation");
    }
    if (!Number.isFinite(value)) {
      const bytes = Buffer.alloc(8);
      bytes.writeDoubleBE(value);
      return frame("real", bytes);
    }
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return frame("real", bytes);
  }
  if (typeof value === "string") return frame("text", utf8(value));
  if (value instanceof Uint8Array) return frame("blob", value);
  return refuse("unsupported SQLite storage class in logical digest");
};

const quoteIdentifier = (identifier: string): string =>
  `"${identifier.replaceAll('"', '""')}"`;

const canonicalRows = (
  db: DatabaseSync,
  table: string,
): ReadonlyArray<Uint8Array> => {
  const tableInfo = db
    .prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`)
    .all() as Array<{
    cid: number;
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
    hidden: number;
  }>;
  if (tableInfo.some((column) => column.hidden !== 0)) {
    refuse(
      `generated/hidden columns are not supported by the logical digest: ${table}`,
    );
  }
  const columns = tableInfo.sort((a, b) => a.cid - b.cid);
  const primaryKey = columns
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk);
  const tableList = db.prepare("PRAGMA table_list").all() as Array<{
    name: string;
    wr: number;
    type: string;
  }>;
  const tableKind = tableList.find((entry) => entry.name === table);
  const canonicalTableKind =
    tableKind ??
    refuse(`table kind cannot be canonically identified: ${table}`);
  if (canonicalTableKind.type !== "table")
    refuse(`table kind cannot be canonically identified: ${table}`);
  const withoutRowid = canonicalTableKind.wr === 1;
  const reservedNames = new Set(columns.map(({ name }) => name.toLowerCase()));
  const makeAlias = (prefix: string): string => {
    let candidate = prefix;
    let suffix = 0;
    while (reservedNames.has(candidate.toLowerCase())) {
      suffix += 1;
      candidate = `${prefix}_${suffix}`;
    }
    reservedNames.add(candidate.toLowerCase());
    return candidate;
  };
  const textAliases = columns.map((column, index) => ({
    name: column.name,
    typeAlias: makeAlias(`__arbor_type_${index}__`),
    bytesAlias: makeAlias(`__arbor_text_bytes_${index}__`),
  }));
  let rowKey = "";
  let rowIdOutput = "__arbor_logical_rowid__";
  if (withoutRowid) {
    if (primaryKey.length === 0)
      refuse(`WITHOUT ROWID table has no primary key: ${table}`);
    rowKey = "without-rowid";
  } else {
    const names = new Set(columns.map(({ name }) => name.toLowerCase()));
    const rowidAlias =
      ["_rowid_", "rowid", "oid"].find((name) => !names.has(name)) ??
      refuse(`rowid cannot be read without column shadowing: ${table}`);
    rowKey = rowidAlias;
    rowIdOutput = makeAlias("__arbor_logical_rowid__");
  }
  const order = withoutRowid
    ? ` ORDER BY ${primaryKey.map(({ name }) => `${quoteIdentifier(name)} ASC`).join(",")}`
    : ` ORDER BY ${quoteIdentifier(rowKey)}`;
  const selectedValues = columns.flatMap((column, index) => {
    const aliases =
      textAliases[index] ??
      refuse(`column digest alias was not constructed: ${column.name}`);
    const quoted = quoteIdentifier(column.name);
    return [
      quoted,
      `typeof(${quoted}) AS ${quoteIdentifier(aliases.typeAlias)}`,
      `CASE WHEN typeof(${quoted}) = 'text' THEN hex(CAST(${quoted} AS BLOB)) END AS ${quoteIdentifier(aliases.bytesAlias)}`,
    ];
  });
  const select = withoutRowid
    ? selectedValues.join(",")
    : `${quoteIdentifier(rowKey)} AS ${quoteIdentifier(rowIdOutput)}${selectedValues.length === 0 ? "" : `,${selectedValues.join(",")}`}`;
  const statement = db.prepare(
    `SELECT ${select} FROM ${quoteIdentifier(table)}${order}`,
  );
  statement.setReadBigInts(true);
  const rows = statement.all() as Array<Record<string, SqliteValue>>;
  return rows.map((row) => {
    const encoded: Uint8Array[] = [frame(rowKey, Buffer.alloc(0))];
    if (!withoutRowid) {
      encoded.push(encodeValue(row[rowIdOutput] ?? null));
    }
    for (const column of columns) {
      const aliases =
        textAliases.find((entry) => entry.name === column.name) ??
        refuse(`column digest alias is missing: ${column.name}`);
      const storageClass = row[aliases.typeAlias];
      const value = row[column.name] ?? null;
      if (storageClass === "text") {
        const hexadecimal = row[aliases.bytesAlias];
        if (
          typeof value !== "string" ||
          typeof hexadecimal !== "string" ||
          hexadecimal.length % 2 !== 0
        ) {
          refuse(
            `SQLite TEXT bytes could not be read canonically: ${table}.${column.name}`,
          );
        }
        const bytes = Buffer.from(hexadecimal as string, "hex");
        if (bytes.toString("utf8") !== value)
          refuse(`SQLite TEXT is not canonical UTF-8: ${table}.${column.name}`);
        encoded.push(frame("text", bytes));
      } else {
        const expectedClass = storageClass;
        if (
          (expectedClass === "null" && value !== null) ||
          (expectedClass === "integer" && typeof value !== "bigint") ||
          (expectedClass === "real" && typeof value !== "number") ||
          (expectedClass === "blob" && !(value instanceof Uint8Array))
        )
          refuse(
            `SQLite storage class could not be distinguished canonically: ${table}.${column.name}`,
          );
        encoded.push(encodeValue(value));
      }
    }
    return Buffer.concat(encoded);
  });
};

/** Deterministic logical-state digest. It intentionally excludes page layout,
 * journal/WAL bytes and query-planner statistics while retaining SQLite value
 * types, row multiplicity, rowid order and AUTOINCREMENT sequence state. */
export const logicalSqliteDigest = (filename: string): string => {
  const db = new DatabaseSync(filename, {
    readOnly: true,
    enableForeignKeyConstraints: false,
  });
  try {
    db.exec("PRAGMA query_only = ON");
    const hash = createHash("sha256");
    const applicationId = db.prepare("PRAGMA application_id").get() as {
      application_id: number;
    };
    const userVersion = db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    hash.update(encodeValue(BigInt(applicationId.application_id)));
    hash.update(encodeValue(BigInt(userVersion.user_version)));
    const schema = db
      .prepare(
        `SELECT type, name, tbl_name, sql FROM sqlite_schema
        WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type COLLATE BINARY,
          name COLLATE BINARY, tbl_name COLLATE BINARY`,
      )
      .all() as Array<{
      type: string;
      name: string;
      tbl_name: string;
      sql: string | null;
    }>;
    for (const object of schema) {
      if (object.name === "sqlite_sequence") continue;
      if (
        object.name.startsWith("sqlite_") &&
        !object.name.startsWith("sqlite_autoindex_")
      ) {
        refuse(`unsupported SQLite internal schema object: ${object.name}`);
      }
      if (
        object.type === "table" &&
        /^\s*CREATE\s+VIRTUAL\s+TABLE\b/iu.test(object.sql ?? "")
      ) {
        refuse(`virtual table digest is unsupported: ${object.name}`);
      }
      hash.update(textFrame("schema-type", object.type));
      hash.update(textFrame("schema-name", object.name));
      hash.update(textFrame("schema-table", object.tbl_name));
      hash.update(textFrame("schema-sql", object.sql));
    }
    const tables = schema
      .filter(
        ({ type, name }) =>
          type === "table" &&
          name !== "sqlite_sequence" &&
          !name.startsWith("sqlite_stat"),
      )
      .map(({ name }) => name)
      .sort();
    for (const table of tables) {
      hash.update(textFrame("table", table));
      const columns = db
        .prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`)
        .all() as Array<{
        cid: number;
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
        hidden: number;
      }>;
      for (const column of columns.sort((a, b) => a.cid - b.cid)) {
        hash.update(encodeValue(BigInt(column.cid)));
        hash.update(textFrame("column-name", column.name));
        hash.update(textFrame("column-type", column.type));
        hash.update(encodeValue(BigInt(column.notnull)));
        hash.update(textFrame("column-default", column.dflt_value));
        hash.update(encodeValue(BigInt(column.pk)));
      }
      for (const row of canonicalRows(db, table)) {
        hash.update(frame("row", row));
      }
    }
    const sequence = schema.some(
      ({ name, type }) => name === "sqlite_sequence" && type === "table",
    );
    if (sequence) {
      const sequenceStatement = db.prepare(
        "SELECT name, seq FROM sqlite_sequence ORDER BY name COLLATE BINARY",
      );
      sequenceStatement.setReadBigInts(true);
      const rows = sequenceStatement.all() as Array<{
        name: string;
        seq: bigint;
      }>;
      for (const row of rows) {
        hash.update(textFrame("sequence-name", row.name));
        hash.update(encodeValue(row.seq));
      }
    }
    return hash.digest("hex");
  } finally {
    db.close();
  }
};

export const readUserVersion = (filename: string): number => {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return Number(
      (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
    );
  } finally {
    db.close();
  }
};

/** Exact schema-only signature for validating the versioned P36/P37/P38
 * source prefix against a disposable database bootstrapped from its trusted
 * descriptors. Planner statistics and physical page state are excluded. */
export const sqliteSchemaSignature = (filename: string): string => {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const applicationId = db.prepare("PRAGMA application_id").get() as {
      application_id: number;
    };
    const userVersion = db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    const objects = db
      .prepare(
        `SELECT type,name,tbl_name,sql FROM sqlite_schema
        WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type COLLATE BINARY,name COLLATE BINARY,tbl_name COLLATE BINARY`,
      )
      .all() as Array<{
      type: string;
      name: string;
      tbl_name: string;
      sql: string | null;
    }>;
    const tables = objects
      .filter(
        ({ type, name }) =>
          type === "table" &&
          name !== "sqlite_sequence" &&
          !name.startsWith("sqlite_stat"),
      )
      .map(({ name }) => name)
      .sort();
    const columnShape = tables.map((table) => ({
      table,
      columns: (
        db
          .prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`)
          .all() as Array<{
          cid: number;
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
          pk: number;
          hidden: number;
        }>
      )
        .sort((left, right) => left.cid - right.cid)
        .map(({ cid, name, type, notnull, dflt_value, pk, hidden }) => ({
          cid,
          name,
          type,
          notnull,
          dflt_value,
          pk,
          hidden,
        })),
    }));
    return digestBytes(
      JSON.stringify({
        applicationId: Number(applicationId.application_id),
        userVersion: Number(userVersion.user_version),
        objects,
        columnShape,
      }),
    );
  } finally {
    db.close();
  }
};

export const prefixSignature = (
  filename: string,
  version: number,
  descriptorHashes: ReadonlyArray<string>,
): string =>
  prefixSignatureForDigest(
    version,
    descriptorHashes,
    logicalSqliteDigest(filename),
  );

export const prefixSignatureForDigest = (
  version: number,
  descriptorHashes: ReadonlyArray<string>,
  logicalDigest: string,
): string =>
  digestBytes(
    Buffer.concat([
      frame("version", encodeValue(version)),
      ...descriptorHashes.map((hash) => frame("descriptor-sha256", utf8(hash))),
      frame("logical-sqlite-digest", utf8(logicalDigest)),
    ]),
  );

export const descriptorHashesThrough = (
  version: number,
): ReadonlyArray<string> => {
  const hashes: string[] = [];
  for (const id of [
    37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55,
    56, 57, 58, 59, 60, 61, 62,
  ]) {
    if (id <= version) {
      const expected =
        PINNED_DESCRIPTOR_HASHES[id] ??
        refuse(`descriptor ${id} is not pinned`);
      if (
        id <= 39 &&
        V39_MAINTENANCE_MIGRATION_MANIFEST[id]?.sha256 !== expected
      ) {
        refuse(`P39 descriptor ${id} differs from its pinned hash`);
      }
      hashes.push(expected);
    }
  }
  return hashes;
};

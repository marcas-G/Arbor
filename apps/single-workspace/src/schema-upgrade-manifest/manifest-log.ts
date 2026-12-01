import { randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import {
  existingPathIdentity,
  reserveNewFile,
  sameIdentity,
} from "./path-identity.js";
import {
  digestBytes,
  refuse,
  type SchemaUpgradeManifest,
  type SchemaUpgradeManifestEnvelope,
  type SchemaUpgradeManifestHeader,
  type SchemaUpgradePathIdentity,
} from "./types.js";

const canonicalJson = (value: unknown): string => {
  if (value === undefined)
    refuse("undefined cannot be written to the provenance manifest");
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
};

const recordHash = (
  sequence: number,
  previousHash: string | null,
  record: Readonly<Record<string, unknown>>,
): string => digestBytes(canonicalJson({ sequence, previousHash, record }));

export const createSchemaUpgradeManifest = (
  filename: string,
  record: Omit<
    SchemaUpgradeManifestHeader,
    "manifest" | "nonce" | "kind" | "schema" | "createdAt"
  >,
): SchemaUpgradeManifest => {
  const identity = reserveNewFile(filename);
  const nonce = randomBytes(32).toString("hex");
  const header: SchemaUpgradeManifestHeader = {
    ...record,
    kind: "Created",
    schema: "arbor-schema-upgrade-manifest/v1",
    nonce,
    manifest: identity,
    createdAt: new Date().toISOString(),
  };
  const recordEntry = header as unknown as Readonly<Record<string, unknown>>;
  const body = { sequence: 0, previousHash: null, record: recordEntry };
  const envelope: SchemaUpgradeManifestEnvelope = {
    ...body,
    hash: recordHash(body.sequence, body.previousHash, recordEntry),
  };
  appendEnvelope(filename, identity, envelope);
  return {
    filename: identity.canonicalPath,
    identity,
    nonce,
    header,
    records: [envelope],
  };
};

export const readSchemaUpgradeManifest = (
  filename: string,
): SchemaUpgradeManifest => {
  const identity = existingPathIdentity(filename);
  const content = requireTextFile(identity.canonicalPath);
  const lines = content.split(/\r?\n/u).filter((line) => line.length > 0);
  if (lines.length === 0) refuse("copy manifest is empty");
  const records: SchemaUpgradeManifestEnvelope[] = [];
  let previousHash: string | null = null;
  let nonce: string | undefined;
  for (const [sequence, line] of lines.entries()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      refuse("copy manifest contains invalid JSON");
    }
    if (typeof parsed !== "object" || parsed === null)
      refuse("copy manifest record is invalid");
    const envelope = parsed as SchemaUpgradeManifestEnvelope;
    if (
      canonicalJson(envelope) !== line ||
      envelope.sequence !== sequence ||
      envelope.previousHash !== previousHash ||
      typeof envelope.record !== "object" ||
      envelope.record === null ||
      typeof envelope.hash !== "string" ||
      envelope.hash !== recordHash(sequence, previousHash, envelope.record)
    )
      refuse("copy manifest hash chain is invalid");
    if (sequence === 0) {
      const header = envelope.record as unknown as SchemaUpgradeManifestHeader;
      if (
        header.kind !== "Created" ||
        header.schema !== "arbor-schema-upgrade-manifest/v1" ||
        typeof header.nonce !== "string" ||
        !/^[0-9a-f]{64}$/u.test(header.nonce)
      )
        refuse("copy manifest header is invalid");
      nonce = header.nonce;
    } else if (envelope.record.nonce !== nonce) {
      refuse("copy manifest record nonce mismatch");
    }
    records.push(envelope);
    previousHash = envelope.hash;
  }
  const header = records[0]?.record as unknown as SchemaUpgradeManifestHeader;
  if (
    header === undefined ||
    header.kind !== "Created" ||
    header.schema !== "arbor-schema-upgrade-manifest/v1" ||
    (header.mode !== "copy" && header.mode !== "fresh") ||
    !/^[0-9a-f]{64}$/u.test(header.initialTargetDigest) ||
    !/^[0-9a-f]{64}$/u.test(header.initialPrefixSignature) ||
    !/^[0-9a-f]{64}$/u.test(header.initialSchemaSignature) ||
    header.target === undefined ||
    header.report === undefined ||
    header.manifest === undefined ||
    header.manifest.canonicalPath !== identity.canonicalPath ||
    header.manifest.file.device !== identity.file.device ||
    header.manifest.file.fileId !== identity.file.fileId
  )
    refuse("copy manifest file identity changed");
  return {
    filename: identity.canonicalPath,
    identity,
    nonce: nonce ?? "",
    header,
    records,
  };
};

export const appendSchemaUpgradeRecord = (
  manifest: SchemaUpgradeManifest,
  record: Readonly<Record<string, unknown>>,
): SchemaUpgradeManifest => {
  const identity = existingPathIdentity(manifest.filename);
  if (!sameIdentity(identity, manifest.identity))
    refuse("copy manifest identity changed before append");
  if (record.kind === "Created" || record.nonce !== undefined)
    refuse("reserved manifest record fields");
  const persisted = readSchemaUpgradeManifest(manifest.filename);
  if (
    persisted.records.length !== manifest.records.length ||
    persisted.records.at(-1)?.hash !== manifest.records.at(-1)?.hash
  )
    refuse("copy manifest head changed before append");
  const previous = manifest.records.at(-1);
  const sequence = manifest.records.length;
  const body = { ...record, nonce: manifest.nonce };
  const envelope: SchemaUpgradeManifestEnvelope = {
    sequence,
    previousHash: previous?.hash ?? null,
    record: body,
    hash: recordHash(sequence, previous?.hash ?? null, body),
  };
  appendEnvelope(manifest.filename, manifest.identity, envelope);
  return { ...manifest, records: [...manifest.records, envelope] };
};

/** Retry short writes until the complete record is appended. A zero, invalid,
 * or oversized result fails closed, and durability flush is attempted only
 * after every byte has been accepted by the append writer. Exposed to the
 * focused manifest test so short/zero-write behavior is deterministic. */
export const writeFullyAndSync = (
  bytes: Uint8Array,
  write: (buffer: Uint8Array, offset: number, length: number) => number,
  flush: () => void,
): void => {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const remaining = bytes.byteLength - offset;
    const written = write(bytes, offset, remaining);
    if (!Number.isInteger(written) || written <= 0 || written > remaining) {
      refuse("manifest append did not make valid forward progress");
    }
    offset += written;
  }
  flush();
};

const appendEnvelope = (
  filename: string,
  identity: SchemaUpgradePathIdentity,
  envelope: SchemaUpgradeManifestEnvelope,
): void => {
  const current = existingPathIdentity(filename);
  if (!sameIdentity(current, identity))
    refuse("manifest identity changed during append");
  const descriptor = openSync(filename, "a");
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev.toString() !== identity.file.device ||
      opened.ino.toString() !== identity.file.fileId ||
      opened.nlink !== 1n
    )
      refuse("manifest append descriptor identity changed before write");
    const bytes = Buffer.from(`${canonicalJson(envelope)}\n`, "utf8");
    writeFullyAndSync(
      bytes,
      (buffer, offset, length) => writeSync(descriptor, buffer, offset, length),
      () => fsyncSync(descriptor),
    );
  } finally {
    closeSync(descriptor);
  }
};

const requireTextFile = (filename: string): string => {
  try {
    return readFileSync(filename, "utf8");
  } catch (cause) {
    return refuse(`could not read manifest: ${String(cause)}`);
  }
};

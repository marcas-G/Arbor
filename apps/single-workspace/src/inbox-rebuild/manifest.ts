import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import {
  descriptorHashesThrough,
  existingPathIdentity,
} from "../schema-upgrade-manifest.js";
import { refuse } from "./arguments.js";

export interface Envelope {
  readonly sequence: number;
  readonly previousHash: string | null;
  readonly record: Readonly<Record<string, unknown>>;
  readonly hash: string;
}

export const canonicalInboxJson = (value: unknown): string => {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value))
    return `[${value.map(canonicalInboxJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(
      ([key, entry]) => `${JSON.stringify(key)}:${canonicalInboxJson(entry)}`,
    )
    .join(",")}}`;
};

export const sha256HexString = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

export const inboxManifestEnvelope = (
  sequence: number,
  previousHash: string | null,
  record: Readonly<Record<string, unknown>>,
): Envelope => ({
  sequence,
  previousHash,
  record,
  hash: sha256HexString(canonicalInboxJson({ sequence, previousHash, record })),
});

export const validateInboxManifestText = (text: string): Envelope[] => {
  if (text.length === 0) return [];
  if (!text.endsWith("\n")) refuse("manifest has a torn final record");
  const records: Envelope[] = [];
  let previous: string | null = null;
  for (const [sequence, line] of text.slice(0, -1).split("\n").entries()) {
    let parsed: Envelope;
    try {
      parsed = JSON.parse(line) as Envelope;
    } catch {
      return refuse("manifest JSON is invalid");
    }
    if (
      canonicalInboxJson(parsed) !== line ||
      parsed.sequence !== sequence ||
      parsed.previousHash !== previous ||
      parsed.hash !==
        inboxManifestEnvelope(sequence, previous, parsed.record).hash
    )
      refuse("manifest hash chain is invalid");
    records.push(parsed);
    previous = parsed.hash;
  }
  if (records[0]?.record.kind !== "Created")
    refuse("manifest Created header is missing");
  const kinds = records.map(({ record }) => record.kind);
  if (
    records.length > 3 ||
    (records.length >= 2 && kinds[1] !== "Prepared") ||
    (records.length === 3 && kinds[2] !== "Committed")
  )
    refuse("manifest operation record order is invalid");
  if (
    records[0]?.record.schema !==
      "arbor-p6-unbound-legacy-inbox-rebuild-manifest/v1" ||
    records[0]?.record.operation !==
      "rebuild-unbound-legacy-inbox-projections" ||
    records[0]?.record.schemaVersion !== 48 ||
    typeof records[0]?.record.schemaSignature !== "string" ||
    !/^[0-9a-f]{64}$/u.test(String(records[0]?.record.schemaSignature)) ||
    !/^[0-9a-f]{64}$/u.test(String(records[0]?.record.initialDatabaseDigest))
  )
    refuse("manifest schema is unsupported");
  const expectedDescriptors = descriptorHashesThrough(48);
  if (
    !Array.isArray(records[0]?.record.descriptors) ||
    canonicalInboxJson(records[0]?.record.descriptors) !==
      canonicalInboxJson(expectedDescriptors)
  )
    refuse("manifest schema descriptor prefix is invalid");
  if (records.length >= 2) {
    const prepared = records[1]?.record;
    if (
      prepared?.schemaVersion !== 48 ||
      typeof prepared.preWriteDatabaseDigest !== "string" ||
      !/^[0-9a-f]{64}$/u.test(prepared.preWriteDatabaseDigest) ||
      typeof prepared.canonicalInputDigest !== "string" ||
      !/^[0-9a-f]{64}$/u.test(prepared.canonicalInputDigest) ||
      typeof prepared.projectionBeforeDigest !== "string" ||
      !/^[0-9a-f]{64}$/u.test(prepared.projectionBeforeDigest) ||
      !Array.isArray(prepared.projectionBefore) ||
      typeof prepared.operationId !== "string" ||
      !/^[0-9a-f]{64}$/u.test(prepared.operationId) ||
      prepared.schemaSignature !== records[0]?.record.schemaSignature
    )
      refuse("manifest Prepared record is invalid");
  }
  if (records.length === 3) {
    const prepared = records[1]?.record;
    const committed = records[2]?.record;
    if (
      committed?.schemaVersion !== 48 ||
      committed.canonicalInputDigest !== prepared?.canonicalInputDigest ||
      committed.preWriteDatabaseDigest !== prepared?.preWriteDatabaseDigest ||
      typeof committed.finalDatabaseDigest !== "string" ||
      !/^[0-9a-f]{64}$/u.test(committed.finalDatabaseDigest) ||
      typeof committed.projectionDigest !== "string" ||
      !/^[0-9a-f]{64}$/u.test(committed.projectionDigest) ||
      !Number.isInteger(committed.inserted) ||
      !Number.isInteger(committed.moved) ||
      !Number.isInteger(committed.noOp)
    )
      refuse("manifest Committed record is invalid");
  }
  const nonce = records[0]?.record.nonce;
  if (
    typeof nonce !== "string" ||
    !/^[0-9a-f]{64}$/u.test(nonce) ||
    records.some(({ record }) => record.nonce !== nonce)
  )
    refuse("manifest nonce binding is invalid");
  return records;
};

export const manifestRecords = (filename: string): Envelope[] => {
  try {
    return validateInboxManifestText(readFileSync(filename, "utf8"));
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
};

export const appendRecord = (
  filename: string,
  records: ReadonlyArray<Envelope>,
  record: Readonly<Record<string, unknown>>,
): Envelope => {
  const current = manifestRecords(filename);
  if (
    current.length !== records.length ||
    current.at(-1)?.hash !== records.at(-1)?.hash
  )
    refuse("manifest head changed before append");
  const identity = existingPathIdentity(filename);
  const entry = inboxManifestEnvelope(
    records.length,
    records.at(-1)?.hash ?? null,
    record,
  );
  const descriptor = openSync(filename, "a", 0o600);
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    if (
      !stat.isFile() ||
      stat.dev.toString() !== identity.file.device ||
      stat.ino.toString() !== identity.file.fileId ||
      stat.nlink !== 1n
    )
      refuse("manifest append descriptor identity changed");
    const bytes = Buffer.from(`${canonicalInboxJson(entry)}\n`, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(
        descriptor,
        bytes,
        offset,
        bytes.length - offset,
      );
      if (written <= 0) refuse("manifest append made no forward progress");
      offset += written;
    }
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  return entry;
};

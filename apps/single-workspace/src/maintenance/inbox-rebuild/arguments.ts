import { isAbsolute, resolve } from "node:path";
import type {
  databaseWriterLockFilename,
  runV39SqliteMaintenanceWithPermit,
} from "@arbor/persistence-sqlite";

export interface InboxRebuildArguments {
  readonly database: string;
  readonly p39Sidecar: string;
  readonly manifest: string;
  readonly resume: boolean;
}

/** Explicit process-boundary dependencies. Production callers use the
 * fail-closed P39 implementations below; process qualification may substitute
 * an already-qualified SQLite permit harness so crash/replay cases do not
 * repeatedly re-qualify the unrelated Windows ACL boundary. */
export interface InboxRebuildDependencies {
  readonly writerLockFilename: typeof databaseWriterLockFilename;
  readonly runMaintenanceWithPermit: typeof runV39SqliteMaintenanceWithPermit;
}

export class InboxRebuildRefusal extends Error {
  readonly _tag = "InboxRebuildRefusal";
  readonly code = "INBOX_REBUILD_REFUSED";
}

export const refuse = (message: string): never => {
  throw new InboxRebuildRefusal(message);
};

export const safeCauseCode = (cause: unknown): string => {
  if (cause instanceof InboxRebuildRefusal) return "INBOX_REBUILD_REFUSED";
  if (typeof cause === "object" && cause !== null && "_tag" in cause) {
    const tag = String((cause as { _tag?: unknown })._tag);
    if (tag === "TransactionOperationalFailure")
      return "INBOX_REBUILD_TRANSACTION_FAILED";
    if (tag.startsWith("RetryVerificationOriginRepository"))
      return "INBOX_REBUILD_REPOSITORY_FAILED";
    if (tag === "SqlError") return "INBOX_REBUILD_SQL_FAILED";
  }
  return "INBOX_REBUILD_OPERATION_FAILED";
};

export const findSafeFailureCode = (cause: unknown, depth = 0): string => {
  if (depth > 8 || typeof cause !== "object" || cause === null)
    return "INBOX_REBUILD_FAILED";
  if ("code" in cause) {
    const code = String((cause as { code?: unknown }).code);
    if (/^P39_[A-Z0-9_]+$/u.test(code)) return code;
  }
  if ("_tag" in cause) {
    const tag = String((cause as { _tag?: unknown })._tag);
    if (tag === "SqlError") return "INBOX_REBUILD_SQL_FAILED";
    if (tag === "TransactionOperationalFailure")
      return "INBOX_REBUILD_TRANSACTION_FAILED";
  }
  for (const value of Object.values(cause)) {
    const nested = findSafeFailureCode(value, depth + 1);
    if (nested !== "INBOX_REBUILD_FAILED") return nested;
  }
  return "INBOX_REBUILD_FAILED";
};

export const waitAtTestBoundary = (
  boundary: "before-p39" | "created" | "prepared" | "database-committed",
) => {
  if (
    process.env.NODE_ENV !== "test" ||
    process.env.ARBOR_P6_TEST_HOLD_BOUNDARY !== boundary
  )
    return Promise.resolve();
  process.stdout.write(`INBOX_REBUILD_TEST_BOUNDARY:${boundary}\n`);
  return new Promise<void>((resolveBoundary) =>
    process.stdin.once("data", () => resolveBoundary()),
  );
};

export const inboxRebuildUsage = (): string =>
  "Usage: pnpm --filter @arbor/single-workspace inbox:rebuild --database <absolute-path> --p39-sidecar <absolute-new-or-existing-path> --manifest <absolute-path> [--resume]";

export const parseInboxRebuildArguments = (
  argv: ReadonlyArray<string>,
): InboxRebuildArguments => {
  const values = new Map<string, string>();
  let resume = false;
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === "--resume") {
      if (resume) refuse("--resume may be specified only once");
      resume = true;
      continue;
    }
    if (
      (key !== "--database" &&
        key !== "--p39-sidecar" &&
        key !== "--manifest") ||
      values.has(key)
    ) {
      refuse("unsupported or duplicate rebuild argument");
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      return refuse("rebuild argument is missing its path");
    values.set(key as string, value);
    index += 1;
  }
  const database = values.get("--database");
  const p39Sidecar = values.get("--p39-sidecar");
  const manifest = values.get("--manifest");
  if (
    database === undefined ||
    p39Sidecar === undefined ||
    manifest === undefined
  )
    return refuse("--database, --p39-sidecar and --manifest are required");
  const required = { database, p39Sidecar, manifest };
  for (const path of [
    required.database,
    required.p39Sidecar,
    required.manifest,
  ]) {
    if (!isAbsolute(path) || path.startsWith("file:"))
      refuse("rebuild paths must be absolute filesystem paths");
  }
  const canonicalDatabase = resolve(required.database);
  if (
    new Set([
      canonicalDatabase.toLowerCase(),
      resolve(required.p39Sidecar).toLowerCase(),
      resolve(required.manifest).toLowerCase(),
    ]).size !== 3
  )
    refuse(
      "database, writer-lock sidecar and JSONL manifest paths must be distinct",
    );
  return {
    database: canonicalDatabase,
    p39Sidecar: resolve(required.p39Sidecar),
    manifest: resolve(required.manifest),
    resume,
  };
};

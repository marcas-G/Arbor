import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CURRENT_SCHEMA_VERSION } from "@arbor/persistence-sqlite";
import {
  createUserDataBackup,
  restoreUserDataBackup,
  type UserDataBackupManifest,
  verifyUserDataBackup,
} from "./user-data-backup.js";

export type ManagedBackupKind = "auto" | "manual";

export interface ManagedBackupMeta {
  readonly backupId: string;
  readonly kind: ManagedBackupKind;
  readonly createdAt: string;
  readonly fromVersion?: string;
  readonly schemaVersion: number;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly blobCount: number;
  readonly label?: string;
}

export interface ManagedBackupRecord extends ManagedBackupMeta {
  readonly directory: string;
}

export interface CreateManagedBackupInput {
  readonly databaseFile: string;
  readonly blobDir?: string;
  readonly kind: ManagedBackupKind;
  readonly fromVersion?: string;
  readonly expectedSchemaVersion?: number;
  readonly label?: string;
  readonly createdAt?: string;
  readonly online?: boolean;
}

export interface PruneAutoBackupsOptions {
  readonly maxCount?: number;
  readonly maxAgeDays?: number;
  readonly now?: number;
}

export interface PruneAutoBackupsResult {
  readonly prunedBackupIds: ReadonlyArray<string>;
}

const backupsRootForDatabase = (databaseFile: string): string =>
  join(dirname(resolve(databaseFile)), "backups");

const kindRootForDatabase = (
  databaseFile: string,
  kind: ManagedBackupKind,
): string => join(backupsRootForDatabase(databaseFile), kind);

const indexRootForDatabase = (databaseFile: string): string =>
  join(backupsRootForDatabase(databaseFile), "index");

const metaPathForBackupDir = (directory: string): string => {
  const resolved = resolve(directory);
  return join(
    dirname(dirname(resolved)),
    "index",
    `${basename(resolved)}.json`,
  );
};

const ensurePrivateDir = (dir: string): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
};

const sha256File = (filePath: string): string =>
  createHash("sha256").update(readFileSync(filePath)).digest("hex");

const writePrivateFile = (filePath: string, content: string): void => {
  const fd = openSync(filePath, "wx", 0o600);
  try {
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const readMetaFile = (
  directory: string,
  fallbackKind: ManagedBackupKind,
): ManagedBackupRecord | undefined => {
  const metaPath = metaPathForBackupDir(directory);
  if (!existsSync(metaPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      typeof parsed.backupId !== "string" ||
      (parsed.kind !== "auto" && parsed.kind !== "manual") ||
      typeof parsed.createdAt !== "string" ||
      typeof parsed.sha256 !== "string" ||
      typeof parsed.sizeBytes !== "number" ||
      typeof parsed.blobCount !== "number"
    ) {
      return undefined;
    }
    const schemaVersion =
      typeof parsed.schemaVersion === "number"
        ? parsed.schemaVersion
        : CURRENT_SCHEMA_VERSION;
    return {
      backupId: parsed.backupId,
      kind: parsed.kind ?? fallbackKind,
      createdAt: parsed.createdAt,
      ...(typeof parsed.fromVersion === "string"
        ? { fromVersion: parsed.fromVersion }
        : {}),
      schemaVersion,
      sha256: parsed.sha256,
      sizeBytes: parsed.sizeBytes,
      blobCount: parsed.blobCount,
      ...(typeof parsed.label === "string" ? { label: parsed.label } : {}),
      directory,
    };
  } catch {
    return undefined;
  }
};

export const createManagedBackup = async (
  input: CreateManagedBackupInput,
): Promise<ManagedBackupRecord> => {
  const databaseFile = resolve(input.databaseFile);
  const kindRoot = kindRootForDatabase(databaseFile, input.kind);
  ensurePrivateDir(kindRoot);

  const schemaVersion = input.expectedSchemaVersion ?? CURRENT_SCHEMA_VERSION;
  const createdAt = input.createdAt ?? new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/gu, "-");
  const sanitizedFrom =
    input.fromVersion !== undefined
      ? input.fromVersion.replace(/[^A-Za-z0-9._-]/gu, "-")
      : undefined;
  const backupId =
    input.kind === "auto" && sanitizedFrom !== undefined
      ? `auto-${stamp}-from-v${sanitizedFrom}-${randomUUID().slice(0, 8)}`
      : `${input.kind}_${stamp}_${randomUUID().slice(0, 8)}`;
  const targetDir = join(kindRoot, backupId);

  const manifest: UserDataBackupManifest = await createUserDataBackup(
    databaseFile,
    targetDir,
    {
      expectedSchemaVersion: schemaVersion,
      disableTmpFallback: true,
      ...(input.blobDir !== undefined ? { blobDir: input.blobDir } : {}),
      ...(input.online !== undefined ? { online: input.online } : {}),
    },
  );

  const manifestSha256 = sha256File(join(targetDir, "backup.json"));
  const sizeBytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
  const blobCount = manifest.files.filter((file) =>
    file.path.startsWith("arbor.db.blobs/"),
  ).length;

  const meta: ManagedBackupMeta = {
    backupId,
    kind: input.kind,
    createdAt,
    fromVersion: input.fromVersion ?? String(schemaVersion),
    schemaVersion,
    sha256: manifestSha256,
    sizeBytes,
    blobCount,
    ...(input.label !== undefined ? { label: input.label } : {}),
  };

  ensurePrivateDir(indexRootForDatabase(databaseFile));
  writePrivateFile(
    metaPathForBackupDir(targetDir),
    `${JSON.stringify(meta, null, 2)}\n`,
  );

  return { ...meta, directory: targetDir };
};

export const listManagedBackups = (
  databaseFile: string,
): ReadonlyArray<ManagedBackupRecord> => {
  const results: ManagedBackupRecord[] = [];
  for (const kind of ["auto", "manual"] as const) {
    const root = kindRootForDatabase(databaseFile, kind);
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const meta = readMetaFile(join(root, entry.name), kind);
      if (meta !== undefined) {
        results.push(meta);
      }
    }
  }
  results.sort((left, right) => {
    const timeDiff = Date.parse(right.createdAt) - Date.parse(left.createdAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return right.backupId.localeCompare(left.backupId);
  });
  return results;
};

export const verifyManagedBackup = (
  directory: string,
  options: { readonly expectedSchemaVersion?: number } = {},
): {
  readonly manifest: UserDataBackupManifest;
  readonly meta?: ManagedBackupRecord;
} => {
  const resolvedDir = resolve(directory);
  const meta = readMetaFile(resolvedDir, "manual");
  const expectedSchemaVersion =
    options.expectedSchemaVersion ??
    meta?.schemaVersion ??
    CURRENT_SCHEMA_VERSION;
  const manifest = verifyUserDataBackup(resolvedDir, {
    expectedSchemaVersion,
  });
  if (meta !== undefined) {
    const actualSha = sha256File(join(resolvedDir, "backup.json"));
    if (actualSha !== meta.sha256) {
      throw new Error("managed-backup-meta-sha256-mismatch");
    }
  }
  return meta === undefined ? { manifest } : { manifest, meta };
};

export const restoreManagedBackup = async (
  directory: string,
  destination: string,
  options: {
    readonly expectedSchemaVersion?: number;
    readonly blobDir?: string;
  } = {},
): Promise<{ readonly invalidatedLeases: number }> => {
  const resolvedDir = resolve(directory);
  const meta = readMetaFile(resolvedDir, "manual");
  const expectedSchemaVersion =
    options.expectedSchemaVersion ??
    meta?.schemaVersion ??
    CURRENT_SCHEMA_VERSION;
  return restoreUserDataBackup(resolvedDir, destination, {
    expectedSchemaVersion,
    ...(options.blobDir !== undefined ? { blobDir: options.blobDir } : {}),
  });
};

export const pruneAutoBackups = (
  databaseFile: string,
  options: PruneAutoBackupsOptions = {},
): PruneAutoBackupsResult => {
  const maxCount = options.maxCount ?? 5;
  const maxAgeDays = options.maxAgeDays ?? 30;
  const now = options.now ?? Date.now();
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;

  const autoRoot = kindRootForDatabase(databaseFile, "auto");
  if (!existsSync(autoRoot)) {
    return { prunedBackupIds: [] };
  }

  const autoEntries: Array<{
    readonly backupId: string;
    readonly directory: string;
    readonly timestampMs: number;
  }> = [];

  for (const entry of readdirSync(autoRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(autoRoot, entry.name);
    const meta = readMetaFile(dir, "auto");
    const parsedTime =
      meta !== undefined ? Date.parse(meta.createdAt) : Number.NaN;
    const timestampMs = Number.isFinite(parsedTime)
      ? parsedTime
      : statSync(dir).mtimeMs;
    autoEntries.push({
      backupId: meta?.backupId ?? entry.name,
      directory: dir,
      timestampMs,
    });
  }

  autoEntries.sort((left, right) => {
    const timeDiff = right.timestampMs - left.timestampMs;
    if (timeDiff !== 0) return timeDiff;
    return right.backupId.localeCompare(left.backupId);
  });

  const prunedBackupIds: string[] = [];
  const kept: typeof autoEntries = [];
  for (const entry of autoEntries) {
    const expired = now - entry.timestampMs > maxAgeMs;
    if (expired || kept.length >= maxCount) {
      rmSync(entry.directory, { recursive: true, force: true });
      rmSync(metaPathForBackupDir(entry.directory), { force: true });
      prunedBackupIds.push(entry.backupId);
    } else {
      kept.push(entry);
    }
  }
  return { prunedBackupIds };
};

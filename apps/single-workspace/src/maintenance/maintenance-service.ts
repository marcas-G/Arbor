import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  executeCreateReplacementWork,
  executeRebindProjectDirectory,
  executeSealWorkReadOnly,
  newUuid7,
  type RebindProjectDirectoryOutcome,
  type Wave5WorkCommandOutcome,
} from "@arbor/application";
import {
  Actor,
  type NewProjectResourceSource,
  Principal,
  ProjectId,
  parse,
  Revision,
  type SealedRecordReasonCode,
  WorkId,
} from "@arbor/domain";
import {
  ClockLive,
  CommandStoreLive,
  DomainEventJournalLive,
  IdGeneratorLive,
  ProjectRepositoryLive,
  SealingRepositoryLive,
  TransactionPortLive,
  WorkContractRevisionRepositoryLive,
  WorkRepositoryLive,
  WorkspaceRepositoryLive,
} from "@arbor/persistence-sqlite";
import {
  Clock,
  type CommandStore,
  DomainEventJournal,
  IdGenerator,
  ProjectRepository,
  TransactionPort,
  type TransactionPortService,
  WorkContractRevisionRepository,
  WorkRepository,
  WorkSealingStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { HostProjectDirectories } from "../settings/project-directories.js";
import {
  createManagedBackup,
  listManagedBackups,
  type ManagedBackupRecord,
  verifyManagedBackup,
} from "./backup-manager.js";
import { dispatchWave5CommandWithReceipt } from "./maintenance-command-dispatch.js";
import { referencedBlobs } from "./user-data-backup.js";

const CAS_HEX_PATTERN = /^[a-f0-9]{64}$/u;

export interface BlobIntegrityReport {
  readonly checkedAt: string;
  readonly totalReferenced: number;
  readonly missingBlobRefs: ReadonlyArray<string>;
  readonly recoverable: boolean;
}

export interface RecoverMissingBlobsResult {
  readonly recoveredBlobRefs: ReadonlyArray<string>;
  readonly backupIdUsed: string | null;
}

export interface VersionManifestPayload {
  readonly latestVersion: string;
  readonly releaseUrl?: string;
}

export interface VersionCheckResult {
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly updateAvailable: boolean;
  readonly releaseUrl?: string;
  readonly checkedAt: string;
  readonly manualOnly: true;
}

export type VersionFetcher = (
  url: string,
  init?: { readonly signal?: AbortSignal },
) => Promise<{
  readonly ok: boolean;
  readonly json: () => Promise<unknown>;
}>;

const syncDirectory = (dir: string): void => {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const sha256FileNoFollow = (filePath: string): string | null => {
  try {
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return null;
      const hash = createHash("sha256");
      const chunk = Buffer.alloc(64 * 1024);
      for (;;) {
        const count = readSync(fd, chunk, 0, chunk.length, null);
        if (count === 0) break;
        hash.update(chunk.subarray(0, count));
      }
      return hash.digest("hex");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
};

const copyVerifiedBlobAtomic = (
  sourcePath: string,
  expectedSha256: string,
  blobRoot: string,
): boolean => {
  mkdirSync(blobRoot, { recursive: true, mode: 0o700 });
  const actualSha = sha256FileNoFollow(sourcePath);
  if (actualSha !== expectedSha256) return false;

  const pendingPath = join(blobRoot, `.pending-${randomUUID()}`);
  const finalPath = join(blobRoot, expectedSha256);
  const input = openSync(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let output: number | undefined;
  try {
    output = openSync(pendingPath, "wx", 0o600);
    const chunk = Buffer.alloc(64 * 1024);
    for (;;) {
      const count = readSync(input, chunk, 0, chunk.length, null);
      if (count === 0) break;
      let written = 0;
      while (written < count) {
        written += writeSync(output, chunk, written, count - written);
      }
    }
    fsyncSync(output);
    closeSync(output);
    output = undefined;
    renameSync(pendingPath, finalPath);
    syncDirectory(blobRoot);
    return true;
  } catch {
    rmSync(pendingPath, { force: true });
    return false;
  } finally {
    closeSync(input);
    if (output !== undefined) closeSync(output);
  }
};

const findVerifiedBackupBlobSource = (
  backups: ReadonlyArray<ManagedBackupRecord>,
  ref: string,
): { readonly backupId: string; readonly sourcePath: string } | undefined => {
  for (const backup of backups) {
    const candidate = join(backup.directory, "arbor.db.blobs", ref);
    if (!existsSync(candidate)) continue;
    try {
      verifyManagedBackup(backup.directory);
    } catch {
      continue;
    }
    if (sha256FileNoFollow(candidate) === ref) {
      return { backupId: backup.backupId, sourcePath: candidate };
    }
  }
  return undefined;
};

export const scanMissingBlobs = (input: {
  readonly databaseFile: string;
  readonly blobRoot?: string;
}): BlobIntegrityReport => {
  const databaseFile = resolve(input.databaseFile);
  const blobRoot = resolve(input.blobRoot ?? `${databaseFile}.blobs`);
  const checkedAt = new Date().toISOString();

  const db = new DatabaseSync(databaseFile, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  let refs: Set<string>;
  try {
    refs = referencedBlobs(db);
  } finally {
    db.close();
  }

  const missingBlobRefs: string[] = [];
  for (const ref of [...refs].sort()) {
    const filePath = join(blobRoot, ref);
    if (sha256FileNoFollow(filePath) !== ref) {
      missingBlobRefs.push(ref);
    }
  }

  if (missingBlobRefs.length === 0) {
    return {
      checkedAt,
      totalReferenced: refs.size,
      missingBlobRefs: [],
      recoverable: true,
    };
  }

  const backups = listManagedBackups(databaseFile);
  const recoverable = missingBlobRefs.every(
    (ref) => findVerifiedBackupBlobSource(backups, ref) !== undefined,
  );

  return {
    checkedAt,
    totalReferenced: refs.size,
    missingBlobRefs,
    recoverable,
  };
};

export const recoverMissingBlobs = (input: {
  readonly databaseFile: string;
  readonly blobRoot?: string;
  readonly backupId?: string;
  readonly blobRefs?: ReadonlyArray<string>;
}): RecoverMissingBlobsResult => {
  const databaseFile = resolve(input.databaseFile);
  const blobRoot = resolve(input.blobRoot ?? `${databaseFile}.blobs`);
  const scan = scanMissingBlobs({ databaseFile, blobRoot });

  const requestedSet =
    input.blobRefs !== undefined
      ? new Set(input.blobRefs.filter((r) => CAS_HEX_PATTERN.test(r)))
      : undefined;
  const targets =
    requestedSet === undefined
      ? scan.missingBlobRefs
      : scan.missingBlobRefs.filter((ref) => requestedSet.has(ref));

  if (targets.length === 0) {
    return { recoveredBlobRefs: [], backupIdUsed: null };
  }

  const allBackups = listManagedBackups(databaseFile);
  const candidates =
    input.backupId !== undefined
      ? allBackups.filter((b) => b.backupId === input.backupId)
      : allBackups;

  const recoveredBlobRefs: string[] = [];
  let backupIdUsed: string | null = null;
  for (const ref of targets) {
    const found = findVerifiedBackupBlobSource(candidates, ref);
    if (found === undefined) continue;
    if (copyVerifiedBlobAtomic(found.sourcePath, ref, blobRoot)) {
      recoveredBlobRefs.push(ref);
      backupIdUsed ??= found.backupId;
    }
  }

  return { recoveredBlobRefs, backupIdUsed };
};

const readPackageVersion = (): string => {
  try {
    const pkgPath = resolve(import.meta.dirname, "../../../../package.json");
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        readonly version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.length > 0) {
        return parsed.version;
      }
    }
  } catch {
    // Fallback below if package.json is absent in a bundled layout.
  }
  return "1.0.0";
};

const compareSemver = (left: string, right: string): number => {
  const parseParts = (v: string) =>
    (v.replace(/^v/iu, "").split("-")[0] ?? "")
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parseParts(left);
  const b = parseParts(right);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv ? 1 : -1;
  }
  return 0;
};

const isAllowedManifestUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
};

export const checkVersionManual = async (
  input: {
    readonly currentVersion?: string;
    readonly manifestUrl?: string;
    readonly fetcher?: VersionFetcher;
  } = {},
): Promise<VersionCheckResult> => {
  const currentVersion = input.currentVersion ?? readPackageVersion();
  const checkedAt = new Date().toISOString();
  const manifestUrl =
    input.manifestUrl ?? process.env.ARBOR_RELEASE_MANIFEST_URL;

  if (
    manifestUrl === undefined ||
    manifestUrl.trim().length === 0 ||
    !isAllowedManifestUrl(manifestUrl)
  ) {
    return {
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      checkedAt,
      manualOnly: true,
    };
  }

  const doFetch: VersionFetcher =
    input.fetcher ?? ((url, init) => fetch(url, init));

  try {
    const response = await doFetch(manifestUrl, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      return {
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        checkedAt,
        manualOnly: true,
      };
    }
    const body = (await response.json()) as Partial<VersionManifestPayload>;
    const latestVersion =
      typeof body.latestVersion === "string" &&
      body.latestVersion.trim().length > 0
        ? body.latestVersion.trim()
        : currentVersion;
    const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
    return {
      currentVersion,
      latestVersion,
      updateAvailable,
      ...(typeof body.releaseUrl === "string" &&
      body.releaseUrl.trim().length > 0
        ? { releaseUrl: body.releaseUrl.trim() }
        : {}),
      checkedAt,
      manualOnly: true,
    };
  } catch {
    return {
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      checkedAt,
      manualOnly: true,
    };
  }
};

export interface MaintenanceService {
  readonly listBackups: () => ReadonlyArray<ManagedBackupRecord>;
  readonly createBackup: (label?: string) => Promise<ManagedBackupRecord>;
  readonly scanMissingBlobs: () => BlobIntegrityReport;
  readonly recoverMissingBlobs: (input?: {
    readonly backupId?: string;
    readonly blobRefs?: ReadonlyArray<string>;
  }) => RecoverMissingBlobsResult;
  readonly checkVersionManual: () => Promise<VersionCheckResult>;
  readonly sealWorkRecord: (input: {
    readonly workId: string;
    readonly reasonCode: SealedRecordReasonCode;
    readonly auditSummary: string;
    readonly commandId?: string;
    readonly principal?: Principal;
  }) => Promise<Wave5WorkCommandOutcome<{ readonly workId: string }>>;
  readonly createReplacementWork: (input: {
    readonly sealedWorkId: string;
    readonly objective?: string;
    readonly confirmFromSealed: boolean;
    readonly commandId?: string;
    readonly principal?: Principal;
  }) => Promise<
    Wave5WorkCommandOutcome<{
      readonly workId: string;
      readonly replacedSealedWorkId: string;
      readonly workspaceId: string;
      readonly projectId: string;
      readonly lifecycle: "Open";
      readonly revision: number;
    }>
  >;
  readonly rebindProjectDirectory: (input: {
    readonly projectId: string;
    readonly directoryPath: string;
    readonly expectedRevision: number;
    readonly confirmRebind: boolean;
    readonly auditSummary?: string;
    readonly commandId?: string;
    readonly principal?: Principal;
  }) => Promise<
    RebindProjectDirectoryOutcome<{
      readonly projectId: string;
      readonly revision: number;
      readonly directoryPath: string;
      readonly resourceSource: NewProjectResourceSource;
      readonly resourceBoundaryRevision: number;
    }>
  >;
}

export const makeMaintenanceService = (config: {
  readonly databaseFile: string;
  readonly blobRoot?: string;
  readonly sql: SqlClient;
  readonly tx?: TransactionPortService;
  readonly projectDirectories?: HostProjectDirectories;
  readonly currentVersion?: string;
  readonly releaseManifestUrl?: string;
  readonly fetcher?: VersionFetcher;
}): MaintenanceService => {
  const databaseFile = resolve(config.databaseFile);
  const blobRoot = resolve(config.blobRoot ?? `${databaseFile}.blobs`);
  const sqlLayer = Layer.succeed(SqlClient, config.sql);
  const infra = Layer.mergeAll(sqlLayer, ClockLive, IdGeneratorLive);
  const txLayer =
    config.tx !== undefined
      ? Layer.succeed(TransactionPort, config.tx)
      : Layer.provide(TransactionPortLive, sqlLayer);
  const runtimeLayer = Layer.mergeAll(
    infra,
    txLayer,
    Layer.provide(CommandStoreLive, infra),
    Layer.provide(ProjectRepositoryLive, infra),
    Layer.provide(WorkspaceRepositoryLive, infra),
    Layer.provide(WorkRepositoryLive, infra),
    Layer.provide(SealingRepositoryLive, sqlLayer),
    Layer.provide(WorkContractRevisionRepositoryLive, infra),
    Layer.provide(DomainEventJournalLive, infra),
  );

  const runWithDeps = <A, E>(
    program: Effect.Effect<
      A,
      E,
      | TransactionPort
      | CommandStore
      | ProjectRepository
      | WorkspaceRepository
      | WorkRepository
      | WorkSealingStore
      | WorkContractRevisionRepository
      | DomainEventJournal
      | Clock
      | IdGenerator
    >,
  ): Promise<A> =>
    Effect.runPromise(Effect.scoped(Effect.provide(program, runtimeLayer)));

  const operatorActor = parse(Actor)("user:local");
  const operatorPrincipal = parse(Principal)("local:operator");

  return {
    listBackups: () => listManagedBackups(databaseFile),
    createBackup: (label) =>
      createManagedBackup({
        databaseFile,
        blobDir: blobRoot,
        kind: "manual",
        online: true,
        ...(label !== undefined ? { label } : {}),
      }),
    scanMissingBlobs: () => scanMissingBlobs({ databaseFile, blobRoot }),
    recoverMissingBlobs: (input = {}) =>
      recoverMissingBlobs({ databaseFile, blobRoot, ...input }),
    checkVersionManual: () =>
      checkVersionManual({
        ...(config.currentVersion !== undefined
          ? { currentVersion: config.currentVersion }
          : {}),
        ...(config.releaseManifestUrl !== undefined
          ? { manifestUrl: config.releaseManifestUrl }
          : {}),
        ...(config.fetcher !== undefined ? { fetcher: config.fetcher } : {}),
      }),
    sealWorkRecord: (input) =>
      runWithDeps(
        dispatchWave5CommandWithReceipt({
          commandType: "SealWorkReadOnly",
          ...(input.commandId !== undefined
            ? { rawCommandId: input.commandId }
            : {}),
          ...(input.principal !== undefined
            ? { principal: input.principal }
            : {}),
          operatorPrincipal,
          operatorActor,
          payload: {
            workId: input.workId,
            reasonCode: input.reasonCode,
            auditSummary: input.auditSummary,
          },
          resolveProjectId: Effect.gen(function* () {
            const tx = yield* TransactionPort;
            const works = yield* WorkRepository;
            return Option.map(
              yield* tx.transact(works.findById(parse(WorkId)(input.workId))),
              (w) => w.projectId,
            );
          }),
          execute: (authorized) =>
            Effect.gen(function* () {
              return yield* executeSealWorkReadOnly(
                {
                  tx: yield* TransactionPort,
                  works: yield* WorkRepository,
                  workspaces: yield* WorkspaceRepository,
                  sealingStore: yield* WorkSealingStore,
                  clock: yield* Clock,
                },
                {
                  workId: parse(WorkId)(input.workId),
                  reasonCode: input.reasonCode,
                  auditSummary: input.auditSummary,
                  authorized,
                },
              );
            }),
        }),
      ) as Promise<Wave5WorkCommandOutcome<{ readonly workId: string }>>,
    createReplacementWork: (input) =>
      runWithDeps(
        dispatchWave5CommandWithReceipt({
          commandType: "CreateReplacementWork",
          ...(input.commandId !== undefined
            ? { rawCommandId: input.commandId }
            : {}),
          ...(input.principal !== undefined
            ? { principal: input.principal }
            : {}),
          operatorPrincipal,
          operatorActor,
          payload: {
            sealedWorkId: input.sealedWorkId,
            ...(input.objective !== undefined
              ? { objective: input.objective }
              : {}),
            confirmFromSealed: input.confirmFromSealed,
          },
          resolveProjectId: Effect.gen(function* () {
            const tx = yield* TransactionPort;
            const works = yield* WorkRepository;
            return Option.map(
              yield* tx.transact(
                works.findById(parse(WorkId)(input.sealedWorkId)),
              ),
              (w) => w.projectId,
            );
          }),
          execute: (authorized, actor) =>
            Effect.gen(function* () {
              return yield* executeCreateReplacementWork(
                {
                  tx: yield* TransactionPort,
                  works: yield* WorkRepository,
                  workspaces: yield* WorkspaceRepository,
                  sealingStore: yield* WorkSealingStore,
                  revisions: yield* WorkContractRevisionRepository,
                  journal: yield* DomainEventJournal,
                  clock: yield* Clock,
                  idGen: yield* IdGenerator,
                },
                {
                  sealedWorkId: parse(WorkId)(input.sealedWorkId),
                  newWorkId: parse(WorkId)(
                    `wrk_${newUuid7("create-replacement-work", input.sealedWorkId)}`,
                  ),
                  ...(input.objective !== undefined
                    ? { objective: input.objective }
                    : {}),
                  confirmFromSealed: input.confirmFromSealed,
                  authorized,
                  actor,
                  selectAsCurrentWork: true,
                },
              );
            }),
        }),
      ) as Promise<
        Wave5WorkCommandOutcome<{
          readonly workId: string;
          readonly replacedSealedWorkId: string;
          readonly workspaceId: string;
          readonly projectId: string;
          readonly lifecycle: "Open";
          readonly revision: number;
        }>
      >,
    rebindProjectDirectory: (input) =>
      runWithDeps(
        dispatchWave5CommandWithReceipt({
          commandType: "RebindProjectDirectory",
          ...(input.commandId !== undefined
            ? { rawCommandId: input.commandId }
            : {}),
          ...(input.principal !== undefined
            ? { principal: input.principal }
            : {}),
          operatorPrincipal,
          operatorActor,
          payload: {
            projectId: input.projectId,
            directoryPath: input.directoryPath,
            expectedRevision: input.expectedRevision,
            confirmRebind: input.confirmRebind,
            ...(input.auditSummary !== undefined
              ? { auditSummary: input.auditSummary }
              : {}),
          },
          resolveProjectId: Effect.gen(function* () {
            const tx = yield* TransactionPort;
            const projects = yield* ProjectRepository;
            return Option.map(
              yield* tx.transact(
                projects.findById(parse(ProjectId)(input.projectId)),
              ),
              (p) => p.projectId,
            );
          }),
          execute: (authorized, actor) =>
            Effect.gen(function* () {
              return yield* executeRebindProjectDirectory(
                {
                  tx: yield* TransactionPort,
                  projects: yield* ProjectRepository,
                  workspaces: yield* WorkspaceRepository,
                  journal: yield* DomainEventJournal,
                  clock: yield* Clock,
                  idGen: yield* IdGenerator,
                  prepareProjectDirectory: (directoryPath) =>
                    Effect.tryPromise({
                      try: async () => {
                        if (config.projectDirectories === undefined) {
                          const canonical = resolve(directoryPath);
                          if (!existsSync(canonical)) {
                            throw new Error(
                              `Directory not found: ${canonical}`,
                            );
                          }
                          return {
                            path: canonical,
                            resourceSource: {
                              _tag: "Profile" as const,
                              resourceProfileRef: `dir:${createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`,
                              version: "v1",
                            },
                          };
                        }
                        const prepared =
                          await config.projectDirectories.prepare(
                            directoryPath,
                            false,
                          );
                        return {
                          path: prepared.path,
                          resourceSource: prepared.selection,
                        };
                      },
                      catch: (error) => ({
                        reason:
                          error instanceof Error
                            ? error.message
                            : String(error),
                      }),
                    }),
                },
                {
                  projectId: parse(ProjectId)(input.projectId),
                  directoryPath: input.directoryPath,
                  expectedRevision: parse(Revision)(input.expectedRevision),
                  confirmRebind: input.confirmRebind,
                  authorized,
                  actor,
                  principal: input.principal ?? operatorPrincipal,
                  ...(input.auditSummary !== undefined
                    ? { auditSummary: input.auditSummary }
                    : {}),
                },
              );
            }),
        }),
      ) as Promise<
        RebindProjectDirectoryOutcome<{
          readonly projectId: string;
          readonly revision: number;
          readonly directoryPath: string;
          readonly resourceSource: NewProjectResourceSource;
          readonly resourceBoundaryRevision: number;
        }>
      >,
  };
};

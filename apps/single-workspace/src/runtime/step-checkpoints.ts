import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  CheckpointDiffEntryDto,
  CheckpointRestorePreviewDto,
  CheckpointRewindResultDto,
  ConversationBranchDto,
  IdeBridgeContextDto,
  StepCheckpointDto,
  StepCheckpointKind,
} from "@arbor/api-contracts";
import { Context } from "effect";
import {
  hasSymlinkComponent,
  isContainedStrict,
  isSafeRelativePath,
  MAX_RETAINED_CHECKPOINTS,
  makeCheckpointDiskPersistence,
  readContainedRegularFile,
  type StoredCheckpoint,
  type StoredFileSnapshot,
  sha256Buffer,
  textSnippetPreview,
  walkWorkspaceRegularFiles,
} from "./step-checkpoints-store.js";

/**
 * Durable step/turn-level Workspace Checkpoint Manager (`/undo` + Rewind),
 * Conversation Branching, and IDE Companion Bridge store.
 */

export interface WorkspaceCheckpointAndBridgeManager {
  readonly createCheckpoint: (input: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly label: string;
    readonly filePaths?: ReadonlyArray<string>;
    readonly snapshotWorkspace?: boolean;
    readonly kind?: StepCheckpointKind;
    readonly executionId?: string;
  }) => StepCheckpointDto;
  readonly captureAutoTurnCheckpoint: (input: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly executionId: string;
    readonly toolName: string;
  }) => StepCheckpointDto | null;
  readonly listCheckpoints: (
    workspaceId: string,
  ) => ReadonlyArray<StepCheckpointDto>;
  readonly previewRestore: (input: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly checkpointId: string;
  }) => CheckpointRestorePreviewDto | null;
  readonly restoreCheckpoint: (input: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly checkpointId: string;
    readonly createSafetyBackup?: boolean;
  }) => CheckpointRewindResultDto;
  readonly createBranch: (input: {
    readonly workspaceId: string;
    readonly name: string;
    readonly parentCheckpointId?: string;
  }) => ConversationBranchDto;
  readonly listBranches: (
    workspaceId: string,
  ) => ReadonlyArray<ConversationBranchDto>;
  readonly updateIdeContext: (
    ctx: Omit<IdeBridgeContextDto, "updatedAt">,
  ) => IdeBridgeContextDto;
  readonly getIdeContext: (workspaceId: string) => IdeBridgeContextDto | null;
}

export class WorkspaceCheckpointService extends Context.Service<
  WorkspaceCheckpointService,
  WorkspaceCheckpointAndBridgeManager
>()("arbor/WorkspaceCheckpointService") {}

export const makeWorkspaceCheckpointAndBridgeManager = (options?: {
  readonly dataDir?: string;
}): WorkspaceCheckpointAndBridgeManager => {
  const disk =
    options?.dataDir !== undefined
      ? makeCheckpointDiskPersistence(options.dataDir)
      : undefined;
  const loadedWorkspaces = new Set<string>();
  const checkpointsByWorkspace = new Map<string, StoredCheckpoint[]>();
  const autoCapturedExecutions = new Set<string>();
  const branches = new Map<string, ConversationBranchDto>();
  const ideContexts = new Map<string, IdeBridgeContextDto>();

  const ensureWorkspaceLoaded = (workspaceId: string): StoredCheckpoint[] => {
    let list = checkpointsByWorkspace.get(workspaceId);
    if (!loadedWorkspaces.has(workspaceId)) {
      loadedWorkspaces.add(workspaceId);
      const fromDisk = disk?.loadWorkspace(workspaceId) ?? [];
      list = [...fromDisk];
      checkpointsByWorkspace.set(workspaceId, list);
    }
    if (list === undefined) {
      list = [];
      checkpointsByWorkspace.set(workspaceId, list);
    }
    return list;
  };

  const resolveSnapshotBytes = (snap: StoredFileSnapshot): Buffer | null => {
    if (!snap.existed) return null;
    if (snap.contentBase64 !== undefined) {
      return Buffer.from(snap.contentBase64, "base64");
    }
    if (snap.sha256 !== undefined && disk !== undefined) {
      return disk.getBlob(snap.sha256);
    }
    return null;
  };

  const createCheckpoint: WorkspaceCheckpointAndBridgeManager["createCheckpoint"] =
    (input) => {
      const checkpointId = `chk_${randomUUID().slice(0, 12)}`;
      const snapshots: StoredFileSnapshot[] = [];
      let rootReal: string | undefined;
      try {
        rootReal = realpathSync(input.workspaceRoot);
      } catch {
        rootReal = undefined;
      }
      const snapshotWorkspace =
        input.snapshotWorkspace === true ||
        input.filePaths === undefined ||
        (input.filePaths.length === 0 && input.kind !== undefined);
      const snapshotMode: "files" | "workspace" = snapshotWorkspace
        ? "workspace"
        : "files";

      if (rootReal !== undefined) {
        const targetPaths = snapshotWorkspace
          ? walkWorkspaceRegularFiles(rootReal)
          : (input.filePaths ?? []);
        for (const rel of targetPaths) {
          const clean = isSafeRelativePath(rel);
          if (clean === null) continue;
          const full = resolve(rootReal, clean);
          if (!isContainedStrict(rootReal, full)) continue;
          if (hasSymlinkComponent(rootReal, full)) continue;
          if (existsSync(full)) {
            const bytes = readContainedRegularFile(rootReal, full);
            if (bytes === null) continue;
            const sha256 =
              disk !== undefined ? disk.putBlob(bytes) : sha256Buffer(bytes);
            snapshots.push({
              relativePath: clean,
              existed: true,
              sha256,
              ...(disk === undefined
                ? { contentBase64: bytes.toString("base64") }
                : {}),
            });
          } else {
            snapshots.push({ relativePath: clean, existed: false });
          }
        }
      }
      const dto: StepCheckpointDto = {
        checkpointId,
        workspaceId: input.workspaceId,
        label: input.label,
        createdAt: new Date().toISOString(),
        fileCount: snapshots.length,
        files: snapshots.map((s) => s.relativePath),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.executionId !== undefined
          ? { executionId: input.executionId }
          : {}),
        snapshotMode,
      };
      const list = ensureWorkspaceLoaded(input.workspaceId);
      list.push({ dto, snapshots });
      while (list.length > MAX_RETAINED_CHECKPOINTS) {
        list.shift();
      }
      disk?.saveWorkspace(input.workspaceId, list);
      return dto;
    };

  const findStored = (
    workspaceId: string,
    checkpointId: string,
  ): StoredCheckpoint | undefined =>
    ensureWorkspaceLoaded(workspaceId).find(
      (c) => c.dto.checkpointId === checkpointId,
    );

  const previewRestore: WorkspaceCheckpointAndBridgeManager["previewRestore"] =
    (input) => {
      const stored = findStored(input.workspaceId, input.checkpointId);
      if (stored === undefined) return null;
      let rootReal: string;
      try {
        rootReal = realpathSync(input.workspaceRoot);
      } catch {
        return null;
      }
      const willRestore: string[] = [];
      const willDelete: string[] = [];
      const diffs: CheckpointDiffEntryDto[] = [];
      let unchangedCount = 0;
      const snapshotPaths = new Set<string>();

      for (const snap of stored.snapshots) {
        const clean = isSafeRelativePath(snap.relativePath);
        if (clean === null) continue;
        snapshotPaths.add(clean);
        const full = resolve(rootReal, clean);
        if (!isContainedStrict(rootReal, full)) continue;
        if (hasSymlinkComponent(rootReal, full)) continue;
        const currentBytes = existsSync(full)
          ? readContainedRegularFile(rootReal, full)
          : null;
        if (!snap.existed) {
          if (currentBytes !== null) {
            willDelete.push(clean);
            if (diffs.length < 40) {
              const afterPreview = textSnippetPreview(currentBytes);
              diffs.push({
                path: clean,
                status: "added-since",
                ...(afterPreview !== undefined ? { afterPreview } : {}),
              });
            }
          } else {
            unchangedCount += 1;
          }
          continue;
        }
        const expectedBytes = resolveSnapshotBytes(snap);
        if (expectedBytes === null) continue;
        const expectedSha = snap.sha256 ?? sha256Buffer(expectedBytes);
        const currentSha =
          currentBytes !== null ? sha256Buffer(currentBytes) : null;
        if (currentSha === expectedSha) {
          unchangedCount += 1;
        } else {
          willRestore.push(clean);
          if (diffs.length < 40) {
            const beforePreview = textSnippetPreview(expectedBytes);
            const afterPreview = textSnippetPreview(currentBytes);
            diffs.push({
              path: clean,
              status: currentBytes === null ? "deleted-since" : "modified",
              ...(beforePreview !== undefined ? { beforePreview } : {}),
              ...(afterPreview !== undefined ? { afterPreview } : {}),
            });
          }
        }
      }

      if (stored.dto.snapshotMode === "workspace") {
        for (const currentRel of walkWorkspaceRegularFiles(rootReal)) {
          if (snapshotPaths.has(currentRel)) continue;
          willDelete.push(currentRel);
          if (diffs.length < 40) {
            const currentBytes = readContainedRegularFile(
              rootReal,
              resolve(rootReal, currentRel),
            );
            const afterPreview = textSnippetPreview(currentBytes);
            diffs.push({
              path: currentRel,
              status: "added-since",
              ...(afterPreview !== undefined ? { afterPreview } : {}),
            });
          }
        }
      }

      return {
        checkpoint: stored.dto,
        willRestore: willRestore.sort(),
        willDelete: willDelete.sort(),
        unchangedCount,
        diffs,
      };
    };

  const writeContainedRegularFile = (
    rootReal: string,
    cleanRel: string,
    bytes: Buffer,
  ): boolean => {
    const full = resolve(rootReal, cleanRel);
    if (!isContainedStrict(rootReal, full)) return false;
    if (hasSymlinkComponent(rootReal, full)) return false;
    const parentDir = dirname(full);
    mkdirSync(parentDir, { recursive: true });
    let parentReal: string;
    try {
      parentReal = realpathSync(parentDir);
    } catch {
      return false;
    }
    if (parentReal !== rootReal && !isContainedStrict(rootReal, parentReal)) {
      return false;
    }
    const fd = openSync(
      full,
      constants.O_WRONLY |
        constants.O_CREAT |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
      0o644,
    );
    try {
      if (!fstatSync(fd).isFile()) return false;
      ftruncateSync(fd, 0);
      writeFileSync(fd, bytes);
      return true;
    } finally {
      closeSync(fd);
    }
  };

  return {
    createCheckpoint,

    captureAutoTurnCheckpoint: (input) => {
      const execKey = `${input.workspaceId}:${input.executionId}`;
      if (autoCapturedExecutions.has(execKey)) return null;
      const existing = ensureWorkspaceLoaded(input.workspaceId);
      if (
        existing.some(
          (c) =>
            c.dto.kind === "auto-turn" &&
            c.dto.executionId === input.executionId,
        )
      ) {
        autoCapturedExecutions.add(execKey);
        return null;
      }
      autoCapturedExecutions.add(execKey);
      return createCheckpoint({
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
        label: `Before ${input.toolName}`,
        snapshotWorkspace: true,
        kind: "auto-turn",
        executionId: input.executionId,
      });
    },

    listCheckpoints: (workspaceId) =>
      ensureWorkspaceLoaded(workspaceId)
        .map((c) => c.dto)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),

    previewRestore,

    restoreCheckpoint: (input) => {
      const stored = findStored(input.workspaceId, input.checkpointId);
      if (stored === undefined) {
        return { restored: false, restoredFiles: [], deletedFiles: [] };
      }
      let rootReal: string;
      try {
        rootReal = realpathSync(input.workspaceRoot);
      } catch {
        return { restored: false, restoredFiles: [], deletedFiles: [] };
      }

      let safetyCheckpointId: string | undefined;
      if (input.createSafetyBackup === true) {
        const safety = createCheckpoint({
          workspaceId: input.workspaceId,
          workspaceRoot: rootReal,
          label: `Before rewind to ${stored.dto.label}`,
          ...(stored.dto.snapshotMode === "workspace"
            ? { snapshotWorkspace: true }
            : { filePaths: stored.dto.files }),
          kind: "pre-rewind-safety",
        });
        safetyCheckpointId = safety.checkpointId;
      }

      const restoredFiles: string[] = [];
      const deletedFiles: string[] = [];
      const snapshotPaths = new Set<string>();

      for (const snap of stored.snapshots) {
        const clean = isSafeRelativePath(snap.relativePath);
        if (clean === null) continue;
        snapshotPaths.add(clean);
        const full = resolve(rootReal, clean);
        if (!isContainedStrict(rootReal, full)) continue;
        if (hasSymlinkComponent(rootReal, full)) continue;
        if (snap.existed) {
          const expectedBytes = resolveSnapshotBytes(snap);
          if (expectedBytes === null) continue;
          const currentBytes = existsSync(full)
            ? readContainedRegularFile(rootReal, full)
            : null;
          const expectedSha = snap.sha256 ?? sha256Buffer(expectedBytes);
          const currentSha =
            currentBytes !== null ? sha256Buffer(currentBytes) : null;
          if (
            currentSha !== expectedSha &&
            writeContainedRegularFile(rootReal, clean, expectedBytes)
          ) {
            restoredFiles.push(clean);
          } else if (currentSha === expectedSha) {
            restoredFiles.push(clean);
          }
        } else if (existsSync(full)) {
          try {
            unlinkSync(full);
            deletedFiles.push(clean);
            restoredFiles.push(clean);
          } catch {
            // ignore unlink errors
          }
        }
      }

      if (stored.dto.snapshotMode === "workspace") {
        for (const currentRel of walkWorkspaceRegularFiles(rootReal)) {
          if (snapshotPaths.has(currentRel)) continue;
          const full = resolve(rootReal, currentRel);
          if (!isContainedStrict(rootReal, full)) continue;
          if (hasSymlinkComponent(rootReal, full)) continue;
          try {
            unlinkSync(full);
            deletedFiles.push(currentRel);
          } catch {
            // ignore unlink errors
          }
        }
      }

      return {
        restored: true,
        restoredFiles: [...new Set(restoredFiles)].sort(),
        deletedFiles: [...new Set(deletedFiles)].sort(),
        ...(safetyCheckpointId !== undefined ? { safetyCheckpointId } : {}),
      };
    },

    createBranch: (input) => {
      const branchId = `br_${randomUUID().slice(0, 10)}`;
      const branch: ConversationBranchDto = {
        branchId,
        workspaceId: input.workspaceId,
        name: input.name.trim() || branchId,
        ...(input.parentCheckpointId !== undefined
          ? { parentCheckpointId: input.parentCheckpointId }
          : {}),
        createdAt: new Date().toISOString(),
      };
      branches.set(branchId, branch);
      return branch;
    },

    listBranches: (workspaceId) =>
      [...branches.values()]
        .filter((b) => b.workspaceId === workspaceId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),

    updateIdeContext: (ctx) => {
      const next: IdeBridgeContextDto = {
        ...ctx,
        updatedAt: new Date().toISOString(),
      };
      ideContexts.set(ctx.workspaceId, next);
      return next;
    },

    getIdeContext: (workspaceId) => ideContexts.get(workspaceId) ?? null,
  };
};

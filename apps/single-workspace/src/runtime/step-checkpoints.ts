import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  ConversationBranchDto,
  IdeBridgeContextDto,
  StepCheckpointDto,
} from "@arbor/api-contracts";

/**
 * Step-level Workspace Checkpoint Manager (`/undo`), Conversation Branching,
 * and IDE Companion Bridge store (Issue 217).
 */

interface StoredFileSnapshot {
  readonly relativePath: string;
  readonly existed: boolean;
  readonly contentBase64?: string;
}

interface StoredCheckpoint {
  readonly dto: StepCheckpointDto;
  readonly snapshots: ReadonlyArray<StoredFileSnapshot>;
}

const isSafeRelativePath = (rel: string): string | null => {
  if (rel.length === 0 || rel.includes("\0")) return null;
  const normalized = rel.replaceAll("\\", "/").replace(/^\/+/u, "");
  if (normalized.length === 0) return null;
  const segments = normalized.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    return null;
  }
  return segments.join("/");
};

const isContainedStrict = (
  rootReal: string,
  candidateReal: string,
): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

const hasSymlinkComponent = (rootReal: string, targetPath: string): boolean => {
  const rel = relative(rootReal, targetPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return true;
  let current = rootReal;
  for (const segment of rel.split("/")) {
    if (segment.length === 0) continue;
    current = join(current, segment);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        // Non-existent suffix is safe once existing ancestors were verified.
        return false;
      }
      return true;
    }
  }
  return false;
};

const MAX_CHECKPOINT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RETAINED_CHECKPOINTS = 64;

const readContainedRegularFile = (
  rootReal: string,
  fullPath: string,
): Buffer | null => {
  if (hasSymlinkComponent(rootReal, fullPath)) return null;
  try {
    const targetReal = realpathSync(fullPath);
    if (!isContainedStrict(rootReal, targetReal)) return null;
    const fd = openSync(
      targetReal,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_CHECKPOINT_FILE_BYTES) return null;
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
};

export interface WorkspaceCheckpointAndBridgeManager {
  readonly createCheckpoint: (input: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly label: string;
    readonly filePaths: ReadonlyArray<string>;
  }) => StepCheckpointDto;
  readonly listCheckpoints: (
    workspaceId: string,
  ) => ReadonlyArray<StepCheckpointDto>;
  readonly restoreCheckpoint: (input: {
    readonly workspaceId: string;
    readonly workspaceRoot: string;
    readonly checkpointId: string;
  }) => {
    readonly restored: boolean;
    readonly restoredFiles: ReadonlyArray<string>;
  };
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

export const makeWorkspaceCheckpointAndBridgeManager =
  (): WorkspaceCheckpointAndBridgeManager => {
    const checkpoints = new Map<string, StoredCheckpoint>();
    const branches = new Map<string, ConversationBranchDto>();
    const ideContexts = new Map<string, IdeBridgeContextDto>();

    return {
      createCheckpoint: (input) => {
        const checkpointId = `chk_${randomUUID().slice(0, 12)}`;
        const snapshots: StoredFileSnapshot[] = [];
        let rootReal: string | undefined;
        try {
          rootReal = realpathSync(input.workspaceRoot);
        } catch {
          rootReal = undefined;
        }
        if (rootReal !== undefined) {
          for (const rel of input.filePaths) {
            const clean = isSafeRelativePath(rel);
            if (clean === null) continue;
            const full = resolve(rootReal, clean);
            if (!isContainedStrict(rootReal, full)) continue;
            if (hasSymlinkComponent(rootReal, full)) continue;
            if (existsSync(full)) {
              const bytes = readContainedRegularFile(rootReal, full);
              if (bytes === null) continue;
              snapshots.push({
                relativePath: clean,
                existed: true,
                contentBase64: bytes.toString("base64"),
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
        };
        checkpoints.set(checkpointId, { dto, snapshots });
        while (checkpoints.size > MAX_RETAINED_CHECKPOINTS) {
          const oldestKey = checkpoints.keys().next().value;
          if (oldestKey === undefined) break;
          checkpoints.delete(oldestKey);
        }
        return dto;
      },

      listCheckpoints: (workspaceId) =>
        [...checkpoints.values()]
          .filter((c) => c.dto.workspaceId === workspaceId)
          .map((c) => c.dto)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),

      restoreCheckpoint: (input) => {
        const stored = checkpoints.get(input.checkpointId);
        if (
          stored === undefined ||
          stored.dto.workspaceId !== input.workspaceId
        ) {
          return { restored: false, restoredFiles: [] };
        }
        let rootReal: string;
        try {
          rootReal = realpathSync(input.workspaceRoot);
        } catch {
          return { restored: false, restoredFiles: [] };
        }
        const restoredFiles: string[] = [];
        for (const snap of stored.snapshots) {
          const clean = isSafeRelativePath(snap.relativePath);
          if (clean === null) continue;
          const full = resolve(rootReal, clean);
          if (!isContainedStrict(rootReal, full)) continue;
          if (hasSymlinkComponent(rootReal, full)) continue;
          if (snap.existed && snap.contentBase64 !== undefined) {
            const parentDir = dirname(full);
            mkdirSync(parentDir, { recursive: true });
            let parentReal: string;
            try {
              parentReal = realpathSync(parentDir);
            } catch {
              continue;
            }
            if (
              parentReal !== rootReal &&
              !isContainedStrict(rootReal, parentReal)
            ) {
              continue;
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
              if (!fstatSync(fd).isFile()) {
                continue;
              }
              ftruncateSync(fd, 0);
              writeFileSync(fd, Buffer.from(snap.contentBase64, "base64"));
            } finally {
              closeSync(fd);
            }
            restoredFiles.push(clean);
          } else if (!snap.existed) {
            try {
              const stat = lstatSync(full);
              if (stat.isSymbolicLink() || !stat.isFile()) continue;
              const targetReal = realpathSync(full);
              if (!isContainedStrict(rootReal, targetReal)) continue;
              unlinkSync(targetReal);
              restoredFiles.push(clean);
            } catch {
              // Ignore missing or unsafe targets
            }
          }
        }
        return { restored: true, restoredFiles };
      },

      createBranch: (input) => {
        const branchId = `br_${randomUUID().slice(0, 10)}`;
        const dto: ConversationBranchDto = {
          branchId,
          workspaceId: input.workspaceId,
          name: input.name.trim() || branchId,
          ...(input.parentCheckpointId !== undefined
            ? { parentCheckpointId: input.parentCheckpointId }
            : {}),
          createdAt: new Date().toISOString(),
        };
        branches.set(branchId, dto);
        return dto;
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

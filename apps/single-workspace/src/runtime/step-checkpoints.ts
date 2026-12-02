import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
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

const isInsideRoot = (root: string, candidate: string): boolean => {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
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
        for (const rel of input.filePaths) {
          const clean = rel.replace(/^\/+/u, "");
          const full = resolve(input.workspaceRoot, clean);
          if (!isInsideRoot(input.workspaceRoot, full)) continue;
          if (existsSync(full)) {
            snapshots.push({
              relativePath: clean,
              existed: true,
              contentBase64: readFileSync(full).toString("base64"),
            });
          } else {
            snapshots.push({ relativePath: clean, existed: false });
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
        const restoredFiles: string[] = [];
        for (const snap of stored.snapshots) {
          const full = resolve(input.workspaceRoot, snap.relativePath);
          if (!isInsideRoot(input.workspaceRoot, full)) continue;
          if (snap.existed && snap.contentBase64 !== undefined) {
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, Buffer.from(snap.contentBase64, "base64"));
            restoredFiles.push(snap.relativePath);
          } else if (!snap.existed && existsSync(full)) {
            unlinkSync(full);
            restoredFiles.push(snap.relativePath);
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

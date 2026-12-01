import type { Principal } from "./actor.js";
import type {
  CommandId,
  ExecutionId,
  ProjectId,
  WorkId,
  WorkspaceId,
} from "./ids.js";

export type WorkspacePermissionMode = "Plan" | "Ask" | "Bypass";

export const WORKSPACE_PERMISSION_MODES: ReadonlyArray<WorkspacePermissionMode> =
  ["Plan", "Ask", "Bypass"] as const;

export const DEFAULT_WORKSPACE_PERMISSION_MODE: WorkspacePermissionMode = "Ask";

export const isWorkspacePermissionMode = (
  value: unknown,
): value is WorkspacePermissionMode =>
  value === "Plan" || value === "Ask" || value === "Bypass";

export const permissionModeRank = (mode: WorkspacePermissionMode): number => {
  switch (mode) {
    case "Plan":
      return 0;
    case "Ask":
      return 1;
    case "Bypass":
      return 2;
  }
};

export const permissionModeWithinCeiling = (
  mode: WorkspacePermissionMode,
  ceiling: WorkspacePermissionMode,
): boolean => permissionModeRank(mode) <= permissionModeRank(ceiling);

export const minPermissionMode = (
  left: WorkspacePermissionMode,
  right: WorkspacePermissionMode,
): WorkspacePermissionMode =>
  permissionModeRank(left) <= permissionModeRank(right) ? left : right;

export interface WorkspacePermissionModeRecord {
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId;
  readonly mode: WorkspacePermissionMode;
  readonly humanLocked: boolean;
  readonly revision: number;
  readonly updatedAt: string;
  readonly updatedBy: Principal;
  readonly reason: string | null;
}

export interface WorkspacePermissionLineageEntry {
  readonly workspaceId: WorkspaceId;
  readonly parentWorkspaceId: WorkspaceId | null;
  readonly mode?: WorkspacePermissionMode;
  readonly humanLocked?: boolean;
  readonly sandboxRevoked?: boolean;
}

export interface EffectiveWorkspacePermissionResolution {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly configuredMode: WorkspacePermissionMode;
  readonly effectiveMode: WorkspacePermissionMode;
  readonly parentEffectiveCeiling: WorkspacePermissionMode;
  readonly humanLocked: boolean;
  readonly sandboxRevoked: boolean;
}

export const resolveEffectiveWorkspacePermissionMode = (input: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly lineage: ReadonlyArray<WorkspacePermissionLineageEntry>;
}): EffectiveWorkspacePermissionResolution => {
  const byId = new Map<WorkspaceId, WorkspacePermissionLineageEntry>(
    input.lineage.map((entry) => [entry.workspaceId, entry]),
  );
  const chain: Array<WorkspacePermissionLineageEntry> = [];
  const visited = new Set<WorkspaceId>();
  let cursor: WorkspacePermissionLineageEntry | undefined = byId.get(
    input.workspaceId,
  );
  while (cursor !== undefined && !visited.has(cursor.workspaceId)) {
    visited.add(cursor.workspaceId);
    chain.unshift(cursor);
    cursor =
      cursor.parentWorkspaceId === null
        ? undefined
        : byId.get(cursor.parentWorkspaceId);
  }

  let effectiveMode: WorkspacePermissionMode = "Bypass";
  let parentEffectiveCeiling: WorkspacePermissionMode = "Bypass";
  let configuredMode: WorkspacePermissionMode =
    DEFAULT_WORKSPACE_PERMISSION_MODE;
  let humanLocked = false;
  let sandboxRevoked = false;

  for (let index = 0; index < chain.length; index += 1) {
    const entry = chain[index];
    if (entry === undefined) continue;
    const nodeMode = entry.mode ?? DEFAULT_WORKSPACE_PERMISSION_MODE;
    if (index === chain.length - 1) {
      parentEffectiveCeiling = effectiveMode;
      configuredMode = nodeMode;
      humanLocked = entry.humanLocked === true;
      sandboxRevoked = entry.sandboxRevoked === true;
      effectiveMode = minPermissionMode(nodeMode, parentEffectiveCeiling);
    } else {
      effectiveMode = minPermissionMode(nodeMode, effectiveMode);
    }
  }

  return {
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    configuredMode,
    effectiveMode,
    parentEffectiveCeiling,
    humanLocked,
    sandboxRevoked,
  };
};

export interface WorkspacePermissionRule {
  readonly ruleId: string;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId;
  readonly toolName: string;
  readonly commandPattern: string | null;
  readonly createdAt: string;
  readonly createdBy: Principal;
  readonly revokedAt: string | null;
  readonly revokedBy: Principal | null;
}

export type OutcomeUnknownDisposition =
  | "MarkCompleted"
  | "Abandon"
  | "ReExecute";

export const OUTCOME_UNKNOWN_DISPOSITIONS: ReadonlyArray<OutcomeUnknownDisposition> =
  ["MarkCompleted", "Abandon", "ReExecute"] as const;

export const isOutcomeUnknownDisposition = (
  value: unknown,
): value is OutcomeUnknownDisposition =>
  value === "MarkCompleted" || value === "Abandon" || value === "ReExecute";

export interface OutcomeUnknownDispositionRecord {
  readonly dispositionId: string;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId;
  readonly executionId: ExecutionId;
  readonly actionId: string;
  readonly disposition: OutcomeUnknownDisposition;
  readonly note: string | null;
  readonly decidedAt: string;
  readonly decidedBy: Principal;
  readonly commandId: CommandId;
}

const FORBIDDEN_REMEMBER_META = /[\r\n;&|><`]/u;
const FORBIDDEN_REMEMBER_SUBSHELL = /\$\(|\$\{/u;
const HARD_DENIED_HEADS = new Set([
  "sudo",
  "doas",
  "su",
  "runas",
  "pkexec",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "mkfs",
]);

export const normalizeShellRememberPattern = (
  command: string,
): string | null => {
  const collapsed = command.trim().replace(/[ \t]+/gu, " ");
  if (
    collapsed.length === 0 ||
    FORBIDDEN_REMEMBER_META.test(collapsed) ||
    FORBIDDEN_REMEMBER_SUBSHELL.test(collapsed)
  ) {
    return null;
  }
  const headMatch = /^(?:'([^']+)'|"([^"]+)"|([^\s'"(){}]+))/u.exec(collapsed);
  if (headMatch === null) return null;
  const rawHead = headMatch[1] ?? headMatch[2] ?? headMatch[3] ?? "";
  const base = (rawHead.replaceAll("\\", "/").split("/").at(-1) ?? rawHead)
    .replace(/\.(?:exe|com|cmd|bat)$/iu, "")
    .toLowerCase();
  if (HARD_DENIED_HEADS.has(base) || base.startsWith("mkfs.")) {
    return null;
  }
  if (base === "rm") {
    const rest = collapsed.slice(headMatch[0].length).trim();
    if (
      /(?:^|\s)(?:-rf|-fr|--recursive\s+--force|--force\s+--recursive)(?:\s|$)/iu.test(
        rest,
      )
    ) {
      return null;
    }
  }
  return collapsed;
};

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

export type WorkspacePermissionRuleKind = "Command" | "Domain" | "Tool";

export const WORKSPACE_PERMISSION_RULE_KINDS: ReadonlyArray<WorkspacePermissionRuleKind> =
  ["Command", "Domain", "Tool"] as const;

export const isWorkspacePermissionRuleKind = (
  value: unknown,
): value is WorkspacePermissionRuleKind =>
  value === "Command" || value === "Domain" || value === "Tool";

export type WorkspacePermissionRuleMatchMode = "Exact" | "Prefix";

export const WORKSPACE_PERMISSION_RULE_MATCH_MODES: ReadonlyArray<WorkspacePermissionRuleMatchMode> =
  ["Exact", "Prefix"] as const;

export const isWorkspacePermissionRuleMatchMode = (
  value: unknown,
): value is WorkspacePermissionRuleMatchMode =>
  value === "Exact" || value === "Prefix";

export type ApprovalKind =
  | "Command"
  | "Domain"
  | "Tool"
  | "Scope"
  | "Formation";

export const APPROVAL_KINDS: ReadonlyArray<ApprovalKind> = [
  "Command",
  "Domain",
  "Tool",
  "Scope",
  "Formation",
] as const;

export const isApprovalKind = (value: unknown): value is ApprovalKind =>
  value === "Command" ||
  value === "Domain" ||
  value === "Tool" ||
  value === "Scope" ||
  value === "Formation";

export const isRememberableApprovalKind = (kind: ApprovalKind): boolean =>
  kind === "Command" || kind === "Domain" || kind === "Tool";

export type ApprovalDecision =
  | "ApproveOnce"
  | "ApproveAndRemember"
  | "RejectWithFeedback";

export const APPROVAL_DECISIONS: ReadonlyArray<ApprovalDecision> = [
  "ApproveOnce",
  "ApproveAndRemember",
  "RejectWithFeedback",
] as const;

export const isApprovalDecision = (value: unknown): value is ApprovalDecision =>
  value === "ApproveOnce" ||
  value === "ApproveAndRemember" ||
  value === "RejectWithFeedback";

export interface WorkspacePermissionRule {
  readonly ruleId: string;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId;
  readonly ruleKind?: WorkspacePermissionRuleKind | undefined;
  readonly matchMode?: WorkspacePermissionRuleMatchMode | undefined;
  readonly targetPattern?: string | undefined;
  readonly toolName: string;
  readonly commandPattern: string | null;
  readonly expiresAt?: string | null | undefined;
  readonly createdAt: string;
  readonly createdBy: Principal;
  readonly revokedAt: string | null;
  readonly revokedBy: Principal | null;
}

export interface NormalizedWorkspacePermissionRule
  extends WorkspacePermissionRule {
  readonly ruleKind: WorkspacePermissionRuleKind;
  readonly matchMode: WorkspacePermissionRuleMatchMode;
  readonly targetPattern: string;
  readonly expiresAt: string | null;
}

export const normalizeWorkspacePermissionRule = (
  rule: WorkspacePermissionRule,
): NormalizedWorkspacePermissionRule => {
  const ruleKind: WorkspacePermissionRuleKind =
    rule.ruleKind ??
    (rule.toolName === "shell" && rule.commandPattern !== null
      ? "Command"
      : rule.toolName === "network:domain"
        ? "Domain"
        : "Tool");
  const targetPattern =
    rule.targetPattern !== undefined && rule.targetPattern.trim().length > 0
      ? rule.targetPattern.trim()
      : ruleKind === "Command" && rule.commandPattern !== null
        ? rule.commandPattern
        : ruleKind === "Domain" && rule.commandPattern !== null
          ? rule.commandPattern
          : rule.commandPattern !== null &&
              rule.commandPattern.trim().length > 0 &&
              !rule.toolName.startsWith("mcp__")
            ? rule.commandPattern.trim()
            : rule.toolName;
  const matchMode: WorkspacePermissionRuleMatchMode =
    ruleKind === "Command"
      ? (rule.matchMode ?? (targetPattern.endsWith(" *") ? "Prefix" : "Exact"))
      : "Exact";
  return {
    ...rule,
    ruleKind,
    matchMode,
    targetPattern,
    expiresAt: rule.expiresAt ?? null,
  };
};

export const isWorkspacePermissionRuleExpired = (
  rule: Pick<WorkspacePermissionRule, "expiresAt">,
  asOfIso: string,
): boolean =>
  rule.expiresAt !== undefined &&
  rule.expiresAt !== null &&
  rule.expiresAt <= asOfIso;

const CANONICAL_PUBLIC_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const RAW_IPV4_RE = /^\d+(?:\.\d+){3}$/u;

/** Normalize and validate an exact canonical DNS hostname for remembered
 * Domain rules (lowercase, no wildcards, no ports, no raw IPs, no trailing dot). */
export const normalizeRememberedDomain = (raw: string): string | null => {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized.length > 253 ||
    normalized.includes("*") ||
    normalized.includes(":") ||
    normalized.includes("/") ||
    normalized.endsWith(".") ||
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    RAW_IPV4_RE.test(normalized) ||
    !CANONICAL_PUBLIC_DOMAIN_RE.test(normalized)
  ) {
    return null;
  }
  return normalized;
};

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

const UNSAFE_PREFIX_EXECUTABLES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
  "rm",
  "dd",
  "chmod",
  "chown",
  "curl",
  "wget",
  "nc",
  "ncat",
  "ssh",
  "scp",
  "rsync",
  "python",
  "python3",
  "node",
  "ruby",
  "perl",
  "php",
  "eval",
  "exec",
  "env",
  "xargs",
  "find",
]);

const TWO_TOKEN_SUBCOMMAND_EXECUTABLES = new Set([
  "git",
  "docker",
  "podman",
  "kubectl",
  "helm",
  "gh",
  "npm",
  "pnpm",
  "yarn",
  "cargo",
  "go",
  "uv",
  "poetry",
  "pip",
  "pip3",
  "dotnet",
  "terraform",
  "aws",
  "gcloud",
  "az",
  "systemctl",
]);

const normalizeCommandHeadBase = (rawHead: string): string =>
  (rawHead.replaceAll("\\", "/").split("/").at(-1) ?? rawHead)
    .replace(/\.(?:exe|com|cmd|bat)$/iu, "")
    .toLowerCase();

const isSafeSubcommandToken = (token: string | undefined): token is string =>
  token !== undefined && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(token);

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
  const base = normalizeCommandHeadBase(rawHead);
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

/** Normalize a safe prefix wildcard (`<head> *` or `<head> <subcmd> *`) for
 * low-friction persistent shell approvals without widening interpreters or
 * destructive commands. */
export const normalizeShellRememberPrefixPattern = (
  command: string,
): string | null => {
  const normalized = normalizeShellRememberPattern(command);
  if (normalized === null) return null;
  const tokens = normalized.split(" ");
  const head = tokens[0];
  if (head === undefined || head.length === 0) return null;
  const base = normalizeCommandHeadBase(head);
  if (
    HARD_DENIED_HEADS.has(base) ||
    base.startsWith("mkfs.") ||
    UNSAFE_PREFIX_EXECUTABLES.has(base)
  ) {
    return null;
  }
  if (TWO_TOKEN_SUBCOMMAND_EXECUTABLES.has(base)) {
    const subcommand = tokens[1];
    if (!isSafeSubcommandToken(subcommand)) return null;
    if (
      ((base === "docker" && subcommand === "compose") || base === "gh") &&
      isSafeSubcommandToken(tokens[2])
    ) {
      return `${head} ${subcommand} ${tokens[2]} *`;
    }
    return `${head} ${subcommand} *`;
  }
  return `${head} *`;
};

/** Match an already-normalized command against either an exact remembered
 * pattern or a bounded trailing-wildcard prefix rule (`<prefix> *`). */
export const matchesShellRememberPattern = (
  normalizedCommand: string,
  storedPattern: string,
): boolean => {
  if (!storedPattern.endsWith(" *")) {
    return normalizedCommand === storedPattern;
  }
  const prefix = storedPattern.slice(0, -2).trim();
  if (prefix.length === 0) return false;
  if (normalizeShellRememberPattern(prefix) !== prefix) return false;
  const tokens = prefix.split(" ");
  const head = tokens[0];
  if (head === undefined || head.length === 0) return false;
  const base = normalizeCommandHeadBase(head);
  if (
    HARD_DENIED_HEADS.has(base) ||
    base.startsWith("mkfs.") ||
    UNSAFE_PREFIX_EXECUTABLES.has(base)
  ) {
    return false;
  }
  if (
    TWO_TOKEN_SUBCOMMAND_EXECUTABLES.has(base) &&
    !isSafeSubcommandToken(tokens[1])
  ) {
    return false;
  }
  return (
    normalizedCommand === prefix || normalizedCommand.startsWith(`${prefix} `)
  );
};

export const isValidMcpRememberToolName = (toolName: string): boolean =>
  /^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_.-]{1,128}$/u.test(toolName);

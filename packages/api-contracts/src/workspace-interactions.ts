import { Schema } from "effect";
import { NonEmptyTrimmedString } from "./schemas.js";

// --- Batch 1 (#210 / #211): Slash Commands, @ Mentions, Clarifications & Notifications ---

export type WorkspaceContextMentionKind =
  | "file"
  | "folder"
  | "git_diff"
  | "git_status";

export interface WorkspaceContextMention {
  readonly kind: WorkspaceContextMentionKind;
  readonly path?: string;
  readonly label: string;
}

export interface WorkspaceMentionCandidate {
  readonly kind: WorkspaceContextMentionKind;
  readonly path?: string;
  readonly label: string;
  readonly description?: string;
}

export interface WorkspaceMentionsResponse {
  readonly workspaceId: string;
  readonly query: string;
  readonly candidates: ReadonlyArray<WorkspaceMentionCandidate>;
}

export interface ResolvedContextMentionBlock {
  readonly mention: WorkspaceContextMention;
  readonly content: string;
  readonly truncated: boolean;
}

export interface WorkspaceSkillSummaryDto {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly scope: "global" | "workspace";
  readonly references: ReadonlyArray<string>;
}

export interface WorkspaceCustomCommandDto {
  readonly name: string;
  readonly description: string;
  readonly template: string;
  readonly scope: "global" | "workspace";
}

export interface WorkspaceSubagentProfileDto {
  readonly name: string;
  readonly description: string;
}

export interface WorkspaceInstructionSummaryDto {
  readonly relativePath: string;
  readonly sourceKind: "AgentsMd" | "ClaudeMd" | "MemoryMd" | "ScopedRule";
  readonly paths?: ReadonlyArray<string>;
}

export interface WorkspaceCustomizationsResponse {
  readonly workspaceId: string;
  readonly skills: ReadonlyArray<WorkspaceSkillSummaryDto>;
  readonly customCommands: ReadonlyArray<WorkspaceCustomCommandDto>;
  readonly subagentProfiles: ReadonlyArray<WorkspaceSubagentProfileDto>;
  readonly projectInstructions: ReadonlyArray<WorkspaceInstructionSummaryDto>;
}

export type WorkspaceSessionActionKind = "compact" | "clear";

export interface WorkspaceSessionActionResponse {
  readonly ok: true;
  readonly workspaceId: string;
  readonly action: WorkspaceSessionActionKind;
  readonly checkpointRef: string;
  readonly newEpoch: number;
  readonly focusHint?: string;
  readonly summary: string;
}

export interface ClarificationQuestionOption {
  readonly label: string;
  readonly description?: string;
  readonly recommended?: boolean;
}

export interface ClarificationQuestionItem {
  readonly id: string;
  readonly question: string;
  readonly multiSelect: boolean;
  readonly options: ReadonlyArray<ClarificationQuestionOption>;
}

export interface ClarificationRequestDto {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly executionId?: string;
  readonly status: "Pending" | "Answered" | "Dismissed";
  readonly createdAt: string;
  readonly answeredAt?: string;
  readonly dismissedAt?: string;
  readonly questions: ReadonlyArray<ClarificationQuestionItem>;
  readonly answers?: Readonly<Record<string, ReadonlyArray<string>>>;
}

export interface ClarificationListResponse {
  readonly workspaceId: string;
  readonly requests: ReadonlyArray<ClarificationRequestDto>;
}

export interface NotificationSettingsDto {
  readonly browserNotificationsEnabled: boolean;
  readonly tabBadgeEnabled: boolean;
  readonly soundEnabled: boolean;
  readonly webhookUrl?: string;
  readonly webhookEvents: ReadonlyArray<"ActionRequired" | "VerificationReady">;
  readonly updatedAt: string;
}

export const UpsertNotificationSettingsInputSchema = Schema.Struct({
  browserNotificationsEnabled: Schema.Boolean,
  tabBadgeEnabled: Schema.Boolean,
  soundEnabled: Schema.Boolean,
  webhookUrl: Schema.optional(Schema.NullOr(Schema.String)),
  webhookEvents: Schema.Array(
    Schema.Literals(["ActionRequired", "VerificationReady"]),
  ),
});
export type UpsertNotificationSettingsInput =
  typeof UpsertNotificationSettingsInputSchema.Type;

export const WorkspaceSessionActionInputSchema = Schema.Struct({
  workspaceId: NonEmptyTrimmedString,
  action: Schema.Literals(["compact", "clear"]),
  focusHint: Schema.optional(Schema.String),
});
export type WorkspaceSessionActionInput =
  typeof WorkspaceSessionActionInputSchema.Type;

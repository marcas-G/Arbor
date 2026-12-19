/**
 * Shared API DTO contracts for Batch 4 (Issues 217, 218):
 * Global Search (Cmd+K), Step Checkpoints & Branching, IDE Bridge,
 * Project Memory (/learn) & Config Migration, Role-Based Model Routing &
 * Ollama Auto-Discovery, Cron Schedules, Git/PR Ops, Best-of-N Arena,
 * Prompt Manifest Inspector, and Benchmark Eval Harness.
 */

export type GlobalSearchEntityKind =
  | "project"
  | "workspace"
  | "work"
  | "message"
  | "decision";

export interface GlobalSearchHitDto {
  readonly kind: GlobalSearchEntityKind;
  readonly id: string;
  readonly projectId: string;
  readonly workspaceId?: string;
  readonly title: string;
  readonly snippet: string;
  readonly updatedAt: string;
}

export interface GlobalSearchResponseDto {
  readonly query: string;
  readonly hits: ReadonlyArray<GlobalSearchHitDto>;
}

export type StepCheckpointKind = "manual" | "auto-turn" | "pre-rewind-safety";

export interface StepCheckpointDto {
  readonly checkpointId: string;
  readonly workspaceId: string;
  readonly label: string;
  readonly createdAt: string;
  readonly fileCount: number;
  readonly files: ReadonlyArray<string>;
  readonly kind?: StepCheckpointKind;
  readonly executionId?: string;
  readonly snapshotMode?: "files" | "workspace";
}

export interface CheckpointDiffEntryDto {
  readonly path: string;
  readonly status: "modified" | "added-since" | "deleted-since";
  readonly beforePreview?: string;
  readonly afterPreview?: string;
}

export interface CheckpointRestorePreviewDto {
  readonly checkpoint: StepCheckpointDto;
  readonly willRestore: ReadonlyArray<string>;
  readonly willDelete: ReadonlyArray<string>;
  readonly unchangedCount: number;
  readonly diffs: ReadonlyArray<CheckpointDiffEntryDto>;
}

export interface CheckpointRewindResultDto {
  readonly restored: boolean;
  readonly restoredFiles: ReadonlyArray<string>;
  readonly deletedFiles: ReadonlyArray<string>;
  readonly safetyCheckpointId?: string;
}

export interface ConversationBranchDto {
  readonly branchId: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly parentCheckpointId?: string;
  readonly createdAt: string;
}

export interface IdeBridgeContextDto {
  readonly workspaceId: string;
  readonly activeFile?: string;
  readonly selectionText?: string;
  readonly cursorLine?: number;
  readonly openFiles: ReadonlyArray<string>;
  readonly updatedAt: string;
}

export interface ProjectMemoryEntryDto {
  readonly id: string;
  readonly category:
    | "architecture"
    | "convention"
    | "pitfall"
    | "command"
    | "preference";
  readonly title: string;
  readonly content: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ConfigMigrationResultDto {
  readonly sourcesScanned: ReadonlyArray<string>;
  readonly rulesImported: number;
  readonly skillsImported: number;
  readonly memoriesImported: number;
  readonly notes: ReadonlyArray<string>;
}

export type ModelRoutingRole =
  | "Planner"
  | "Executor"
  | "Dreaming"
  | "Planning"
  | "Execution"
  | "Subagent"
  | "Compaction"
  | "IndependentVerifier";

export interface ModelRoutingConfigDto {
  readonly roleBindings: Readonly<Partial<Record<ModelRoutingRole, string>>>;
  readonly apiKeyHelperCommand?: string;
  readonly ollamaBaseUrl: string;
}

export interface OllamaModelInfoDto {
  readonly name: string;
  readonly sizeBytes: number;
  readonly modifiedAt: string;
  readonly family?: string;
}

export interface CronScheduleRuleDto {
  readonly id: string;
  readonly name: string;
  readonly workspaceId: string;
  readonly cronExpression: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly lastRunAt: string | null;
}

export interface GitPullRequestSummaryDto {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly htmlUrl: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha?: string;
  readonly updatedAt?: string;
}

export interface WorkspaceGitFileEntryDto {
  readonly path: string;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
}

export interface WorkspaceGitCommitSummaryDto {
  readonly sha: string;
  readonly subject: string;
  readonly authorDate: string;
}

export interface WorkspaceGitStatusDto {
  readonly isGitRepo: boolean;
  readonly branch: string | null;
  readonly defaultBaseBranch: string;
  readonly headSha: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly remoteUrl: string | null;
  readonly owner: string | null;
  readonly repo: string | null;
  readonly staged: ReadonlyArray<WorkspaceGitFileEntryDto>;
  readonly unstaged: ReadonlyArray<WorkspaceGitFileEntryDto>;
  readonly untracked: ReadonlyArray<string>;
  readonly recentCommits: ReadonlyArray<WorkspaceGitCommitSummaryDto>;
}

export interface WorkspaceGitCommitResultDto {
  readonly sha: string;
  readonly branch: string;
  readonly summary: string;
}

export interface GitHubPullRequestCommentDto {
  readonly id: number;
  readonly kind: "review_comment" | "issue_comment" | "review";
  readonly author: string;
  readonly body: string;
  readonly path?: string;
  readonly line?: number;
  readonly state?: string;
  readonly createdAt: string;
  readonly htmlUrl?: string;
}

export interface GitHubPullRequestCheckSummaryDto {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly pending: number;
  readonly checks: ReadonlyArray<{
    readonly name: string;
    readonly status: string;
    readonly conclusion: string | null;
    readonly detailsUrl?: string;
  }>;
}

export interface GitHubPullRequestFeedbackDto {
  readonly pullNumber: number;
  readonly comments: ReadonlyArray<GitHubPullRequestCommentDto>;
  readonly checks: GitHubPullRequestCheckSummaryDto;
}

export interface ArenaCandidateDto {
  readonly candidateId: string;
  readonly label: string;
  readonly modelRef: string;
  readonly diffSummary: string;
  readonly testsPassed: boolean;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
  readonly durationMs: number;
  readonly score: number;
}

export interface EvalBenchmarkScorecardDto {
  readonly suiteId: string;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly passRate: number;
  readonly avgLatencyMs: number;
  readonly totalTokens: number;
  readonly passed: boolean;
  readonly markdownSummary: string;
}

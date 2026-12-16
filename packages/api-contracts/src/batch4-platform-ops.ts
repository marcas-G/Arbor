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

export interface StepCheckpointDto {
  readonly checkpointId: string;
  readonly workspaceId: string;
  readonly label: string;
  readonly createdAt: string;
  readonly fileCount: number;
  readonly files: ReadonlyArray<string>;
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

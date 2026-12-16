export interface DreamingGuardrailPolicyDto {
  readonly enabled: boolean;
  readonly minIdleMinutes: number;
  readonly maxDailyAutoRunsPerWorkspace: number;
}

export interface WorkspaceWorkingNoteViewDto {
  readonly key: string;
  readonly version: number;
  readonly valueMode: "INLINE" | "BLOB_REF";
  readonly preview: string;
  readonly blobId: string | null;
  readonly updatedAt: string;
}

export interface WorkspaceMemoryTopicMetaDto {
  readonly slug: string;
  readonly byteLength: number;
  readonly updatedAt: string;
}

export interface WorkspaceDreamRunSummaryDto {
  readonly dreamRunId: string;
  readonly workspaceId: string;
  readonly triggerKind: "AUTO" | "MANUAL";
  readonly status: "RUNNING" | "COMPLETED" | "FAILED" | "SKIPPED";
  readonly summary: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly errorMessage: string | null;
}

export interface WorkspaceMemoryOverviewDto {
  readonly workspaceId: string;
  readonly frontierEpoch: number;
  readonly indexMarkdown: string;
  readonly indexLineCount: number;
  readonly indexByteLength: number;
  readonly indexTruncated: boolean;
  readonly topics: ReadonlyArray<WorkspaceMemoryTopicMetaDto>;
  readonly activeWorkingNotes: ReadonlyArray<WorkspaceWorkingNoteViewDto>;
  readonly latestDreamRun: WorkspaceDreamRunSummaryDto | null;
  readonly dreamingPolicy: DreamingGuardrailPolicyDto;
}

export interface WorkspaceMemoryTopicDetailDto {
  readonly workspaceId: string;
  readonly slug: string;
  readonly markdown: string;
}

export interface DreamingTriggerResultDto {
  readonly executed: boolean;
  readonly dreamRunId?: string;
  readonly skippedReason?: string;
  readonly summary?: string;
  readonly topicsUpdated?: number;
}

export interface BlobTextPreviewDto {
  readonly blobId: string;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly encoding: "utf-8" | "binary-base64-preview";
  readonly content: string;
}

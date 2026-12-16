import type { WorkspaceId, WorkspacePermissionMode } from "@arbor/domain";
import { Context, type Effect } from "effect";

export interface AssertionCheckerDescriptor {
  readonly name: string;
  readonly requiresShellExec: boolean;
  readonly commandTemplate?: string;
  readonly description: string;
}

export interface AssertionCheckResult {
  readonly passed: boolean;
  readonly summary: string;
  readonly diagnostics?: unknown;
}

export interface AssertionCheckerPortService {
  readonly listCheckers: () => ReadonlyArray<AssertionCheckerDescriptor>;
  readonly checkStatic: (request: {
    readonly checker: string;
    readonly inputs: Record<string, unknown>;
    readonly args?: Record<string, unknown>;
    readonly signal?: AbortSignal;
  }) => Promise<AssertionCheckResult>;
}

export class AssertionCheckerPort extends Context.Service<
  AssertionCheckerPort,
  AssertionCheckerPortService
>()("arbor/AssertionCheckerPort") {}

export interface ShellRiskClassificationResult {
  readonly decision: "Allow" | "RequireApproval" | "Deny";
  readonly riskTags: ReadonlyArray<string>;
  readonly outboundTargets: ReadonlyArray<string>;
  readonly normalizedPattern: string | null;
}

export interface ShellRiskClassifierPortService {
  readonly classify: (request: {
    readonly command: string;
    readonly mode: WorkspacePermissionMode;
    readonly rememberedPatterns?: ReadonlyArray<string>;
  }) => ShellRiskClassificationResult;
}

export class ShellRiskClassifierPort extends Context.Service<
  ShellRiskClassifierPort,
  ShellRiskClassifierPortService
>()("arbor/ShellRiskClassifierPort") {}

export interface DeterministicPreviewer {
  readonly id: string;
  readonly supports: (kind: string, mediaType?: string) => boolean;
  readonly preview: (input: {
    readonly kind: string;
    readonly bytes: Uint8Array;
    readonly maxChars: number;
  }) => string;
}

export interface WorkspaceLongTermMemoryTopic {
  readonly slug: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly updatedAt: string;
}

export interface WorkspaceLongTermMemorySnapshot {
  readonly workspaceId: WorkspaceId;
  readonly indexMarkdown: string;
  readonly indexTruncated: boolean;
  readonly topics: ReadonlyArray<WorkspaceLongTermMemoryTopic>;
}

export interface WorkspaceLongTermMemoryError {
  readonly _tag: "WorkspaceLongTermMemoryError";
  readonly reason: string;
  readonly cause?: unknown;
}

export interface WorkspaceLongTermMemoryPortService {
  readonly loadIndex: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    WorkspaceLongTermMemorySnapshot,
    WorkspaceLongTermMemoryError
  >;
  readonly readTopic: (
    workspaceId: WorkspaceId,
    slug: string,
  ) => Effect.Effect<string | null, WorkspaceLongTermMemoryError>;
  readonly writeIndex: (
    workspaceId: WorkspaceId,
    markdown: string,
  ) => Effect.Effect<void, WorkspaceLongTermMemoryError>;
  readonly writeTopic: (
    workspaceId: WorkspaceId,
    slug: string,
    markdown: string,
  ) => Effect.Effect<void, WorkspaceLongTermMemoryError>;
  readonly deleteTopic: (
    workspaceId: WorkspaceId,
    slug: string,
  ) => Effect.Effect<boolean, WorkspaceLongTermMemoryError>;
  readonly archiveWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<void, WorkspaceLongTermMemoryError>;
}

export class WorkspaceLongTermMemoryPort extends Context.Service<
  WorkspaceLongTermMemoryPort,
  WorkspaceLongTermMemoryPortService
>()("arbor/WorkspaceLongTermMemoryPort") {}

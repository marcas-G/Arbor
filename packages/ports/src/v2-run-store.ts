import { Context, type Effect, type Option } from "effect";

export type V2WorkspaceLifecycle = "Active" | "Retired";

export type V2WorkStatus = "Open" | "Completed" | "Cancelled";

export type V2RunMode = "Conversational" | "GoalDirected";

export type V2RunStatus =
  | "running"
  | "waiting"
  | "needs_attention"
  | "completed"
  | "cancelled";

export type V2EventType =
  | "human_message"
  | "assistant_message"
  | "tool_started"
  | "tool_finished"
  | "work_nudge"
  | "compaction"
  | "handoff"
  | "error"
  | "verification"
  | "attention_raised"
  | "attention_resolved";

export type V2AttentionKind =
  | "UnknownEffect"
  | "ProviderUnavailable"
  | "TurnBudgetExhausted"
  | "ApprovalRequired"
  | "EnvironmentBlocked";

export type V2AttentionStatus = "open" | "resolved" | "dismissed";

export interface V2WorkspaceRecord {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly parentWorkspaceId: string | null;
  readonly name: string;
  readonly lifecycle: V2WorkspaceLifecycle;
  readonly currentWorkId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface V2WorkRecord {
  readonly workId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly objective: string;
  readonly status: V2WorkStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface V2RunRecord {
  readonly runId: string;
  readonly workspaceId: string;
  readonly workId: string | null;
  readonly mode: V2RunMode;
  readonly status: V2RunStatus;
  readonly stepCount: number;
  readonly continuationCount: number;
  readonly maxSteps: number;
  readonly maxContinuations: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface V2RunUpdate {
  readonly runId: string;
  readonly workId?: string | null;
  readonly mode?: V2RunMode;
  readonly status?: V2RunStatus;
  readonly stepCount?: number;
  readonly continuationCount?: number;
  readonly maxSteps?: number;
  readonly maxContinuations?: number;
  readonly updatedAt: string;
}

export interface V2EventRecord {
  readonly seq: number;
  readonly runId: string;
  readonly workspaceId: string;
  readonly eventType: V2EventType;
  readonly sideEffect: boolean;
  readonly toolCallId: string | null;
  readonly payloadJson: string;
  readonly safeDiagnostic: string | null;
  readonly occurredAt: string;
}

export type V2AppendEventInput = Omit<V2EventRecord, "seq">;

export interface V2AttentionRecord {
  readonly attentionId: string;
  readonly workspaceId: string;
  readonly runId: string | null;
  readonly workId: string | null;
  readonly kind: V2AttentionKind;
  readonly reason: string;
  readonly safeDiagnostic: string | null;
  readonly status: V2AttentionStatus;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface V2ResolveAttentionInput {
  readonly attentionId: string;
  readonly status: "resolved" | "dismissed";
  readonly resolvedAt: string;
}

export interface V2RunStoreFailure {
  readonly _tag: "V2RunStoreError";
  readonly message: string;
  readonly cause?: unknown;
}

export interface V2SqliteAdapterFailure {
  readonly _tag: "SqliteAdapterError";
  readonly message: string;
  readonly cause?: unknown;
}

export type V2RunStoreError = V2RunStoreFailure | V2SqliteAdapterFailure;

export interface V2RunStoreService {
  readonly upsertWorkspace: (
    workspace: V2WorkspaceRecord,
  ) => Effect.Effect<void, V2RunStoreError>;
  readonly upsertWork: (
    work: V2WorkRecord,
  ) => Effect.Effect<void, V2RunStoreError>;
  readonly createRun: (
    run: V2RunRecord,
  ) => Effect.Effect<V2RunRecord, V2RunStoreError>;
  readonly updateRun: (
    update: V2RunUpdate,
  ) => Effect.Effect<V2RunRecord, V2RunStoreError>;
  readonly getRun: (
    runId: string,
  ) => Effect.Effect<Option.Option<V2RunRecord>, V2RunStoreError>;
  readonly listRunningRuns: () => Effect.Effect<
    ReadonlyArray<V2RunRecord>,
    V2RunStoreError
  >;
  readonly appendEvent: (
    event: V2AppendEventInput,
  ) => Effect.Effect<V2EventRecord, V2RunStoreError>;
  readonly listRunEvents: (
    runId: string,
  ) => Effect.Effect<ReadonlyArray<V2EventRecord>, V2RunStoreError>;
  readonly raiseAttention: (
    attention: V2AttentionRecord,
  ) => Effect.Effect<V2AttentionRecord, V2RunStoreError>;
  readonly resolveAttention: (
    input: V2ResolveAttentionInput,
  ) => Effect.Effect<Option.Option<V2AttentionRecord>, V2RunStoreError>;
  readonly listOpenAttentions: (
    workspaceId?: string,
  ) => Effect.Effect<ReadonlyArray<V2AttentionRecord>, V2RunStoreError>;
}

export class V2RunStore extends Context.Service<
  V2RunStore,
  V2RunStoreService
>()("arbor/V2RunStore") {}

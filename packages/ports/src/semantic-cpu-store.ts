import type {
  AuditProvenance,
  CanonicalPacketId,
  CanonicalRegRef,
  CpuBlobPinOwnerKind,
  CpuIntentStatus,
  CpuPacketStatus,
  CpuRunStatus,
  CpuWaitTargetKind,
  EffectClass,
  ExecutionId,
  InstructionOpcode,
  SessionId,
  StatusFlag,
  ToolInvocationId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { Context, type Effect, type Option } from "effect";
import type { TransactionScope } from "./session.js";

export interface SemanticCpuStoreError {
  readonly _tag: "SemanticCpuStoreError";
  readonly operation: string;
  readonly cause: unknown;
}

export interface CpuRunRecord {
  readonly executionId: ExecutionId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly workId: WorkId | null;
  readonly workRevision: number | null;
  readonly frontierEpoch: number;
  readonly contextEpochNumber: number;
  readonly turnSeq: number;
  readonly nextPacketSeq: number;
  readonly warmExecutorSessionId: SessionId | null;
  readonly warmExecutorEpoch: number;
  readonly status: CpuRunStatus;
  readonly consecutiveFormatErrors: number;
  readonly budgetSpecJson: string | null;
  readonly budgetUsageJson: string;
  readonly suspendedPacketId: CanonicalPacketId | null;
  readonly suspendedInstrIndex: number | null;
  readonly waitTargetKind: CpuWaitTargetKind | null;
  readonly waitCorrelationId: string | null;
  readonly waitWatchWorkspacesJson: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CpuPacketRecord {
  readonly executionId: ExecutionId;
  readonly packetId: CanonicalPacketId;
  readonly packetSeq: number;
  readonly providerTurnId: string;
  readonly toolCallRefsJson: string;
  readonly packetJson: string;
  readonly decodePlanJson: string;
  readonly status: CpuPacketStatus;
  readonly reportJson: string | null;
  readonly createdAt: string;
  readonly committedAt: string | null;
}

export interface CpuInstructionIntentRecord {
  readonly seq: number;
  readonly executionId: ExecutionId;
  readonly packetId: CanonicalPacketId;
  readonly instructionIndex: number;
  readonly attempt: number;
  readonly opcode: InstructionOpcode;
  readonly targetName: string;
  readonly effectClass: EffectClass;
  readonly nonIdempotent: boolean;
  readonly argsCanonicalSha256: string;
  readonly argsSummaryJson: string;
  readonly status: CpuIntentStatus;
  readonly toolInvocationId: ToolInvocationId | null;
  readonly approvalId: string | null;
  readonly commandId: string | null;
  readonly resultRegRef: CanonicalRegRef | null;
  readonly failureJson: string | null;
  readonly resolvedByPrincipal: string | null;
  readonly resolvedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CpuRegisterRecord {
  readonly sessionId: SessionId;
  readonly regRef: CanonicalRegRef;
  readonly frontierEpoch: number;
  readonly executionId: ExecutionId;
  readonly packetId: CanonicalPacketId | null;
  readonly sourceOp: string;
  readonly flag: StatusFlag;
  readonly kind: string;
  readonly sizeBytes: number;
  readonly trust: AuditProvenance;
  readonly valueMode: "INLINE" | "BLOB_REF";
  readonly inlineJson: string | null;
  readonly blobId: string | null;
  readonly previewText: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
}

export interface CpuWorkingNoteRecord {
  readonly sessionId: SessionId;
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly noteKey: string;
  readonly version: number;
  readonly status: "ACTIVE" | "INVALIDATED" | "ARCHIVED";
  readonly valueMode: "INLINE" | "BLOB_REF";
  readonly inlineJson: string | null;
  readonly blobId: string | null;
  readonly previewText: string | null;
  readonly charCount: number;
  readonly trust: AuditProvenance;
  readonly sourceRegRef: CanonicalRegRef | null;
  readonly invalidateReason: string | null;
  readonly materializedAtContextEpoch: number;
  readonly updatedAt: string;
}

export interface CpuBlobPinRecord {
  readonly blobId: string;
  readonly ownerKind: CpuBlobPinOwnerKind;
  readonly ownerId: string;
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly trust: Pick<AuditProvenance, "trustLevel" | "externalTainted">;
  readonly createdAt: string;
}

export interface CpuIrqRecord {
  readonly irqId: string;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId | null;
  readonly originFrontierEpoch: number;
  readonly priority: 0 | 1 | 2;
  readonly sourceKind: string;
  readonly trust: Pick<AuditProvenance, "trustLevel" | "externalTainted">;
  readonly dedupKey: string;
  readonly payloadMode: "INLINE" | "BLOB_REF";
  readonly inlineJson: string | null;
  readonly blobId: string | null;
  readonly previewText: string | null;
  readonly payloadRegRef: CanonicalRegRef | null;
  readonly status: "PENDING" | "CONSUMED" | "CANCELLED";
  readonly createdAt: string;
  readonly consumedAt: string | null;
}

export interface WorkspaceDreamRunRecord {
  readonly dreamRunId: string;
  readonly workspaceId: WorkspaceId;
  readonly triggerKind: "AUTO" | "MANUAL";
  readonly status: "RUNNING" | "COMPLETED" | "FAILED" | "SKIPPED";
  readonly dailyBucket: string;
  readonly coveredThroughSeq: number;
  readonly summaryText: string | null;
  readonly errorDetail: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface CpuRunStoreService {
  readonly upsert: (
    record: CpuRunRecord,
  ) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly findByExecutionId: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    Option.Option<CpuRunRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly findActiveByWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    ReadonlyArray<CpuRunRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly listByStatuses: (
    statuses: ReadonlyArray<CpuRunStatus>,
  ) => Effect.Effect<
    ReadonlyArray<CpuRunRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly nextTurnSeqForSession: (
    sessionId: SessionId,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
  readonly getWorkspaceFrontierEpoch: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
  readonly advanceWorkspaceFrontierEpoch: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
}

export class CpuRunStore extends Context.Service<
  CpuRunStore,
  CpuRunStoreService
>()("arbor/CpuRunStore") {}

export interface CpuPacketStoreService {
  readonly insert: (
    record: CpuPacketRecord,
  ) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly updateStatus: (input: {
    readonly executionId: ExecutionId;
    readonly packetId: CanonicalPacketId;
    readonly status: CpuPacketStatus;
    readonly reportJson?: string | null;
    readonly committedAt?: string | null;
  }) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly find: (
    executionId: ExecutionId,
    packetId: CanonicalPacketId,
  ) => Effect.Effect<
    Option.Option<CpuPacketRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly listOpenByExecution: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    ReadonlyArray<CpuPacketRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
}

export class CpuPacketStore extends Context.Service<
  CpuPacketStore,
  CpuPacketStoreService
>()("arbor/CpuPacketStore") {}

export interface CpuIntentStoreService {
  readonly insert: (
    record: Omit<CpuInstructionIntentRecord, "seq">,
  ) => Effect.Effect<
    CpuInstructionIntentRecord,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly updateStatus: (input: {
    readonly executionId: ExecutionId;
    readonly packetId: CanonicalPacketId;
    readonly instructionIndex: number;
    readonly attempt: number;
    readonly status: CpuIntentStatus;
    readonly toolInvocationId?: ToolInvocationId | null;
    readonly approvalId?: string | null;
    readonly commandId?: string | null;
    readonly resultRegRef?: CanonicalRegRef | null;
    readonly failureJson?: string | null;
    readonly resolvedByPrincipal?: string | null;
    readonly resolvedAt?: string | null;
    readonly updatedAt: string;
  }) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly listByPacket: (
    executionId: ExecutionId,
    packetId: CanonicalPacketId,
  ) => Effect.Effect<
    ReadonlyArray<CpuInstructionIntentRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly listUnfinished: (
    executionId?: ExecutionId,
  ) => Effect.Effect<
    ReadonlyArray<CpuInstructionIntentRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
}

export class CpuIntentStore extends Context.Service<
  CpuIntentStore,
  CpuIntentStoreService
>()("arbor/CpuIntentStore") {}

export interface CpuRegisterStoreService {
  readonly insert: (
    record: CpuRegisterRecord,
  ) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly find: (
    sessionId: SessionId,
    regRef: CanonicalRegRef,
  ) => Effect.Effect<
    Option.Option<CpuRegisterRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly listActive: (
    sessionId: SessionId,
    frontierEpoch: number,
  ) => Effect.Effect<
    ReadonlyArray<CpuRegisterRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly archiveUpToFrontier: (
    sessionId: SessionId,
    maxFrontierEpoch: number,
    archivedAt: string,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
}

export class CpuRegisterStore extends Context.Service<
  CpuRegisterStore,
  CpuRegisterStoreService
>()("arbor/CpuRegisterStore") {}

export interface CpuWorkingNotesStoreService {
  readonly upsert: (
    record: CpuWorkingNoteRecord,
  ) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly find: (
    sessionId: SessionId,
    frontierEpoch: number,
    noteKey: string,
  ) => Effect.Effect<
    Option.Option<CpuWorkingNoteRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly listByFrontier: (
    sessionId: SessionId,
    frontierEpoch: number,
  ) => Effect.Effect<
    ReadonlyArray<CpuWorkingNoteRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly listRecentBySession: (
    sessionId: SessionId,
    limit?: number,
  ) => Effect.Effect<
    ReadonlyArray<CpuWorkingNoteRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly archiveUpToFrontier: (
    sessionId: SessionId,
    maxFrontierEpoch: number,
    updatedAt: string,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
}

export class CpuWorkingNotesStore extends Context.Service<
  CpuWorkingNotesStore,
  CpuWorkingNotesStoreService
>()("arbor/CpuWorkingNotesStore") {}

export interface CpuBlobPinStoreService {
  readonly pin: (
    record: CpuBlobPinRecord,
  ) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly unpinOwner: (
    ownerKind: CpuBlobPinOwnerKind,
    ownerId: string,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
  readonly releaseByFrontier: (
    workspaceId: WorkspaceId,
    maxFrontierEpoch: number,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
  readonly releaseByWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
  readonly countPins: (
    blobId: string,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
  readonly listPinnedBlobIds: () => Effect.Effect<
    ReadonlyArray<string>,
    SemanticCpuStoreError,
    TransactionScope
  >;
}

export class CpuBlobPinStore extends Context.Service<
  CpuBlobPinStore,
  CpuBlobPinStoreService
>()("arbor/CpuBlobPinStore") {}

export interface CpuIrqStoreService {
  readonly enqueueIdempotent: (
    record: CpuIrqRecord,
  ) => Effect.Effect<
    { readonly inserted: boolean; readonly record: CpuIrqRecord },
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly listPending: (
    workspaceId: WorkspaceId,
    frontierEpoch?: number,
  ) => Effect.Effect<
    ReadonlyArray<CpuIrqRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly markConsumed: (input: {
    readonly irqId: string;
    readonly payloadRegRef?: CanonicalRegRef | null;
    readonly consumedAt: string;
  }) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly cancelUpToFrontier: (
    workspaceId: WorkspaceId,
    maxFrontierEpoch: number,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
}

export class CpuIrqStore extends Context.Service<
  CpuIrqStore,
  CpuIrqStoreService
>()("arbor/CpuIrqStore") {}

export interface WorkspaceDreamRunStoreService {
  readonly insert: (
    record: WorkspaceDreamRunRecord,
  ) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly finish: (input: {
    readonly dreamRunId: string;
    readonly status: "COMPLETED" | "FAILED" | "SKIPPED";
    readonly coveredThroughSeq?: number;
    readonly summaryText?: string | null;
    readonly errorDetail?: string | null;
    readonly finishedAt: string;
  }) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly latestCompleted: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    Option.Option<WorkspaceDreamRunRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly countAutoRunsForDay: (
    workspaceId: WorkspaceId,
    dailyBucket: string,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
  readonly listRecent: (
    workspaceId: WorkspaceId,
    limit?: number,
  ) => Effect.Effect<
    ReadonlyArray<WorkspaceDreamRunRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly reconcileStaleRunning: (
    finishedAt: string,
    errorDetail?: string,
    options?: {
      readonly startedBefore?: string;
      readonly excludeDreamRunIds?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
}

export interface CpuWarmSessionRecord {
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly warmEpoch: number;
  readonly stepCount: number;
  readonly estimatedTokens: number;
  readonly messagesJson: string;
  readonly dcacheJson: string;
  readonly pausedApprovalJson: string | null;
  readonly nextInnerToolSeq: number;
  readonly updatedAt: string;
}

export interface CpuWarmSessionStoreService {
  readonly findByWorkspaceFrontier: (
    workspaceId: WorkspaceId,
    frontierEpoch: number,
  ) => Effect.Effect<
    Option.Option<CpuWarmSessionRecord>,
    SemanticCpuStoreError,
    TransactionScope
  >;
  readonly upsert: (
    record: CpuWarmSessionRecord,
  ) => Effect.Effect<void, SemanticCpuStoreError, TransactionScope>;
  readonly deleteByWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
  readonly reserveInnerToolSeq: (
    workspaceId: WorkspaceId,
    frontierEpoch: number,
    updatedAt: string,
  ) => Effect.Effect<number, SemanticCpuStoreError, TransactionScope>;
}

export class CpuWarmSessionStore extends Context.Service<
  CpuWarmSessionStore,
  CpuWarmSessionStoreService
>()("arbor/CpuWarmSessionStore") {}

export class WorkspaceDreamRunStore extends Context.Service<
  WorkspaceDreamRunStore,
  WorkspaceDreamRunStoreService
>()("arbor/WorkspaceDreamRunStore") {}

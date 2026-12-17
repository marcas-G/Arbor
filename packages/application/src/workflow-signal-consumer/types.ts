import type { WakeCondition, WorkspaceId } from "@arbor/domain";
import type {
  CpuIrqStoreService,
  CpuRunStoreService,
  DependencyRepositoryError,
  DependencyRepositoryService,
  ExecutionRepositoryError,
  ExecutionRepositoryService,
  ExecutionSchedulerService,
  InboxProjectionStoreError,
  InboxProjectionStoreService,
  MessageStoreError,
  MessageStoreService,
  TransactionOperationalFailure,
  TransactionPortService,
  TransactionScope,
  WorkBlockerStoreError,
  WorkBlockerStoreService,
  WorkRepositoryError,
  WorkRepositoryService,
  WorkspaceRepositoryError,
  WorkspaceRepositoryService,
  WorkWaitStoreError,
  WorkWaitStoreService,
} from "@arbor/ports";
import { Context, type Effect } from "effect";
import type { AtomicConsumerApplyResult } from "../consumer-loop.js";
import type { VerificationWakeError } from "../verification-wake.js";
import type { WakeSinkError } from "../wake-sink.js";

export interface WorkflowSignalEvent {
  readonly eventId: string;
  readonly eventType: string;
  /** Present on durable journal delivery; omitted only by legacy direct callers. */
  readonly eventVersion?: number;
  readonly occurredAt: string;
  readonly payload: unknown;
}

export type WorkflowSignalKind =
  | "DependencyRequested"
  | "DependencySatisfied"
  | "VerificationConcluded"
  | "ChildResultReady"
  | "DecisionRequested"
  | "MessageArrived"
  | "ChildDelivered"
  | "WorkBlocked"
  | "WorkBlockerResolved"
  | "SpecialistSettled";

export type WorkflowSignalOutcome =
  | { readonly _tag: "Ignored"; readonly eventId: string }
  | {
      readonly _tag: "Delivered";
      readonly eventId: string;
      readonly kind: WorkflowSignalKind;
      readonly workspaceId: WorkspaceId;
    };

export interface WorkflowSignalInvariantViolation {
  readonly _tag: "WorkflowSignalInvariantViolation";
  readonly eventId: string;
  readonly reason: string;
}

export type WorkflowSignalConsumerError =
  | WorkflowSignalInvariantViolation
  | DependencyRepositoryError
  | WorkRepositoryError
  | WorkspaceRepositoryError
  | WorkWaitStoreError
  | WorkBlockerStoreError
  | MessageStoreError
  | ExecutionRepositoryError
  | InboxProjectionStoreError
  | TransactionOperationalFailure
  | WakeSinkError
  | VerificationWakeError;

export interface WorkflowSignalConsumerDependencies {
  readonly tx: Pick<TransactionPortService, "transact">;
  readonly waits: Pick<
    WorkWaitStoreService,
    "findByWork" | "listActive" | "clear"
  >;
  readonly works: Pick<WorkRepositoryService, "findById" | "listByWorkspace">;
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly scheduler: Pick<ExecutionSchedulerService, "reevaluate">;
  readonly dependencies: Pick<DependencyRepositoryService, "findById">;
  readonly messages: Pick<MessageStoreService, "findById">;
  readonly executions: Pick<ExecutionRepositoryService, "findById">;
  readonly inbox: Pick<
    InboxProjectionStoreService,
    | "admitUpsert"
    | "admitUpsertSequenced"
    | "countByKey"
    | "currentSequence"
    | "listUnconsumed"
    | "markConsumed"
  >;
  readonly blockers?: Pick<WorkBlockerStoreService, "findById">;
  readonly cpuIrqs?: Pick<CpuIrqStoreService, "enqueueIdempotent">;
  readonly cpuRuns?: Pick<CpuRunStoreService, "findActiveByWorkspace">;
}

export interface WorkflowSignalConsumerService {
  readonly consume: (
    events: ReadonlyArray<WorkflowSignalEvent>,
  ) => Effect.Effect<
    ReadonlyArray<WorkflowSignalOutcome>,
    WorkflowSignalConsumerError
  >;
  readonly applyBlockedWorkEpisodeAtomically: (
    event: WorkflowSignalEvent,
  ) => Effect.Effect<
    AtomicConsumerApplyResult,
    WorkflowSignalConsumerError,
    TransactionScope
  >;
}

export class WorkflowSignalConsumer extends Context.Service<
  WorkflowSignalConsumer,
  WorkflowSignalConsumerService
>()("arbor/WorkflowSignalConsumer") {}

export const recordOf = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;

export const matchesAdvancedInbox = (
  conditions: ReadonlyArray<WakeCondition>,
  workspaceId: WorkspaceId,
  sequence: number,
): boolean =>
  conditions.some(
    (condition) =>
      condition._tag === "InboxAdvanced" &&
      condition.workspaceId === workspaceId &&
      sequence > condition.observedSequence,
  );

export const invariant = (
  event: WorkflowSignalEvent,
  reason: string,
): WorkflowSignalInvariantViolation => ({
  _tag: "WorkflowSignalInvariantViolation",
  eventId: event.eventId,
  reason,
});

export const delivered = (
  event: WorkflowSignalEvent,
  kind: WorkflowSignalKind,
  workspaceId: WorkspaceId,
): WorkflowSignalOutcome => ({
  _tag: "Delivered",
  eventId: event.eventId,
  kind,
  workspaceId,
});

import type {
  CompletedResult,
  ExecutionId,
  ExecutionSettlement,
  WorkBlocker,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import type { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import type { AtomicConsumerApplyResult } from "../consumer-loop.js";
import { deliverWakeSignal } from "../wake-sink.js";
import {
  delivered,
  invariant,
  matchesAdvancedInbox,
  recordOf,
  type WorkflowSignalConsumerDependencies,
  type WorkflowSignalConsumerError,
  type WorkflowSignalEvent,
  type WorkflowSignalOutcome,
} from "./types.js";

const wakeBlockedEpisodeIfInboxAdvanced = (
  event: WorkflowSignalEvent,
  executionId: ExecutionId,
  workspaceId: WorkspaceId,
  waitFor: Extract<CompletedResult, { readonly _tag: "Blocked" }>["waitFor"],
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<void, WorkflowSignalConsumerError> =>
  Effect.gen(function* () {
    const inboxWait = waitFor.conditions.find(
      (condition) => condition._tag === "InboxAdvanced",
    );
    if (
      inboxWait === undefined ||
      !waitFor.conditions.some((condition) => condition._tag === "Manual") ||
      inboxWait.workspaceId !== workspaceId
    ) {
      return yield* Effect.fail(
        invariant(
          event,
          "Blocked settlement has no exact Manual+InboxAdvanced wait for its Workspace",
        ),
      );
    }
    const currentSequence = yield* deps.tx.transact(
      deps.inbox.currentSequence(inboxWait.workspaceId),
    );
    if (currentSequence <= inboxWait.observedSequence) return;
    yield* deliverWakeSignal(
      {
        workspaceId: inboxWait.workspaceId,
        reason: "InputArrived",
        detail: {
          observedSequence: inboxWait.observedSequence,
          currentSequence,
          sourceExecutionId: executionId,
        },
      },
      deps,
    );
  });

export const deliverBlockedWorkSettlement = (
  event: WorkflowSignalEvent,
  executionId: ExecutionId,
  settlement: ExecutionSettlement,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<WorkflowSignalOutcome, WorkflowSignalConsumerError> =>
  Effect.gen(function* () {
    if (
      settlement._tag !== "Completed" ||
      settlement.result._tag !== "Blocked"
    ) {
      return { _tag: "Ignored", eventId: event.eventId };
    }
    const result = settlement.result;
    const blockerStore = deps.blockers;
    if (blockerStore === undefined) {
      return { _tag: "Ignored", eventId: event.eventId };
    }
    const execution = yield* deps.tx.transact(
      deps.executions.findById(executionId),
    );
    if (Option.isNone(execution)) {
      return yield* Effect.fail(
        invariant(event, `execution not found: ${executionId}`),
      );
    }
    const binding = execution.value.binding;
    if (
      execution.value.state.status !== "Settled" ||
      binding._tag !== "WorkspaceExecution" ||
      binding.episode?._tag !== "WorkEpisode" ||
      binding.episode.workId !== result.workId ||
      binding.episode.targetWorkRevision !== result.targetWorkRevision
    ) {
      return yield* Effect.fail(
        invariant(
          event,
          "Blocked settlement is not bound to its exact WorkEpisode",
        ),
      );
    }
    const work = yield* deps.tx.transact(deps.works.findById(result.workId));
    if (
      Option.isNone(work) ||
      work.value.projectId !== execution.value.projectId ||
      work.value.workspaceId !== execution.value.workspaceId
    ) {
      return yield* Effect.fail(
        invariant(
          event,
          "Blocked settlement Work identity or revision mismatch",
        ),
      );
    }
    if (
      work.value.revision !== result.targetWorkRevision ||
      work.value.lifecycle !== "Open"
    ) {
      // A later canonical steer supersedes this source fact. Delayed signal
      // delivery must not recreate a stale Parent Inbox row.
      yield* wakeBlockedEpisodeIfInboxAdvanced(
        event,
        executionId,
        execution.value.workspaceId,
        result.waitFor,
        deps,
      );
      return { _tag: "Ignored", eventId: event.eventId };
    }
    const blocker = yield* deps.tx.transact(
      blockerStore.findById(result.blockerId),
    );
    if (Option.isNone(blocker)) {
      return yield* Effect.fail(
        invariant(
          event,
          "Blocked settlement WorkBlocker ledger row is missing",
        ),
      );
    }
    if (
      blocker.value.state !== "Open" ||
      blocker.value.openCycleId !== executionId
    ) {
      yield* wakeBlockedEpisodeIfInboxAdvanced(
        event,
        executionId,
        execution.value.workspaceId,
        result.waitFor,
        deps,
      );
      return { _tag: "Ignored", eventId: event.eventId };
    }
    if (
      blocker.value.projectId !== execution.value.projectId ||
      blocker.value.workspaceId !== execution.value.workspaceId ||
      blocker.value.workId !== result.workId ||
      blocker.value.targetWorkRevision !== result.targetWorkRevision
    ) {
      return yield* Effect.fail(
        invariant(
          event,
          "Blocked settlement WorkBlocker ledger row is missing or mismatched",
        ),
      );
    }
    const admission = yield* deps.tx.transact(
      Effect.gen(function* () {
        // Close the read/admission race with a concurrent SteerWork or
        // blocker resolution. The final canonical check and Inbox sequence
        // advance share one transaction.
        const currentWork = yield* deps.works.findById(result.workId);
        if (
          Option.isNone(currentWork) ||
          currentWork.value.lifecycle !== "Open" ||
          currentWork.value.revision !== result.targetWorkRevision ||
          currentWork.value.projectId !== execution.value.projectId ||
          currentWork.value.workspaceId !== execution.value.workspaceId
        ) {
          return { _tag: "Stale" as const };
        }
        const currentBlocker = yield* blockerStore.findById(result.blockerId);
        if (Option.isNone(currentBlocker)) {
          return yield* Effect.fail(
            invariant(
              event,
              "Blocked settlement WorkBlocker ledger row disappeared",
            ),
          );
        }
        if (
          currentBlocker.value.state !== "Open" ||
          currentBlocker.value.openCycleId !== executionId
        ) {
          return { _tag: "Stale" as const };
        }
        if (
          currentBlocker.value.projectId !== execution.value.projectId ||
          currentBlocker.value.workspaceId !== execution.value.workspaceId ||
          currentBlocker.value.workId !== result.workId ||
          currentBlocker.value.targetWorkRevision !== result.targetWorkRevision
        ) {
          return yield* Effect.fail(
            invariant(
              event,
              "Blocked settlement WorkBlocker ledger row changed scope",
            ),
          );
        }
        const currentOwner = yield* deps.workspaces.findById(
          currentWork.value.workspaceId,
        );
        if (Option.isNone(currentOwner)) {
          return yield* Effect.fail(
            invariant(
              event,
              `workspace not found: ${currentWork.value.workspaceId}`,
            ),
          );
        }
        const parentWorkspaceId = currentOwner.value.parentWorkspaceId;
        if (parentWorkspaceId !== null) {
          yield* deps.inbox.admitUpsertSequenced({
            recipientWorkspaceId: parentWorkspaceId,
            entryKey: executionId,
            kind: "WorkBlocked",
            summary: `Child Work ${result.workId} is blocked at revision ${result.targetWorkRevision}`,
            correlationId: result.blockerId,
            admittedAt: event.occurredAt,
          });
        }
        const inboxSequence =
          parentWorkspaceId === null
            ? null
            : yield* deps.inbox.currentSequence(parentWorkspaceId);
        return { _tag: "Current" as const, parentWorkspaceId, inboxSequence };
      }),
    );
    if (admission._tag === "Stale") {
      yield* wakeBlockedEpisodeIfInboxAdvanced(
        event,
        executionId,
        execution.value.workspaceId,
        result.waitFor,
        deps,
      );
      return { _tag: "Ignored", eventId: event.eventId };
    }
    const parentWorkspaceId = admission.parentWorkspaceId;
    if (parentWorkspaceId !== null) {
      yield* deliverWakeSignal(
        {
          workspaceId: parentWorkspaceId,
          reason: "InputArrived",
          detail: {
            executionId,
            workId: result.workId,
            blockerId: result.blockerId,
            inboxSequence: admission.inboxSequence,
          },
        },
        deps,
      );
    }
    yield* wakeBlockedEpisodeIfInboxAdvanced(
      event,
      executionId,
      execution.value.workspaceId,
      result.waitFor,
      deps,
    );
    return parentWorkspaceId === null
      ? { _tag: "Ignored", eventId: event.eventId }
      : delivered(event, "WorkBlocked", parentWorkspaceId);
  });

export const resolveBlockedWorkInbox = (
  event: WorkflowSignalEvent,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<WorkflowSignalOutcome, WorkflowSignalConsumerError> =>
  Effect.gen(function* () {
    const payload = recordOf(event.payload);
    if (
      payload === null ||
      typeof payload.blockerId !== "string" ||
      typeof payload.workId !== "string"
    ) {
      return yield* Effect.fail(
        invariant(event, "invalid WorkBlocker resolution payload"),
      );
    }
    if (deps.blockers === undefined) {
      return { _tag: "Ignored", eventId: event.eventId };
    }
    const blocker = yield* deps.tx.transact(
      deps.blockers.findById(payload.blockerId as WorkBlocker["blockerId"]),
    );
    if (Option.isNone(blocker) || blocker.value.workId !== payload.workId) {
      return yield* Effect.fail(
        invariant(
          event,
          "resolved WorkBlocker ledger row is missing or mismatched",
        ),
      );
    }
    const expectedState =
      event.eventType === "WorkBlockerResolved" ? "Resolved" : "Superseded";
    const expectedRevision =
      event.eventType === "WorkBlockerResolved"
        ? payload.workRevision
        : payload.previousWorkRevision;
    if (
      blocker.value.state === "Open" ||
      blocker.value.state !== expectedState ||
      expectedRevision !== blocker.value.targetWorkRevision
    ) {
      // A delayed transition event cannot consume a later reopened blocker.
      return { _tag: "Ignored", eventId: event.eventId };
    }
    const owner = yield* deps.tx.transact(
      deps.workspaces.findById(blocker.value.workspaceId),
    );
    if (Option.isNone(owner)) {
      return yield* Effect.fail(
        invariant(event, `workspace not found: ${blocker.value.workspaceId}`),
      );
    }
    const parentWorkspaceId = owner.value.parentWorkspaceId;
    if (parentWorkspaceId === null) {
      return { _tag: "Ignored", eventId: event.eventId };
    }
    const unconsumed = yield* deps.tx.transact(
      deps.inbox.listUnconsumed(parentWorkspaceId),
    );
    for (const entry of unconsumed) {
      if (
        entry.kind === "WorkBlocked" &&
        entry.correlationId === blocker.value.blockerId
      ) {
        yield* deps.tx.transact(
          deps.inbox.markConsumed(parentWorkspaceId, entry.entryKey),
        );
      }
    }
    return delivered(event, "WorkBlockerResolved", parentWorkspaceId);
  });

const clearMatchingChildWait = (
  deps: WorkflowSignalConsumerDependencies,
  workId: WorkId,
  workspaceId: WorkspaceId,
  childSequence: number,
  wakes: Set<WorkspaceId>,
): Effect.Effect<void, WorkflowSignalConsumerError, TransactionScope> =>
  Effect.gen(function* () {
    const childWait = yield* deps.waits.findByWork(workId);
    if (
      Option.isSome(childWait) &&
      matchesAdvancedInbox(
        childWait.value.waitSpec.conditions,
        workspaceId,
        childSequence,
      )
    ) {
      yield* deps.waits.clear(workId);
      wakes.add(workspaceId);
    }
  });

const buildAtomicResult = (
  record: string,
  wakes: ReadonlySet<WorkspaceId>,
  scheduler: WorkflowSignalConsumerDependencies["scheduler"],
): AtomicConsumerApplyResult => ({
  record,
  afterCommit: Effect.forEach(
    [...wakes],
    (workspaceId) =>
      scheduler.reevaluate(workspaceId, { _tag: "InputArrived" }),
    { discard: true },
  ),
});

/** P6 Blocked settlement apply used by ConsumerLoop's atomic callback. Unlike
 * the ordinary signal handler, this function deliberately does not open its
 * own transactions: WorkBlocked admission/sequence, matching Wait clears and
 * ConsumerOffsetStore.advance are committed by one outer ConsumerLoop tx. */
export const applyBlockedWorkEpisodeAtomically = (
  event: WorkflowSignalEvent,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<
  AtomicConsumerApplyResult,
  WorkflowSignalConsumerError,
  TransactionScope
> =>
  Effect.gen(function* () {
    const payload = recordOf(event.payload);
    const settlement = payload?.settlement as ExecutionSettlement | undefined;
    if (
      payload === null ||
      typeof payload.executionId !== "string" ||
      settlement?._tag !== "Completed" ||
      settlement.result._tag !== "Blocked"
    ) {
      return { quarantineReason: "invalid ExecutionSettled(Blocked) payload" };
    }
    if (deps.blockers === undefined) {
      return { quarantineReason: "P43 WorkBlockerStore is not active" };
    }
    const executionId = payload.executionId as ExecutionId;
    const result = settlement.result;
    const execution = yield* deps.executions.findById(executionId);
    if (Option.isNone(execution)) {
      return {
        quarantineReason: `Blocked execution not found: ${executionId}`,
      };
    }
    const binding = execution.value.binding;
    if (
      execution.value.state.status !== "Settled" ||
      binding._tag !== "WorkspaceExecution" ||
      binding.episode?._tag !== "WorkEpisode" ||
      binding.episode.workId !== result.workId ||
      binding.episode.targetWorkRevision !== result.targetWorkRevision
    ) {
      return {
        quarantineReason: "Blocked settlement is not exact WorkEpisode",
      };
    }
    const work = yield* deps.works.findById(result.workId);
    if (
      Option.isNone(work) ||
      work.value.projectId !== execution.value.projectId ||
      work.value.workspaceId !== execution.value.workspaceId
    ) {
      return { quarantineReason: "Blocked Work identity mismatch" };
    }
    const inboxWait = result.waitFor.conditions.find(
      (condition) => condition._tag === "InboxAdvanced",
    );
    if (
      inboxWait === undefined ||
      inboxWait._tag !== "InboxAdvanced" ||
      inboxWait.workspaceId !== execution.value.workspaceId
    ) {
      return { quarantineReason: "Blocked InboxAdvanced binding mismatch" };
    }

    const wakes = new Set<WorkspaceId>();
    const childSequence = yield* deps.inbox.currentSequence(
      execution.value.workspaceId,
    );
    if (
      work.value.lifecycle !== "Open" ||
      work.value.revision !== result.targetWorkRevision
    ) {
      yield* clearMatchingChildWait(
        deps,
        result.workId,
        execution.value.workspaceId,
        childSequence,
        wakes,
      );
      wakes.add(execution.value.workspaceId);
      return buildAtomicResult(
        `Ignored:BlockedStale:${executionId}`,
        wakes,
        deps.scheduler,
      );
    }

    const blocker = yield* deps.blockers.findById(result.blockerId);
    if (
      Option.isNone(blocker) ||
      blocker.value.projectId !== execution.value.projectId ||
      blocker.value.workspaceId !== execution.value.workspaceId ||
      blocker.value.workId !== result.workId ||
      blocker.value.targetWorkRevision !== result.targetWorkRevision ||
      blocker.value.openCycleId !== executionId
    ) {
      return { quarantineReason: "Blocked WorkBlocker ledger mismatch" };
    }
    if (blocker.value.state !== "Open") {
      yield* clearMatchingChildWait(
        deps,
        result.workId,
        execution.value.workspaceId,
        childSequence,
        wakes,
      );
      return buildAtomicResult(
        `Ignored:BlockedClosed:${executionId}`,
        wakes,
        deps.scheduler,
      );
    }

    const owner = yield* deps.workspaces.findById(work.value.workspaceId);
    if (Option.isNone(owner)) {
      return { quarantineReason: "Blocked Work owner Workspace is missing" };
    }
    const parentWorkspaceId = owner.value.parentWorkspaceId;
    let parentSequence: number | null = null;
    if (parentWorkspaceId !== null) {
      const firstDenial = result.failedActionRefs[0]?.terminalDenial;
      const cognitiveDetail =
        firstDenial?._tag === "CognitiveEscalation"
          ? ` (${firstDenial.category}) — Tried: ${firstDenial.triedSummary}`
          : "";
      yield* deps.inbox.admitUpsertSequenced({
        recipientWorkspaceId: parentWorkspaceId,
        entryKey: executionId,
        kind: "WorkBlocked",
        summary: `Child Work ${result.workId} is blocked${cognitiveDetail}: ${result.request}`,
        correlationId: result.blockerId,
        admittedAt: event.occurredAt,
      });
      parentSequence = yield* deps.inbox.currentSequence(parentWorkspaceId);
      wakes.add(parentWorkspaceId);
    }

    // Only exact InboxAdvanced observations are released. Ordinary InputArrived
    // messages without a sequence cannot release Manual or unrelated waits.
    yield* clearMatchingChildWait(
      deps,
      result.workId,
      execution.value.workspaceId,
      childSequence,
      wakes,
    );
    if (parentWorkspaceId !== null && parentSequence !== null) {
      const parentWorks = yield* deps.works.listByWorkspace(parentWorkspaceId);
      for (const parentWork of parentWorks) {
        const parentWait = yield* deps.waits.findByWork(parentWork.workId);
        if (
          Option.isSome(parentWait) &&
          matchesAdvancedInbox(
            parentWait.value.waitSpec.conditions,
            parentWorkspaceId,
            parentSequence,
          )
        ) {
          yield* deps.waits.clear(parentWork.workId);
          wakes.add(parentWorkspaceId);
        }
      }
    }
    return buildAtomicResult(
      parentWorkspaceId === null
        ? `Ignored:RootWorkBlocked:${executionId}`
        : `Delivered:WorkBlocked:${parentWorkspaceId}`,
      wakes,
      deps.scheduler,
    );
  });

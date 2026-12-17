import type {
  DependencyId,
  ExecutionId,
  ExecutionSettlement,
  MessageId,
  VerificationId,
  VerificationVerdict,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { decodeSupportedEventPayload } from "@arbor/domain";
import {
  CpuIrqStore,
  CpuRunStore,
  DependencyRepository,
  ExecutionRepository,
  ExecutionScheduler,
  InboxProjectionStore,
  MessageStore,
  TransactionPort,
  WorkBlockerStore,
  WorkRepository,
  WorkspaceRepository,
  WorkWaitStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import {
  admitSpecialistSettlement,
  type SpecialistSettlementAdmissionInput,
} from "./specialist-settlement.js";
import { deriveVerificationConclusionEffectPlan } from "./verification-signal-plan.js";
import { deliverVerificationWake } from "./verification-wake.js";
import { deliverWakeSignal } from "./wake-sink.js";
import {
  applyBlockedWorkEpisodeAtomically,
  deliverBlockedWorkSettlement,
  resolveBlockedWorkInbox,
} from "./workflow-signal-consumer/blocked-work.js";
import {
  delivered,
  invariant,
  recordOf,
  WorkflowSignalConsumer,
  type WorkflowSignalConsumerDependencies,
  type WorkflowSignalConsumerError,
  type WorkflowSignalConsumerService,
  type WorkflowSignalEvent,
  type WorkflowSignalOutcome,
} from "./workflow-signal-consumer/types.js";

export { applyBlockedWorkEpisodeAtomically } from "./workflow-signal-consumer/blocked-work.js";
export type {
  WorkflowSignalConsumerDependencies,
  WorkflowSignalConsumerError,
  WorkflowSignalConsumerService,
  WorkflowSignalEvent,
  WorkflowSignalInvariantViolation,
  WorkflowSignalKind,
  WorkflowSignalOutcome,
} from "./workflow-signal-consumer/types.js";
export { WorkflowSignalConsumer } from "./workflow-signal-consumer/types.js";

const deliverDependencySatisfied = (
  event: WorkflowSignalEvent,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<WorkflowSignalOutcome, WorkflowSignalConsumerError> =>
  Effect.gen(function* () {
    const payload = recordOf(event.payload);
    if (payload === null || typeof payload.dependencyId !== "string") {
      return yield* Effect.fail(invariant(event, "missing dependencyId"));
    }
    const dependencyId = payload.dependencyId as DependencyId;
    const dependency = yield* deps.tx.transact(
      deps.dependencies.findById(dependencyId),
    );
    if (Option.isNone(dependency)) {
      return yield* Effect.fail(
        invariant(event, `dependency not found: ${dependencyId}`),
      );
    }
    const work = yield* deps.tx.transact(
      deps.works.findById(dependency.value.consumerWorkId),
    );
    if (Option.isNone(work)) {
      return yield* Effect.fail(
        invariant(
          event,
          `consumer work not found: ${dependency.value.consumerWorkId}`,
        ),
      );
    }
    yield* deliverWakeSignal(
      {
        workspaceId: work.value.workspaceId,
        reason: "DependencySatisfied",
        detail: {
          dependencyId,
          toRevision:
            typeof payload.satisfiedAtDependencyRevision === "number"
              ? payload.satisfiedAtDependencyRevision
              : Number(dependency.value.revision),
        },
      },
      deps,
    );
    return delivered(event, "DependencySatisfied", work.value.workspaceId);
  });

const deliverDependencyRequested = (
  event: WorkflowSignalEvent,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<WorkflowSignalOutcome, WorkflowSignalConsumerError> =>
  Effect.gen(function* () {
    const payload = recordOf(event.payload);
    if (
      payload === null ||
      typeof payload.dependencyId !== "string" ||
      typeof payload.producerBinding !== "object" ||
      payload.producerBinding === null
    ) {
      return yield* Effect.fail(
        invariant(event, "missing dependencyId/producerBinding"),
      );
    }
    const binding = payload.producerBinding as Record<string, unknown>;
    let producerWorkspaceId: WorkspaceId | null = null;
    if (
      binding._tag === "WorkspaceBound" &&
      typeof binding.workspaceId === "string"
    ) {
      producerWorkspaceId = binding.workspaceId as WorkspaceId;
    } else if (
      binding._tag === "WorkBound" &&
      typeof binding.workId === "string"
    ) {
      const producerWork = yield* deps.tx.transact(
        deps.works.findById(binding.workId as WorkId),
      );
      if (Option.isSome(producerWork)) {
        producerWorkspaceId = producerWork.value.workspaceId;
      }
    }
    if (producerWorkspaceId === null) {
      return { _tag: "Ignored", eventId: event.eventId };
    }
    const dependencyId = payload.dependencyId as DependencyId;
    const entry = {
      recipientWorkspaceId: producerWorkspaceId,
      entryKey: `dep-request:${dependencyId}:${String(payload.revision ?? 0)}`,
      kind: "Message" as const,
      summary: `Dependency request ${dependencyId}: ${JSON.stringify(payload.expectedDeliverable ?? {})}`,
      admittedAt: event.occurredAt,
    };
    yield* deps.tx.transact(
      deps.inbox.admitUpsertSequenced !== undefined
        ? deps.inbox.admitUpsertSequenced(entry)
        : deps.inbox.admitUpsert(entry),
    );
    const inboxSequence =
      deps.inbox.currentSequence === undefined
        ? undefined
        : yield* deps.tx.transact(
            deps.inbox.currentSequence(producerWorkspaceId),
          );
    yield* deliverWakeSignal(
      {
        workspaceId: producerWorkspaceId,
        reason: "InputArrived",
        detail: {
          dependencyId,
          ...(inboxSequence === undefined ? {} : { inboxSequence }),
        },
      },
      deps,
    );
    return delivered(event, "DependencyRequested", producerWorkspaceId);
  });

const deliverVerificationConcluded = (
  event: WorkflowSignalEvent,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<WorkflowSignalOutcome, WorkflowSignalConsumerError> =>
  Effect.gen(function* () {
    if (event.eventVersion !== undefined) {
      const decoded = decodeSupportedEventPayload(
        event.eventType,
        event.eventVersion,
        event.payload,
      );
      if (decoded._tag !== "Decoded") {
        return yield* Effect.fail(
          invariant(
            event,
            "unsupported or malformed VerificationConcluded version/payload",
          ),
        );
      }
    }
    const payload = recordOf(event.payload);
    if (
      payload === null ||
      typeof payload.verificationId !== "string" ||
      (payload.workId !== null && typeof payload.workId !== "string") ||
      typeof payload.targetWorkRevision !== "number" ||
      (payload.verdict !== "Pass" &&
        payload.verdict !== "Fail" &&
        payload.verdict !== "Unknown")
    ) {
      return yield* Effect.fail(
        invariant(event, "invalid VerificationConcluded payload"),
      );
    }
    // Workspace-level verifications (`workId === null`: DeliveryGate /
    // HumanManual) have no Work row, WorkWait, or Parent Deliver routing;
    // their lifecycle is owned by the OS Delivery Gate and HTTP UI directly.
    if (payload.workId === null) {
      return { _tag: "Ignored", eventId: event.eventId };
    }
    const workId = payload.workId as WorkId;
    const verdict = payload.verdict as VerificationVerdict;
    const work = yield* deps.tx.transact(deps.works.findById(workId));
    if (Option.isNone(work)) {
      return yield* Effect.fail(invariant(event, `work not found: ${workId}`));
    }
    if (payload.conclusionReason !== "Orphaned") {
      yield* deliverVerificationWake(
        {
          verificationId: payload.verificationId as VerificationId,
          workId,
          targetWorkRevision: payload.targetWorkRevision as WorkRevision,
          verdict,
          ownerWorkspaceId: work.value.workspaceId,
        },
        deps,
      );
      if (
        verdict === "Fail" &&
        deps.cpuIrqs !== undefined &&
        deps.cpuRuns !== undefined
      ) {
        const cpuIrqs = deps.cpuIrqs;
        const cpuRuns = deps.cpuRuns;
        yield* Effect.match(
          deps.tx.transact(
            Effect.gen(function* () {
              const activeRuns = yield* cpuRuns.findActiveByWorkspace(
                work.value.workspaceId,
              );
              const activeRun = activeRuns[0];
              if (activeRun === undefined) return;
              yield* cpuIrqs.enqueueIdempotent({
                irqId: `irq_vfail_${payload.verificationId}`,
                executionId: activeRun.executionId,
                workspaceId: work.value.workspaceId,
                originFrontierEpoch: activeRun.frontierEpoch,
                priority: 1,
                sourceKind: "VERIFIER_FAIL",
                trust: {
                  trustLevel: "CONTROL",
                  externalTainted: false,
                },
                dedupKey: `verifier-fail:${payload.verificationId}`,
                payloadMode: "INLINE",
                inlineJson: JSON.stringify({
                  verificationId: payload.verificationId,
                  workId,
                  targetWorkRevision: payload.targetWorkRevision,
                  summaryRef:
                    typeof payload.summaryRef === "string"
                      ? payload.summaryRef
                      : null,
                }),
                blobId: null,
                previewText: `Verification ${payload.verificationId} failed for Work ${workId}`,
                payloadRegRef: null,
                status: "PENDING",
                createdAt: event.occurredAt,
                consumedAt: null,
              });
            }),
          ),
          {
            onFailure: () => undefined,
            onSuccess: () => undefined,
          },
        );
      }
    }
    if (verdict === "Pass") {
      const owner = yield* deps.tx.transact(
        deps.workspaces.findById(work.value.workspaceId),
      );
      if (Option.isNone(owner)) {
        return yield* Effect.fail(
          invariant(event, `workspace not found: ${work.value.workspaceId}`),
        );
      }
      const parentWorkspaceId = owner.value.parentWorkspaceId;
      const effectPlan = deriveVerificationConclusionEffectPlan(
        verdict,
        parentWorkspaceId,
      );
      if (effectPlan.admitParentResult && parentWorkspaceId !== null) {
        const verificationId = payload.verificationId as VerificationId;
        const targetWorkRevision = payload.targetWorkRevision as WorkRevision;
        const admitInbox =
          deps.inbox.admitUpsertSequenced ?? deps.inbox.admitUpsert;
        const inboxSequence = yield* deps.tx.transact(
          Effect.gen(function* () {
            yield* admitInbox({
              recipientWorkspaceId: parentWorkspaceId,
              entryKey: `child-result:${verificationId}:${targetWorkRevision}`,
              kind: "Message",
              envelopeKind: "Deliver",
              summary: `Child result ready for Work ${workId} revision ${targetWorkRevision}`,
              admittedAt: event.occurredAt,
            });
            return deps.inbox.currentSequence === undefined
              ? undefined
              : yield* deps.inbox.currentSequence(parentWorkspaceId);
          }),
        );
        yield* deliverWakeSignal(
          {
            workspaceId: parentWorkspaceId,
            reason: "InputArrived",
            detail: {
              verificationId,
              workId,
              targetWorkRevision,
              ...(inboxSequence === undefined ? {} : { inboxSequence }),
            },
          },
          deps,
        );
        return delivered(event, "ChildResultReady", parentWorkspaceId);
      }
    }
    if (verdict === "Unknown" && payload.conclusionReason !== "Orphaned") {
      const owner = yield* deps.tx.transact(
        deps.workspaces.findById(work.value.workspaceId),
      );
      const parentWorkspaceId = Option.isSome(owner)
        ? owner.value.parentWorkspaceId
        : null;
      if (parentWorkspaceId !== null) {
        const verificationId = payload.verificationId as VerificationId;
        const targetWorkRevision = payload.targetWorkRevision as WorkRevision;
        const admitInbox =
          deps.inbox.admitUpsertSequenced ?? deps.inbox.admitUpsert;
        const inboxSequence = yield* deps.tx.transact(
          Effect.gen(function* () {
            yield* admitInbox({
              recipientWorkspaceId: parentWorkspaceId,
              entryKey: `w2w-alert:ver-unknown:${verificationId}`,
              kind: "WorkBlocked",
              envelopeKind: "Alert",
              summary: `[W2W Alert:VerificationUnknown] Child Work ${workId} revision ${targetWorkRevision} verification ${verificationId} concluded Unknown; parent/human adjudication required.`,
              admittedAt: event.occurredAt,
            });
            return deps.inbox.currentSequence === undefined
              ? undefined
              : yield* deps.inbox.currentSequence(parentWorkspaceId);
          }),
        );
        yield* deliverWakeSignal(
          {
            workspaceId: parentWorkspaceId,
            reason: "InputArrived",
            detail: {
              verificationId,
              workId,
              targetWorkRevision,
              ...(inboxSequence === undefined ? {} : { inboxSequence }),
            },
          },
          deps,
        );
      }
    }
    return delivered(event, "VerificationConcluded", work.value.workspaceId);
  });

const deliverMessageSignal = (
  event: WorkflowSignalEvent,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<WorkflowSignalOutcome, WorkflowSignalConsumerError> =>
  Effect.gen(function* () {
    const payload = recordOf(event.payload);
    if (payload === null || typeof payload.messageId !== "string") {
      return yield* Effect.fail(invariant(event, "missing messageId"));
    }
    const messageId = payload.messageId as MessageId;
    const stored = yield* deps.tx.transact(deps.messages.findById(messageId));
    if (Option.isNone(stored)) {
      return yield* Effect.fail(
        invariant(event, `message not found: ${messageId}`),
      );
    }
    const message = stored.value.message;
    const readSequence = (recipientWorkspaceId: WorkspaceId) =>
      deps.inbox.currentSequence === undefined
        ? Effect.succeed(undefined)
        : deps.tx.transact(deps.inbox.currentSequence(recipientWorkspaceId));
    if (
      message.kind === "DecisionRequest" ||
      message.kind === "Reply" ||
      message.kind === "Query" ||
      message.kind === "Report"
    ) {
      const inboxSequence = yield* readSequence(message.recipientWorkspaceId);
      yield* deliverWakeSignal(
        {
          workspaceId: message.recipientWorkspaceId,
          reason: "InputArrived",
          detail: {
            messageId,
            ...(inboxSequence === undefined ? {} : { inboxSequence }),
          },
        },
        deps,
      );
      return delivered(
        event,
        message.kind === "DecisionRequest"
          ? "DecisionRequested"
          : "MessageArrived",
        message.recipientWorkspaceId,
      );
    }
    if (message.kind === "Deliver") {
      const inboxSequence = yield* readSequence(message.recipientWorkspaceId);
      yield* deliverWakeSignal(
        {
          workspaceId: message.recipientWorkspaceId,
          reason: "ChildDelivered",
          detail: {
            messageId,
            ...(typeof payload.deliverableId === "string"
              ? { deliverableId: payload.deliverableId }
              : {}),
            ...(inboxSequence === undefined ? {} : { inboxSequence }),
          },
        },
        deps,
      );
      return delivered(event, "ChildDelivered", message.recipientWorkspaceId);
    }
    return { _tag: "Ignored", eventId: event.eventId };
  });

const specialistSummary = (
  executionId: ExecutionId,
  settlement: ExecutionSettlement,
): string => `Specialist ${executionId} settled ${settlement._tag}`;

const deliverSpecialistSettled = (
  event: WorkflowSignalEvent,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<WorkflowSignalOutcome, WorkflowSignalConsumerError> =>
  Effect.gen(function* () {
    const payload = recordOf(event.payload);
    if (payload === null || typeof payload.executionId !== "string") {
      return yield* Effect.fail(invariant(event, "missing executionId"));
    }
    const executionId = payload.executionId as ExecutionId;
    const execution = yield* deps.tx.transact(
      deps.executions.findById(executionId),
    );
    if (Option.isNone(execution)) {
      return yield* Effect.fail(
        invariant(event, `execution not found: ${executionId}`),
      );
    }
    const specialist = execution.value;
    if (
      specialist.binding._tag !== "ExecutionBoundAgentBinding" ||
      specialist.binding.parentExecutionId === null
    ) {
      return { _tag: "Ignored", eventId: event.eventId };
    }
    if (specialist.state.status !== "Settled") {
      return yield* Effect.fail(
        invariant(event, `execution is not settled: ${executionId}`),
      );
    }
    const parent = yield* deps.tx.transact(
      deps.executions.findById(specialist.binding.parentExecutionId),
    );
    if (Option.isNone(parent)) {
      return yield* Effect.fail(
        invariant(
          event,
          `parent execution not found: ${specialist.binding.parentExecutionId}`,
        ),
      );
    }
    const admission: SpecialistSettlementAdmissionInput = {
      specialistExecutionId: executionId,
      parentWorkspaceId: parent.value.workspaceId,
      settlement: specialist.state.settlement,
      summary: specialistSummary(executionId, specialist.state.settlement),
      occurredAt: event.occurredAt,
    };
    yield* deps.tx.transact(admitSpecialistSettlement(admission, deps));
    const inboxSequence =
      deps.inbox.currentSequence === undefined
        ? undefined
        : yield* deps.tx.transact(
            deps.inbox.currentSequence(parent.value.workspaceId),
          );
    yield* deliverWakeSignal(
      {
        workspaceId: parent.value.workspaceId,
        reason: "InputArrived",
        detail: {
          executionId,
          ...(inboxSequence === undefined ? {} : { inboxSequence }),
        },
      },
      deps,
    );
    return delivered(event, "SpecialistSettled", parent.value.workspaceId);
  });

const deliverEvent = (
  event: WorkflowSignalEvent,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<WorkflowSignalOutcome, WorkflowSignalConsumerError> => {
  switch (event.eventType) {
    case "DependencyDeclared":
      return deliverDependencyRequested(event, deps);
    case "DependencySatisfied":
      return deliverDependencySatisfied(event, deps);
    case "VerificationConcluded":
      return deliverVerificationConcluded(event, deps);
    case "MessageSent":
      return deliverMessageSignal(event, deps);
    case "ExecutionSettled": {
      const payload = recordOf(event.payload);
      if (payload === null || typeof payload.executionId !== "string") {
        return Effect.fail(invariant(event, "missing executionId"));
      }
      const executionId = payload.executionId as ExecutionId;
      return Effect.gen(function* () {
        const execution = yield* deps.tx.transact(
          deps.executions.findById(executionId),
        );
        if (Option.isNone(execution)) {
          return yield* Effect.fail(
            invariant(event, `execution not found: ${executionId}`),
          );
        }
        const settlement =
          execution.value.state.status === "Settled"
            ? execution.value.state.settlement
            : null;
        if (
          settlement?._tag === "Completed" &&
          settlement.result._tag === "Blocked"
        ) {
          return yield* deliverBlockedWorkSettlement(
            event,
            executionId,
            settlement,
            deps,
          );
        }
        return yield* deliverSpecialistSettled(event, deps);
      });
    }
    case "WorkBlockerResolved":
    case "WorkBlockerSuperseded":
      return resolveBlockedWorkInbox(event, deps);
    default:
      return Effect.succeed({ _tag: "Ignored", eventId: event.eventId });
  }
};

export const runWorkflowSignalConsumer = (
  events: ReadonlyArray<WorkflowSignalEvent>,
  deps: WorkflowSignalConsumerDependencies,
): Effect.Effect<
  ReadonlyArray<WorkflowSignalOutcome>,
  WorkflowSignalConsumerError
> => Effect.forEach(events, (event) => deliverEvent(event, deps));

export const makeWorkflowSignalConsumer = (
  dependencies: WorkflowSignalConsumerDependencies,
): WorkflowSignalConsumerService => ({
  consume: (events) => runWorkflowSignalConsumer(events, dependencies),
  applyBlockedWorkEpisodeAtomically: (event) =>
    applyBlockedWorkEpisodeAtomically(event, dependencies),
});

export const WorkflowSignalConsumerLive: Layer.Layer<
  WorkflowSignalConsumer,
  never,
  | TransactionPort
  | WorkWaitStore
  | WorkRepository
  | WorkspaceRepository
  | ExecutionScheduler
  | DependencyRepository
  | MessageStore
  | ExecutionRepository
  | InboxProjectionStore
> = Layer.effect(
  WorkflowSignalConsumer,
  Effect.gen(function* () {
    const blockers = yield* Effect.serviceOption(WorkBlockerStore);
    const cpuIrqs = yield* Effect.serviceOption(CpuIrqStore);
    const cpuRuns = yield* Effect.serviceOption(CpuRunStore);
    return makeWorkflowSignalConsumer({
      tx: yield* TransactionPort,
      waits: yield* WorkWaitStore,
      works: yield* WorkRepository,
      workspaces: yield* WorkspaceRepository,
      scheduler: yield* ExecutionScheduler,
      dependencies: yield* DependencyRepository,
      messages: yield* MessageStore,
      executions: yield* ExecutionRepository,
      inbox: yield* InboxProjectionStore,
      ...(Option.isSome(blockers) ? { blockers: blockers.value } : {}),
      ...(Option.isSome(cpuIrqs) ? { cpuIrqs: cpuIrqs.value } : {}),
      ...(Option.isSome(cpuRuns) ? { cpuRuns: cpuRuns.value } : {}),
    });
  }),
);

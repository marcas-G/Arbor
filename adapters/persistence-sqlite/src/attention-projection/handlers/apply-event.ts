import type { DomainEvent, ProjectId } from "@arbor/domain";
import type {
  AssignWorkBindingAttentionFact,
  AttentionProjectionStoreService,
  ConsumerOffsetStoreError,
  RecoveryAttentionFactStoreService,
  ToolObservationReplayAttentionFactStoreService,
  TransactionScope,
  WorkspaceResourceActivationStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { payloadRecord, projectionFailure } from "../consumer-errors.js";

export type ConsumerSourceFacts = Pick<
  RecoveryAttentionFactStoreService,
  | "findAssignWorkBindingFailure"
  | "findDeliverReplayFailure"
  | "listDeliverReplayFailures"
  | "listPendingDeliverReplayAttention"
  | "acknowledgePendingDeliverReplayAttention"
  | "isSubmittedDecisionBindingAvailable"
  | "findSubmittedDecisionBindingFailure"
  | "listSubmittedDecisionBindingFailures"
  | "findLegacyAdoptionFailure"
  | "findLegacyAdoptionFailureByEventId"
  | "listLegacyAdoptionFailures"
  | "findLegacyAdoptionResolution"
  | "listLegacyAdoptionResolutions"
>;

export type ConsumerAttentionRows = Pick<
  AttentionProjectionStoreService,
  | "putAssignWorkBindingFailure"
  | "putDeliverReplayFailure"
  | "putToolObservationReplayFailure"
  | "isSubmittedDecisionBindingAvailable"
  | "putSubmittedDecisionBindingFailure"
  | "putLegacyAdoptionFailure"
  | "removeLegacyAdoptionFailure"
  | "listLegacyAdoptionFailures"
  | "resetProject"
  | "reconcileWorkspaceResourceActivation"
  | "reconcileStaleWorkRevisionRows"
>;

const corruption = (reason: string) =>
  Effect.fail<ConsumerOffsetStoreError>({
    _tag: "PersistenceCorruption",
    repository: "ConsumerOffsetStore",
    operation: "p10-attention-apply",
    reason,
  });

const applyWorkSteered = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  attentionRows: ConsumerAttentionRows,
): Effect.Effect<void, ConsumerOffsetStoreError, TransactionScope> =>
  event.projectId !== projectId
    ? corruption(
        "P10 Attention consumer received a WorkSteered event for another project",
      )
    : attentionRows
        .reconcileStaleWorkRevisionRows(projectId)
        .pipe(Effect.mapError(projectionFailure));

const applyWorkspaceActivationChanged = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  attentionRows: ConsumerAttentionRows,
  activationIntents?: Pick<WorkspaceResourceActivationStoreService, "listAll">,
): Effect.Effect<void, ConsumerOffsetStoreError, TransactionScope> =>
  Effect.gen(function* () {
    if (event.projectId !== projectId) {
      return yield* corruption(
        "P10 Attention consumer received an activation event for another project",
      );
    }
    if (activationIntents === undefined) {
      return yield* corruption(
        "P10 Activation Attention event has no P1 intent source",
      );
    }
    const eventPayload = payloadRecord(event.payload);
    const revision = eventPayload.resourceBoundaryRevision;
    if (
      eventPayload._tag !== "WorkspaceResourceActivationChanged" ||
      typeof eventPayload.workspaceId !== "string" ||
      event.aggregateRef !== eventPayload.workspaceId ||
      typeof revision !== "number" ||
      !Number.isInteger(revision) ||
      revision < 0 ||
      (eventPayload.status !== "Pending" && eventPayload.status !== "Active")
    ) {
      return yield* corruption(
        "P10 Activation Attention wakeup event was malformed",
      );
    }
    const intents = yield* activationIntents
      .listAll()
      .pipe(Effect.mapError(projectionFailure));
    yield* attentionRows
      .reconcileWorkspaceResourceActivation(projectId, intents)
      .pipe(Effect.mapError(projectionFailure));
  });

const applyDeliverReplayEscalated = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  sourceFacts: ConsumerSourceFacts,
  attentionRows: ConsumerAttentionRows,
): Effect.Effect<void, ConsumerOffsetStoreError, TransactionScope> =>
  Effect.gen(function* () {
    if (event.projectId !== projectId) {
      return yield* corruption(
        "P10 Attention consumer received a Deliver event for another project",
      );
    }
    const payload = payloadRecord(event.payload);
    const payloadKeys = Object.keys(payload).sort();
    const expectedPayloadKeys = [
      "attentionFactId",
      "executionId",
      "failureCode",
      "logicalActionId",
      "messageId",
      "targetWorkspaceId",
    ];
    const attentionFactId = payload.attentionFactId;
    if (typeof attentionFactId !== "string" || attentionFactId.length === 0) {
      return yield* corruption(
        "Deliver replay event is missing its attentionFactId",
      );
    }
    const found = yield* sourceFacts
      .findDeliverReplayFailure(attentionFactId)
      .pipe(Effect.mapError(projectionFailure));
    if (Option.isNone(found)) {
      return yield* corruption(
        "Deliver replay event has no matching immutable P9 fact",
      );
    }
    const fact = found.value;
    if (
      fact.eventId !== event.eventId ||
      fact.projectId !== projectId ||
      event.eventType !== "DeliverReplayEscalated" ||
      event.eventVersion !== 1 ||
      event.actor !== "system:recovery" ||
      event.causedByEventId !== undefined ||
      event.aggregateRef !== fact.targetWorkspaceId ||
      event.correlationRef !== fact.logicalActionId ||
      event.occurredAt !== fact.firstDetectedAt ||
      fact.executionId !== String(payload.executionId ?? "") ||
      fact.targetWorkspaceId !== String(payload.targetWorkspaceId ?? "") ||
      fact.logicalActionId !== String(payload.logicalActionId ?? "") ||
      fact.messageId !== String(payload.messageId ?? "") ||
      fact.failureCode !== String(payload.failureCode ?? "") ||
      payloadKeys.length !== expectedPayloadKeys.length ||
      payloadKeys.some((key, index) => key !== expectedPayloadKeys[index])
    ) {
      return yield* corruption(
        "Deliver replay event does not exactly match its immutable P9 fact",
      );
    }
    yield* attentionRows
      .putDeliverReplayFailure(fact)
      .pipe(Effect.mapError(projectionFailure));
  });

const applyToolObservationReplayEscalated = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  attentionRows: ConsumerAttentionRows,
  toolObservationFacts?: Pick<
    ToolObservationReplayAttentionFactStoreService,
    "findById"
  >,
): Effect.Effect<void, ConsumerOffsetStoreError, TransactionScope> =>
  Effect.gen(function* () {
    if (event.projectId !== projectId) {
      return yield* corruption(
        "P10 Attention consumer received a tool observation replay event for another project",
      );
    }
    if (
      toolObservationFacts === undefined ||
      attentionRows.putToolObservationReplayFailure === undefined
    ) {
      return yield* corruption(
        "P10 tool observation replay event has no exact P9 fact or P10 marker store",
      );
    }
    const payload = payloadRecord(event.payload);
    const attentionFactId = String(payload.attentionFactId ?? "");
    const found = yield* toolObservationFacts
      .findById(attentionFactId)
      .pipe(Effect.mapError(projectionFailure));
    if (Option.isNone(found)) {
      return yield* corruption(
        "tool observation replay event has no matching immutable P9 fact",
      );
    }
    const fact = found.value;
    if (
      fact.eventId !== event.eventId ||
      fact.projectId !== projectId ||
      event.aggregateRef !== fact.targetWorkspaceId ||
      event.correlationRef !== fact.logicalActionId ||
      event.causedByCommandId !== undefined ||
      event.occurredAt !== fact.firstDetectedAt ||
      fact.attentionFactId !== attentionFactId ||
      fact.executionId !== String(payload.executionId ?? "") ||
      fact.targetWorkspaceId !== String(payload.targetWorkspaceId ?? "") ||
      fact.logicalActionId !== String(payload.logicalActionId ?? "") ||
      fact.providerTurnId !== String(payload.providerTurnId ?? "") ||
      fact.callRef !== String(payload.callRef ?? "") ||
      fact.invocationId !== String(payload.invocationId ?? "") ||
      fact.failureCode !== String(payload.failureCode ?? "")
    ) {
      return yield* corruption(
        "tool observation replay event does not exactly match its immutable P9 fact",
      );
    }
    yield* attentionRows
      .putToolObservationReplayFailure(fact, event.occurredAt)
      .pipe(Effect.mapError(projectionFailure));
  });

const applySubmittedDecisionBindingEscalated = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  sourceFacts: ConsumerSourceFacts,
  attentionRows: ConsumerAttentionRows,
): Effect.Effect<void, ConsumerOffsetStoreError, TransactionScope> =>
  Effect.gen(function* () {
    if (event.projectId !== projectId) {
      return yield* corruption(
        "P10 Attention consumer received a Submitted Decision event for another project",
      );
    }
    const payload = payloadRecord(event.payload);
    const payloadKeys = Object.keys(payload).sort();
    const expectedPayloadKeys = [
      "attentionFactId",
      "executionId",
      "failureCode",
      "logicalActionId",
      "logicalStepNo",
      "providerTurnId",
      "repairAttempt",
      "workspaceId",
    ].sort();
    const attentionFactId = payload.attentionFactId;
    const findSubmitted = sourceFacts.findSubmittedDecisionBindingFailure;
    const putSubmitted = attentionRows.putSubmittedDecisionBindingFailure;
    if (
      typeof attentionFactId !== "string" ||
      attentionFactId.length === 0 ||
      findSubmitted === undefined ||
      putSubmitted === undefined
    ) {
      return yield* corruption(
        "Submitted Decision event has no available immutable P9 fact and P10 marker route",
      );
    }
    const source = yield* findSubmitted(attentionFactId).pipe(
      Effect.mapError(projectionFailure),
    );
    if (Option.isNone(source)) {
      return yield* corruption(
        "Submitted Decision event has no matching immutable P9 fact",
      );
    }
    const fact = source.value;
    if (
      event.eventVersion !== 1 ||
      event.actor !== "system:recovery" ||
      event.aggregateRef !== fact.workspaceId ||
      event.correlationRef !== fact.logicalActionId ||
      event.causedByCommandId !== undefined ||
      event.causedByEventId !== undefined ||
      event.occurredAt !== fact.firstDetectedAt ||
      fact.eventId !== event.eventId ||
      fact.projectId !== projectId ||
      fact.attentionFactId !== attentionFactId ||
      fact.executionId !== payload.executionId ||
      fact.workspaceId !== payload.workspaceId ||
      fact.logicalStepNo !== payload.logicalStepNo ||
      fact.repairAttempt !== payload.repairAttempt ||
      fact.providerTurnId !== payload.providerTurnId ||
      fact.logicalActionId !== payload.logicalActionId ||
      fact.failureCode !== payload.failureCode ||
      payloadKeys.length !== expectedPayloadKeys.length ||
      payloadKeys.some((key, index) => key !== expectedPayloadKeys[index])
    ) {
      return yield* corruption(
        "Submitted Decision event does not exactly match its immutable P9 fact",
      );
    }
    yield* putSubmitted(fact).pipe(Effect.mapError(projectionFailure));
  });

const applyLegacyAdoptionEscalated = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  sourceFacts: ConsumerSourceFacts,
  attentionRows: ConsumerAttentionRows,
): Effect.Effect<void, ConsumerOffsetStoreError, TransactionScope> =>
  Effect.gen(function* () {
    const payload = payloadRecord(event.payload);
    const payloadKeys = Object.keys(payload).sort();
    const expectedPayloadKeys = [
      "factId",
      "attentionFactId",
      "projectId",
      "executionId",
      "targetWorkspaceId",
      "providerTurnId",
      "logicalStepNo",
      "repairAttempt",
      "failureCode",
      "evidenceSha256",
      "firstDetectedAt",
    ].sort();
    const attentionFactId = payload.attentionFactId;
    const findLegacy = sourceFacts.findLegacyAdoptionFailure;
    const putLegacy = attentionRows.putLegacyAdoptionFailure;
    if (
      event.projectId !== projectId ||
      typeof attentionFactId !== "string" ||
      attentionFactId.length === 0 ||
      findLegacy === undefined ||
      putLegacy === undefined
    ) {
      return yield* corruption(
        "AH14 failure event has no exact immutable P9 fact and P10 marker route",
      );
    }
    const source = yield* findLegacy(attentionFactId).pipe(
      Effect.mapError(projectionFailure),
    );
    if (Option.isNone(source)) {
      return yield* corruption(
        "AH14 failure event has no matching immutable P9 fact",
      );
    }
    const fact = source.value;
    if (
      event.eventVersion !== 1 ||
      event.actor !== "system:recovery" ||
      event.aggregateRef !== fact.executionId ||
      event.correlationRef !== fact.attentionFactId ||
      event.causedByCommandId !== undefined ||
      event.causedByEventId !== undefined ||
      event.occurredAt !== fact.firstDetectedAt ||
      fact.eventId !== event.eventId ||
      fact.projectId !== projectId ||
      fact.executionId !== payload.executionId ||
      fact.workspaceId !== payload.targetWorkspaceId ||
      fact.providerTurnId !== payload.providerTurnId ||
      fact.logicalStepNo !== payload.logicalStepNo ||
      fact.repairAttempt !== payload.repairAttempt ||
      fact.failureCode !== payload.failureCode ||
      fact.evidenceSha256 !== payload.evidenceSha256 ||
      fact.firstDetectedAt !== payload.firstDetectedAt ||
      payload.factId !== fact.attentionFactId ||
      payload.attentionFactId !== fact.attentionFactId ||
      payload.projectId !== fact.projectId ||
      payload.executionId !== fact.executionId ||
      payload.targetWorkspaceId !== fact.workspaceId ||
      payloadKeys.length !== expectedPayloadKeys.length ||
      payloadKeys.some((key, index) => key !== expectedPayloadKeys[index])
    ) {
      return yield* corruption(
        "AH14 failure event does not exactly match its immutable P9 fact",
      );
    }
    yield* putLegacy(fact).pipe(Effect.mapError(projectionFailure));
  });

const applyLegacyAdoptionResolved = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  sourceFacts: ConsumerSourceFacts,
  attentionRows: ConsumerAttentionRows,
): Effect.Effect<void, ConsumerOffsetStoreError, TransactionScope> =>
  Effect.gen(function* () {
    const payload = payloadRecord(event.payload);
    const payloadKeys = Object.keys(payload).sort();
    const expectedPayloadKeys = [
      "factId",
      "attentionFactId",
      "projectId",
      "executionId",
      "targetWorkspaceId",
      "providerTurnId",
      "originalEvidenceSha256",
      "resolutionEvidenceSha256",
      "resolutionCode",
      "resolvedAt",
    ].sort();
    const attentionFactId = payload.attentionFactId;
    const findLegacy = sourceFacts.findLegacyAdoptionFailure;
    const findResolution = sourceFacts.findLegacyAdoptionResolution;
    const removeLegacy = attentionRows.removeLegacyAdoptionFailure;
    if (
      event.projectId !== projectId ||
      typeof attentionFactId !== "string" ||
      attentionFactId.length === 0 ||
      findLegacy === undefined ||
      findResolution === undefined ||
      removeLegacy === undefined
    ) {
      return yield* corruption(
        "AH14 resolution event has no exact immutable P9 facts and P10 marker route",
      );
    }
    const source = yield* findLegacy(attentionFactId).pipe(
      Effect.mapError(projectionFailure),
    );
    const resolved = yield* findResolution(attentionFactId).pipe(
      Effect.mapError(projectionFailure),
    );
    if (Option.isNone(source) || Option.isNone(resolved)) {
      return yield* corruption(
        "AH14 resolution event has no matching immutable P9 facts",
      );
    }
    const failureFact = source.value;
    const resolution = resolved.value;
    if (
      event.eventVersion !== 1 ||
      event.actor !== "system:recovery" ||
      event.aggregateRef !== failureFact.executionId ||
      event.correlationRef !== failureFact.attentionFactId ||
      event.causedByCommandId !== undefined ||
      event.causedByEventId !== failureFact.eventId ||
      event.occurredAt !== resolution.resolvedAt ||
      resolution.eventId !== event.eventId ||
      resolution.attentionFactId !== failureFact.attentionFactId ||
      resolution.projectId !== projectId ||
      resolution.executionId !== failureFact.executionId ||
      resolution.workspaceId !== failureFact.workspaceId ||
      resolution.providerTurnId !== failureFact.providerTurnId ||
      resolution.originalEvidenceSha256 !== failureFact.evidenceSha256 ||
      payload.factId !== resolution.resolutionFactId ||
      payload.attentionFactId !== failureFact.attentionFactId ||
      payload.projectId !== resolution.projectId ||
      payload.executionId !== resolution.executionId ||
      payload.targetWorkspaceId !== resolution.workspaceId ||
      payload.providerTurnId !== resolution.providerTurnId ||
      payload.originalEvidenceSha256 !== resolution.originalEvidenceSha256 ||
      payload.resolutionEvidenceSha256 !==
        resolution.resolutionEvidenceSha256 ||
      payload.resolutionCode !== resolution.resolutionCode ||
      payload.resolvedAt !== resolution.resolvedAt ||
      payloadKeys.length !== expectedPayloadKeys.length ||
      payloadKeys.some((key, index) => key !== expectedPayloadKeys[index])
    ) {
      return yield* corruption(
        "AH14 resolution event does not exactly match its immutable P9 facts",
      );
    }
    yield* removeLegacy(failureFact, resolution).pipe(
      Effect.mapError(projectionFailure),
    );
  });

const applyAssignWorkBindingEscalated = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  sourceFacts: ConsumerSourceFacts,
  attentionRows: ConsumerAttentionRows,
): Effect.Effect<void, ConsumerOffsetStoreError, TransactionScope> =>
  Effect.gen(function* () {
    if (event.projectId !== projectId) {
      return yield* corruption(
        "P10 Attention consumer received an event for another project",
      );
    }
    const payload = payloadRecord(event.payload);
    const attentionFactId = String(payload.attentionFactId ?? "");
    if (attentionFactId.length === 0) {
      return yield* corruption(
        "AssignWork binding event is missing its attentionFactId",
      );
    }
    const found = yield* sourceFacts
      .findAssignWorkBindingFailure(attentionFactId)
      .pipe(Effect.mapError(projectionFailure));
    if (Option.isNone(found)) {
      return yield* corruption(
        "AssignWork binding event has no matching immutable P9 fact",
      );
    }
    const fact: AssignWorkBindingAttentionFact = found.value;
    const payloadKeys = Object.keys(payload).sort();
    const expectedPayloadKeys = [
      "attentionFactId",
      "committedCommandId",
      "executionId",
      "failureCode",
      "logicalActionId",
      "targetWorkspaceId",
    ];
    if (
      fact.eventId !== event.eventId ||
      fact.projectId !== projectId ||
      event.eventVersion !== 1 ||
      event.actor !== "system:recovery" ||
      event.causedByEventId !== undefined ||
      event.aggregateRef !== fact.targetWorkspaceId ||
      event.correlationRef !== fact.logicalActionId ||
      event.causedByCommandId !== fact.committedCommandId ||
      event.occurredAt !== fact.firstDetectedAt ||
      fact.attentionFactId !== String(payload.attentionFactId ?? "") ||
      fact.executionId !== String(payload.executionId ?? "") ||
      fact.targetWorkspaceId !== String(payload.targetWorkspaceId ?? "") ||
      fact.logicalActionId !== String(payload.logicalActionId ?? "") ||
      fact.committedCommandId !== String(payload.committedCommandId ?? "") ||
      fact.failureCode !== String(payload.failureCode ?? "") ||
      payloadKeys.length !== expectedPayloadKeys.length ||
      payloadKeys.some((key, index) => key !== expectedPayloadKeys[index])
    ) {
      return yield* corruption(
        "AssignWork binding event does not exactly match its immutable P9 fact",
      );
    }
    yield* attentionRows
      .putAssignWorkBindingFailure(fact, event.occurredAt)
      .pipe(Effect.mapError(projectionFailure));
  });

export const applyAttentionProjectionEvent = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  sourceFacts: ConsumerSourceFacts,
  attentionRows: ConsumerAttentionRows,
  activationIntents?: Pick<WorkspaceResourceActivationStoreService, "listAll">,
  toolObservationFacts?: Pick<
    ToolObservationReplayAttentionFactStoreService,
    "findById"
  >,
): Effect.Effect<void, ConsumerOffsetStoreError, TransactionScope> => {
  switch (event.eventType) {
    case "WorkSteered":
    case "WorkAmended":
      return applyWorkSteered(projectId, event, attentionRows);
    case "WorkspaceResourceActivationChanged":
      return applyWorkspaceActivationChanged(
        projectId,
        event,
        attentionRows,
        activationIntents,
      );
    case "DeliverReplayEscalated":
      return applyDeliverReplayEscalated(
        projectId,
        event,
        sourceFacts,
        attentionRows,
      );
    case "ToolObservationReplayEvidenceEscalated":
      return applyToolObservationReplayEscalated(
        projectId,
        event,
        attentionRows,
        toolObservationFacts,
      );
    case "SubmittedDecisionBindingEscalated":
      return applySubmittedDecisionBindingEscalated(
        projectId,
        event,
        sourceFacts,
        attentionRows,
      );
    case "LegacyAdoptionEvidenceEscalated":
      return applyLegacyAdoptionEscalated(
        projectId,
        event,
        sourceFacts,
        attentionRows,
      );
    case "LegacyAdoptionEvidenceResolved":
      return applyLegacyAdoptionResolved(
        projectId,
        event,
        sourceFacts,
        attentionRows,
      );
    case "AssignWorkTargetBindingEscalated":
      return applyAssignWorkBindingEscalated(
        projectId,
        event,
        sourceFacts,
        attentionRows,
      );
    default:
      return Effect.void;
  }
};

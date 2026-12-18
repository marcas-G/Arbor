import type {
  DomainEvent,
  ProjectId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  canonicalizeLegacyActionDispositionSummaryV1,
  deriveLegacyAdoptionResolutionCodeV1,
  legacyAdoptionResolutionFactIdV1,
  sha256Hex,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type {
  AssignWorkBindingFailureEventFact,
  DeadlockEventFact,
  EscalationEventFact,
  LegacyAdoptionEvidenceFailureEventFact,
  SubmittedDecisionBindingFailureEventFact,
  UnfulfillableEventFact,
} from "../attention.js";
import type { ProjectionReadResultError } from "../errors.js";
import { asRecord, integrityFailure } from "./source-bindings.js";
import type {
  AttentionReadDeps,
  WorkBoundAttentionReference,
} from "./types.js";

export interface ExtractedEventFacts {
  readonly unfulfillableEvents: Array<UnfulfillableEventFact>;
  readonly deadlockEvents: Array<DeadlockEventFact>;
  readonly escalationEvents: Array<EscalationEventFact>;
  readonly assignWorkBindingFailureEvents: Array<AssignWorkBindingFailureEventFact>;
  readonly sourceReferences: Array<WorkBoundAttentionReference>;
  readonly submittedDecisionBindingFailureEvents: Array<SubmittedDecisionBindingFailureEventFact>;
  readonly legacyAdoptionEvidenceFailureEvents: Array<LegacyAdoptionEvidenceFailureEventFact>;
  readonly resolvedLegacyAdoptionAttentionIds: Set<string>;
}

const hasExactPayloadKeys = (
  payload: Record<string, unknown>,
  expected: ReadonlyArray<string>,
): boolean => {
  const keys = Object.keys(payload).sort();
  const sortedExpected = [...expected].sort();
  return (
    keys.length === sortedExpected.length &&
    keys.every((key, index) => key === sortedExpected[index])
  );
};

const handleReconciliationEscalated = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  executionWorkspaceOf: ReadonlyMap<string, WorkspaceId>,
  deps: AttentionReadDeps,
  acc: ExtractedEventFacts,
): Effect.Effect<void, ProjectionReadResultError> =>
  Effect.gen(function* () {
    const payload = asRecord(event.payload);
    const executionId = String(payload.executionId ?? "");
    const workspaceId = executionWorkspaceOf.get(executionId);
    if (
      executionId.length === 0 ||
      event.eventVersion !== 1 ||
      event.projectId !== projectId ||
      event.aggregateRef !== executionId
    ) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: workspaceId ?? ("" as WorkspaceId),
          executionId,
          sourceKind: "ReconciliationEscalated",
          reasonCode: "SourceEventExecutionMismatch",
        }),
      );
    }
    if (workspaceId === undefined) {
      const candidates = yield* deps.listAttentionSourceExecutionBindings(
        projectId,
        [executionId],
      );
      if (candidates.length === 0) {
        return yield* Effect.fail(
          integrityFailure({
            projectId,
            workspaceId: "" as WorkspaceId,
            executionId,
            sourceKind: "ReconciliationEscalated",
            reasonCode: "SourceExecutionMissing",
          }),
        );
      }
      if (candidates.length !== 1) {
        return yield* Effect.fail(
          integrityFailure({
            projectId,
            workspaceId: candidates[0]?.workspaceId ?? ("" as WorkspaceId),
            executionId,
            sourceKind: "ReconciliationEscalated",
            reasonCode: "SourceExecutionNonUnique",
          }),
        );
      }
      const candidate = candidates[0];
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: candidate?.workspaceId ?? ("" as WorkspaceId),
          executionId,
          sourceKind: "ReconciliationEscalated",
          reasonCode:
            candidate?.projectId !== projectId
              ? "SourceProjectMismatch"
              : "SourceExecutionMissing",
        }),
      );
    }
    acc.sourceReferences.push({
      executionId,
      workspaceId,
      sourceKind: "ReconciliationEscalated",
      allowWorkspaceEpisode: true,
    });
    const invocationRefs = Array.isArray(payload.refs)
      ? payload.refs.filter(
          (ref): ref is string => typeof ref === "string" && ref.length > 0,
        )
      : [];
    acc.escalationEvents.push({
      executionId,
      invocationRefsFingerprint: String(
        payload.invocationRefsFingerprint ?? "",
      ),
      ...(invocationRefs.length > 0 ? { invocationRefs } : {}),
      workspaceId,
      occurredAt: event.occurredAt,
    });
  });

const handleAssignWorkBindingEscalated = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  executionWorkspaceOf: ReadonlyMap<string, WorkspaceId>,
  deps: AttentionReadDeps,
  acc: ExtractedEventFacts,
): Effect.Effect<void, ProjectionReadResultError> =>
  Effect.gen(function* () {
    const payload = asRecord(event.payload);
    const attentionFactId = String(payload.attentionFactId ?? "");
    const executionId = String(payload.executionId ?? "");
    const targetWorkspaceId = String(
      payload.targetWorkspaceId ?? event.aggregateRef,
    ) as WorkspaceId;
    if (
      attentionFactId.length === 0 ||
      executionId.length === 0 ||
      deps.findAssignWorkBindingFailure === undefined
    ) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: targetWorkspaceId,
          executionId,
          sourceKind: "AssignWorkTargetBindingFailure",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    const source = yield* deps.findAssignWorkBindingFailure(attentionFactId);
    if (Option.isNone(source)) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: targetWorkspaceId,
          executionId,
          sourceKind: "AssignWorkTargetBindingFailure",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    const fact = source.value;
    const expectedPayloadKeys = [
      "attentionFactId",
      "committedCommandId",
      "executionId",
      "failureCode",
      "logicalActionId",
      "targetWorkspaceId",
    ];
    const valid =
      fact.eventId === event.eventId &&
      fact.projectId === projectId &&
      event.eventVersion === 1 &&
      event.actor === "system:recovery" &&
      event.causedByEventId === undefined &&
      event.aggregateRef === fact.targetWorkspaceId &&
      event.correlationRef === fact.logicalActionId &&
      event.causedByCommandId === fact.committedCommandId &&
      event.occurredAt === fact.firstDetectedAt &&
      fact.executionId === String(payload.executionId ?? "") &&
      fact.targetWorkspaceId === String(payload.targetWorkspaceId ?? "") &&
      fact.logicalActionId === String(payload.logicalActionId ?? "") &&
      fact.committedCommandId === String(payload.committedCommandId ?? "") &&
      fact.failureCode === String(payload.failureCode ?? "") &&
      String(payload.attentionFactId ?? "") === fact.attentionFactId &&
      hasExactPayloadKeys(payload, expectedPayloadKeys);
    if (!valid) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: fact.targetWorkspaceId,
          executionId: fact.executionId,
          sourceKind: "AssignWorkTargetBindingFailure",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    acc.sourceReferences.push({
      executionId: fact.executionId,
      workspaceId:
        executionWorkspaceOf.get(fact.executionId) ?? fact.targetWorkspaceId,
      targetWorkspaceId: fact.targetWorkspaceId,
      sourceKind: "AssignWorkTargetBindingFailure",
    });
    acc.assignWorkBindingFailureEvents.push({
      attentionFactId: fact.attentionFactId,
      executionId: fact.executionId,
      targetWorkspaceId: fact.targetWorkspaceId,
      logicalActionId: fact.logicalActionId,
      committedCommandId: fact.committedCommandId,
      failureCode: fact.failureCode,
      occurredAt: event.occurredAt,
    });
  });

const handleSubmittedDecisionBindingEscalated = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  deps: AttentionReadDeps,
  acc: ExtractedEventFacts,
): Effect.Effect<void, ProjectionReadResultError> =>
  Effect.gen(function* () {
    const payload = asRecord(event.payload);
    const attentionFactId = String(payload.attentionFactId ?? "");
    const eventExecutionId = String(payload.executionId ?? "");
    const eventWorkspaceId = String(payload.workspaceId ?? "") as WorkspaceId;
    if (deps.findSubmittedDecisionBindingFailure === undefined) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: eventWorkspaceId,
          executionId: eventExecutionId,
          sourceKind: "SubmittedDecisionBindingFailure",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    const source =
      yield* deps.findSubmittedDecisionBindingFailure(attentionFactId);
    if (Option.isNone(source)) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: eventWorkspaceId,
          executionId: eventExecutionId,
          sourceKind: "SubmittedDecisionBindingFailure",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    const fact = source.value;
    const expectedPayloadKeys = [
      "attentionFactId",
      "executionId",
      "workspaceId",
      "logicalStepNo",
      "repairAttempt",
      "providerTurnId",
      "logicalActionId",
      "failureCode",
    ];
    const valid =
      event.eventVersion === 1 &&
      event.actor === "system:recovery" &&
      event.aggregateRef === fact.workspaceId &&
      event.correlationRef === fact.logicalActionId &&
      event.causedByCommandId === undefined &&
      event.causedByEventId === undefined &&
      event.occurredAt === fact.firstDetectedAt &&
      fact.eventId === event.eventId &&
      fact.projectId === projectId &&
      fact.attentionFactId === attentionFactId &&
      fact.executionId === payload.executionId &&
      fact.workspaceId === payload.workspaceId &&
      fact.logicalStepNo === payload.logicalStepNo &&
      fact.repairAttempt === payload.repairAttempt &&
      fact.providerTurnId === payload.providerTurnId &&
      fact.logicalActionId === payload.logicalActionId &&
      fact.failureCode === payload.failureCode &&
      hasExactPayloadKeys(payload, expectedPayloadKeys);
    if (!valid) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: fact.workspaceId,
          executionId: fact.executionId,
          sourceKind: "SubmittedDecisionBindingFailure",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    acc.submittedDecisionBindingFailureEvents.push({
      attentionFactId: fact.attentionFactId,
      executionId: fact.executionId,
      workspaceId: fact.workspaceId,
      firstDetectedAt: fact.firstDetectedAt,
    });
  });

const handleLegacyAdoptionEvidenceEscalated = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  executionWorkspaceOf: ReadonlyMap<string, WorkspaceId>,
  deps: AttentionReadDeps,
  acc: ExtractedEventFacts,
): Effect.Effect<void, ProjectionReadResultError> =>
  Effect.gen(function* () {
    const payload = asRecord(event.payload);
    const attentionFactId = String(payload.attentionFactId ?? "");
    const executionId = String(payload.executionId ?? "");
    const targetWorkspaceId = String(
      payload.targetWorkspaceId ?? "",
    ) as WorkspaceId;
    if (
      attentionFactId.length === 0 ||
      executionId.length === 0 ||
      deps.findLegacyAdoptionFailure === undefined
    ) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: targetWorkspaceId,
          executionId,
          sourceKind: "LegacyAdoptionEvidenceInsufficient",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    const source = yield* deps.findLegacyAdoptionFailure(attentionFactId);
    if (Option.isNone(source)) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: targetWorkspaceId,
          executionId,
          sourceKind: "LegacyAdoptionEvidenceInsufficient",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    const fact = source.value;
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
    ];
    const valid =
      event.eventVersion === 1 &&
      event.actor === "system:recovery" &&
      event.aggregateRef === fact.executionId &&
      event.correlationRef === fact.attentionFactId &&
      event.causedByCommandId === undefined &&
      event.causedByEventId === undefined &&
      event.occurredAt === fact.firstDetectedAt &&
      fact.eventId === event.eventId &&
      fact.projectId === projectId &&
      fact.executionId === executionId &&
      fact.workspaceId === targetWorkspaceId &&
      executionWorkspaceOf.get(fact.executionId) === fact.workspaceId &&
      fact.providerTurnId === payload.providerTurnId &&
      fact.logicalStepNo === payload.logicalStepNo &&
      fact.repairAttempt === payload.repairAttempt &&
      fact.failureCode === payload.failureCode &&
      fact.evidenceSha256 === payload.evidenceSha256 &&
      fact.attentionFactId === attentionFactId &&
      payload.factId === fact.attentionFactId &&
      payload.projectId === fact.projectId &&
      payload.executionId === fact.executionId &&
      payload.targetWorkspaceId === fact.workspaceId &&
      payload.firstDetectedAt === fact.firstDetectedAt &&
      hasExactPayloadKeys(payload, expectedPayloadKeys);
    if (!valid) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: fact.workspaceId,
          executionId: fact.executionId,
          sourceKind: "LegacyAdoptionEvidenceInsufficient",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    acc.sourceReferences.push({
      executionId: fact.executionId,
      workspaceId: fact.workspaceId,
      targetWorkspaceId: fact.workspaceId,
      sourceKind: "LegacyAdoptionEvidenceInsufficient",
    });
    acc.legacyAdoptionEvidenceFailureEvents.push({
      attentionFactId: fact.attentionFactId,
      executionId: fact.executionId,
      targetWorkspaceId: fact.workspaceId,
      failureCode: fact.failureCode,
      firstDetectedAt: fact.firstDetectedAt,
    });
  });

const isValidActionDispositionRow = (row: unknown, index: number): boolean => {
  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    return false;
  }
  const record = row as Record<string, unknown>;
  const expected = [
    "actionOrdinal",
    "logicalActionId",
    "callRef",
    "toolName",
    "toolSchemaVersion",
    "inputHash",
    "disposition",
  ];
  return (
    hasExactPayloadKeys(record, expected) &&
    record.actionOrdinal === index &&
    typeof record.logicalActionId === "string" &&
    typeof record.callRef === "string" &&
    typeof record.toolName === "string" &&
    typeof record.toolSchemaVersion === "string" &&
    typeof record.inputHash === "string" &&
    /^[0-9a-f]{64}$/u.test(record.inputHash) &&
    (record.disposition === "Applied" || record.disposition === "NotAdmitted")
  );
};

const isLegacyResolutionSummaryValid = (resolution: {
  readonly actionDispositionSummaryJson: string;
  readonly actionDispositionSummarySha256: string;
  readonly resolutionCode: string;
  readonly attentionFactId: string;
  readonly originalEvidenceSha256: string;
  readonly resolutionEvidenceSha256: string;
  readonly resolutionFactId: string;
}): boolean => {
  try {
    const summary = JSON.parse(
      resolution.actionDispositionSummaryJson,
    ) as unknown;
    if (
      !Array.isArray(summary) ||
      summary.length === 0 ||
      !summary.every((row, index) => isValidActionDispositionRow(row, index))
    ) {
      return false;
    }
    const canonical = canonicalizeLegacyActionDispositionSummaryV1(
      summary as ReadonlyArray<{
        readonly actionOrdinal: number;
        readonly logicalActionId: string;
        readonly callRef: string;
        readonly toolName: string;
        readonly toolSchemaVersion: string;
        readonly inputHash: string;
        readonly disposition: "Applied" | "NotAdmitted";
      }>,
    );
    return (
      canonical === resolution.actionDispositionSummaryJson &&
      sha256Hex(canonical) === resolution.actionDispositionSummarySha256 &&
      deriveLegacyAdoptionResolutionCodeV1(
        summary.map((row) =>
          String((row as Record<string, unknown>).disposition),
        ),
      ) === resolution.resolutionCode &&
      legacyAdoptionResolutionFactIdV1({
        attentionFactId: resolution.attentionFactId,
        originalEvidenceSha256: resolution.originalEvidenceSha256,
        resolutionEvidenceSha256: resolution.resolutionEvidenceSha256,
        resolutionCode: resolution.resolutionCode,
      }) === resolution.resolutionFactId
    );
  } catch {
    return false;
  }
};

const handleLegacyAdoptionEvidenceResolved = (
  projectId: ProjectId,
  event: DomainEvent<unknown>,
  deps: AttentionReadDeps,
  acc: ExtractedEventFacts,
): Effect.Effect<void, ProjectionReadResultError> =>
  Effect.gen(function* () {
    const payload = asRecord(event.payload);
    const attentionFactId = String(payload.attentionFactId ?? "");
    const executionId = String(payload.executionId ?? "");
    const workspaceId = String(payload.targetWorkspaceId ?? "") as WorkspaceId;
    if (
      attentionFactId.length === 0 ||
      deps.findLegacyAdoptionFailure === undefined ||
      deps.findLegacyAdoptionResolution === undefined
    ) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId,
          executionId,
          sourceKind: "LegacyAdoptionEvidenceInsufficient",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    const [failureSource, resolutionSource] = yield* Effect.all([
      deps.findLegacyAdoptionFailure(attentionFactId),
      deps.findLegacyAdoptionResolution(attentionFactId),
    ]);
    if (Option.isNone(failureSource) || Option.isNone(resolutionSource)) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId,
          executionId,
          sourceKind: "LegacyAdoptionEvidenceInsufficient",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    const failureFact = failureSource.value;
    const resolution = resolutionSource.value;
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
    ];
    const valid =
      event.eventVersion === 1 &&
      event.actor === "system:recovery" &&
      event.aggregateRef === failureFact.executionId &&
      event.correlationRef === failureFact.attentionFactId &&
      event.causedByCommandId === undefined &&
      event.causedByEventId === failureFact.eventId &&
      event.occurredAt === resolution.resolvedAt &&
      failureFact.projectId === projectId &&
      resolution.eventId === event.eventId &&
      resolution.attentionFactId === failureFact.attentionFactId &&
      resolution.projectId === projectId &&
      resolution.executionId === failureFact.executionId &&
      resolution.workspaceId === failureFact.workspaceId &&
      resolution.providerTurnId === failureFact.providerTurnId &&
      resolution.originalEvidenceSha256 === failureFact.evidenceSha256 &&
      resolution.resolvedAt === event.occurredAt &&
      payload.factId === resolution.resolutionFactId &&
      payload.attentionFactId === failureFact.attentionFactId &&
      payload.projectId === resolution.projectId &&
      payload.executionId === resolution.executionId &&
      payload.targetWorkspaceId === resolution.workspaceId &&
      payload.providerTurnId === resolution.providerTurnId &&
      payload.originalEvidenceSha256 === resolution.originalEvidenceSha256 &&
      payload.resolutionEvidenceSha256 ===
        resolution.resolutionEvidenceSha256 &&
      payload.resolutionCode === resolution.resolutionCode &&
      payload.resolvedAt === resolution.resolvedAt &&
      hasExactPayloadKeys(payload, expectedPayloadKeys) &&
      isLegacyResolutionSummaryValid(resolution);
    if (!valid) {
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: failureFact.workspaceId,
          executionId: failureFact.executionId,
          sourceKind: "LegacyAdoptionEvidenceInsufficient",
          reasonCode: "SourceFactEventMismatch",
        }),
      );
    }
    acc.resolvedLegacyAdoptionAttentionIds.add(failureFact.attentionFactId);
  });

export const extractEventAttentionFacts = (
  projectId: ProjectId,
  events: ReadonlyArray<DomainEvent<unknown>>,
  executionWorkspaceOf: ReadonlyMap<string, WorkspaceId>,
  deps: AttentionReadDeps,
): Effect.Effect<ExtractedEventFacts, ProjectionReadResultError> =>
  Effect.gen(function* () {
    const acc: ExtractedEventFacts = {
      unfulfillableEvents: [],
      deadlockEvents: [],
      escalationEvents: [],
      assignWorkBindingFailureEvents: [],
      sourceReferences: [],
      submittedDecisionBindingFailureEvents: [],
      legacyAdoptionEvidenceFailureEvents: [],
      resolvedLegacyAdoptionAttentionIds: new Set<string>(),
    };
    for (const event of events) {
      if (event.eventType === "DependencyMarkedUnfulfillable") {
        const payload = asRecord(event.payload);
        const dependencyId = String(payload.dependencyId ?? "");
        const dependency = yield* deps.findDependency(dependencyId);
        if (Option.isSome(dependency)) {
          acc.unfulfillableEvents.push({
            dependencyId,
            dependencyRevision: Number(payload.dependencyRevision ?? 0),
            consumerWorkId: dependency.value.consumerWorkId,
            occurredAt: event.occurredAt,
          });
        }
      } else if (event.eventType === "DeadlockAttentionRequested") {
        const payload = asRecord(event.payload);
        acc.deadlockEvents.push({
          cycleWorkIds: (Array.isArray(payload.cycleWorkIds)
            ? payload.cycleWorkIds
            : []) as ReadonlyArray<WorkId>,
          dependencyIds: Array.isArray(payload.dependencyIds)
            ? payload.dependencyIds.map(String)
            : [],
          detectedAt:
            typeof payload.detectedAt === "string"
              ? payload.detectedAt
              : event.occurredAt,
        });
      } else if (event.eventType === "ReconciliationEscalated") {
        yield* handleReconciliationEscalated(
          projectId,
          event,
          executionWorkspaceOf,
          deps,
          acc,
        );
      } else if (event.eventType === "AssignWorkTargetBindingEscalated") {
        yield* handleAssignWorkBindingEscalated(
          projectId,
          event,
          executionWorkspaceOf,
          deps,
          acc,
        );
      } else if (event.eventType === "SubmittedDecisionBindingEscalated") {
        yield* handleSubmittedDecisionBindingEscalated(
          projectId,
          event,
          deps,
          acc,
        );
      } else if (event.eventType === "LegacyAdoptionEvidenceEscalated") {
        yield* handleLegacyAdoptionEvidenceEscalated(
          projectId,
          event,
          executionWorkspaceOf,
          deps,
          acc,
        );
      } else if (event.eventType === "LegacyAdoptionEvidenceResolved") {
        yield* handleLegacyAdoptionEvidenceResolved(
          projectId,
          event,
          deps,
          acc,
        );
      }
    }
    return acc;
  });

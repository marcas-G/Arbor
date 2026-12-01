import type { ProjectId, WorkBlocker, WorkId } from "@arbor/domain";
import { Effect } from "effect";
import type {
  AttentionFacts,
  ExecutionSettlementFact,
  OpenVerificationFact,
  SafetyStopFact,
  VacantProducerCandidateFact,
  WorkOwnerFact,
  WorkspaceVacancyFact,
} from "./attention.js";
import { extractEventAttentionFacts } from "./attention-loader/event-facts.js";
import { filterUnresolvedOutcomeUnknownEvents } from "./attention-loader-outcome-unknown.js";
import {
  activeWorkBoundExecutions,
  integrityFailure,
  isRuntimeSafetyStop,
  isValidInterruptedSettlement,
} from "./attention-loader/source-bindings.js";
import type {
  AttentionReadDeps,
  ExecutionSettlementReadFact,
} from "./attention-loader/types.js";
import type { ProjectionReadResultError } from "./errors.js";

export { deriveProjectAttention } from "./attention-loader/derive.js";
export type {
  AttentionProjectionIntegrityFailure,
  AttentionReadDeps,
  AttentionSourceExecutionBinding,
  ExecutionSettlementReadFact,
  TerminalProviderFailureAttentionFact,
  TerminalProviderFailureIntegrityAttentionFact,
  TerminalProviderFailureReadFact,
} from "./attention-loader/types.js";

const loadWorkspaceAndWorkFacts = (
  projectId: ProjectId,
  deps: AttentionReadDeps,
) =>
  Effect.gen(function* () {
    const workspaces = yield* deps.listWorkspacesByProject(projectId);
    const workOwners: Array<WorkOwnerFact> = [];
    const workspaceVacancies: Array<WorkspaceVacancyFact> = [];
    const workBlockers: Array<WorkBlocker> = [];
    const activeWorkEpisodeIds: Array<WorkId> = [];
    for (const workspace of workspaces) {
      const works = yield* deps.listWorksByWorkspace(workspace.workspaceId);
      for (const work of works) {
        workOwners.push({
          workId: work.workId,
          workspaceId: workspace.workspaceId,
        });
        if (
          work.lifecycle === "Open" &&
          deps.listWorkBlockersByWorkRevision !== undefined
        ) {
          const currentBlockers = yield* deps.listWorkBlockersByWorkRevision(
            work.workId,
            work.revision,
          );
          workBlockers.push(
            ...currentBlockers.filter(
              (blocker) =>
                blocker.projectId === projectId &&
                blocker.workspaceId === workspace.workspaceId &&
                blocker.workId === work.workId &&
                blocker.targetWorkRevision === work.revision &&
                blocker.state === "Open",
            ),
          );
          if (
            deps.hasActiveWorkEpisode !== undefined &&
            (yield* deps.hasActiveWorkEpisode(work.workId, work.revision))
          ) {
            activeWorkEpisodeIds.push(work.workId);
          }
        }
      }
      workspaceVacancies.push({
        workspaceId: workspace.workspaceId,
        lifecycle: workspace.lifecycle,
        hasOpenWork: works.some((work) => work.lifecycle === "Open"),
      });
    }
    return {
      workOwners,
      workspaceVacancies,
      workBlockers,
      activeWorkEpisodeIds,
    };
  });

const verifyInterruptedSettlements = (
  projectId: ProjectId,
  executionFacts: ReadonlyArray<ExecutionSettlementReadFact>,
): Effect.Effect<void, ProjectionReadResultError> =>
  Effect.gen(function* () {
    for (const fact of executionFacts) {
      if (
        fact.settlementKind !== "Interrupted" ||
        (fact.settlementMalformed !== true &&
          isValidInterruptedSettlement(fact.settlement))
      ) {
        continue;
      }
      return yield* Effect.fail(
        integrityFailure({
          projectId,
          workspaceId: fact.workspaceId,
          executionId: fact.executionId,
          sourceKind: "RuntimeSafetyEnvelope",
          reasonCode: "SettlementMalformed",
        }),
      );
    }
  });

/** Extracts the six-source fact inputs from canonical state + journal
 * (read-only). The GAP-01 vacant-producer join is evaluated here on read
 * — a live join over canonical rows, no materialization (P7-GAP-01
 * ruling). */
export const loadAttentionFacts = (
  projectId: ProjectId,
  deps: AttentionReadDeps,
): Effect.Effect<AttentionFacts, ProjectionReadResultError> =>
  Effect.gen(function* () {
    const executionFacts = yield* deps.listExecutionSettlementFacts(projectId);
    const openVerifications = yield* deps.listOpenVerifications();
    const unsatisfied = yield* deps.listUnsatisfiedDependencies(projectId);
    const events = yield* deps.readEvents(projectId);
    const {
      workOwners,
      workspaceVacancies,
      workBlockers,
      activeWorkEpisodeIds,
    } = yield* loadWorkspaceAndWorkFacts(projectId, deps);
    const ownerOf = new Map(workOwners.map((o) => [o.workId, o.workspaceId]));
    const executionWorkspaceOf = new Map(
      executionFacts.map((fact) => [fact.executionId, fact.workspaceId]),
    );
    const extracted = yield* extractEventAttentionFacts(
      projectId,
      events,
      executionWorkspaceOf,
      deps,
    );

    const safetyStopSettlements: Array<SafetyStopFact> = executionFacts
      .filter((fact) => isRuntimeSafetyStop(fact.settlement))
      .map((fact) => ({
        executionId: fact.executionId,
        workspaceId: fact.workspaceId,
        settledAt: fact.settledAt,
      }));
    yield* verifyInterruptedSettlements(projectId, executionFacts);
    for (const fact of safetyStopSettlements) {
      extracted.sourceReferences.push({
        executionId: fact.executionId,
        workspaceId: fact.workspaceId,
        sourceKind: "RuntimeSafetyEnvelope",
        allowWorkspaceEpisode: true,
      });
    }

    const activeExecutions = yield* activeWorkBoundExecutions(
      projectId,
      extracted.sourceReferences,
      deps,
    );
    const executionSettlements: ReadonlyArray<ExecutionSettlementFact> =
      executionFacts.map((fact) => ({
        executionId: fact.executionId,
        settled: fact.settlement !== null,
        settledAt: fact.settledAt,
      }));
    const openVerificationFacts: Array<OpenVerificationFact> = [];
    for (const verification of openVerifications) {
      if (verification.state.status !== "Open") continue;
      const owner = ownerOf.get(verification.workId);
      if (owner === undefined) continue;
      openVerificationFacts.push({
        verificationId: verification.verificationId,
        workId: verification.workId,
        targetWorkRevision: verification.targetWorkRevision,
        ownerWorkspaceId: owner,
        executionIds: verification.verificationExecutionIds,
      });
    }
    const vacantProducerCandidates: Array<VacantProducerCandidateFact> = [];
    for (const dependency of unsatisfied) {
      if (
        dependency.state !== "Unsatisfied" ||
        dependency.producerBinding._tag !== "WorkspaceBound"
      ) {
        continue;
      }
      vacantProducerCandidates.push({
        dependencyId: dependency.dependencyId,
        producerWorkspaceId: dependency.producerBinding.workspaceId,
        consumerWorkId: dependency.consumerWorkId,
      });
    }
    const anyProducerSettledWaits =
      deps.listAnyProducerSettledWaits === undefined
        ? []
        : yield* deps.listAnyProducerSettledWaits(projectId);

    return {
      unfulfillableEvents: extracted.unfulfillableEvents,
      deadlockEvents: extracted.deadlockEvents,
      safetyStopSettlements: safetyStopSettlements.filter((fact) =>
        activeExecutions.has(fact.executionId),
      ),
      reconciliationEscalatedEvents: filterUnresolvedOutcomeUnknownEvents(
        events,
        projectId,
        extracted.escalationEvents,
        activeExecutions,
      ),
      assignWorkBindingFailureEvents:
        extracted.assignWorkBindingFailureEvents.filter((fact) =>
          activeExecutions.has(fact.executionId),
        ),
      submittedDecisionBindingFailureEvents:
        extracted.submittedDecisionBindingFailureEvents,
      legacyAdoptionEvidenceFailureEvents:
        extracted.legacyAdoptionEvidenceFailureEvents.filter(
          (fact) =>
            !extracted.resolvedLegacyAdoptionAttentionIds.has(
              fact.attentionFactId,
            ),
        ),
      openVerifications: openVerificationFacts,
      executionSettlements,
      vacantProducerCandidates,
      anyProducerSettledWaits,
      workspaceVacancies,
      workOwners,
      workBlockers,
      activeWorkEpisodeIds,
    };
  });

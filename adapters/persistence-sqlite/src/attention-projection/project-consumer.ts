import type { DomainEvent, ProjectId } from "@arbor/domain";
import type {
  ConsumerOffsetStoreError,
  ProjectionStoreService,
  SandboxProviderUnavailableAttentionQueueService,
  SandboxProviderUnavailableStoreService,
  ToolObservationReplayAttentionFactStoreService,
  WorkspaceResourceActivationStoreService,
} from "@arbor/ports";
import { Effect } from "effect";
import { projectionFailure } from "./consumer-errors.js";
import {
  applyAttentionProjectionEvent,
  type ConsumerAttentionRows,
  type ConsumerSourceFacts,
} from "./handlers/apply-event.js";

/** Bind the shared P1 ProjectionStore face to one P10 project. `pollOnce`
 * will call `apply` and advance that consumer's offset in its existing single
 * transaction. Reset affects only this project's P10 rows; the P1 generic
 * marker store is not delegated to or cleared. */
export const makeProjectAttentionProjectionStore = (
  projectId: ProjectId,
  sourceFacts: ConsumerSourceFacts,
  attentionRows: ConsumerAttentionRows,
  activationIntents?: Pick<WorkspaceResourceActivationStoreService, "listAll">,
  toolObservationFacts?: Pick<
    ToolObservationReplayAttentionFactStoreService,
    "findById"
  >,
  sandboxUnavailableFacts?: Pick<
    SandboxProviderUnavailableStoreService,
    "list"
  >,
  sandboxUnavailableQueue?: Pick<
    SandboxProviderUnavailableAttentionQueueService,
    "rearm"
  >,
): ProjectionStoreService => ({
  apply: (batch: ReadonlyArray<DomainEvent<unknown>>) =>
    Effect.gen(function* () {
      for (const event of batch) {
        yield* applyAttentionProjectionEvent(
          projectId,
          event,
          sourceFacts,
          attentionRows,
          activationIntents,
          toolObservationFacts,
        );
      }
    }),
  reset: () =>
    Effect.gen(function* () {
      yield* attentionRows
        .resetProject(projectId)
        .pipe(Effect.mapError(projectionFailure));
      const legacyFailures = sourceFacts.listLegacyAdoptionFailures;
      const legacyResolutions = sourceFacts.listLegacyAdoptionResolutions;
      const putLegacy = attentionRows.putLegacyAdoptionFailure;
      if (
        legacyFailures !== undefined ||
        legacyResolutions !== undefined ||
        putLegacy !== undefined
      ) {
        if (
          legacyFailures === undefined ||
          legacyResolutions === undefined ||
          putLegacy === undefined
        ) {
          return yield* Effect.fail<ConsumerOffsetStoreError>({
            _tag: "PersistenceCorruption",
            repository: "ConsumerOffsetStore",
            operation: "p10-attention-rebuild",
            reason:
              "AH14 fact snapshots and marker writer are not all available",
          });
        }
        const [failureFacts, resolutionFacts] = yield* Effect.all([
          legacyFailures(projectId),
          legacyResolutions(projectId),
        ]).pipe(Effect.mapError(projectionFailure));
        const failureById = new Map(
          failureFacts.map((fact) => [fact.attentionFactId, fact]),
        );
        const removeLegacy = attentionRows.removeLegacyAdoptionFailure;
        if (removeLegacy === undefined) {
          return yield* Effect.fail<ConsumerOffsetStoreError>({
            _tag: "PersistenceCorruption",
            repository: "ConsumerOffsetStore",
            operation: "p10-attention-rebuild",
            reason:
              "AH14 resolution snapshot has no P10 marker validation route",
          });
        }
        for (const resolution of resolutionFacts) {
          const failureFact = failureById.get(resolution.attentionFactId);
          if (failureFact === undefined) {
            return yield* Effect.fail<ConsumerOffsetStoreError>({
              _tag: "PersistenceCorruption",
              repository: "ConsumerOffsetStore",
              operation: "p10-attention-rebuild",
              reason: "AH14 resolution fact has no original failure fact",
            });
          }
          yield* removeLegacy(failureFact, resolution).pipe(
            Effect.mapError(projectionFailure),
          );
        }
        const resolvedIds = new Set(
          resolutionFacts.map((fact) => fact.attentionFactId),
        );
        for (const fact of failureFacts) {
          if (resolvedIds.has(fact.attentionFactId)) continue;
          yield* putLegacy(fact).pipe(Effect.mapError(projectionFailure));
        }
      }
      const deliverFacts = yield* sourceFacts
        .listDeliverReplayFailures(projectId)
        .pipe(Effect.mapError(projectionFailure));
      for (const fact of deliverFacts) {
        yield* attentionRows
          .putDeliverReplayFailure(fact)
          .pipe(Effect.mapError(projectionFailure));
      }
      const submittedFactsAvailable =
        sourceFacts.isSubmittedDecisionBindingAvailable === undefined
          ? false
          : yield* sourceFacts
              .isSubmittedDecisionBindingAvailable()
              .pipe(Effect.mapError(projectionFailure));
      const submittedMarkersAvailable =
        attentionRows.isSubmittedDecisionBindingAvailable === undefined
          ? false
          : yield* attentionRows
              .isSubmittedDecisionBindingAvailable()
              .pipe(Effect.mapError(projectionFailure));
      if (submittedFactsAvailable !== submittedMarkersAvailable) {
        return yield* Effect.fail<ConsumerOffsetStoreError>({
          _tag: "PersistenceCorruption",
          repository: "ConsumerOffsetStore",
          operation: "p10-attention-rebuild",
          reason:
            "Submitted Decision fact and Attention marker availability do not converge",
        });
      }
      if (submittedFactsAvailable) {
        if (
          sourceFacts.listSubmittedDecisionBindingFailures === undefined ||
          attentionRows.putSubmittedDecisionBindingFailure === undefined
        ) {
          return yield* Effect.fail<ConsumerOffsetStoreError>({
            _tag: "PersistenceCorruption",
            repository: "ConsumerOffsetStore",
            operation: "p10-attention-rebuild",
            reason:
              "Submitted Decision fact snapshot has no P10 marker write route",
          });
        }
        const submittedFacts = yield* sourceFacts
          .listSubmittedDecisionBindingFailures(projectId)
          .pipe(Effect.mapError(projectionFailure));
        for (const fact of submittedFacts) {
          yield* attentionRows
            .putSubmittedDecisionBindingFailure(fact)
            .pipe(Effect.mapError(projectionFailure));
        }
      }
      if (
        sandboxUnavailableFacts !== undefined ||
        sandboxUnavailableQueue !== undefined
      ) {
        if (
          sandboxUnavailableFacts === undefined ||
          sandboxUnavailableQueue === undefined
        ) {
          return yield* Effect.fail<ConsumerOffsetStoreError>({
            _tag: "PersistenceCorruption",
            repository: "ConsumerOffsetStore",
            operation: "sandbox-provider-unavailable-rebuild",
            reason:
              "P50 fact snapshot and queue re-arm ports are not both available",
          });
        }
        const sandboxFacts = yield* sandboxUnavailableFacts
          .list(projectId)
          .pipe(Effect.mapError(projectionFailure));
        for (const fact of sandboxFacts) {
          yield* sandboxUnavailableQueue
            .rearm(fact)
            .pipe(Effect.mapError(projectionFailure));
        }
      }
      const pending = yield* sourceFacts
        .listPendingDeliverReplayAttention(projectId, Number.MAX_SAFE_INTEGER)
        .pipe(Effect.mapError(projectionFailure));
      for (const fact of pending) {
        yield* sourceFacts
          .acknowledgePendingDeliverReplayAttention(fact.attentionFactId)
          .pipe(Effect.mapError(projectionFailure));
      }
      yield* attentionRows
        .reconcileStaleWorkRevisionRows(projectId)
        .pipe(Effect.mapError(projectionFailure));
      if (activationIntents === undefined) return;
      const intents = yield* activationIntents
        .listAll()
        .pipe(Effect.mapError(projectionFailure));
      yield* attentionRows
        .reconcileWorkspaceResourceActivation(projectId, intents)
        .pipe(Effect.mapError(projectionFailure));
    }),
});

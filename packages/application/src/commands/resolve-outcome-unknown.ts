import {
  type ExecutionId,
  incrementOrdinal,
  isOutcomeUnknownDisposition,
  isWorkCurrent,
  type OutcomeUnknownDisposition,
  Revision,
  type WorkId,
} from "@arbor/domain";
import type {
  ClockService,
  ExecutionRepositoryService,
  OutcomeUnknownDispositionStoreService,
  PendingDomainEvent,
  WorkBlockerStoreService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
  WorkWaitStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";
import { isHumanOriginatedPrincipal } from "../human-intervention.js";

export interface ResolveOutcomeUnknownActionPayload {
  readonly workId: WorkId;
  readonly executionId: ExecutionId;
  readonly actionId: string;
  readonly disposition: OutcomeUnknownDisposition;
  readonly note?: string | null;
}

export interface ResolveOutcomeUnknownActionResult {
  readonly dispositionId: string;
  readonly workId: WorkId;
  readonly executionId: ExecutionId;
  readonly actionId: string;
  readonly disposition: OutcomeUnknownDisposition;
}

export interface ResolveOutcomeUnknownActionDependencies {
  readonly works: Pick<WorkRepositoryService, "findById"> &
    Partial<Pick<WorkRepositoryService, "cancelIfRevision">>;
  readonly executions: Pick<ExecutionRepositoryService, "findById">;
  readonly dispositions: Pick<OutcomeUnknownDispositionStoreService, "record"> &
    Partial<Pick<OutcomeUnknownDispositionStoreService, "findByExecution">>;
  readonly workspaces?: Pick<
    WorkspaceRepositoryService,
    "findById" | "clearCurrentWorkIfRevision"
  >;
  readonly waits?: Pick<WorkWaitStoreService, "clear">;
  readonly blockers?: Pick<WorkBlockerStoreService, "supersede">;
  readonly clock: Pick<ClockService, "now">;
}

export const makeResolveOutcomeUnknownActionHandler = (
  dependencies: ResolveOutcomeUnknownActionDependencies,
): CommandHandler<
  ResolveOutcomeUnknownActionPayload,
  ResolveOutcomeUnknownActionResult
> => ({
  commandType: "ResolveOutcomeUnknownAction",
  schemaVersion: "1",
  authority: {
    tag: "ResolveOutcomeUnknownAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "ResolveOutcomeUnknownAuthority" &&
      authority.workId === payload.workId &&
      authority.executionId === payload.executionId &&
      authority.actionId === payload.actionId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      if (
        context._tag !== "External" ||
        !isHumanOriginatedPrincipal(context.principal)
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "ResolveOutcomeUnknownAction requires an authenticated human principal",
        });
      }
      if (!isOutcomeUnknownDisposition(payload.disposition)) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "invalid OutcomeUnknown disposition",
        });
      }
      const workOpt = yield* dependencies.works.findById(payload.workId);
      if (
        Option.isNone(workOpt) ||
        workOpt.value.projectId !== envelope.projectId
      ) {
        return commandErr({
          _tag: "WorkNotFound",
          workId: payload.workId,
        });
      }
      const executionOpt = yield* dependencies.executions.findById(
        payload.executionId,
      );
      if (
        Option.isNone(executionOpt) ||
        executionOpt.value.projectId !== envelope.projectId ||
        executionOpt.value.workspaceId !== workOpt.value.workspaceId
      ) {
        return commandErr({
          _tag: "ExecutionNotFound",
          executionId: payload.executionId,
        });
      }
      const execution = executionOpt.value;
      if (
        execution.state.status !== "Settled" ||
        execution.state.settlement?._tag !== "OutcomeUnknown"
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "execution is not settled as OutcomeUnknown and cannot be resolved via ResolveOutcomeUnknownAction",
        });
      }
      const invocationRefs =
        execution.state.settlement.reconciliation.invocationRefs;
      if (
        invocationRefs.length === 0 ||
        !invocationRefs.includes(payload.actionId)
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "actionId is not an unresolved invocation of this OutcomeUnknown execution",
        });
      }

      const existingDispositions =
        dependencies.dispositions.findByExecution !== undefined
          ? yield* dependencies.dispositions.findByExecution(
              payload.executionId,
            )
          : [];
      const priorForAction = existingDispositions.find(
        (entry) => entry.actionId === payload.actionId,
      );
      if (
        priorForAction !== undefined &&
        priorForAction.disposition !== payload.disposition
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "OutcomeUnknown action was already resolved with a different disposition",
        });
      }
      if (workOpt.value.lifecycle !== "Open" && priorForAction === undefined) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "cannot apply OutcomeUnknown disposition to a non-Open Work",
        });
      }

      const decidedAt = yield* dependencies.clock.now();
      const dispositionId = `oud_${envelope.commandId}`;
      const recorded = yield* dependencies.dispositions.record({
        dispositionId,
        projectId: envelope.projectId,
        workspaceId: workOpt.value.workspaceId,
        workId: payload.workId,
        executionId: payload.executionId,
        actionId: payload.actionId,
        disposition: payload.disposition,
        note: payload.note ?? null,
        decidedAt,
        decidedBy: context.principal,
        commandId: envelope.commandId,
      });

      const resolvedActionIds = new Set<string>(
        existingDispositions.map((entry) => entry.actionId),
      );
      resolvedActionIds.add(recorded.actionId);
      const remainingUnresolvedActionIds = invocationRefs.filter(
        (ref) => !resolvedActionIds.has(ref),
      );

      let workCancelled = false;
      let clearedCurrentWork = false;
      if (
        recorded.disposition === "Abandon" &&
        workOpt.value.lifecycle === "Open" &&
        dependencies.works.cancelIfRevision !== undefined
      ) {
        yield* dependencies.works.cancelIfRevision(
          workOpt.value.workId,
          workOpt.value.revision,
        );
        workCancelled = true;
        if (dependencies.workspaces !== undefined) {
          const workspaceOpt = yield* dependencies.workspaces.findById(
            workOpt.value.workspaceId,
          );
          if (
            Option.isSome(workspaceOpt) &&
            isWorkCurrent(workOpt.value, workspaceOpt.value.currentWorkId)
          ) {
            yield* dependencies.workspaces.clearCurrentWorkIfRevision(
              workspaceOpt.value.workspaceId,
              workspaceOpt.value.revision,
              incrementOrdinal(Revision)(workspaceOpt.value.revision),
            );
            clearedCurrentWork = true;
          }
        }
        if (dependencies.waits !== undefined) {
          yield* dependencies.waits.clear(workOpt.value.workId);
        }
        if (dependencies.blockers !== undefined) {
          yield* dependencies.blockers.supersede(
            workOpt.value.workId,
            workOpt.value.revision,
          );
        }
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "OutcomeUnknownResolved",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.executionId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            dispositionId: recorded.dispositionId,
            workId: recorded.workId,
            executionId: recorded.executionId,
            actionId: recorded.actionId,
            disposition: recorded.disposition,
            note: recorded.note,
            remainingUnresolvedActionIds,
            allActionsResolved: remainingUnresolvedActionIds.length === 0,
            workCancelled,
          },
        },
      ];
      if (workCancelled) {
        events.push({
          projectId: envelope.projectId,
          eventType: "WorkCancelled",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: workOpt.value.workId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workId: workOpt.value.workId,
            workspaceId: workOpt.value.workspaceId,
            revision: workOpt.value.revision,
            reason: "OutcomeUnknownAbandoned",
            clearedCurrentWork,
            executionId: recorded.executionId,
            actionId: recorded.actionId,
            dispositionId: recorded.dispositionId,
          },
        });
      }

      return commandOk({
        events,
        result: {
          dispositionId: recorded.dispositionId,
          workId: recorded.workId,
          executionId: recorded.executionId,
          actionId: recorded.actionId,
          disposition: recorded.disposition,
        },
      });
    }),
});

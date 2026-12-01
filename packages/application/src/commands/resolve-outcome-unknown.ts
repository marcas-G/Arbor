import {
  type ExecutionId,
  isOutcomeUnknownDisposition,
  type OutcomeUnknownDisposition,
  type WorkId,
} from "@arbor/domain";
import type {
  ClockService,
  ExecutionRepositoryService,
  OutcomeUnknownDispositionStoreService,
  PendingDomainEvent,
  WorkRepositoryService,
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
  readonly works: Pick<WorkRepositoryService, "findById">;
  readonly executions: Pick<ExecutionRepositoryService, "findById">;
  readonly dispositions: Pick<OutcomeUnknownDispositionStoreService, "record">;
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
          },
        },
      ];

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

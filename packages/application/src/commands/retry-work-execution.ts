import {
  type CommandId,
  isWorkSealed,
  type ProjectId,
  type WorkId,
  type WorkRevision,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  ClockService,
  ExecutionRepositoryService,
  PendingDomainEvent,
  ReadmissionBlockingSource,
  ReadmissionGateStoreError,
  ReadmissionSourceKind,
  TransactionScope,
  WorkReadmissionGateStoreService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { TransactionPort } from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import { type CommandHandler, withPostCommitEffect } from "../gateway.js";
import {
  emitHumanIntervention,
  isHumanOriginatedPrincipal,
} from "../human-intervention.js";

/** BE-P1-03 / Domain 02 §3: In-place fault recovery command.
 * Clears a durable ReadmissionHold on `(workId, workRevision)` after verifying
 * environment/provider recovery so the scheduler can admit a fresh WorkEpisode
 * at the exact same `(workId, workRevision)` without requiring SteerWork(r + 1). */
export interface RetryWorkExecutionPayload {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly expectedWorkRevision: WorkRevision;
  readonly reason?: string | null;
}

export interface RetryWorkExecutionResult {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly workRevision: WorkRevision;
  readonly clearedSourceKind: ReadmissionSourceKind | null;
  readonly state: "ReadmissionHoldCleared";
}

export interface ClearWorkReadmissionHoldInput {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId;
  readonly workRevision: WorkRevision;
  readonly clearedByCommandId: CommandId;
  readonly clearedAt: string;
  readonly reason: string | null;
}

export interface RetryWorkExecutionDependencies {
  readonly works: Pick<WorkRepositoryService, "findById">;
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly executions: Pick<
    ExecutionRepositoryService,
    "findActiveMainByWorkspace"
  >;
  readonly readmissionGate: Pick<
    WorkReadmissionGateStoreService,
    "hasBlockingSource"
  > & {
    readonly clearHold: (
      input: ClearWorkReadmissionHoldInput,
    ) => Effect.Effect<void, ReadmissionGateStoreError, TransactionScope>;
  };
  readonly verifyEnvironmentRecovered?: (input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly workId: WorkId;
    readonly workRevision: WorkRevision;
    readonly blockingSource: ReadmissionBlockingSource;
  }) => Effect.Effect<
    { readonly ok: true } | { readonly ok: false; readonly reason: string }
  >;
  readonly wake?: (input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly workId: WorkId;
    readonly workRevision: WorkRevision;
  }) => Effect.Effect<void>;
  readonly clock?: Pick<ClockService, "now">;
}

interface PreparedRetryRecoveryCheck {
  readonly blockingSource: ReadmissionBlockingSource;
  readonly check:
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: string };
}

export const makeRetryWorkExecutionHandler = (
  dependencies: RetryWorkExecutionDependencies,
): CommandHandler<RetryWorkExecutionPayload, RetryWorkExecutionResult> => ({
  commandType: "RetryWorkExecution",
  schemaVersion: "1",
  authority: {
    tag: "SteerWorkAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "SteerWorkAuthority" &&
      authority.targetWorkspaceId === payload.workspaceId &&
      authority.workId === payload.workId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  prepare: (envelope, context) =>
    Effect.gen(function* () {
      if (
        dependencies.verifyEnvironmentRecovered === undefined ||
        context._tag !== "External" ||
        !isHumanOriginatedPrincipal(context.principal)
      ) {
        return undefined;
      }
      const txOpt = yield* Effect.serviceOption(TransactionPort);
      if (Option.isNone(txOpt)) {
        return undefined;
      }
      const payload = envelope.payload;
      const blockingSource = yield* txOpt.value.transact(
        Effect.gen(function* () {
          const workOpt = yield* dependencies.works.findById(payload.workId);
          if (
            Option.isNone(workOpt) ||
            workOpt.value.projectId !== envelope.projectId ||
            workOpt.value.workspaceId !== payload.workspaceId ||
            isWorkSealed(workOpt.value) ||
            workOpt.value.lifecycle !== "Open" ||
            workOpt.value.revision !== payload.expectedWorkRevision
          ) {
            return undefined;
          }
          const workspaceOpt = yield* dependencies.workspaces.findById(
            payload.workspaceId,
          );
          if (
            Option.isNone(workspaceOpt) ||
            workspaceOpt.value.projectId !== envelope.projectId ||
            workspaceOpt.value.lifecycle !== "Active"
          ) {
            return undefined;
          }
          const activeMain =
            yield* dependencies.executions.findActiveMainByWorkspace(
              payload.workspaceId,
            );
          if (Option.isSome(activeMain)) {
            return undefined;
          }
          const holdOpt = yield* dependencies.readmissionGate.hasBlockingSource(
            {
              projectId: envelope.projectId,
              workspaceId: payload.workspaceId,
              workId: workOpt.value.workId,
              workRevision: workOpt.value.revision,
            },
          );
          if (
            Option.isNone(holdOpt) ||
            holdOpt.value.sourceKind === "OutcomeUnknownSettlement"
          ) {
            return undefined;
          }
          return holdOpt.value;
        }),
      );
      if (blockingSource === undefined) {
        return undefined;
      }
      const check = yield* dependencies.verifyEnvironmentRecovered({
        projectId: envelope.projectId,
        workspaceId: payload.workspaceId,
        workId: payload.workId,
        workRevision: payload.expectedWorkRevision,
        blockingSource,
      });
      return {
        blockingSource,
        check,
      } satisfies PreparedRetryRecoveryCheck;
    }),
  execute: (envelope, context, prepared) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      if (
        context._tag !== "External" ||
        !isHumanOriginatedPrincipal(context.principal)
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason:
            "RetryWorkExecution requires an authenticated human principal",
        });
      }

      const workOpt = yield* dependencies.works.findById(payload.workId);
      if (
        Option.isNone(workOpt) ||
        workOpt.value.projectId !== envelope.projectId ||
        workOpt.value.workspaceId !== payload.workspaceId
      ) {
        return commandErr({
          _tag: "WorkNotFound",
          workId: payload.workId,
        });
      }
      const work = workOpt.value;
      if (isWorkSealed(work)) {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Work",
          lifecycle: "SealedReadOnly",
        });
      }
      if (work.lifecycle !== "Open") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Work",
          lifecycle: work.lifecycle,
        });
      }
      if (work.revision !== payload.expectedWorkRevision) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.expectedWorkRevision,
          actual: work.revision,
        });
      }

      const workspaceOpt = yield* dependencies.workspaces.findById(
        payload.workspaceId,
      );
      if (
        Option.isNone(workspaceOpt) ||
        workspaceOpt.value.projectId !== envelope.projectId
      ) {
        return commandErr({
          _tag: "WorkspaceNotFound",
          workspaceId: payload.workspaceId,
        });
      }
      if (workspaceOpt.value.lifecycle !== "Active") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Workspace",
          lifecycle: workspaceOpt.value.lifecycle,
        });
      }

      const activeMain =
        yield* dependencies.executions.findActiveMainByWorkspace(
          payload.workspaceId,
        );
      if (Option.isSome(activeMain)) {
        return commandErr({
          _tag: "ActiveExecutionConflict",
          workspaceId: payload.workspaceId,
        });
      }

      const holdOpt = yield* dependencies.readmissionGate.hasBlockingSource({
        projectId: envelope.projectId,
        workspaceId: payload.workspaceId,
        workId: work.workId,
        workRevision: work.revision,
      });

      const clearedAt =
        dependencies.clock !== undefined
          ? yield* dependencies.clock.now()
          : envelope.issuedAt;

      let clearedSourceKind: ReadmissionSourceKind | null = null;
      if (Option.isSome(holdOpt)) {
        const blockingSource = holdOpt.value;
        if (blockingSource.sourceKind === "OutcomeUnknownSettlement") {
          return commandErr({
            _tag: "AuthorityDenied",
            reason:
              "OutcomeUnknown must be resolved via ResolveOutcomeUnknownAction before retrying execution",
          });
        }
        if (dependencies.verifyEnvironmentRecovered !== undefined) {
          const preparedCheck = prepared as
            | PreparedRetryRecoveryCheck
            | undefined;
          const check =
            preparedCheck !== undefined &&
            JSON.stringify(preparedCheck.blockingSource) ===
              JSON.stringify(blockingSource)
              ? preparedCheck.check
              : yield* dependencies.verifyEnvironmentRecovered({
                  projectId: envelope.projectId,
                  workspaceId: payload.workspaceId,
                  workId: work.workId,
                  workRevision: work.revision,
                  blockingSource,
                });
          if (!check.ok) {
            return commandErr({
              _tag: "AuthorityDenied",
              reason: `environment recovery check failed: ${check.reason}`,
            });
          }
        }
        yield* dependencies.readmissionGate.clearHold({
          projectId: envelope.projectId,
          workspaceId: payload.workspaceId,
          workId: work.workId,
          workRevision: work.revision,
          clearedByCommandId: envelope.commandId,
          clearedAt,
          reason: payload.reason ?? null,
        });
        clearedSourceKind = blockingSource.sourceKind;
      }

      const events: PendingDomainEvent[] = [
        emitHumanIntervention({
          projectId: envelope.projectId,
          commandId: envelope.commandId,
          actor: envelope.actor,
          targetWorkspaceId: payload.workspaceId,
          summaryRef:
            payload.reason ??
            `retry-work-execution:${work.workId}:${work.revision}:${clearedSourceKind ?? "none"}`,
          occurredAt: clearedAt,
          kind: "Steer",
        }),
      ];

      const outcome = {
        result: {
          workId: work.workId,
          workspaceId: payload.workspaceId,
          workRevision: work.revision,
          clearedSourceKind,
          state: "ReadmissionHoldCleared" as const,
        },
        events,
      };
      if (dependencies.wake !== undefined) {
        const wake = dependencies.wake;
        withPostCommitEffect(
          outcome,
          wake({
            projectId: envelope.projectId,
            workspaceId: payload.workspaceId,
            workId: work.workId,
            workRevision: work.revision,
          }),
        );
      }
      return commandOk(outcome);
    }),
});

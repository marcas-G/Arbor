import { classifyWorkspaceRun } from "@arbor/application";
import type {
  CommandSubmissionContext,
  Execution,
  ExecutionSettlement,
  WorkId,
  WorkspacePermissionMode,
} from "@arbor/domain";
import {
  conversationResponseEpisode,
  executionEpisode,
  providerTurnInferenceId,
  turnBudgetHandoffSettlement,
  workEpisode,
} from "@arbor/domain";
import type { ModelOutput } from "@arbor/model-context";
import type {
  AgentLoopStepFence,
  AgentLoopStepRecord,
  AgentLoopStepStoreService,
  BoundedObservation,
  SessionRepositoryService,
  TransactionPortService,
} from "@arbor/ports";
import { sessionCausalBindingForWork } from "@arbor/ports";
import { Effect } from "effect";
import { MAX_TURNS, sessionFence } from "./agent-loop-policy.js";
import type { AgentLoopStepCompletionError } from "./decision/errors.js";
import type { AgentLoopQualificationProbe } from "./qualification-probe.js";

export interface AgentLoopStepCompletionDependencies {
  readonly input: {
    readonly execution: Execution;
    readonly context: CommandSubmissionContext;
  };
  readonly decodedOutput: ModelOutput;
  readonly observations: ReadonlyArray<{
    readonly source: "Runtime" | "Tool";
    readonly observation: BoundedObservation;
  }>;
  readonly conversation: boolean;
  readonly effectivePermissionMode?: WorkspacePermissionMode;
  readonly turnPurpose?: string;
  readonly initiatedOpenWorkId?: WorkId;
  readonly hasActiveOpenWork?: boolean;
  readonly hasToolProgress?: boolean;
  /** V3.1-D4: True while an InboxEpisode carries an unhandled child Deliver
   * envelope; prevents silent text-only settlement on turn 0 without review. */
  readonly deliverInboxPending?: boolean;
  readonly turn: number;
  readonly maxTurns?: number;
  readonly currentLoopStep?: AgentLoopStepRecord;
  readonly loopSteps?: AgentLoopStepStoreService;
  readonly loopStepFence?: AgentLoopStepFence;
  readonly tx: TransactionPortService;
  readonly sessions: SessionRepositoryService;
  readonly now: () => Effect.Effect<string>;
  readonly qualificationProbe?: AgentLoopQualificationProbe;
}

export const WORK_CONTINUATION_NUDGE_KIND = "work_continuation_nudge" as const;

export const WORK_CONTINUATION_NUDGE_OBSERVATION: BoundedObservation = {
  text:
    "Work is still Open; text-only output does not settle a Work. " +
    "Continue executing tools to make concrete progress, run verification, " +
    "or explicitly call claim_completion, wait, or escalate if the Work is complete or blocked.",
  truncated: false,
};

export const DELIVER_INBOX_NUDGE_KIND = "deliver_inbox_nudge" as const;

export const DELIVER_INBOX_NUDGE_OBSERVATION: BoundedObservation = {
  text:
    "A verified child delivery is awaiting parent review; text-only output does not integrate or reject it. " +
    "Call review_delivery (Accept or Rework), merge_child, or guide_child before ending this turn.",
  truncated: false,
};

export type AgentLoopStepCompletion =
  | { readonly _tag: "Continue" }
  | { readonly _tag: "Settle"; readonly settlement: ExecutionSettlement };

/**
 * Commits post-action observations and advances the durable loop-step state.
 * It is the sole owner of the `ActionsInProgress -> StepEffectsCommitted ->
 * NextStepReady|SettlementProposed` progression. E09: store, session and
 * transaction failures propagate as their narrow union; the driver folds
 * once at its ExecutionDriverError boundary.
 */
export const completeAgentLoopStep = (
  dependencies: AgentLoopStepCompletionDependencies,
): Effect.Effect<AgentLoopStepCompletion, AgentLoopStepCompletionError> => {
  const {
    input,
    decodedOutput,
    observations,
    conversation,
    turn,
    loopSteps,
    loopStepFence,
    tx,
    sessions,
    now,
    qualificationProbe,
  } = dependencies;

  return Effect.gen(function* () {
    let currentLoopStep = dependencies.currentLoopStep;
    const workBinding = workEpisode(input.execution);
    const causalBinding =
      workBinding === null
        ? undefined
        : sessionCausalBindingForWork({
            projectId: input.execution.projectId,
            workspaceId: input.execution.workspaceId,
            workId: workBinding.workId,
            executionId: input.execution.executionId,
            causedByRef:
              currentLoopStep === undefined
                ? null
                : String(currentLoopStep.providerTurnId),
          });
    for (const entry of observations) {
      yield* tx.transact(
        sessions.appendEntry(
          input.execution.sessionId,
          { entryKind: "Observation", payload: entry },
          input.context._tag === "ExecutionOrigin"
            ? sessionFence(input.execution.executionId, input.context)
            : undefined,
          causalBinding,
        ),
      );
    }

    if (
      currentLoopStep !== undefined &&
      loopSteps !== undefined &&
      loopStepFence !== undefined &&
      currentLoopStep.state === "ActionsInProgress" &&
      currentLoopStep.nextActionIndex >= decodedOutput.toolInvocations.length
    ) {
      const actionsCompleteStep = currentLoopStep;
      if (qualificationProbe !== undefined) {
        yield* Effect.promise(() =>
          qualificationProbe({
            boundary: "AH11BeforeStepEffectsCommit",
            providerTurnId: actionsCompleteStep.providerTurnId,
            executionId: input.execution.executionId,
          }),
        );
      }
      currentLoopStep = yield* tx.transact(
        loopSteps.transition(
          {
            identity: actionsCompleteStep.identity,
            expectedRevision: actionsCompleteStep.revision,
            expectedState: "ActionsInProgress",
            next: {
              ...actionsCompleteStep,
              state: "StepEffectsCommitted",
              revision: actionsCompleteStep.revision + 1,
              updatedAt: yield* now(),
            },
          },
          loopStepFence,
        ),
      );
      if (qualificationProbe !== undefined) {
        yield* Effect.promise(() =>
          qualificationProbe({
            boundary: "AH11AfterStepEffectsCommit",
            providerTurnId: actionsCompleteStep.providerTurnId,
            executionId: input.execution.executionId,
          }),
        );
      }
    }

    const proposeStepSettlement = (settlement: ExecutionSettlement) =>
      Effect.gen(function* () {
        if (
          currentLoopStep !== undefined &&
          loopSteps !== undefined &&
          loopStepFence !== undefined &&
          currentLoopStep.state === "StepEffectsCommitted"
        ) {
          yield* tx.transact(
            loopSteps.transition(
              {
                identity: currentLoopStep.identity,
                expectedRevision: currentLoopStep.revision,
                expectedState: "StepEffectsCommitted",
                next: {
                  ...currentLoopStep,
                  state: "SettlementProposed",
                  settlement,
                  revision: currentLoopStep.revision + 1,
                  updatedAt: yield* now(),
                },
              },
              loopStepFence,
            ),
          );
        }
        return { _tag: "Settle" as const, settlement };
      });

    if (
      dependencies.turnPurpose === "ExecutionBoundSpecialist" &&
      decodedOutput.toolInvocations.length === 0 &&
      decodedOutput.text.trim().length > 0
    ) {
      return yield* proposeStepSettlement({
        _tag: "Completed",
        result: {
          _tag: "SubagentCompleted",
          executionId: input.execution.executionId,
        },
      });
    }

    const runPolicy = classifyWorkspaceRun({
      execution: input.execution,
      conversation,
      ...(dependencies.initiatedOpenWorkId === undefined
        ? {}
        : { initiatedOpenWorkId: dependencies.initiatedOpenWorkId }),
      ...(dependencies.hasActiveOpenWork === undefined
        ? {}
        : { hasActiveOpenWork: dependencies.hasActiveOpenWork }),
      ...(dependencies.hasToolProgress === true ||
      decodedOutput.toolInvocations.length > 0
        ? { hasToolProgress: true }
        : {}),
    });

    // A claimed human message always settles on its first text-only answer
    // (even if it initiated an Open Work earlier in the turn) so the human
    // receives their reply and ExecutionScheduler admits the WorkEpisode.
    if (
      runPolicy.mode === "Conversational" &&
      runPolicy.settleOnTextOnly &&
      conversation &&
      decodedOutput.toolInvocations.length === 0 &&
      decodedOutput.text.trim().length > 0
    ) {
      const episode = conversationResponseEpisode(input.execution);
      if (episode === null) {
        return {
          _tag: "Settle",
          settlement: {
            _tag: "Failed",
            failure: {
              _tag: "ExecutionFailure",
              reason: "conversation response lacks exact episode binding",
            },
          },
        };
      }
      return yield* proposeStepSettlement({
        _tag: "Completed",
        result: {
          _tag: "ConversationResponseProduced",
          messageId: episode.messageId,
        },
      });
    }

    const episode = executionEpisode(input.execution);
    if (
      episode?._tag === "InboxEpisode" &&
      dependencies.deliverInboxPending === true &&
      decodedOutput.toolInvocations.length === 0 &&
      turn === 0
    ) {
      yield* tx.transact(
        sessions.appendEntry(
          input.execution.sessionId,
          {
            entryKind: "Observation",
            payload: {
              source: "Runtime",
              kind: DELIVER_INBOX_NUDGE_KIND,
              observation: DELIVER_INBOX_NUDGE_OBSERVATION,
            },
          },
          input.context._tag === "ExecutionOrigin"
            ? sessionFence(input.execution.executionId, input.context)
            : undefined,
          causalBinding,
        ),
      );
      if (
        currentLoopStep !== undefined &&
        loopSteps !== undefined &&
        loopStepFence !== undefined &&
        currentLoopStep.state === "StepEffectsCommitted"
      ) {
        yield* tx.transact(
          loopSteps.transition(
            {
              identity: currentLoopStep.identity,
              expectedRevision: currentLoopStep.revision,
              expectedState: "StepEffectsCommitted",
              next: {
                ...currentLoopStep,
                state: "NextStepReady",
                revision: currentLoopStep.revision + 1,
                updatedAt: yield* now(),
              },
            },
            loopStepFence,
          ),
        );
      }
      return { _tag: "Continue" };
    }
    if (
      runPolicy.mode === "Conversational" &&
      runPolicy.settleOnTextOnly &&
      episode?._tag === "InboxEpisode" &&
      decodedOutput.toolInvocations.length === 0 &&
      decodedOutput.text.trim().length > 0
    ) {
      return yield* proposeStepSettlement({
        _tag: "Completed",
        result: {
          _tag: "InboxInputHandled",
          entryKey: episode.entryKey,
        },
      });
    }

    if (
      dependencies.effectivePermissionMode === "Plan" &&
      dependencies.turnPurpose !== "Verifier" &&
      dependencies.turnPurpose !== "ExecutionBoundSpecialist" &&
      runPolicy.mode === "GoalDirected" &&
      decodedOutput.toolInvocations.length === 0 &&
      decodedOutput.text.trim().length > 0
    ) {
      return yield* proposeStepSettlement({
        _tag: "Completed",
        result: {
          _tag: "Yielded",
          reason:
            "Plan ready for review (Workspace is in Plan mode; approve to switch to Ask/Bypass and execute)",
          waitSpec: {
            mode: "Any",
            conditions: [{ _tag: "Manual" }],
          },
        },
      });
    }

    if (
      runPolicy.mode === "GoalDirected" &&
      runPolicy.nudgeOnTextOnly &&
      decodedOutput.toolInvocations.length === 0
    ) {
      yield* tx.transact(
        sessions.appendEntry(
          input.execution.sessionId,
          {
            entryKind: "Observation",
            payload: {
              source: "Runtime",
              kind: WORK_CONTINUATION_NUDGE_KIND,
              observation: WORK_CONTINUATION_NUDGE_OBSERVATION,
            },
          },
          input.context._tag === "ExecutionOrigin"
            ? sessionFence(input.execution.executionId, input.context)
            : undefined,
          causalBinding,
        ),
      );
    }

    const effectiveMaxTurns = dependencies.maxTurns ?? MAX_TURNS;
    if (
      runPolicy.handoffOnTurnBudgetExhausted &&
      turn + 1 >= effectiveMaxTurns
    ) {
      const settlement = turnBudgetHandoffSettlement();
      if (
        currentLoopStep !== undefined &&
        loopSteps !== undefined &&
        loopStepFence !== undefined &&
        currentLoopStep.state === "StepEffectsCommitted"
      ) {
        yield* tx.transact(
          loopSteps.transition(
            {
              identity: currentLoopStep.identity,
              expectedRevision: currentLoopStep.revision,
              expectedState: "StepEffectsCommitted",
              next: {
                ...currentLoopStep,
                state: "SettlementProposed",
                settlement,
                revision: currentLoopStep.revision + 1,
                updatedAt: yield* now(),
              },
            },
            loopStepFence,
          ),
        );
      }
      return { _tag: "Settle", settlement };
    }

    if (
      turn + 1 < effectiveMaxTurns &&
      currentLoopStep !== undefined &&
      loopSteps !== undefined &&
      loopStepFence !== undefined &&
      currentLoopStep.state === "StepEffectsCommitted"
    ) {
      const predecessor = currentLoopStep;
      const successorIdentity = {
        executionId: input.execution.executionId,
        logicalStepNo: turn + 1,
        repairAttempt: 0,
      } as const;
      const successorProviderTurnId = providerTurnInferenceId(
        input.execution.executionId,
        turn + 1,
      );
      yield* tx.transact(
        Effect.gen(function* () {
          yield* loopSteps.transition(
            {
              identity: predecessor.identity,
              expectedRevision: predecessor.revision,
              expectedState: "StepEffectsCommitted",
              next: {
                ...predecessor,
                state: "NextStepReady",
                successor: {
                  ...successorIdentity,
                  providerTurnId: successorProviderTurnId,
                },
                nextStepReason: "Continue",
                revision: predecessor.revision + 1,
                updatedAt: yield* now(),
              },
            },
            loopStepFence,
          );
          yield* loopSteps.ensureSuccessor(
            predecessor.identity,
            {
              identity: successorIdentity,
              predecessor: predecessor.identity,
              providerTurnId: successorProviderTurnId,
              state: "Prepared",
              nextActionIndex: 0,
              revision: 0,
              updatedAt: yield* now(),
            },
            loopStepFence,
          );
        }),
      );
    }

    return { _tag: "Continue" };
  });
};

import { workEpisode } from "@arbor/domain";
import type {
  AgentLoopStepActionRecord,
  BoundedObservation,
} from "@arbor/ports";
import {
  SandboxPolicyDecisionStore,
  SandboxProviderUnavailableStore,
  sessionCausalBindingForWork,
  sha256Hex,
} from "@arbor/ports";
import { Effect } from "effect";
import {
  actionRejectionObservation,
  isLeaseFencingRejected,
} from "./agent-loop-actions/action-errors.js";
import {
  consumeAuthorizedApprovalIfNeeded,
  ensureLoopStepAction,
  markDecisionStaleAndPrepareSuccessor,
} from "./agent-loop-actions/action-helpers.js";
import { makeBlockedSettlement } from "./agent-loop-actions/blocked-settlement.js";
import { verifyCommittedStep } from "./agent-loop-actions/committed-step.js";
import type { AgentLoopActionPhaseError } from "./agent-loop-actions/errors.js";
import {
  type ExecutableActionResult,
  executeExecutableAction,
} from "./agent-loop-actions/executable.js";
import { makeActionLedger } from "./agent-loop-actions/ledger.js";
import {
  type ParallelBatchMutableState,
  tryExecuteParallelBatch,
} from "./agent-loop-actions/parallel-batch.js";
import type {
  AgentLoopActionDependencies,
  AgentLoopActionOutcome,
} from "./agent-loop-actions/types.js";
import {
  MAX_TURNS,
  safetyStop,
  stopRequestedSettlement,
} from "./agent-loop-policy.js";
import { classifyToolRoute } from "./control.js";
import type {
  AgentAction,
  AgentActionOutcome,
  ControlToolInvocation,
} from "./control-types.js";
import { checkFreshness, requirementForAction } from "./freshness.js";
import {
  agentActionSafetyFingerprint,
  isDurableSuccessfulActionProgress,
  isMutatingSuccessfulActionProgress,
} from "./safety-identity.js";

export { makeBlockedSettlement } from "./agent-loop-actions/blocked-settlement.js";
export type {
  ActionLedgerError,
  AgentLoopActionPhaseError,
  BlockedSettlementError,
  CommittedStepVerificationError,
  ExecutableActionError,
} from "./agent-loop-actions/errors.js";
export { foldAgentLoopActionPhaseError } from "./agent-loop-actions/errors.js";
export type {
  AgentLoopActionDependencies,
  AgentLoopActionOutcome,
  ReconciliationEscalationRecorderError,
} from "./agent-loop-actions/types.js";
export {
  recoveryBindingIdentityFor,
  recoveryBindingPolicyRevisionsFor,
} from "./recovery-binding-source.js";
export { verifySandboxUnavailableStepActionResume } from "./sandbox-unavailable-recovery.js";

const collectFailedExecutableActionIndexes = (
  persistedActions: ReadonlyArray<AgentLoopStepActionRecord>,
): Set<number> => {
  const failed = new Set<number>();
  for (const action of persistedActions) {
    if (action.routeKind !== "Executable") continue;
    if (
      action.state === "TerminalRejected" ||
      action.state === "ReconciliationPending"
    ) {
      failed.add(action.actionIndex);
      continue;
    }
    if (action.state === "Applied") {
      const status =
        typeof action.disposition === "object" &&
        action.disposition !== null &&
        "status" in action.disposition
          ? (action.disposition as { readonly status?: unknown }).status
          : undefined;
      if (typeof status === "string" && status !== "Succeeded") {
        failed.add(action.actionIndex);
      }
    }
  }
  return failed;
};

const notifyControlActionFinished = (
  dependencies: AgentLoopActionDependencies,
  invocation: { readonly callRef: string; readonly toolName: string },
  ok: boolean,
  startedAtMs: number,
): void => {
  try {
    dependencies.onActionFinished?.({
      executionId: dependencies.input.execution.executionId,
      providerTurnId: dependencies.preparedTurn.manifest.providerTurnId,
      ...(invocation.callRef.length > 0 ? { callRef: invocation.callRef } : {}),
      toolName: invocation.toolName,
      ok,
      durationMs: Math.max(0, Date.now() - startedAtMs),
    });
  } catch {
    // Presentation-only callback must never affect execution semantics.
  }
};

const controlObservationMetadata = (
  outcome: Extract<AgentActionOutcome, { readonly _tag: "Observation" }>,
) => ({
  ...(outcome.status === undefined ? {} : { status: outcome.status }),
  ...(outcome.disposition === undefined
    ? {}
    : { disposition: outcome.disposition }),
  ...(outcome.resultRef === undefined ? {} : { resultRef: outcome.resultRef }),
  ...(outcome.invocationId === undefined
    ? {}
    : { invocationId: outcome.invocationId }),
  ...(outcome.reconciliationFactRef === undefined
    ? {}
    : { reconciliationFactRef: outcome.reconciliationFactRef }),
  ...(outcome.terminalDenial === undefined
    ? {}
    : { terminalDenial: outcome.terminalDenial }),
});

const buildControlHandleInput = (
  dependencies: AgentLoopActionDependencies,
  action: AgentAction,
  invocation: ControlToolInvocation["invocation"],
  loopAction: AgentLoopStepActionRecord | undefined,
  authorization: {
    readonly _tag: "Authorized";
    readonly assignWorkEvidence?: import("@arbor/ports").AssignWorkControlAuthorizationEvidence;
    readonly assignWorkReplay?: boolean;
    readonly assignWorkCommandReplay?: {
      readonly commandId: import("@arbor/domain").CommandId;
      readonly approvalId: string;
      readonly approvalRevision: number;
      readonly consumedRevision: number;
    };
  },
) => ({
  action,
  invocation,
  execution: dependencies.input.execution,
  context: dependencies.input.context,
  ...(loopAction === undefined
    ? {}
    : {
        logicalActionId: loopAction.logicalActionId,
        actionContext: {
          identity: loopAction.identity,
          actionIndex: loopAction.actionIndex,
          providerTurnId: dependencies.preparedTurn.manifest.providerTurnId,
          callRef: invocation.callRef,
          contextEpoch: dependencies.preparedTurn.manifest.contextEpoch,
        },
        ...(dependencies.loopStepFence === undefined
          ? {}
          : { loopStepFence: dependencies.loopStepFence }),
        ...(dependencies.qualificationProbe === undefined
          ? {}
          : { qualificationProbe: dependencies.qualificationProbe }),
      }),
  ...(authorization.assignWorkEvidence === undefined
    ? {}
    : { assignWorkEvidence: authorization.assignWorkEvidence }),
  ...(authorization.assignWorkReplay === true
    ? { assignWorkReplay: true }
    : {}),
  ...(authorization.assignWorkCommandReplay === undefined
    ? {}
    : { assignWorkCommandReplay: authorization.assignWorkCommandReplay }),
});

const buildBlockedSettlementOptions = (
  outcome: Extract<
    AgentActionOutcome,
    { readonly _tag: "BlockedWorkEpisodeRequest" }
  >,
  loopAction: AgentLoopStepActionRecord | undefined,
) => ({
  ...(outcome.blockerCategory === undefined
    ? {}
    : { blockerCategory: outcome.blockerCategory }),
  ...(outcome.triedSummary === undefined
    ? {}
    : { triedSummary: outcome.triedSummary }),
  ...(loopAction === undefined ? {} : { loopAction }),
});

const authorizeControlAction = (
  dependencies: AgentLoopActionDependencies,
  action: AgentAction,
  invocation: ControlToolInvocation["invocation"],
  loopAction: AgentLoopStepActionRecord | undefined,
  current: import("@arbor/model-context").ControlBasis,
) =>
  dependencies.controlAuthorizer === undefined
    ? Effect.succeed({
        _tag: "Authorized" as const,
        authorityRef: "legacy-test-only",
        actionDigest: sha256Hex(JSON.stringify(action)),
        controlBasisDigest: sha256Hex(JSON.stringify(current)),
      })
    : dependencies.controlAuthorizer.authorize({
        action,
        invocation,
        ...(loopAction === undefined
          ? {}
          : { logicalActionId: loopAction.logicalActionId }),
        execution: dependencies.input.execution,
        context: dependencies.input.context,
        controlBasis: current,
      });

/**
 * Owns one decoded turn's action phase. This boundary deliberately includes
 * both executable and control routes because they share the same durable
 * action ledger, idempotency rules, freshness admission, and early-settlement
 * semantics. The driver only consumes the resulting progression state.
 */
export const executeAgentLoopActions = (
  dependencies: AgentLoopActionDependencies,
): Effect.Effect<AgentLoopActionOutcome, AgentLoopActionPhaseError> => {
  const {
    input,
    preparedTurn,
    decodedOutput,
    turn,
    controlRegistry,
    currentControlBasis,
    admit,
    now,
  } = dependencies;

  return Effect.gen(function* () {
    const sandboxUnavailableFacts = yield* Effect.serviceOption(
      SandboxProviderUnavailableStore,
    );
    const sandboxPolicyDecisions = yield* Effect.serviceOption(
      SandboxPolicyDecisionStore,
    );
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
            causedByRef: String(preparedTurn.manifest.providerTurnId),
          });
    const observations: Array<{
      readonly source: "Runtime" | "Tool";
      readonly observation: BoundedObservation;
    }> = [];
    let durableProgress = false;
    let mutatingProgress = false;
    let failedExecutableActionIndexes = new Set<number>();

    // A committed step can advance only after exact ledger verification.
    if (currentLoopStep?.state === "StepEffectsCommitted") {
      const verification = yield* verifyCommittedStep(
        dependencies,
        currentLoopStep,
        sandboxUnavailableFacts,
        sandboxPolicyDecisions,
      );
      return {
        _tag: "Completed",
        loopStep: verification,
        observations,
        durableProgress,
        mutatingProgress,
      };
    }

    if (currentLoopStep !== undefined && dependencies.loopSteps !== undefined) {
      const persistedActions = yield* dependencies.tx.transact(
        dependencies.loopSteps.listActions(currentLoopStep.identity),
      );
      failedExecutableActionIndexes =
        collectFailedExecutableActionIndexes(persistedActions);
    }

    for (
      let actionIndex = 0;
      actionIndex < decodedOutput.toolInvocations.length;
      actionIndex += 1
    ) {
      const batchState: ParallelBatchMutableState = {
        currentLoopStep,
        observations,
        durableProgress,
        mutatingProgress,
        failedExecutableActionIndexes,
      };
      const batchOutcome = yield* tryExecuteParallelBatch(
        dependencies,
        batchState,
        actionIndex,
        causalBinding,
      );
      currentLoopStep = batchState.currentLoopStep;
      durableProgress = batchState.durableProgress;
      mutatingProgress = batchState.mutatingProgress;
      if (batchOutcome._tag === "Continue") {
        actionIndex = batchOutcome.nextIndex - 1;
        continue;
      }
      if (batchOutcome._tag !== "FallbackSequential") {
        return batchOutcome;
      }
      const invocation = decodedOutput.toolInvocations[actionIndex];
      if (invocation === undefined) continue;
      const classification = classifyToolRoute(
        preparedTurn.toolRoutes,
        controlRegistry,
        invocation.toolName,
      );
      if (
        classification._tag === "Invalid" &&
        classification.reason !== "UnknownTool"
      ) {
        return {
          _tag: "Settle",
          settlement: safetyStop(classification.reason),
        };
      }
      const unknownTool =
        classification._tag === "Invalid" &&
        classification.reason === "UnknownTool";
      const staleRegistration = classification._tag === "Stale";
      const route: { readonly _tag: "Control" | "Executable" } =
        classification._tag === "Stale"
          ? ({ _tag: classification.route } as const)
          : classification._tag === "Invalid"
            ? ({ _tag: "Control" } as const)
            : classification;

      const stepActionResult = yield* ensureLoopStepAction(
        dependencies,
        currentLoopStep,
        actionIndex,
        invocation,
        route,
      );
      if (stepActionResult._tag === "Skip") continue;
      let loopAction: AgentLoopStepActionRecord | undefined =
        stepActionResult.loopAction;

      const ledger = makeActionLedger(
        dependencies,
        {
          get currentLoopStep() {
            return currentLoopStep;
          },
          set currentLoopStep(value) {
            currentLoopStep = value;
          },
          get loopAction() {
            return loopAction;
          },
          set loopAction(value) {
            loopAction = value;
          },
        },
        invocation,
        actionIndex,
        route,
        causalBinding,
      );
      const {
        appendTerminalResult,
        persistActionSettlement,
        persistActionRejection,
        persistActionObservation,
      } = ledger;

      const activityDecision = yield* admit(
        {
          _tag: "ToolInvocation",
          fingerprint: agentActionSafetyFingerprint(
            route._tag,
            invocation.toolName,
            invocation.argumentsJson,
          ),
        },
        { chainDepth: 1, observedAt: yield* now() },
      );
      if (staleRegistration) {
        const settlement = safetyStop("StaleToolRegistration");
        yield* persistActionRejection(settlement, "StaleToolRegistration");
        return { _tag: "Settle", settlement };
      }
      if (activityDecision === "Stop") {
        const stopRequested = stopRequestedSettlement(input.execution);
        const settlement = stopRequested ?? safetyStop("RuntimeSafetyStop");
        yield* persistActionRejection(
          settlement,
          stopRequested === undefined
            ? "RuntimeSafetyStop"
            : "ExecutionStopping",
          "Interrupted",
        );
        return {
          _tag: "Settle",
          settlement,
        };
      }

      if (unknownTool) {
        const observation: BoundedObservation = {
          text: JSON.stringify({
            code: "unknown_tool",
            toolName: invocation.toolName,
            reason: `Tool "${invocation.toolName}" is not available in this turn.`,
            availableTools: preparedTurn.toolRoutes.map((entry) => entry.name),
            correction:
              "Choose one of the available tools listed in availableTools and try again.",
          }),
          truncated: false,
        };
        const persisted = yield* persistActionObservation(
          "Runtime",
          observation,
          { status: "Failed", disposition: "ModelCorrectable:UnknownTool" },
        );
        if (!persisted) {
          observations.push({ source: "Runtime", observation });
        }
        continue;
      }

      if (route._tag === "Executable") {
        const result: ExecutableActionResult = yield* executeExecutableAction(
          dependencies,
          invocation,
          actionIndex,
          currentLoopStep,
          loopAction,
          observations,
          durableProgress,
          ledger,
        );
        if (result._tag !== "Continue") return result;
        durableProgress = result.durableProgress;
        mutatingProgress = mutatingProgress || result.mutatingProgress;
        if (result.actionFailed) {
          failedExecutableActionIndexes.add(actionIndex);
        }
        continue;
      }

      const decodedAction = yield* Effect.match(
        controlRegistry.decode(invocation),
        {
          onFailure: (cause) => ({ ok: false as const, cause }),
          onSuccess: (value) => ({ ok: true as const, value }),
        },
      );
      if (!decodedAction.ok) {
        if (decodedAction.cause._tag === "InvalidControlArguments") {
          const disposition =
            "ModelCorrectable:InvalidControlArguments" as const;
          const observation = {
            text: JSON.stringify({
              code: "invalid_control_arguments",
              toolName: decodedAction.cause.toolName,
              reason: decodedAction.cause.reason,
              correction:
                "Correct the arguments for this control action and try again with a new tool call.",
            }),
            truncated: false,
          };
          const persisted = yield* persistActionObservation(
            "Runtime",
            observation,
            { status: "Failed", disposition },
          );
          if (!persisted) {
            observations.push({ source: "Runtime", observation });
          }
          continue;
        }
        const settlement = safetyStop(
          `ControlToolDecodeFailed:${decodedAction.cause._tag}`,
        );
        yield* persistActionRejection(settlement, "DecodeRejected");
        return {
          _tag: "Settle",
          settlement,
        };
      }

      const priorExecutableActionFailed = Array.from(
        failedExecutableActionIndexes,
      ).some((failedIndex) => failedIndex < actionIndex);
      if (
        priorExecutableActionFailed &&
        decodedAction.value.action._tag === "ClaimCompletion"
      ) {
        const observation: BoundedObservation = {
          text: JSON.stringify({
            code: "prior_action_failed_in_turn",
            toolName: invocation.toolName,
            reason:
              "Cannot claim_completion in the same turn after an earlier executable action failed. Inspect the earlier failure, fix it, and verify before claiming completion.",
          }),
          truncated: false,
        };
        const persisted = yield* persistActionObservation(
          "Runtime",
          observation,
          {
            status: "Failed",
            disposition: "ModelCorrectable:PriorExecutableActionFailed",
          },
        );
        if (!persisted) {
          observations.push({ source: "Runtime", observation });
        }
        continue;
      }

      const current = yield* currentControlBasis();
      const freshness = checkFreshness(
        preparedTurn.manifest.controlBasis,
        current,
        requirementForAction(decodedAction.value.action),
      );
      if (freshness !== null) {
        const effectiveMaxTurns = dependencies.maxTurns ?? MAX_TURNS;
        if (turn + 1 < effectiveMaxTurns) {
          yield* markDecisionStaleAndPrepareSuccessor(
            dependencies,
            currentLoopStep,
            loopAction,
            actionIndex,
            invocation,
            route,
            appendTerminalResult,
          );
        }
        return { _tag: "DecisionStale" };
      }

      const authorization = yield* authorizeControlAction(
        dependencies,
        decodedAction.value.action,
        invocation,
        loopAction,
        current,
      );
      if (authorization._tag === "ApprovalRequired") {
        return {
          _tag: "ApprovalRequired",
          approvalId: authorization.approvalId,
          revision: authorization.revision,
        };
      }
      if (authorization._tag === "RecoveryBlocked") {
        return { _tag: "RecoveryBlocked" };
      }
      if (authorization._tag === "Denied") {
        const observation = {
          text: JSON.stringify({
            code: "control_action_denied",
            reason: authorization.reason,
            correction: "RequestHumanApprovalOrChooseAlternative",
          }),
          truncated: false,
        };
        const persisted = yield* persistActionObservation(
          "Runtime",
          observation,
          { status: "Denied", disposition: "AuthorizationDenied" },
        );
        if (!persisted) observations.push({ source: "Runtime", observation });
        // Authorization denial is a durable, corrective outcome, not
        // successful progress for D2/D4.
        continue;
      }

      const controlStartedAtMs = Date.now();
      const handled = yield* Effect.match(
        controlRegistry.handle(
          buildControlHandleInput(
            dependencies,
            decodedAction.value.action,
            invocation,
            loopAction,
            authorization,
          ),
        ),
        {
          onFailure: (cause) => ({ ok: false as const, cause }),
          onSuccess: (outcome) => ({ ok: true as const, outcome }),
        },
      );
      notifyControlActionFinished(
        dependencies,
        invocation,
        handled.ok &&
          (handled.outcome._tag === "Settle" ||
            handled.outcome._tag === "Observation"),
        controlStartedAtMs,
      );
      if (!handled.ok) {
        if (handled.cause._tag === "AgentActionRecoveryBlocked") {
          return { _tag: "RecoveryBlocked" };
        }
        if (
          handled.cause._tag === "AgentActionOperationalFailure" &&
          isLeaseFencingRejected(handled.cause.cause)
        ) {
          return yield* Effect.fail(handled.cause.cause);
        }
        if (handled.cause._tag === "AgentActionRejected") {
          const disposition = `ModelUsable:${handled.cause.code}`;
          const observation = actionRejectionObservation(handled.cause);
          const persisted = yield* persistActionObservation(
            "Runtime",
            observation,
            { status: "Failed", disposition },
          );
          if (!persisted) {
            observations.push({ source: "Runtime", observation });
          }
          continue;
        }
        const settlement = safetyStop("ControlActionHandlerRejected");
        yield* persistActionRejection(settlement, "HandlerRejected");
        return {
          _tag: "Settle",
          settlement,
        };
      }
      const approvalConsumption = yield* consumeAuthorizedApprovalIfNeeded(
        dependencies,
        authorization,
        decodedAction.value.action._tag,
        handled.outcome,
        loopAction,
        invocation,
        route,
        persistActionRejection,
      );
      if (!approvalConsumption.ok) {
        return { _tag: "Settle", settlement: approvalConsumption.settlement };
      }
      if (handled.outcome._tag === "Settle") {
        yield* persistActionSettlement(
          handled.outcome.settlement,
          handled.outcome.durableSettlementEffect,
        );
        return {
          _tag: "Settle",
          settlement: handled.outcome.settlement,
        };
      }
      if (handled.outcome._tag === "BlockedWorkEpisodeRequest") {
        const blocked = yield* makeBlockedSettlement(
          dependencies,
          handled.outcome.request,
          currentLoopStep,
          buildBlockedSettlementOptions(handled.outcome, loopAction),
        );
        if (blocked === null) {
          const observation: BoundedObservation = {
            text: JSON.stringify({
              code: "undispositioned_action_failure",
              message:
                "Blocked requires exact current-Execution TerminalRejected executable actions, a paired Denied result, and a matching pinned manifest. Use a later successful action to recover each denial or provide a valid Blocked disposition.",
            }),
            truncated: false,
          };
          const persisted = yield* persistActionObservation(
            "Runtime",
            observation,
            {
              status: "Failed",
              disposition: "UndispositionedActionFailure",
            },
          );
          if (!persisted) observations.push({ source: "Runtime", observation });
          continue;
        }
        yield* persistActionSettlement(blocked);
        return { _tag: "Settle", settlement: blocked };
      }
      if (handled.outcome._tag !== "Observation") {
        return handled.outcome;
      }
      if (handled.outcome.durableActionCommit !== undefined) {
        currentLoopStep = handled.outcome.durableActionCommit.loopStep;
        observations.push({
          source: handled.outcome.source,
          observation: handled.outcome.observation,
        });
        durableProgress = true;
        continue;
      }
      if (
        route._tag === "Control" &&
        loopAction !== undefined &&
        dependencies.qualificationProbe !== undefined
      ) {
        const pendingAction = loopAction;
        yield* Effect.promise(
          () =>
            dependencies.qualificationProbe?.({
              boundary: "AH10AfterControlHandlerReturnBeforeObservationCommit",
              providerTurnId: preparedTurn.manifest.providerTurnId,
              executionId: input.execution.executionId,
              logicalActionId: pendingAction.logicalActionId,
              callRef: invocation.callRef,
              actionIndex,
            }) ?? Promise.resolve(),
        );
      }
      const persisted = yield* persistActionObservation(
        handled.outcome.source,
        handled.outcome.observation,
        controlObservationMetadata(handled.outcome),
      );
      if (!persisted) {
        observations.push({
          source: handled.outcome.source,
          observation: handled.outcome.observation,
        });
      }
      const effectiveStatus = handled.outcome.status ?? "Succeeded";
      durableProgress =
        durableProgress ||
        isDurableSuccessfulActionProgress({
          persistenceCommitted: persisted,
          status: effectiveStatus,
        });
      mutatingProgress =
        mutatingProgress ||
        isMutatingSuccessfulActionProgress({
          routeKind: "Control",
          actionName: invocation.toolName,
          persistenceCommitted: persisted,
          status: effectiveStatus,
        });
    }

    return {
      _tag: "Completed",
      ...(currentLoopStep === undefined ? {} : { loopStep: currentLoopStep }),
      observations,
      durableProgress,
      mutatingProgress,
    };
  });
};

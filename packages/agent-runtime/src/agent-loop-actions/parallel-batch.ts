import type { ToolInvocation } from "@arbor/model-context";
import type {
  AgentLoopStepActionRecord,
  AgentLoopStepRecord,
  BoundedObservation,
} from "@arbor/ports";
import { type sessionCausalBindingForWork, sha256Hex } from "@arbor/ports";
import { Effect } from "effect";
import {
  MAX_TURNS,
  safetyStop,
  stopRequestedSettlement,
} from "../agent-loop-policy.js";
import type {
  AgentAction,
  AgentActionError,
  AgentActionOutcome,
} from "../control.js";
import { classifyToolRoute } from "../control.js";
import { checkFreshness, requirementForAction } from "../freshness.js";
import {
  agentActionSafetyFingerprint,
  isDurableSuccessfulActionProgress,
  isMutatingSuccessfulActionProgress,
} from "../safety-identity.js";
import { actionRejectionObservation } from "./action-errors.js";
import {
  consumeAuthorizedApprovalIfNeeded,
  ensureLoopStepAction,
  markDecisionStaleAndPrepareSuccessor,
} from "./action-helpers.js";
import { makeBlockedSettlement } from "./blocked-settlement.js";
import type { AgentLoopActionPhaseError } from "./errors.js";
import {
  commitExecutableActionResult,
  invokeExecutableHandler,
} from "./executable.js";
import { type ActionLedgerCursor, makeActionLedger } from "./ledger.js";
import type {
  AgentLoopActionDependencies,
  AgentLoopActionOutcome,
} from "./types.js";

export const PARALLEL_SAFE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "list",
  "glob",
  "grep",
  "code_intelligence",
  "memory_read",
  "read_artifact",
  "load_skill",
]);

export const PARALLEL_EXEC_CONCURRENCY = 8;
export const PARALLEL_SPAWN_AGENT_CONCURRENCY = 4;

export interface ParallelBatchMutableState {
  currentLoopStep: AgentLoopStepRecord | undefined;
  readonly observations: Array<{
    readonly source: "Runtime" | "Tool";
    readonly observation: BoundedObservation;
  }>;
  durableProgress: boolean;
  mutatingProgress: boolean;
  readonly failedExecutableActionIndexes: Set<number>;
}

type CausalBinding = ReturnType<typeof sessionCausalBindingForWork> | undefined;

type BatchOutcome =
  | { readonly _tag: "Continue"; readonly nextIndex: number }
  | { readonly _tag: "FallbackSequential" }
  | Exclude<AgentLoopActionOutcome, { readonly _tag: "Completed" }>;

interface CursorBox {
  readonly state: ParallelBatchMutableState;
  loopAction: AgentLoopStepActionRecord | undefined;
}

const ledgerForItem = (
  dependencies: AgentLoopActionDependencies,
  state: ParallelBatchMutableState,
  invocation: ToolInvocation,
  actionIndex: number,
  route: { readonly _tag: "Control" | "Executable" },
  loopAction: AgentLoopStepActionRecord | undefined,
  causalBinding: CausalBinding,
) => {
  const box: CursorBox = { state, loopAction };
  const cursor: ActionLedgerCursor = {
    get currentLoopStep() {
      return box.state.currentLoopStep;
    },
    set currentLoopStep(value) {
      box.state.currentLoopStep = value;
    },
    get loopAction() {
      return box.loopAction;
    },
    set loopAction(value) {
      box.loopAction = value;
    },
  };
  return makeActionLedger(
    dependencies,
    cursor,
    invocation,
    actionIndex,
    route,
    causalBinding,
  );
};

export const canBatchParallelActions = (
  dependencies: AgentLoopActionDependencies,
): boolean =>
  dependencies.qualificationProbe === undefined &&
  dependencies.recoverExactNotAdmittedAction === undefined;

const scanContiguousTools = (
  dependencies: AgentLoopActionDependencies,
  startIndex: number,
  matches: (routeTag: string, toolName: string) => boolean,
): number => {
  const invocations = dependencies.decodedOutput.toolInvocations;
  const seenKeys = new Set<string>();
  let end = startIndex;
  while (end < invocations.length) {
    const invocation = invocations[end];
    if (invocation === undefined) break;
    const classification = classifyToolRoute(
      dependencies.preparedTurn.toolRoutes,
      dependencies.controlRegistry,
      invocation.toolName,
    );
    if (!matches(classification._tag, invocation.toolName)) break;
    const key = `${invocation.toolName}\0${invocation.argumentsJson}`;
    if (classification._tag === "Executable") {
      if (seenKeys.has(key)) break;
      seenKeys.add(key);
    }
    end += 1;
  }
  return end;
};

export const findParallelReadOnlyExecutableEnd = (
  dependencies: AgentLoopActionDependencies,
  startIndex: number,
): number =>
  scanContiguousTools(
    dependencies,
    startIndex,
    (tag, name) =>
      tag === "Executable" && PARALLEL_SAFE_READ_ONLY_TOOLS.has(name),
  );

export const findParallelSpawnAgentEnd = (
  dependencies: AgentLoopActionDependencies,
  startIndex: number,
): number =>
  scanContiguousTools(
    dependencies,
    startIndex,
    (tag, name) => tag === "Control" && name === "spawn_agent",
  );

export const executeParallelReadOnlyExecutableBatch = (
  dependencies: AgentLoopActionDependencies,
  state: ParallelBatchMutableState,
  startIndex: number,
  endIndex: number,
  causalBinding: CausalBinding,
): Effect.Effect<BatchOutcome, AgentLoopActionPhaseError> =>
  Effect.gen(function* () {
    const { decodedOutput, input, admit, now } = dependencies;
    const prepared: Array<{
      readonly actionIndex: number;
      readonly invocation: ToolInvocation;
      readonly loopAction: AgentLoopStepActionRecord | undefined;
    }> = [];

    for (let idx = startIndex; idx < endIndex; idx += 1) {
      const invocation = decodedOutput.toolInvocations[idx];
      if (invocation === undefined) continue;
      const stepActionResult = yield* ensureLoopStepAction(
        dependencies,
        state.currentLoopStep,
        idx,
        invocation,
        { _tag: "Executable" },
      );
      if (stepActionResult._tag === "Skip") continue;
      const activityDecision = yield* admit(
        {
          _tag: "ToolInvocation",
          fingerprint: agentActionSafetyFingerprint(
            "Executable",
            invocation.toolName,
            invocation.argumentsJson,
          ),
        },
        { chainDepth: 1, observedAt: yield* now() },
      );
      if (activityDecision === "Stop") {
        const stopRequested = stopRequestedSettlement(input.execution);
        const settlement = stopRequested ?? safetyStop("RuntimeSafetyStop");
        const ledger = ledgerForItem(
          dependencies,
          state,
          invocation,
          idx,
          { _tag: "Executable" },
          stepActionResult.loopAction,
          causalBinding,
        );
        yield* ledger.persistActionRejection(
          settlement,
          stopRequested === undefined
            ? "RuntimeSafetyStop"
            : "ExecutionStopping",
          "Interrupted",
        );
        return { _tag: "Settle" as const, settlement };
      }
      prepared.push({
        actionIndex: idx,
        invocation,
        loopAction: stepActionResult.loopAction,
      });
    }

    if (prepared.length === 0) {
      return { _tag: "Continue" as const, nextIndex: endIndex };
    }

    const invokedResults = yield* Effect.forEach(
      prepared,
      (item) =>
        invokeExecutableHandler(
          dependencies,
          item.invocation,
          item.actionIndex,
          state.currentLoopStep,
          item.loopAction,
        ),
      { concurrency: PARALLEL_EXEC_CONCURRENCY },
    );

    for (let i = 0; i < prepared.length; i += 1) {
      const item = prepared[i];
      const invoked = invokedResults[i];
      if (item === undefined || invoked === undefined) continue;
      const ledger = ledgerForItem(
        dependencies,
        state,
        item.invocation,
        item.actionIndex,
        { _tag: "Executable" },
        item.loopAction,
        causalBinding,
      );
      const outcome = yield* commitExecutableActionResult(
        dependencies,
        item.invocation,
        state.observations,
        state.durableProgress,
        ledger,
        invoked,
      );
      if (outcome._tag !== "Continue") return outcome;
      state.durableProgress = outcome.durableProgress;
      state.mutatingProgress =
        state.mutatingProgress || outcome.mutatingProgress;
      if (outcome.actionFailed) {
        state.failedExecutableActionIndexes.add(item.actionIndex);
      }
    }

    return { _tag: "Continue" as const, nextIndex: endIndex };
  });

type SpawnAuthorizationResult = {
  readonly _tag: "Authorized";
  readonly authorityRef: string;
  readonly actionDigest: string;
  readonly controlBasisDigest: string;
  readonly approvalId?: string;
  readonly approvalRevision?: number;
  readonly assignWorkEvidence?: { readonly _tag: string };
  readonly assignWorkReplay?: boolean;
  readonly assignWorkCommandReplay?: unknown;
};

type NonAuthorizedAuthorization =
  | {
      readonly _tag: "ApprovalRequired";
      readonly approvalId: string;
      readonly revision: number;
    }
  | { readonly _tag: "RecoveryBlocked" }
  | { readonly _tag: "Denied"; readonly reason: string };

interface PreparedSpawnAgentItem {
  readonly actionIndex: number;
  readonly invocation: ToolInvocation;
  readonly loopAction: AgentLoopStepActionRecord | undefined;
  readonly decodedAction: AgentAction;
  readonly authorization: SpawnAuthorizationResult;
}

const applyTrailingNonAuthorized = (
  dependencies: AgentLoopActionDependencies,
  state: ParallelBatchMutableState,
  item: {
    readonly actionIndex: number;
    readonly invocation: ToolInvocation;
    readonly loopAction: AgentLoopStepActionRecord | undefined;
    readonly authorization: NonAuthorizedAuthorization;
  },
  causalBinding: CausalBinding,
): Effect.Effect<
  | { readonly _tag: "Done" }
  | Exclude<AgentLoopActionOutcome, { readonly _tag: "Completed" }>,
  AgentLoopActionPhaseError
> =>
  Effect.gen(function* () {
    if (item.authorization._tag === "ApprovalRequired") {
      return {
        _tag: "ApprovalRequired" as const,
        approvalId: item.authorization.approvalId,
        revision: item.authorization.revision,
      };
    }
    if (item.authorization._tag === "RecoveryBlocked") {
      return { _tag: "RecoveryBlocked" as const };
    }
    const ledger = ledgerForItem(
      dependencies,
      state,
      item.invocation,
      item.actionIndex,
      { _tag: "Control" },
      item.loopAction,
      causalBinding,
    );
    const observation: BoundedObservation = {
      text: JSON.stringify({
        code: "control_action_denied",
        reason: item.authorization.reason,
        correction: "RequestHumanApprovalOrChooseAlternative",
      }),
      truncated: false,
    };
    const persisted = yield* ledger.persistActionObservation(
      "Runtime",
      observation,
      { status: "Denied", disposition: "AuthorizationDenied" },
    );
    if (!persisted) {
      state.observations.push({ source: "Runtime", observation });
    }
    return { _tag: "Done" as const };
  });

export const executeParallelSpawnAgentBatch = (
  dependencies: AgentLoopActionDependencies,
  state: ParallelBatchMutableState,
  startIndex: number,
  endIndex: number,
  causalBinding: CausalBinding,
): Effect.Effect<BatchOutcome, AgentLoopActionPhaseError> =>
  Effect.gen(function* () {
    const {
      input,
      preparedTurn,
      decodedOutput,
      turn,
      loopStepFence,
      controlRegistry,
      controlAuthorizer,
      currentControlBasis,
      admit,
      now,
    } = dependencies;

    const prepared: PreparedSpawnAgentItem[] = [];
    let effectiveEndIndex = endIndex;
    let trailingNonAuthorized:
      | {
          readonly actionIndex: number;
          readonly invocation: ToolInvocation;
          readonly loopAction: AgentLoopStepActionRecord | undefined;
          readonly authorization: NonAuthorizedAuthorization;
        }
      | undefined;

    for (let idx = startIndex; idx < endIndex; idx += 1) {
      const invocation = decodedOutput.toolInvocations[idx];
      if (invocation === undefined) continue;

      const decoded = yield* Effect.match(controlRegistry.decode(invocation), {
        onFailure: (cause) => ({ ok: false as const, cause }),
        onSuccess: (value) => ({ ok: true as const, value }),
      });
      if (
        !decoded.ok ||
        decoded.value.action._tag !== "SpawnReadOnlySubagent"
      ) {
        if (prepared.length === 0) {
          return { _tag: "FallbackSequential" as const };
        }
        effectiveEndIndex = idx;
        break;
      }

      const current = yield* currentControlBasis();
      const freshness = checkFreshness(
        preparedTurn.manifest.controlBasis,
        current,
        requirementForAction(decoded.value.action),
      );
      if (freshness !== null && prepared.length > 0) {
        effectiveEndIndex = idx;
        break;
      }

      const stepActionResult = yield* ensureLoopStepAction(
        dependencies,
        state.currentLoopStep,
        idx,
        invocation,
        { _tag: "Control" },
      );
      if (stepActionResult._tag === "Skip") continue;

      if (freshness !== null) {
        const ledger = ledgerForItem(
          dependencies,
          state,
          invocation,
          idx,
          { _tag: "Control" },
          stepActionResult.loopAction,
          causalBinding,
        );
        if (turn + 1 < (dependencies.maxTurns ?? MAX_TURNS)) {
          yield* markDecisionStaleAndPrepareSuccessor(
            dependencies,
            state.currentLoopStep,
            stepActionResult.loopAction,
            idx,
            invocation,
            { _tag: "Control" },
            ledger.appendTerminalResult,
          );
        }
        return { _tag: "DecisionStale" as const };
      }

      const activityDecision = yield* admit(
        {
          _tag: "ToolInvocation",
          fingerprint: agentActionSafetyFingerprint(
            "Control",
            invocation.toolName,
            invocation.argumentsJson,
          ),
        },
        { chainDepth: 1, observedAt: yield* now() },
      );
      if (activityDecision === "Stop") {
        const stopRequested = stopRequestedSettlement(input.execution);
        const settlement = stopRequested ?? safetyStop("RuntimeSafetyStop");
        const ledger = ledgerForItem(
          dependencies,
          state,
          invocation,
          idx,
          { _tag: "Control" },
          stepActionResult.loopAction,
          causalBinding,
        );
        yield* ledger.persistActionRejection(
          settlement,
          stopRequested === undefined
            ? "RuntimeSafetyStop"
            : "ExecutionStopping",
          "Interrupted",
        );
        return { _tag: "Settle" as const, settlement };
      }

      const rawAuth =
        controlAuthorizer === undefined
          ? {
              _tag: "Authorized" as const,
              authorityRef: "legacy-test-only",
              actionDigest: sha256Hex(JSON.stringify(decoded.value.action)),
              controlBasisDigest: sha256Hex(JSON.stringify(current)),
            }
          : yield* controlAuthorizer.authorize({
              action: decoded.value.action,
              invocation,
              ...(stepActionResult.loopAction === undefined
                ? {}
                : {
                    logicalActionId:
                      stepActionResult.loopAction.logicalActionId,
                  }),
              execution: input.execution,
              context: input.context,
              controlBasis: current,
            });

      if (rawAuth._tag !== "Authorized") {
        const nonAuth = {
          actionIndex: idx,
          invocation,
          loopAction: stepActionResult.loopAction,
          authorization: rawAuth as NonAuthorizedAuthorization,
        };
        if (prepared.length === 0) {
          const applied = yield* applyTrailingNonAuthorized(
            dependencies,
            state,
            nonAuth,
            causalBinding,
          );
          if (applied._tag !== "Done") return applied;
          return { _tag: "Continue" as const, nextIndex: idx + 1 };
        }
        trailingNonAuthorized = nonAuth;
        effectiveEndIndex = idx + 1;
        break;
      }

      prepared.push({
        actionIndex: idx,
        invocation,
        loopAction: stepActionResult.loopAction,
        decodedAction: decoded.value.action,
        authorization: rawAuth as SpawnAuthorizationResult,
      });
    }

    if (prepared.length === 0) {
      return { _tag: "Continue" as const, nextIndex: effectiveEndIndex };
    }

    const handledResults = yield* Effect.forEach(
      prepared,
      (item) =>
        Effect.gen(function* () {
          const startedAtMs = Date.now();
          const result = yield* Effect.match(
            controlRegistry.handle({
              action: item.decodedAction,
              invocation: item.invocation,
              execution: input.execution,
              context: input.context,
              ...(item.loopAction === undefined
                ? {}
                : {
                    logicalActionId: item.loopAction.logicalActionId,
                    actionContext: {
                      identity: item.loopAction.identity,
                      actionIndex: item.loopAction.actionIndex,
                      providerTurnId: preparedTurn.manifest.providerTurnId,
                      callRef: item.invocation.callRef,
                      contextEpoch: preparedTurn.manifest.contextEpoch,
                    },
                    ...(loopStepFence === undefined ? {} : { loopStepFence }),
                  }),
            }),
            {
              onFailure: (cause) => ({ ok: false as const, cause }),
              onSuccess: (outcome) => ({ ok: true as const, outcome }),
            },
          );
          return {
            handled: result as
              | { readonly ok: true; readonly outcome: AgentActionOutcome }
              | { readonly ok: false; readonly cause: AgentActionError },
            durationMs: Math.max(0, Date.now() - startedAtMs),
          };
        }),
      { concurrency: PARALLEL_SPAWN_AGENT_CONCURRENCY },
    );

    for (let i = 0; i < prepared.length; i += 1) {
      const item = prepared[i];
      const entry = handledResults[i];
      if (item === undefined || entry === undefined) continue;
      const { handled, durationMs } = entry;
      const ok =
        handled.ok &&
        (handled.outcome._tag === "Settle" ||
          handled.outcome._tag === "Observation");
      try {
        dependencies.onActionFinished?.({
          executionId: input.execution.executionId,
          providerTurnId: preparedTurn.manifest.providerTurnId,
          ...(item.invocation.callRef.length > 0
            ? { callRef: item.invocation.callRef }
            : {}),
          toolName: item.invocation.toolName,
          ok,
          durationMs,
        });
      } catch {
        // Presentation-only callback must never affect execution semantics.
      }
      const ledger = ledgerForItem(
        dependencies,
        state,
        item.invocation,
        item.actionIndex,
        { _tag: "Control" },
        item.loopAction,
        causalBinding,
      );
      if (!handled.ok) {
        if (handled.cause._tag === "AgentActionRecoveryBlocked") {
          return { _tag: "RecoveryBlocked" as const };
        }
        if (handled.cause._tag === "AgentActionRejected") {
          const disposition = `ModelUsable:${handled.cause.code}`;
          const obs = actionRejectionObservation(handled.cause);
          const persisted = yield* ledger.persistActionObservation(
            "Runtime",
            obs,
            { status: "Failed", disposition },
          );
          if (!persisted) {
            state.observations.push({ source: "Runtime", observation: obs });
          }
          continue;
        }
        const settlement = safetyStop("ControlActionHandlerRejected");
        yield* ledger.persistActionRejection(settlement, "HandlerRejected");
        return { _tag: "Settle" as const, settlement };
      }

      const approvalConsumption = yield* consumeAuthorizedApprovalIfNeeded(
        dependencies,
        item.authorization,
        item.decodedAction._tag,
        handled.outcome,
        item.loopAction,
        item.invocation,
        { _tag: "Control" },
        ledger.persistActionRejection,
      );
      if (!approvalConsumption.ok) {
        return {
          _tag: "Settle" as const,
          settlement: approvalConsumption.settlement,
        };
      }
      if (handled.outcome._tag === "Settle") {
        yield* ledger.persistActionSettlement(
          handled.outcome.settlement,
          handled.outcome.durableSettlementEffect,
        );
        return {
          _tag: "Settle" as const,
          settlement: handled.outcome.settlement,
        };
      }
      if (
        handled.outcome._tag === "Observation" &&
        handled.outcome.durableActionCommit !== undefined
      ) {
        state.currentLoopStep = handled.outcome.durableActionCommit.loopStep;
        state.observations.push({
          source: handled.outcome.source,
          observation: handled.outcome.observation,
        });
        state.durableProgress = true;
        continue;
      }
      if (handled.outcome._tag === "BlockedWorkEpisodeRequest") {
        const blocked = yield* makeBlockedSettlement(
          dependencies,
          handled.outcome.request,
          state.currentLoopStep,
          {
            ...(handled.outcome.blockerCategory === undefined
              ? {}
              : { blockerCategory: handled.outcome.blockerCategory }),
            ...(handled.outcome.triedSummary === undefined
              ? {}
              : { triedSummary: handled.outcome.triedSummary }),
            ...(item.loopAction === undefined
              ? {}
              : { loopAction: item.loopAction }),
          },
        );
        if (blocked === null) {
          const obs: BoundedObservation = {
            text: JSON.stringify({
              code: "undispositioned_action_failure",
              message:
                "Blocked requires exact current-Execution TerminalRejected executable actions, a paired Denied result, and a matching pinned manifest. Use a later successful action to recover each denial or provide a valid Blocked disposition.",
            }),
            truncated: false,
          };
          const persisted = yield* ledger.persistActionObservation(
            "Runtime",
            obs,
            {
              status: "Failed",
              disposition: "UndispositionedActionFailure",
            },
          );
          if (!persisted) {
            state.observations.push({ source: "Runtime", observation: obs });
          }
          continue;
        }
        yield* ledger.persistActionSettlement(blocked);
        return { _tag: "Settle" as const, settlement: blocked };
      }

      if (handled.outcome._tag === "ApprovalRequired") {
        return {
          _tag: "ApprovalRequired",
          approvalId: handled.outcome.approvalId,
          revision: handled.outcome.revision,
        };
      }
      const persisted = yield* ledger.persistActionObservation(
        handled.outcome.source,
        handled.outcome.observation,
      );
      if (!persisted) {
        state.observations.push({
          source: handled.outcome.source,
          observation: handled.outcome.observation,
        });
      }
      state.durableProgress ||= isDurableSuccessfulActionProgress({
        persistenceCommitted: persisted,
        status: "Succeeded",
      });
      state.mutatingProgress ||= isMutatingSuccessfulActionProgress({
        routeKind: "Control",
        actionName: item.invocation.toolName,
        persistenceCommitted: persisted,
        status: "Succeeded",
      });
    }

    if (trailingNonAuthorized !== undefined) {
      const applied = yield* applyTrailingNonAuthorized(
        dependencies,
        state,
        trailingNonAuthorized,
        causalBinding,
      );
      if (applied._tag !== "Done") return applied;
    }

    return { _tag: "Continue" as const, nextIndex: effectiveEndIndex };
  });

export const tryExecuteParallelBatch = (
  dependencies: AgentLoopActionDependencies,
  state: ParallelBatchMutableState,
  actionIndex: number,
  causalBinding: CausalBinding,
): Effect.Effect<BatchOutcome, AgentLoopActionPhaseError> => {
  if (!canBatchParallelActions(dependencies)) {
    return Effect.succeed({ _tag: "FallbackSequential" as const });
  }
  const readOnlyEnd = findParallelReadOnlyExecutableEnd(
    dependencies,
    actionIndex,
  );
  if (
    readOnlyEnd - actionIndex >= 2 &&
    dependencies.executableInvocationHandler !== undefined
  ) {
    return executeParallelReadOnlyExecutableBatch(
      dependencies,
      state,
      actionIndex,
      readOnlyEnd,
      causalBinding,
    );
  }
  const spawnEnd = findParallelSpawnAgentEnd(dependencies, actionIndex);
  return spawnEnd - actionIndex >= 2
    ? executeParallelSpawnAgentBatch(
        dependencies,
        state,
        actionIndex,
        spawnEnd,
        causalBinding,
      )
    : Effect.succeed({ _tag: "FallbackSequential" as const });
};

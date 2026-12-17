import { providerTurnInferenceId } from "@arbor/domain";
import type {
  AgentLoopStepActionRecord,
  AgentLoopStepFence,
  AgentLoopStepRecord,
  BoundedObservation,
} from "@arbor/ports";
import { sha256Hex } from "@arbor/ports";
import { Effect } from "effect";
import { safetyStop } from "../agent-loop-policy.js";
import { classifyToolRoute } from "../control.js";
import type { AgentLoopActionPhaseError } from "./errors.js";
import type { makeActionLedger } from "./ledger.js";
import type { AgentLoopActionDependencies } from "./types.js";

export const resolveOrCreatePendingSkippedAction = (
  dependencies: AgentLoopActionDependencies,
  stepIdentity: AgentLoopStepRecord["identity"],
  existingStepActions: ReadonlyArray<AgentLoopStepActionRecord>,
  skippedIndex: number,
  loopStepFence: AgentLoopStepFence,
) =>
  Effect.gen(function* () {
    const existingSkipped = existingStepActions.find(
      (candidate) => candidate.actionIndex === skippedIndex,
    );
    if (existingSkipped !== undefined && existingSkipped.state !== "Pending") {
      return undefined;
    }
    const {
      input,
      preparedTurn,
      decodedOutput,
      loopSteps,
      controlRegistry,
      now,
    } = dependencies;
    if (loopSteps === undefined) return undefined;
    const skippedInvocation = decodedOutput.toolInvocations[skippedIndex];
    if (skippedInvocation === undefined) return undefined;
    const skippedClassification = classifyToolRoute(
      preparedTurn.toolRoutes,
      controlRegistry,
      skippedInvocation.toolName,
    );
    if (
      skippedClassification._tag === "Invalid" &&
      skippedClassification.reason !== "UnknownTool"
    ) {
      return undefined;
    }
    const skippedRoute =
      skippedClassification._tag === "Stale"
        ? ({ _tag: skippedClassification.route } as const)
        : skippedClassification._tag === "Invalid"
          ? ({ _tag: "Control" } as const)
          : skippedClassification;
    const pending =
      existingSkipped ??
      (yield* loopSteps.createAction(
        {
          identity: stepIdentity,
          actionIndex: skippedIndex,
          logicalActionId: `lac_${sha256Hex(
            JSON.stringify({
              executionId: input.execution.executionId,
              providerTurnId: preparedTurn.manifest.providerTurnId,
              callRef: skippedInvocation.callRef,
              routeKind: skippedRoute._tag,
              actionKind: skippedInvocation.toolName,
            }),
          )}`,
          callRef: skippedInvocation.callRef,
          routeKind: skippedRoute._tag,
          actionKind: skippedInvocation.toolName,
          inputHash: sha256Hex(skippedInvocation.argumentsJson),
          state: "Pending",
          revision: 0,
          updatedAt: yield* now(),
        },
        loopStepFence,
      ));
    return { skippedInvocation, skippedRoute, pending };
  });

export const ensureLoopStepAction = (
  dependencies: AgentLoopActionDependencies,
  currentLoopStep: AgentLoopStepRecord | undefined,
  actionIndex: number,
  invocation: AgentLoopActionDependencies["decodedOutput"]["toolInvocations"][number],
  route: { readonly _tag: "Control" | "Executable" },
): Effect.Effect<
  | { readonly _tag: "Skip" }
  | {
      readonly _tag: "Ready";
      readonly loopAction: AgentLoopStepActionRecord | undefined;
    },
  AgentLoopActionPhaseError
> =>
  Effect.gen(function* () {
    const {
      input,
      preparedTurn,
      loopSteps,
      loopStepFence,
      tx,
      recoverExactNotAdmittedAction,
      now,
    } = dependencies;
    if (
      currentLoopStep === undefined ||
      loopSteps === undefined ||
      loopStepFence === undefined ||
      !(
        currentLoopStep.state === "ActionsInProgress" ||
        (currentLoopStep.state === "NextStepReady" &&
          recoverExactNotAdmittedAction !== undefined &&
          recoverExactNotAdmittedAction.executionId ===
            currentLoopStep.identity.executionId &&
          recoverExactNotAdmittedAction.logicalStepNo ===
            currentLoopStep.identity.logicalStepNo &&
          recoverExactNotAdmittedAction.repairAttempt ===
            currentLoopStep.identity.repairAttempt &&
          recoverExactNotAdmittedAction.providerTurnId ===
            currentLoopStep.providerTurnId)
      )
    ) {
      return { _tag: "Ready", loopAction: undefined };
    }
    const existingActions = yield* tx.transact(
      loopSteps.listActions(currentLoopStep.identity),
    );
    let loopAction = existingActions.find(
      (candidate) => candidate.actionIndex === actionIndex,
    );
    if (loopAction === undefined) {
      loopAction = yield* tx.transact(
        loopSteps.createAction(
          {
            identity: currentLoopStep.identity,
            actionIndex,
            logicalActionId: `lac_${sha256Hex(
              JSON.stringify({
                executionId: input.execution.executionId,
                providerTurnId: preparedTurn.manifest.providerTurnId,
                callRef: invocation.callRef,
                routeKind: route._tag,
                actionKind: invocation.toolName,
              }),
            )}`,
            callRef: invocation.callRef,
            routeKind: route._tag,
            actionKind: invocation.toolName,
            inputHash: sha256Hex(invocation.argumentsJson),
            state: "Pending",
            revision: 0,
            updatedAt: yield* now(),
          },
          loopStepFence,
        ),
      );
    } else if (loopAction.state !== "Pending") {
      const exactRecovery =
        loopAction.state === "Applied" &&
        route._tag === "Executable" &&
        recoverExactNotAdmittedAction !== undefined &&
        recoverExactNotAdmittedAction.logicalActionId ===
          loopAction.logicalActionId &&
        recoverExactNotAdmittedAction.actionIndex === actionIndex &&
        recoverExactNotAdmittedAction.callRef === invocation.callRef;
      if (!exactRecovery) return { _tag: "Skip" };
    }
    if (
      dependencies.qualificationProbe !== undefined &&
      loopAction !== undefined
    ) {
      const pendingAction = loopAction;
      yield* Effect.promise(
        () =>
          dependencies.qualificationProbe?.({
            boundary: "AH7AfterActionIntentCommit",
            providerTurnId: preparedTurn.manifest.providerTurnId,
            executionId: input.execution.executionId,
            logicalActionId: pendingAction.logicalActionId,
            actionKind: invocation.toolName,
            routeKind: route._tag,
            callRef: invocation.callRef,
            actionIndex,
          }) ?? Promise.resolve(),
      );
    }
    return { _tag: "Ready", loopAction };
  });

export const scanContiguousTools = (
  dependencies: AgentLoopActionDependencies,
  startIndex: number,
  matches: (routeTag: string, toolName: string, argsJson: string) => boolean,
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
    if (
      !matches(
        classification._tag,
        invocation.toolName,
        invocation.argumentsJson,
      )
    ) {
      break;
    }
    const key = `${invocation.toolName}\0${invocation.argumentsJson}`;
    if (classification._tag === "Executable") {
      if (seenKeys.has(key)) break;
      seenKeys.add(key);
    }
    end += 1;
  }
  return end;
};

export const isParallelReadOnlyDispatchInvocation = (
  toolName: string,
  argumentsJson: string,
): boolean => {
  if (toolName !== "dispatch_executor") return false;
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return false;
    }
    const obj = parsed as {
      readonly mode?: unknown;
      readonly after?: unknown;
    };
    if (obj.mode !== "ParallelReadOnly") return false;
    if (Array.isArray(obj.after) && obj.after.length > 0) return false;
    return true;
  } catch {
    return false;
  }
};

export const markDecisionStaleAndPrepareSuccessor = (
  dependencies: AgentLoopActionDependencies,
  currentLoopStep: AgentLoopStepRecord | undefined,
  loopAction: AgentLoopStepActionRecord | undefined,
  actionIndex: number,
  invocation: AgentLoopActionDependencies["decodedOutput"]["toolInvocations"][number],
  route: { readonly _tag: "Control" | "Executable" },
  appendTerminalResult: ReturnType<
    typeof makeActionLedger
  >["appendTerminalResult"],
): Effect.Effect<void, AgentLoopActionPhaseError> =>
  Effect.gen(function* () {
    const { input, decodedOutput, turn, loopSteps, loopStepFence, tx, now } =
      dependencies;
    if (
      loopAction === undefined ||
      currentLoopStep === undefined ||
      loopSteps === undefined ||
      loopStepFence === undefined ||
      currentLoopStep.state !== "ActionsInProgress"
    ) {
      return;
    }
    const staleAction = loopAction;
    const staleStep = currentLoopStep;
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
        const staleResult = yield* appendTerminalResult(
          invocation,
          route,
          {
            status: "Denied",
            disposition: "DecisionStale",
            outputText: `${invocation.toolName} skipped because the decision basis became stale`,
          },
          loopStepFence,
        );
        yield* loopSteps.transitionAction(
          {
            identity: staleAction.identity,
            actionIndex: staleAction.actionIndex,
            expectedRevision: staleAction.revision,
            expectedState: "Pending",
            next: {
              ...staleAction,
              state: "SkippedStale",
              resultRef: staleResult.resultRef,
              disposition: { _tag: "DecisionStale" },
              observationSourceRef: staleResult.observationSourceRef,
              revision: staleAction.revision + 1,
              updatedAt: yield* now(),
            },
          },
          loopStepFence,
        );
        const existingStepActions = yield* loopSteps.listActions(
          staleStep.identity,
        );
        for (
          let skippedIndex = actionIndex + 1;
          skippedIndex < decodedOutput.toolInvocations.length;
          skippedIndex += 1
        ) {
          const resolved = yield* resolveOrCreatePendingSkippedAction(
            dependencies,
            staleStep.identity,
            existingStepActions,
            skippedIndex,
            loopStepFence,
          );
          if (resolved === undefined) continue;
          const { skippedInvocation, skippedRoute, pending } = resolved;
          const skippedStaleResult = yield* appendTerminalResult(
            skippedInvocation,
            skippedRoute,
            {
              status: "Denied",
              disposition: "DecisionStale",
              outputText: `${skippedInvocation.toolName} skipped because the decision basis became stale`,
            },
            loopStepFence,
          );
          yield* loopSteps.transitionAction(
            {
              identity: pending.identity,
              actionIndex: pending.actionIndex,
              expectedRevision: pending.revision,
              expectedState: "Pending",
              next: {
                ...pending,
                state: "SkippedStale",
                resultRef: skippedStaleResult.resultRef,
                disposition: { _tag: "DecisionStale" },
                observationSourceRef: skippedStaleResult.observationSourceRef,
                revision: pending.revision + 1,
                updatedAt: yield* now(),
              },
            },
            loopStepFence,
          );
        }
        yield* loopSteps.transition(
          {
            identity: staleStep.identity,
            expectedRevision: staleStep.revision,
            expectedState: "ActionsInProgress",
            next: {
              ...staleStep,
              state: "NextStepReady",
              nextActionIndex: decodedOutput.toolInvocations.length,
              successor: {
                ...successorIdentity,
                providerTurnId: successorProviderTurnId,
              },
              nextStepReason: "DecisionStale",
              revision: staleStep.revision + 1,
              updatedAt: yield* now(),
            },
          },
          loopStepFence,
        );
        yield* loopSteps.ensureSuccessor(
          staleStep.identity,
          {
            identity: successorIdentity,
            predecessor: staleStep.identity,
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
  });

export const consumeAuthorizedApprovalIfNeeded = (
  dependencies: AgentLoopActionDependencies,
  authorization: {
    readonly approvalId?: string;
    readonly approvalRevision?: number;
    readonly actionDigest: string;
    readonly controlBasisDigest: string;
    readonly assignWorkEvidence?: { readonly _tag: string };
  },
  actionTag: string,
  handledOutcome: {
    readonly _tag: string;
    readonly approvalConsumption?: {
      readonly approvalId: string;
      readonly consumedRevision: number;
      readonly commandId: string;
    };
    readonly source?: "Runtime" | "Tool";
    readonly observation?: BoundedObservation;
  },
  loopAction: AgentLoopStepActionRecord | undefined,
  invocation: AgentLoopActionDependencies["decodedOutput"]["toolInvocations"][number],
  route: { readonly _tag: "Control" | "Executable" },
  persistActionRejection: ReturnType<
    typeof makeActionLedger
  >["persistActionRejection"],
) =>
  Effect.gen(function* () {
    const { input, preparedTurn, controlAuthorizer } = dependencies;
    if (
      authorization.approvalId === undefined ||
      controlAuthorizer === undefined
    ) {
      return { ok: true as const };
    }
    const consumption =
      handledOutcome._tag === "Observation"
        ? handledOutcome.approvalConsumption
        : undefined;
    const expectedRevision = authorization.approvalRevision ?? 0;
    const commandBoundAssignWork =
      actionTag === "AssignWork" &&
      authorization.assignWorkEvidence?._tag === "ActionApproval";
    const commandConsumptionMatches =
      consumption !== undefined &&
      consumption.approvalId === authorization.approvalId &&
      consumption.consumedRevision === expectedRevision + 1;
    const consumed =
      commandBoundAssignWork && !commandConsumptionMatches
        ? false
        : yield* controlAuthorizer.consumeApproval({
            approvalId: authorization.approvalId,
            approvalRevision: expectedRevision,
            actionDigest: authorization.actionDigest,
            controlBasisDigest: authorization.controlBasisDigest,
            consumedBy: commandConsumptionMatches
              ? consumption.commandId
              : (loopAction?.logicalActionId ??
                `lac_${sha256Hex(
                  JSON.stringify({
                    executionId: input.execution.executionId,
                    providerTurnId: preparedTurn.manifest.providerTurnId,
                    callRef: invocation.callRef,
                    routeKind: route._tag,
                    actionKind: invocation.toolName,
                  }),
                )}`),
            ...(commandConsumptionMatches
              ? { alreadyConsumedByCommandId: consumption.commandId }
              : {}),
          });
    if (!consumed) {
      const settlement = safetyStop("ControlApprovalConsumptionRejected");
      yield* persistActionRejection(settlement, "ApprovalConsumptionRejected");
      return { ok: false as const, settlement };
    }
    return { ok: true as const };
  });

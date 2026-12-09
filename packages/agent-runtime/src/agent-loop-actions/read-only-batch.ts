import type { ToolInvocation } from "@arbor/model-context";
import type {
  AgentLoopStepActionRecord,
  AgentLoopStepRecord,
  BoundedObservation,
  sessionCausalBindingForWork,
} from "@arbor/ports";
import { Effect } from "effect";
import { safetyStop, stopRequestedSettlement } from "../agent-loop-policy.js";
import { classifyToolRoute } from "../control.js";
import { agentActionSafetyFingerprint } from "../safety-identity.js";
import { ensureLoopStepAction } from "./action-helpers.js";
import type { AgentLoopActionPhaseError } from "./errors.js";
import {
  dispatchExecutableInvocation,
  settleDispatchedExecutableAction,
} from "./executable.js";
import { makeActionLedger } from "./ledger.js";
import type {
  AgentLoopActionDependencies,
  AgentLoopActionOutcome,
} from "./types.js";

const PARALLEL_READ_ONLY_TOOLS = new Set<string>([
  "read",
  "list",
  "glob",
  "grep",
  "fetch",
  "websearch",
  "load_skill",
]);

const DEFAULT_READ_ONLY_CONCURRENCY = 4;

export const isParallelizableReadOnlyTool = (toolName: string): boolean =>
  PARALLEL_READ_ONLY_TOOLS.has(toolName);

export type ReadOnlyBatchOutcome =
  | { readonly _tag: "NotBatch" }
  | {
      readonly _tag: "Return";
      readonly outcome: Exclude<
        AgentLoopActionOutcome,
        { readonly _tag: "Completed" }
      >;
    }
  | {
      readonly _tag: "Consumed";
      readonly nextIndex: number;
      readonly currentLoopStep: AgentLoopStepRecord | undefined;
      readonly durableProgress: boolean;
      readonly mutatingProgress: boolean;
    };

/** Execute contiguous parallelizable read-only executable invocations
 * concurrently while preserving deterministic safety admission and ledger
 * commit ordering. */
export const tryExecuteParallelReadOnlyBatch = (input: {
  readonly dependencies: AgentLoopActionDependencies;
  readonly startIndex: number;
  readonly currentLoopStep: AgentLoopStepRecord | undefined;
  readonly causalBinding:
    | ReturnType<typeof sessionCausalBindingForWork>
    | undefined;
  readonly observations: Array<{
    readonly source: "Runtime" | "Tool";
    readonly observation: BoundedObservation;
  }>;
  readonly durableProgress: boolean;
  readonly mutatingProgress: boolean;
  readonly failedExecutableActionIndexes: Set<number>;
}): Effect.Effect<ReadOnlyBatchOutcome, AgentLoopActionPhaseError> => {
  const { dependencies, startIndex, causalBinding, observations } = input;
  const { decodedOutput, preparedTurn, controlRegistry, admit, now } =
    dependencies;

  let batchEnd = startIndex;
  while (batchEnd < decodedOutput.toolInvocations.length) {
    const candidate = decodedOutput.toolInvocations[batchEnd];
    if (candidate === undefined) break;
    const route = classifyToolRoute(
      preparedTurn.toolRoutes,
      controlRegistry,
      candidate.toolName,
    );
    if (
      route._tag !== "Executable" ||
      !isParallelizableReadOnlyTool(candidate.toolName)
    ) {
      break;
    }
    batchEnd += 1;
  }

  if (
    batchEnd - startIndex < 2 ||
    dependencies.executableInvocationHandler === undefined
  ) {
    return Effect.succeed({ _tag: "NotBatch" });
  }

  return Effect.gen(function* () {
    const stepRef: { current: AgentLoopStepRecord | undefined } = {
      current: input.currentLoopStep,
    };
    const activeItems: Array<{
      readonly actionIndex: number;
      readonly invocation: ToolInvocation;
      readonly loopAction: AgentLoopStepActionRecord | undefined;
      readonly ledger: ReturnType<typeof makeActionLedger>;
    }> = [];

    for (
      let actionIndex = startIndex;
      actionIndex < batchEnd;
      actionIndex += 1
    ) {
      const invocation = decodedOutput.toolInvocations[actionIndex];
      if (invocation === undefined) continue;
      const route = { _tag: "Executable" } as const;
      const stepActionResult = yield* ensureLoopStepAction(
        dependencies,
        stepRef.current,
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
            return stepRef.current;
          },
          set currentLoopStep(value) {
            stepRef.current = value;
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
      if (activityDecision === "Stop") {
        const stopRequested = stopRequestedSettlement(
          dependencies.input.execution,
        );
        const settlement = stopRequested ?? safetyStop("RuntimeSafetyStop");
        yield* ledger.persistActionRejection(
          settlement,
          stopRequested === undefined
            ? "RuntimeSafetyStop"
            : "ExecutionStopping",
          "Interrupted",
        );
        return {
          _tag: "Return",
          outcome: { _tag: "Settle", settlement },
        };
      }
      activeItems.push({
        actionIndex,
        invocation,
        loopAction,
        ledger,
      });
    }

    if (activeItems.length === 0) {
      return {
        _tag: "Consumed",
        nextIndex: batchEnd,
        currentLoopStep: stepRef.current,
        durableProgress: input.durableProgress,
        mutatingProgress: input.mutatingProgress,
      };
    }

    const dispatchedList = yield* Effect.all(
      activeItems.map((item) =>
        dispatchExecutableInvocation(
          dependencies,
          item.invocation,
          item.actionIndex,
          stepRef.current,
          item.loopAction,
        ),
      ),
      { concurrency: DEFAULT_READ_ONLY_CONCURRENCY },
    );

    let durableProgress = input.durableProgress;
    let mutatingProgress = input.mutatingProgress;
    for (let i = 0; i < activeItems.length; i += 1) {
      const item = activeItems[i];
      const dispatched = dispatchedList[i];
      if (item === undefined || dispatched === undefined) continue;
      const settled = yield* settleDispatchedExecutableAction(
        dependencies,
        item.invocation,
        dispatched,
        observations,
        durableProgress,
        item.ledger,
      );
      if (settled._tag !== "Continue") {
        return { _tag: "Return", outcome: settled };
      }
      durableProgress = settled.durableProgress;
      mutatingProgress = mutatingProgress || settled.mutatingProgress;
      if (settled.actionFailed) {
        input.failedExecutableActionIndexes.add(item.actionIndex);
      }
    }

    return {
      _tag: "Consumed",
      nextIndex: batchEnd,
      currentLoopStep: stepRef.current,
      durableProgress,
      mutatingProgress,
    };
  });
};

import {
  type ProviderTurnId,
  providerTurnRepairInferenceId,
} from "@arbor/domain";
import {
  decodeTurn,
  type InstructionFragment,
  type TurnPreparation,
} from "@arbor/model-context";
import type {
  AgentLoopStepRecord,
  ExecutionActivity,
  ProviderRunResult,
} from "@arbor/ports";
import { Effect } from "effect";
import {
  type ModelDecisionOutcome,
  REPAIR_POLICY,
  safetyStop,
} from "../../agent-loop-policy.js";
import { decideRepair } from "../../repair.js";
import type { ModelDecisionDependencies } from "../contract.js";
import type { OverflowRecoveryState } from "../recovery/overflow-state.js";
import type { ProviderResultError } from "./errors.js";

type ResultDependencies = Pick<
  ModelDecisionDependencies,
  | "input"
  | "tx"
  | "loopSteps"
  | "loopStepFence"
  | "providerTurns"
  | "options"
  | "completeProviderTurn"
  | "now"
>;

export type ProviderDecisionResult =
  | ModelDecisionOutcome
  | {
      readonly _tag: "Restart";
      readonly overflow: OverflowRecoveryState;
      readonly repairAttempt: number;
      readonly repairFragments: ReadonlyArray<InstructionFragment>;
    };

/** Persist the successful Provider result, close its activity, and decode
 * or record the exact repair transition. Do not admit another call here. */
export const processSuccessfulProviderResult = (
  dependencies: ResultDependencies,
  phase: {
    readonly turn: number;
    readonly repairAttempt: number;
    readonly providerTurnId: ProviderTurnId;
    readonly loopStep: AgentLoopStepRecord | undefined;
    readonly preparation: Extract<TurnPreparation, { readonly _tag: "Ready" }>;
    readonly providerRun: ProviderRunResult;
    readonly providerAdmission:
      | { readonly activity: ExecutionActivity }
      | undefined;
    readonly conversationExecution: boolean;
    readonly overflow: OverflowRecoveryState;
  },
): Effect.Effect<ProviderDecisionResult, ProviderResultError> => {
  const {
    input,
    tx,
    loopSteps,
    loopStepFence,
    providerTurns,
    options,
    completeProviderTurn,
    now,
  } = dependencies;
  const {
    turn,
    repairAttempt,
    providerTurnId,
    preparation,
    providerRun,
    providerAdmission,
    conversationExecution,
  } = phase;
  return Effect.gen(function* () {
    let loopStep = phase.loopStep;
    const events = providerRun.events;
    if (
      loopStep !== undefined &&
      loopSteps !== undefined &&
      loopStepFence !== undefined
    ) {
      const settled =
        providerTurns === undefined
          ? undefined
          : yield* tx.transact(providerTurns.findSettledResult(providerTurnId));
      if (
        settled?._tag === "SettledSuccess" &&
        options.qualificationProbe !== undefined
      ) {
        yield* Effect.promise(
          () =>
            options.qualificationProbe?.({
              boundary: "AH3BeforeStepAvailable",
              providerTurnId,
            }) ?? Promise.resolve(),
        );
      }
      loopStep = yield* tx.transact(
        loopSteps.transition(
          {
            identity: loopStep.identity,
            expectedRevision: loopStep.revision,
            expectedState: "Prepared",
            next: {
              ...loopStep,
              ...(settled?._tag === "SettledSuccess"
                ? { manifestId: settled.manifestId }
                : {}),
              state: "ProviderResultAvailable",
              decoderVersion: "decode-turn-v1",
              revision: loopStep.revision + 1,
              updatedAt: yield* now(),
            },
          },
          loopStepFence,
        ),
      );
      if (options.qualificationProbe !== undefined) {
        yield* Effect.promise(
          () =>
            options.qualificationProbe?.({
              boundary: "AH3AfterStepAvailable",
              providerTurnId,
            }) ?? Promise.resolve(),
        );
      }
    }
    // D5: end-bracket the provider call (call completion). D1
    // (B-4): report the real ProviderAttempt ordinal observed by
    // ProviderRuntime, so the gate sees actual transient retries
    // (retry never creates a new ProviderTurn — DID §6A.9). The
    // end bracket is not a D4 turn boundary.
    if (providerAdmission !== undefined) {
      const endDecision = yield* completeProviderTurn(
        providerAdmission.activity,
        providerRun.attemptNo,
      );
      if (endDecision === "Stop") {
        const settlement = safetyStop("RuntimeSafetyStop");
        if (
          loopStep !== undefined &&
          loopSteps !== undefined &&
          loopStepFence !== undefined &&
          (loopStep.state === "ProviderResultAvailable" ||
            loopStep.state === "Prepared")
        ) {
          const stoppedStep = loopStep;
          loopStep = yield* tx.transact(
            loopSteps.transition(
              {
                identity: stoppedStep.identity,
                expectedRevision: stoppedStep.revision,
                expectedState: stoppedStep.state,
                next: {
                  ...stoppedStep,
                  state: "SettlementProposed",
                  settlement,
                  revision: stoppedStep.revision + 1,
                  updatedAt: yield* now(),
                },
              },
              loopStepFence,
            ),
          );
        }
        return {
          _tag: "Settle" as const,
          settlement,
        };
      }
    }
    const decoded = decodeTurn(events);
    if (decoded.ok) {
      const usageEvent = [...events]
        .reverse()
        .find((event) => event._tag === "UsageReported");
      const observedInputTokens =
        usageEvent?._tag === "UsageReported"
          ? (usageEvent.inputTokens ?? 0) +
            (usageEvent.cacheReadTokens ?? 0) +
            (usageEvent.cacheWriteTokens ?? 0)
          : undefined;
      return {
        _tag: "Ready" as const,
        turn: preparation.turn,
        output: decoded.output,
        ...(observedInputTokens !== undefined && observedInputTokens > 0
          ? { observedInputTokens }
          : {}),
        ...(loopStep === undefined ? {} : { loopStep }),
        ...(conversationExecution ? { conversation: true } : {}),
      };
    }
    const repair = decideRepair(
      REPAIR_POLICY,
      repairAttempt,
      preparation.turn.manifest.outputContractRef,
      decoded.reason,
    );
    if (repair._tag === "Exhausted") {
      if (
        loopStep !== undefined &&
        loopSteps !== undefined &&
        loopStepFence !== undefined &&
        loopStep.state === "ProviderResultAvailable"
      ) {
        const rejectedStep = loopStep;
        const outputRejected = yield* tx.transact(
          loopSteps.transition(
            {
              identity: rejectedStep.identity,
              expectedRevision: rejectedStep.revision,
              expectedState: "ProviderResultAvailable",
              next: {
                ...rejectedStep,
                state: "OutputRejected",
                repairDisposition: {
                  _tag: "Exhausted",
                  settlement: repair.settlement,
                },
                revision: rejectedStep.revision + 1,
                updatedAt: yield* now(),
              },
            },
            loopStepFence,
          ),
        );
        if (
          repair.settlement._tag === "Failed" &&
          options.qualificationProbe !== undefined
        ) {
          yield* Effect.promise(
            () =>
              options.qualificationProbe?.({
                boundary: "AH4RepairBeforeSettlementProposal",
                providerTurnId,
              }) ?? Promise.resolve(),
          );
        }
        yield* tx.transact(
          loopSteps.transition(
            {
              identity: outputRejected.identity,
              expectedRevision: outputRejected.revision,
              expectedState: "OutputRejected",
              next: {
                ...outputRejected,
                state: "SettlementProposed",
                settlement: repair.settlement,
                revision: outputRejected.revision + 1,
                updatedAt: yield* now(),
              },
            },
            loopStepFence,
          ),
        );
        if (
          repair.settlement._tag === "Failed" &&
          options.qualificationProbe !== undefined
        ) {
          yield* Effect.promise(
            () =>
              options.qualificationProbe?.({
                boundary: "AH4RepairAfterSettlementProposal",
                providerTurnId,
              }) ?? Promise.resolve(),
          );
        }
      }
      return { _tag: "Settle" as const, settlement: repair.settlement };
    }
    if (
      loopStep !== undefined &&
      loopSteps !== undefined &&
      loopStepFence !== undefined &&
      loopStep.state === "ProviderResultAvailable"
    ) {
      const rejectedStep = loopStep;
      const successorIdentity = {
        executionId: input.execution.executionId,
        logicalStepNo: turn,
        repairAttempt: repairAttempt + 1,
      } as const;
      const successorProviderTurnId = providerTurnRepairInferenceId(
        input.execution.executionId,
        turn,
        repairAttempt + 1,
      );
      yield* tx.transact(
        Effect.gen(function* () {
          yield* loopSteps.transition(
            {
              identity: rejectedStep.identity,
              expectedRevision: rejectedStep.revision,
              expectedState: "ProviderResultAvailable",
              next: {
                ...rejectedStep,
                state: "OutputRejected",
                repairDisposition: {
                  _tag: "Retry",
                  successor: {
                    ...successorIdentity,
                    providerTurnId: successorProviderTurnId,
                  },
                },
                successor: {
                  ...successorIdentity,
                  providerTurnId: successorProviderTurnId,
                },
                revision: rejectedStep.revision + 1,
                updatedAt: yield* now(),
              },
            },
            loopStepFence,
          );
          yield* loopSteps.ensureSuccessor(
            rejectedStep.identity,
            {
              identity: successorIdentity,
              predecessor: rejectedStep.identity,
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
    return {
      _tag: "Restart" as const,
      overflow: phase.overflow,
      repairAttempt: repairAttempt + 1,
      repairFragments: [repair.repairFragment],
    };
  });
};

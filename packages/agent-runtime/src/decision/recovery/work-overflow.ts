import {
  type ExecutionSettlement,
  providerTurnOverflowReplacementId as makeOverflowReplacementProviderTurnId,
  providerTurnNativeCompactionId,
  providerTurnSummaryCompactionId,
} from "@arbor/domain";
import type {
  AgentLoopStepIdentity,
  AgentLoopStepProviderTurnLink,
  AgentLoopStepRecord,
  ExecutionDriverError,
  SessionRepositoryService,
  SettledProviderTurnResult,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { isValidOverflowCompactionLinkPair } from "../../agent-loop-step-recovery.js";
import type {
  runSummaryCompaction,
  SummaryCompactionInput,
} from "../../compaction-coordinator.js";
import type { WorkOverflowError } from "./errors.js";
import type { OverflowRecoveryState } from "./overflow-state.js";
import { recoverSettledSummaryOverflow } from "./settled-summary-overflow.js";
import {
  recoverSettledNativeOverflowCompaction,
  recoverUnsettledOverflowCompaction,
  type WorkOverflowDependencies,
  type WorkOverflowResult,
} from "./work-overflow-helpers.js";

/** Recover non-conversation overflow using the existing Session frontier,
 * persisted receipts, and fenced ProviderTurn links. */
export const recoverWorkOverflow = (
  dependencies: WorkOverflowDependencies,
  phase: {
    readonly turn: number;
    readonly loopStepIdentity: AgentLoopStepIdentity;
    readonly loopStep: AgentLoopStepRecord;
    readonly originalInference: Extract<
      SettledProviderTurnResult,
      { readonly _tag: "SettledFailure" }
    >;
    readonly providerTurnLinks: ReadonlyArray<AgentLoopStepProviderTurnLink>;
    readonly inferenceLinks: ReadonlyArray<AgentLoopStepProviderTurnLink>;
    readonly compactionLinks: ReadonlyArray<AgentLoopStepProviderTurnLink>;
    readonly replacementLinks: ReadonlyArray<AgentLoopStepProviderTurnLink>;
    readonly overflow: OverflowRecoveryState;
    readonly currentBindingFingerprint: string;
    readonly providerNativeSupported: boolean;
    readonly compactionDependencies: Parameters<typeof runSummaryCompaction>[1];
    readonly readExecutionTimeline: () => ReturnType<
      SessionRepositoryService["listRecentEntries"]
    >;
    readonly loadWorkCompactionPinning: () => Effect.Effect<
      Pick<
        SummaryCompactionInput,
        "pinnedInstructions" | "pinnedInstructionFragments" | "controlBasis"
      >,
      ExecutionDriverError
    >;
  },
): Effect.Effect<WorkOverflowResult, WorkOverflowError> => {
  const {
    input,
    capability,
    tx,
    loopSteps,
    loopStepFence,
    providerTurns,
    sessions,
    now,
  } = dependencies;
  const {
    turn,
    loopStepIdentity,
    loopStep,
    originalInference,
    providerTurnLinks,
    inferenceLinks,
    compactionLinks,
    currentBindingFingerprint,
    providerNativeSupported,
    compactionDependencies,
    readExecutionTimeline,
    loadWorkCompactionPinning,
  } = phase;
  const activeLoopStep = loopStep;
  return Effect.gen(function* () {
    let {
      overflowRecoveryAttempt,
      replayPersistedContextLimit,
      resumeOverflowCompactionProviderTurnId,
      resumeOverflowNativeCompaction,
      resumeOverflowNativeCompactionInput,
      overflowReplacementProviderTurnId,
    } = phase.overflow;
    const recoveryState = (): OverflowRecoveryState => ({
      overflowRecoveryAttempt,
      replayPersistedContextLimit,
      resumeOverflowCompactionProviderTurnId,
      resumeOverflowNativeCompaction,
      resumeOverflowNativeCompactionInput,
      overflowReplacementProviderTurnId,
    });
    if (providerTurnLinks.length === 0) {
      const inference = originalInference.turn;
      const nativeSupported =
        capability.portableRequestCompatibility?.operationKinds.includes(
          "CompactionNative",
        ) === true;
      const compactionProviderTurnId = nativeSupported
        ? providerTurnNativeCompactionId(
            input.execution.executionId,
            turn,
            inference.contextEpoch,
          )
        : providerTurnSummaryCompactionId(
            input.execution.executionId,
            turn,
            inference.contextEpoch,
          );
      const replacementProviderTurnId = makeOverflowReplacementProviderTurnId(
        input.execution.executionId,
        turn,
      );
      const currentSession = yield* tx.transact(
        sessions.findById(input.execution.sessionId),
      );
      if (
        inference.providerTurnId !== loopStep.providerTurnId ||
        inference.executionId !== input.execution.executionId ||
        inference.sessionId !== input.execution.sessionId ||
        inference.modelRef !== capability.modelRef ||
        Option.isNone(currentSession) ||
        currentSession.value.contextEpoch !== inference.contextEpoch
      ) {
        return yield* Effect.fail<WorkOverflowError>({
          _tag: "AgentLoopStepReplayBindingMismatch",
        });
      }
      const [compactionReceipt, replacementReceipt] = yield* Effect.all(
        [
          tx.transact(
            providerTurns.findSettledResult(compactionProviderTurnId),
          ),
          tx.transact(
            providerTurns.findSettledResult(replacementProviderTurnId),
          ),
        ],
        { concurrency: 1 },
      );
      if (
        compactionReceipt._tag !== "NotFound" ||
        replacementReceipt._tag !== "NotFound"
      ) {
        return yield* Effect.fail<WorkOverflowError>({
          _tag: "AgentLoopStepReplayBindingMismatch",
        });
      }
      yield* tx.transact(
        Effect.gen(function* () {
          const createdAt = yield* now();
          yield* loopSteps.ensureProviderTurnLink(
            {
              identity: loopStepIdentity,
              overflowOrdinal: 0,
              role: "Inference",
              providerTurnId: activeLoopStep.providerTurnId,
              contextEpoch: inference.contextEpoch,
              state: "SettledFailure",
              createdAt,
            },
            loopStepFence,
          );
          yield* loopSteps.ensureProviderTurnLink(
            {
              identity: loopStepIdentity,
              overflowOrdinal: 0,
              role: "OverflowCompaction",
              providerTurnId: compactionProviderTurnId,
              predecessorProviderTurnId: activeLoopStep.providerTurnId,
              contextEpoch: inference.contextEpoch,
              state: "Prepared",
              createdAt,
            },
            loopStepFence,
          );
        }),
      );
      replayPersistedContextLimit = true;
    } else if (inferenceLinks.length > 0 || compactionLinks.length > 0) {
      const inferenceLink = inferenceLinks[0];
      const compactionLink = compactionLinks[0];
      if (
        inferenceLink === undefined ||
        compactionLink === undefined ||
        !isValidOverflowCompactionLinkPair(
          providerTurnLinks,
          loopStep.providerTurnId,
          [
            providerTurnSummaryCompactionId(
              input.execution.executionId,
              turn,
              compactionLink.contextEpoch,
            ),
            providerTurnNativeCompactionId(
              input.execution.executionId,
              turn,
              compactionLink.contextEpoch,
            ),
          ],
        )
      ) {
        return yield* Effect.fail<WorkOverflowError>({
          _tag: "AgentLoopStepReplayBindingMismatch",
        });
      }
      const [inferenceReceipt, compactionReceipt, compactionManifest] =
        yield* Effect.all(
          [
            tx.transact(
              providerTurns.findSettledResult(inferenceLink.providerTurnId),
            ),
            tx.transact(
              providerTurns.findSettledResult(compactionLink.providerTurnId),
            ),
            tx.transact(
              providerTurns.findManifestByTurn(compactionLink.providerTurnId),
            ),
          ],
          { concurrency: 1 },
        );
      if (
        inferenceReceipt._tag !== "SettledFailure" ||
        inferenceReceipt.failureKind !== "ContextLimitExceeded" ||
        inferenceReceipt.turn.executionId !== input.execution.executionId ||
        inferenceReceipt.turn.sessionId !== input.execution.sessionId ||
        inferenceReceipt.turn.contextEpoch !== inferenceLink.contextEpoch
      ) {
        return yield* Effect.fail<WorkOverflowError>({
          _tag: "AgentLoopStepReplayBindingMismatch",
        });
      }
      if (
        compactionReceipt._tag === "NotFound" ||
        compactionReceipt._tag === "Unsettled"
      ) {
        const unsettled = yield* recoverUnsettledOverflowCompaction(
          dependencies,
          {
            turn,
            currentBindingFingerprint,
            compactionLink,
            compactionReceipt,
            compactionManifest,
          },
        );
        resumeOverflowCompactionProviderTurnId =
          unsettled.resumeOverflowCompactionProviderTurnId;
        resumeOverflowNativeCompaction =
          unsettled.resumeOverflowNativeCompaction;
        resumeOverflowNativeCompactionInput =
          unsettled.resumeOverflowNativeCompactionInput;
      } else if (
        compactionReceipt._tag === "SettledSuccess" &&
        compactionReceipt.turn.outputContractRef ===
          "provider-native-compaction-v1"
      ) {
        const settledNative = yield* recoverSettledNativeOverflowCompaction(
          dependencies,
          {
            turn,
            loopStepIdentity,
            providerTurnLinks,
            compactionLink,
            compactionReceipt,
            compactionManifest,
            currentBindingFingerprint,
            providerNativeSupported,
            compactionDependencies,
            readExecutionTimeline,
            loadWorkCompactionPinning,
          },
        );
        if (settledNative._tag === "Complete") {
          return { _tag: "Complete" as const, outcome: settledNative.outcome };
        }
        if (settledNative._tag === "Restart") {
          overflowRecoveryAttempt = 1;
          overflowReplacementProviderTurnId =
            settledNative.overflowReplacementProviderTurnId;
          return { _tag: "Restart" as const, overflow: recoveryState() };
        }
      } else if (compactionReceipt._tag === "SettledSuccess") {
        return yield* recoverSettledSummaryOverflow(dependencies, {
          turn,
          loopStepIdentity,
          providerTurnLinks,
          compactionLink,
          compactionReceipt,
          compactionManifest,
          currentBindingFingerprint,
          overflow: recoveryState(),
        });
      } else if (compactionReceipt._tag === "SettledFailure") {
        if (
          compactionReceipt.turn.providerTurnId !==
            compactionLink.providerTurnId ||
          compactionReceipt.turn.executionId !== input.execution.executionId ||
          compactionReceipt.turn.sessionId !== input.execution.sessionId ||
          compactionReceipt.turn.contextEpoch !== compactionLink.contextEpoch
        ) {
          return yield* Effect.fail<WorkOverflowError>({
            _tag: "AgentLoopStepReplayBindingMismatch",
          });
        }
        const settlement: ExecutionSettlement =
          compactionReceipt.finishReason === "Cancelled"
            ? {
                _tag: "Interrupted",
                result: {
                  _tag: "ControlledInterruption",
                  reason: "ProviderTurnSettled:Cancelled",
                },
              }
            : {
                _tag: "Failed",
                failure: {
                  _tag: "ExecutionFailure",
                  reason: `ProviderTurnSettled:${compactionReceipt.finishReason}`,
                },
              };
        if (activeLoopStep.state === "Prepared") {
          yield* tx.transact(
            loopSteps.transition(
              {
                identity: activeLoopStep.identity,
                expectedRevision: activeLoopStep.revision,
                expectedState: "Prepared",
                next: {
                  ...activeLoopStep,
                  state: "SettlementProposed",
                  settlement,
                  revision: activeLoopStep.revision + 1,
                  updatedAt: yield* now(),
                },
              },
              loopStepFence,
            ),
          );
        }
        return {
          _tag: "Complete" as const,
          outcome: { _tag: "Settle" as const, settlement },
        };
      } else {
        return yield* Effect.fail<WorkOverflowError>({
          _tag: "AgentLoopStepReplayBindingMismatch",
        });
      }
    }
    return { _tag: "Ready" as const, overflow: recoveryState() };
  });
};

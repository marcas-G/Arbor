import { executionEpisode } from "@arbor/domain";
import { projectSessionTimeline } from "@arbor/model-context";
import type {
  ExecutionDriverError,
  SessionRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { ModelDecisionOutcome } from "../agent-loop-policy.js";
import {
  nativeCheckpointOwnerExecutionId,
  nativeCompactionProviderTurnId,
} from "../checkpoint/native-evidence.js";
import type {
  runCompaction,
  SummaryCompactionInput,
} from "../compaction-coordinator.js";
import type { StartupRecoveryError } from "./errors.js";
import {
  recoverUnlinkedPendingNativeCompaction,
  resolveExistingStartupCheckpointCursor,
  type StartupDependencies,
} from "./startup-recovery-helpers.js";

export interface DecisionCursor {
  readonly turn: number;
  readonly repairAttempt: number;
}

export type StartupRecoveryResult =
  | { readonly _tag: "Ready"; readonly cursor: DecisionCursor }
  | { readonly _tag: "Complete"; readonly outcome: ModelDecisionOutcome };

/** Recover the exact durable checkpoint owner before creating a new Prepared
 * step. The decision driver owns the process-local cursor; this phase returns
 * its resolved value or an existing terminal outcome. E09: store, transaction
 * and compaction failures propagate as their narrow union; the decision
 * driver folds once at its ExecutionDriverError boundary. */
export const recoverStartupDecision = (
  dependencies: StartupDependencies,
  phase: {
    readonly cursor: DecisionCursor;
    readonly currentBindingFingerprint: string;
    readonly providerNativeSupported: boolean;
    readonly compactionDependencies: Parameters<typeof runCompaction>[1];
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
): Effect.Effect<StartupRecoveryResult, StartupRecoveryError> => {
  const {
    input,
    tx,
    loopSteps,
    loopStepFence,
    providerTurns,
    sessions,
    options,
  } = dependencies;
  const {
    currentBindingFingerprint,
    providerNativeSupported,
    compactionDependencies,
    readExecutionTimeline,
    loadWorkCompactionPinning,
  } = phase;
  return Effect.gen(function* () {
    let { turn, repairAttempt } = phase.cursor;
    if (
      executionEpisode(input.execution)?._tag === "WorkEpisode" &&
      providerTurns !== undefined &&
      loopSteps !== undefined
    ) {
      const startupTimeline = yield* tx.transact(readExecutionTimeline());
      const startupProjection = projectSessionTimeline(
        startupTimeline,
        currentBindingFingerprint,
        providerNativeSupported,
      );
      const startupCheckpoint = startupProjection.nativeCheckpoint;
      const startupSession = yield* tx.transact(
        sessions.findById(input.execution.sessionId),
      );
      let startupCheckpointInherited = false;
      if (
        startupCheckpoint?.providerTurnId !== undefined &&
        Option.isSome(startupSession)
      ) {
        const startupNativeTurnId = nativeCompactionProviderTurnId(
          startupCheckpoint.providerTurnId,
        );
        if (startupNativeTurnId !== null) {
          const startupManifest = yield* tx.transact(
            providerTurns.findManifestByTurn(startupNativeTurnId),
          );
          const ownerExecutionId =
            startupManifest === null
              ? undefined
              : nativeCheckpointOwnerExecutionId(startupManifest.manifestJson);
          startupCheckpointInherited =
            ownerExecutionId !== undefined &&
            ownerExecutionId !== input.execution.executionId;
        }
      }
      if (
        startupCheckpoint === undefined &&
        !startupCheckpointInherited &&
        Option.isSome(startupSession) &&
        loopStepFence !== undefined
      ) {
        const pendingNative = yield* tx.transact(
          providerTurns.findNativeCompactionsBySessionEpoch({
            sessionId: input.execution.sessionId,
            contextEpoch: startupSession.value.contextEpoch,
          }),
        );
        if (pendingNative.length > 1) {
          if (options.qualificationProbe !== undefined) {
            yield* Effect.promise(
              () =>
                options.qualificationProbe?.({
                  boundary: "AH19NativeCheckpointRecovery",
                  stage: `NativeCompactionCandidateAmbiguity:count=${pendingNative.length}`,
                  executionId: String(input.execution.executionId),
                  providerTurnId: pendingNative[0]?.providerTurnId ?? "unknown",
                }) ?? Promise.resolve(),
            );
          }
          return yield* Effect.fail<StartupRecoveryError>({
            _tag: "AgentLoopStepReplayBindingMismatch",
          });
        }
        const candidate = pendingNative[0];
        const candidateSourceLinkOption =
          candidate === undefined
            ? Option.none()
            : yield* tx.transact(
                loopSteps.findProviderTurnLinkByProviderTurnId(
                  candidate.providerTurnId,
                ),
              );
        if (
          Option.isSome(candidateSourceLinkOption) &&
          candidateSourceLinkOption.value.role !== "OverflowCompaction"
        ) {
          return yield* Effect.fail<StartupRecoveryError>({
            _tag: "AgentLoopStepReplayBindingMismatch",
          });
        }
        // P20 owns every Native ProviderTurn with an OverflowCompaction link.
        // Only unlinked ordinary compactions may use this Session/epoch scan.
        if (
          candidate !== undefined &&
          !Option.isSome(candidateSourceLinkOption)
        ) {
          const outcome = yield* recoverUnlinkedPendingNativeCompaction(
            dependencies,
            {
              currentBindingFingerprint,
              compactionDependencies,
              loadWorkCompactionPinning,
            },
            startupSession.value,
            candidate,
          );
          if (outcome._tag === "Complete") return outcome.result;
          turn = outcome.cursor.turn;
          repairAttempt = outcome.cursor.repairAttempt;
        }
      }
      if (
        startupCheckpoint?.providerTurnId !== undefined &&
        startupCheckpoint.fromEpoch !== undefined &&
        Option.isSome(startupSession) &&
        !startupCheckpointInherited &&
        startupCheckpoint.toEpoch === Number(startupSession.value.contextEpoch)
      ) {
        const resolvedCursor = yield* resolveExistingStartupCheckpointCursor(
          dependencies,
          startupCheckpoint,
          startupSession.value,
        );
        turn = resolvedCursor.turn;
        repairAttempt = resolvedCursor.repairAttempt;
      }
    }
    const resumeExactActionStepIdentity = options.resumeExactActionStepIdentity;
    if (
      resumeExactActionStepIdentity !== undefined &&
      resumeExactActionStepIdentity.executionId === input.execution.executionId
    ) {
      turn = resumeExactActionStepIdentity.logicalStepNo;
      repairAttempt = resumeExactActionStepIdentity.repairAttempt;
    }
    return { _tag: "Ready" as const, cursor: { turn, repairAttempt } };
  });
};

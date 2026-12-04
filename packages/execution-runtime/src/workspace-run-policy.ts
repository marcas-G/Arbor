import {
  type ClassifyWorkspaceRunInput,
  classifyUnifiedRunFailure,
  classifyWorkspaceRun,
  extractSafeRunDiagnostic,
  isWorkInitiationToolName,
  type UnifiedRunFailureCategory,
  type UnifiedRunFailureClassification,
  type UnifiedRunFailureDisposition,
  type UnifiedRunFailureInput,
  type UnifiedRunTrack,
  type WorkspaceRunMode,
  type WorkspaceRunPolicy,
} from "@arbor/application";
import {
  type ExecutionSettlement,
  isTurnBudgetHandoffSettlement,
  type WorkId,
} from "@arbor/domain";

export {
  type ClassifyWorkspaceRunInput,
  classifyUnifiedRunFailure,
  classifyWorkspaceRun,
  extractSafeRunDiagnostic,
  isWorkInitiationToolName,
  type UnifiedRunFailureCategory,
  type UnifiedRunFailureClassification,
  type UnifiedRunFailureDisposition,
  type UnifiedRunFailureInput,
  type UnifiedRunTrack,
  type WorkspaceRunMode,
  type WorkspaceRunPolicy,
};

export interface WorkspaceWakeContinuationInput {
  readonly runPolicy: WorkspaceRunPolicy;
  readonly settlement: ExecutionSettlement | undefined;
  readonly workId: WorkId | undefined;
  readonly lastContinuedWorkId: WorkId | undefined;
  readonly consecutiveAutoContinuations: number;
  readonly maxAutoContinuations: number;
}

export interface WorkspaceWakeContinuationDecision {
  readonly shouldContinue: boolean;
  readonly nextContinuedWorkId: WorkId | undefined;
  readonly nextConsecutiveAutoContinuations: number;
}

/**
 * Unified bounded auto-continuation decision for `consumeWorkspaceWake`.
 * Only `GoalDirected` runs (WorkEpisode or mid-run promoted conversational
 * turns) that settle with `TurnBudgetHandoff` may auto-continue, and always
 * within the finite `maxAutoContinuations` budget.
 */
export const decideWorkspaceWakeContinuation = (
  input: WorkspaceWakeContinuationInput,
): WorkspaceWakeContinuationDecision => {
  if (
    !input.runPolicy.allowAutoContinuation ||
    input.settlement === undefined ||
    !isTurnBudgetHandoffSettlement(input.settlement)
  ) {
    return {
      shouldContinue: false,
      nextContinuedWorkId: input.lastContinuedWorkId,
      nextConsecutiveAutoContinuations: input.consecutiveAutoContinuations,
    };
  }
  const activeWorkId = input.workId ?? input.runPolicy.promotedWorkId;
  const resetCount =
    activeWorkId !== undefined && input.lastContinuedWorkId !== activeWorkId
      ? 0
      : input.consecutiveAutoContinuations;
  if (resetCount < input.maxAutoContinuations) {
    return {
      shouldContinue: true,
      nextContinuedWorkId: activeWorkId,
      nextConsecutiveAutoContinuations: resetCount + 1,
    };
  }
  return {
    shouldContinue: false,
    nextContinuedWorkId: activeWorkId,
    nextConsecutiveAutoContinuations: resetCount,
  };
};

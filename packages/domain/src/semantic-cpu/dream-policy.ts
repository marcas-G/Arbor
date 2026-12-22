export interface DreamingGuardrailPolicy {
  readonly enabled: boolean;
  readonly minIdleMinutes: number;
  readonly maxDailyAutoRunsPerWorkspace: number;
}

/**
 * INV-10 (`02 §4.5` / `02 §8 #10`): background idle Dreaming is strictly opt-in
 * and must default to disabled until explicitly enabled by the user.
 */
export const DEFAULT_DREAMING_GUARDRAIL_POLICY: DreamingGuardrailPolicy = {
  enabled: false,
  minIdleMinutes: 10,
  maxDailyAutoRunsPerWorkspace: 2,
};

export type DreamingIneligibilityReason =
  | "Disabled"
  | "WorkspaceActive"
  | "IdleWindowNotMet"
  | "NoNewActivity"
  | "DailyCapReached"
  | "BudgetExceeded";

export type DreamingEligibilityResult =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: DreamingIneligibilityReason };

export const evaluateDreamingEligibility = (input: {
  readonly policy: DreamingGuardrailPolicy;
  readonly hasActiveExecution: boolean;
  readonly idleMs: number;
  readonly hasNewActivitySinceWatermark: boolean;
  readonly dailyAutoRunsCompletedToday: number;
  readonly withinFinOpsBudget: boolean;
}): DreamingEligibilityResult => {
  if (!input.policy.enabled) {
    return { eligible: false, reason: "Disabled" };
  }
  if (input.hasActiveExecution) {
    return { eligible: false, reason: "WorkspaceActive" };
  }
  if (!input.hasNewActivitySinceWatermark) {
    return { eligible: false, reason: "NoNewActivity" };
  }
  const minIdleMs = Math.max(1, input.policy.minIdleMinutes) * 60_000;
  if (input.idleMs < minIdleMs) {
    return { eligible: false, reason: "IdleWindowNotMet" };
  }
  if (
    input.dailyAutoRunsCompletedToday >=
    Math.max(0, input.policy.maxDailyAutoRunsPerWorkspace)
  ) {
    return { eligible: false, reason: "DailyCapReached" };
  }
  if (!input.withinFinOpsBudget) {
    return { eligible: false, reason: "BudgetExceeded" };
  }
  return { eligible: true };
};

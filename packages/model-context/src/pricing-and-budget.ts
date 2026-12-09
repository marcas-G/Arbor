import type { CanonicalUsage, FinOpsBudgetSnapshot } from "@arbor/ports";

/**
 * Batch 2 (#213): Versioned model pricing sheet (including cache read/write
 * discounts) and deterministic hard FinOps budget cap evaluator.
 */

export interface ModelPricingEntry {
  readonly modelPattern: string;
  readonly inputPer1MUsd: number;
  readonly outputPer1MUsd: number;
  readonly cacheReadPer1MUsd: number;
  readonly cacheWritePer1MUsd: number;
}

export const MODEL_PRICING_SHEET_VERSION = "2026-12-v1";

export const MODEL_PRICING_SHEET: ReadonlyArray<ModelPricingEntry> = [
  {
    modelPattern: "claude-opus-4",
    inputPer1MUsd: 15,
    outputPer1MUsd: 75,
    cacheReadPer1MUsd: 1.5,
    cacheWritePer1MUsd: 18.75,
  },
  {
    modelPattern: "claude-sonnet-4",
    inputPer1MUsd: 3,
    outputPer1MUsd: 15,
    cacheReadPer1MUsd: 0.3,
    cacheWritePer1MUsd: 3.75,
  },
  {
    modelPattern: "claude-3-7-sonnet",
    inputPer1MUsd: 3,
    outputPer1MUsd: 15,
    cacheReadPer1MUsd: 0.3,
    cacheWritePer1MUsd: 3.75,
  },
  {
    modelPattern: "claude-3-5-haiku",
    inputPer1MUsd: 0.8,
    outputPer1MUsd: 4,
    cacheReadPer1MUsd: 0.08,
    cacheWritePer1MUsd: 1,
  },
  {
    modelPattern: "claude-haiku-4",
    inputPer1MUsd: 1,
    outputPer1MUsd: 5,
    cacheReadPer1MUsd: 0.1,
    cacheWritePer1MUsd: 1.25,
  },
  {
    modelPattern: "claude-3-5-sonnet",
    inputPer1MUsd: 3,
    outputPer1MUsd: 15,
    cacheReadPer1MUsd: 0.3,
    cacheWritePer1MUsd: 3.75,
  },
  {
    modelPattern: "gpt-5",
    inputPer1MUsd: 2.5,
    outputPer1MUsd: 10,
    cacheReadPer1MUsd: 0.25,
    cacheWritePer1MUsd: 2.5,
  },
  {
    modelPattern: "gpt-4o-mini",
    inputPer1MUsd: 0.15,
    outputPer1MUsd: 0.6,
    cacheReadPer1MUsd: 0.075,
    cacheWritePer1MUsd: 0.15,
  },
  {
    modelPattern: "gpt-4o",
    inputPer1MUsd: 2.5,
    outputPer1MUsd: 10,
    cacheReadPer1MUsd: 1.25,
    cacheWritePer1MUsd: 2.5,
  },
  {
    modelPattern: "gpt-4.1",
    inputPer1MUsd: 2,
    outputPer1MUsd: 8,
    cacheReadPer1MUsd: 0.5,
    cacheWritePer1MUsd: 2,
  },
  {
    modelPattern: "o4-mini",
    inputPer1MUsd: 1.1,
    outputPer1MUsd: 4.4,
    cacheReadPer1MUsd: 0.275,
    cacheWritePer1MUsd: 1.1,
  },
  {
    modelPattern: "o3-mini",
    inputPer1MUsd: 1.1,
    outputPer1MUsd: 4.4,
    cacheReadPer1MUsd: 0.55,
    cacheWritePer1MUsd: 1.1,
  },
  {
    modelPattern: "o3",
    inputPer1MUsd: 2,
    outputPer1MUsd: 8,
    cacheReadPer1MUsd: 0.5,
    cacheWritePer1MUsd: 2,
  },
  {
    modelPattern: "o1",
    inputPer1MUsd: 15,
    outputPer1MUsd: 60,
    cacheReadPer1MUsd: 7.5,
    cacheWritePer1MUsd: 15,
  },
  {
    modelPattern: "gemini-2.5-pro",
    inputPer1MUsd: 1.25,
    outputPer1MUsd: 10,
    cacheReadPer1MUsd: 0.31,
    cacheWritePer1MUsd: 1.25,
  },
  {
    modelPattern: "gemini-2.5-flash",
    inputPer1MUsd: 0.15,
    outputPer1MUsd: 0.6,
    cacheReadPer1MUsd: 0.0375,
    cacheWritePer1MUsd: 0.15,
  },
  {
    modelPattern: "gemini-2.0-flash",
    inputPer1MUsd: 0.1,
    outputPer1MUsd: 0.4,
    cacheReadPer1MUsd: 0.025,
    cacheWritePer1MUsd: 0.1,
  },
  {
    modelPattern: "deepseek-reasoner",
    inputPer1MUsd: 0.55,
    outputPer1MUsd: 2.19,
    cacheReadPer1MUsd: 0.14,
    cacheWritePer1MUsd: 0.55,
  },
  {
    modelPattern: "deepseek-chat",
    inputPer1MUsd: 0.27,
    outputPer1MUsd: 1.1,
    cacheReadPer1MUsd: 0.07,
    cacheWritePer1MUsd: 0.27,
  },
  {
    modelPattern: "qwen",
    inputPer1MUsd: 0.4,
    outputPer1MUsd: 1.2,
    cacheReadPer1MUsd: 0.1,
    cacheWritePer1MUsd: 0.4,
  },
];

export const lookupModelPricing = (
  modelRef: string,
): ModelPricingEntry | undefined => {
  const lower = modelRef.toLowerCase();
  return MODEL_PRICING_SHEET.find((entry) =>
    lower.includes(entry.modelPattern),
  );
};

/**
 * R2.4c canonical token input: `inputTokens` is always the **uncached** prompt
 * token count (all provider adapters normalize `inputTokens` before emitting
 * `UsageReported`). `reasoningTokens` is billed at `outputPer1MUsd` and
 * included in `billedOutputTokens` and `totalUsageTokens`.
 */
export interface TurnUsageEstimateInput {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface CostEstimateResult {
  readonly known: boolean;
  readonly estimatedUsd: number;
  readonly cacheSavingsUsd: number;
  readonly billedOutputTokens: number;
  readonly totalTokens: number;
  readonly priceSheetVersion: string;
}

const sanitizeTokenCount = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) ? Math.max(0, value) : 0;

export const billedOutputTokens = (usage: TurnUsageEstimateInput): number =>
  sanitizeTokenCount(usage.outputTokens) +
  sanitizeTokenCount(usage.reasoningTokens);

export const totalUsageTokens = (usage: TurnUsageEstimateInput): number =>
  sanitizeTokenCount(usage.inputTokens) +
  billedOutputTokens(usage) +
  sanitizeTokenCount(usage.cacheReadTokens) +
  sanitizeTokenCount(usage.cacheWriteTokens);

export const turnUsageFromCanonical = (
  usage: CanonicalUsage,
): TurnUsageEstimateInput => ({
  inputTokens: sanitizeTokenCount(usage.inputTokens ?? 0),
  outputTokens: sanitizeTokenCount(usage.outputTokens ?? 0),
  ...(usage.reasoningTokens !== null
    ? { reasoningTokens: sanitizeTokenCount(usage.reasoningTokens) }
    : {}),
  ...(usage.cacheReadTokens !== null
    ? { cacheReadTokens: sanitizeTokenCount(usage.cacheReadTokens) }
    : {}),
  ...(usage.cacheWriteTokens !== null
    ? { cacheWriteTokens: sanitizeTokenCount(usage.cacheWriteTokens) }
    : {}),
});

export const estimateTurnCostUsd = (
  modelRef: string,
  usage: TurnUsageEstimateInput,
): CostEstimateResult => {
  const uncachedInput = sanitizeTokenCount(usage.inputTokens);
  const cacheRead = sanitizeTokenCount(usage.cacheReadTokens);
  const cacheWrite = sanitizeTokenCount(usage.cacheWriteTokens);
  const billedOutput = billedOutputTokens(usage);
  const totalTokens = uncachedInput + billedOutput + cacheRead + cacheWrite;
  const entry = lookupModelPricing(modelRef);
  if (entry === undefined) {
    return {
      known: false,
      estimatedUsd: 0,
      cacheSavingsUsd: 0,
      billedOutputTokens: billedOutput,
      totalTokens,
      priceSheetVersion: MODEL_PRICING_SHEET_VERSION,
    };
  }
  const cost =
    (uncachedInput * entry.inputPer1MUsd +
      billedOutput * entry.outputPer1MUsd +
      cacheRead * entry.cacheReadPer1MUsd +
      cacheWrite * entry.cacheWritePer1MUsd) /
    1_000_000;
  const savings =
    (cacheRead * Math.max(0, entry.inputPer1MUsd - entry.cacheReadPer1MUsd)) /
    1_000_000;
  return {
    known: true,
    estimatedUsd: Number(cost.toFixed(6)),
    cacheSavingsUsd: Number(savings.toFixed(6)),
    billedOutputTokens: billedOutput,
    totalTokens,
    priceSheetVersion: MODEL_PRICING_SHEET_VERSION,
  };
};

export type FinOpsBudgetCapDimension =
  | "workCostUsd"
  | "dailyCostUsd"
  | "workTokens";

export interface BudgetCapEvaluation {
  readonly allowed: boolean;
  readonly warningReached: boolean;
  readonly reason?: string;
  readonly exceededDimension?: FinOpsBudgetCapDimension;
}

export interface EvaluateFinOpsBudgetCapInput {
  readonly workCostUsd: number;
  readonly dailyCostUsd: number;
  readonly workTokens: number;
  readonly maxWorkCostUsd: number | null;
  readonly maxDailyCostUsd: number | null;
  readonly maxWorkTokens: number | null;
  readonly warningRatio?: number;
}

export interface EvaluateFinOpsBudgetSnapshotOptions {
  readonly pendingCostUsd?: number;
  readonly pendingTokens?: number;
}

const isFiniteLimit = (value: number | null): value is number =>
  value !== null && Number.isFinite(value);

const sanitizeNonNegative = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) ? Math.max(0, value) : 0;

export const evaluateFinOpsBudgetCap = (
  input: EvaluateFinOpsBudgetCapInput,
): BudgetCapEvaluation => {
  const rawRatio =
    input.warningRatio !== undefined && Number.isFinite(input.warningRatio)
      ? input.warningRatio
      : 0.8;
  const ratio = Math.min(0.99, Math.max(0.5, rawRatio));
  const workCostUsd = sanitizeNonNegative(input.workCostUsd);
  const dailyCostUsd = sanitizeNonNegative(input.dailyCostUsd);
  const workTokens = sanitizeNonNegative(input.workTokens);
  if (
    isFiniteLimit(input.maxWorkCostUsd) &&
    workCostUsd >= input.maxWorkCostUsd
  ) {
    return {
      allowed: false,
      warningReached: true,
      exceededDimension: "workCostUsd",
      reason: `Work cost cap reached ($${workCostUsd.toFixed(4)} / $${input.maxWorkCostUsd.toFixed(2)})`,
    };
  }
  if (
    isFiniteLimit(input.maxDailyCostUsd) &&
    dailyCostUsd >= input.maxDailyCostUsd
  ) {
    return {
      allowed: false,
      warningReached: true,
      exceededDimension: "dailyCostUsd",
      reason: `Daily cost cap reached ($${dailyCostUsd.toFixed(4)} / $${input.maxDailyCostUsd.toFixed(2)})`,
    };
  }
  if (isFiniteLimit(input.maxWorkTokens) && workTokens >= input.maxWorkTokens) {
    return {
      allowed: false,
      warningReached: true,
      exceededDimension: "workTokens",
      reason: `Work token cap reached (${workTokens} / ${input.maxWorkTokens})`,
    };
  }
  const warningReached =
    (isFiniteLimit(input.maxWorkCostUsd) &&
      workCostUsd >= input.maxWorkCostUsd * ratio) ||
    (isFiniteLimit(input.maxDailyCostUsd) &&
      dailyCostUsd >= input.maxDailyCostUsd * ratio) ||
    (isFiniteLimit(input.maxWorkTokens) &&
      workTokens >= input.maxWorkTokens * ratio);
  return { allowed: true, warningReached };
};

export const evaluateFinOpsBudgetSnapshot = (
  snapshot: FinOpsBudgetSnapshot,
  options?: EvaluateFinOpsBudgetSnapshotOptions,
): BudgetCapEvaluation => {
  const pendingCostUsd = sanitizeNonNegative(options?.pendingCostUsd);
  const pendingTokens = sanitizeNonNegative(options?.pendingTokens);
  return evaluateFinOpsBudgetCap({
    workCostUsd: snapshot.usage.workCostUsd + pendingCostUsd,
    dailyCostUsd: snapshot.usage.dailyCostUsd + pendingCostUsd,
    workTokens: snapshot.usage.workTokens + pendingTokens,
    maxWorkCostUsd: snapshot.settings.maxWorkCostUsd,
    maxDailyCostUsd: snapshot.settings.maxDailyCostUsd,
    maxWorkTokens: snapshot.settings.maxWorkTokens,
    warningRatio: snapshot.settings.warningRatio,
  });
};

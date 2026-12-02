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
    modelPattern: "gpt-5",
    inputPer1MUsd: 2.5,
    outputPer1MUsd: 10,
    cacheReadPer1MUsd: 0.25,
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
    modelPattern: "o3",
    inputPer1MUsd: 2,
    outputPer1MUsd: 8,
    cacheReadPer1MUsd: 0.5,
    cacheWritePer1MUsd: 2,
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

export interface TurnUsageEstimateInput {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface CostEstimateResult {
  readonly known: boolean;
  readonly estimatedUsd: number;
  readonly cacheSavingsUsd: number;
  readonly priceSheetVersion: string;
}

export const estimateTurnCostUsd = (
  modelRef: string,
  usage: TurnUsageEstimateInput,
): CostEstimateResult => {
  const entry = lookupModelPricing(modelRef);
  if (entry === undefined) {
    return {
      known: false,
      estimatedUsd: 0,
      cacheSavingsUsd: 0,
      priceSheetVersion: MODEL_PRICING_SHEET_VERSION,
    };
  }
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0);
  const uncachedInput = Math.max(0, usage.inputTokens - cacheRead);
  const cost =
    (uncachedInput * entry.inputPer1MUsd +
      usage.outputTokens * entry.outputPer1MUsd +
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
    priceSheetVersion: MODEL_PRICING_SHEET_VERSION,
  };
};

export interface BudgetCapEvaluation {
  readonly allowed: boolean;
  readonly warningReached: boolean;
  readonly reason?: string;
}

export const evaluateFinOpsBudgetCap = (input: {
  readonly workCostUsd: number;
  readonly dailyCostUsd: number;
  readonly workTokens: number;
  readonly maxWorkCostUsd: number | null;
  readonly maxDailyCostUsd: number | null;
  readonly maxWorkTokens: number | null;
  readonly warningRatio?: number;
}): BudgetCapEvaluation => {
  const ratio = Math.min(0.99, Math.max(0.5, input.warningRatio ?? 0.8));
  if (
    input.maxWorkCostUsd !== null &&
    input.workCostUsd >= input.maxWorkCostUsd
  ) {
    return {
      allowed: false,
      warningReached: true,
      reason: `Work cost cap reached ($${input.workCostUsd.toFixed(4)} / $${input.maxWorkCostUsd.toFixed(2)})`,
    };
  }
  if (
    input.maxDailyCostUsd !== null &&
    input.dailyCostUsd >= input.maxDailyCostUsd
  ) {
    return {
      allowed: false,
      warningReached: true,
      reason: `Daily cost cap reached ($${input.dailyCostUsd.toFixed(4)} / $${input.maxDailyCostUsd.toFixed(2)})`,
    };
  }
  if (input.maxWorkTokens !== null && input.workTokens >= input.maxWorkTokens) {
    return {
      allowed: false,
      warningReached: true,
      reason: `Work token cap reached (${input.workTokens} / ${input.maxWorkTokens})`,
    };
  }
  const warningReached =
    (input.maxWorkCostUsd !== null &&
      input.workCostUsd >= input.maxWorkCostUsd * ratio) ||
    (input.maxDailyCostUsd !== null &&
      input.dailyCostUsd >= input.maxDailyCostUsd * ratio) ||
    (input.maxWorkTokens !== null &&
      input.workTokens >= input.maxWorkTokens * ratio);
  return { allowed: true, warningReached };
};

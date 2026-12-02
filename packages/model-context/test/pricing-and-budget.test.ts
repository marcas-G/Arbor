import { describe, expect, it } from "vitest";
import {
  estimateTurnCostUsd,
  evaluateFinOpsBudgetCap,
} from "../src/pricing-and-budget.js";

describe("Batch 2 (#213): FinOps pricing & hard budget cap evaluation", () => {
  it("estimates USD cost including cache read discounts across major model families", () => {
    const claude = estimateTurnCostUsd("claude-sonnet-4-20250514", {
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 80_000,
    });
    expect(claude.known).toBe(true);
    // uncached 20k * $3/M = $0.06, cacheRead 80k * $0.30/M = $0.024, output 10k * $15/M = $0.15 -> $0.234
    expect(claude.estimatedUsd).toBeCloseTo(0.234, 4);
    expect(claude.cacheSavingsUsd).toBeCloseTo(0.216, 4);

    const unknown = estimateTurnCostUsd("custom-local-model-xyz", {
      inputTokens: 1000,
      outputTokens: 500,
    });
    expect(unknown.known).toBe(false);
  });

  it("enforces hard work/daily cost & token budget caps and flags warning threshold", () => {
    expect(
      evaluateFinOpsBudgetCap({
        workCostUsd: 0.5,
        dailyCostUsd: 2,
        workTokens: 10_000,
        maxWorkCostUsd: 1,
        maxDailyCostUsd: 10,
        maxWorkTokens: 100_000,
      }),
    ).toEqual({ allowed: true, warningReached: false });

    expect(
      evaluateFinOpsBudgetCap({
        workCostUsd: 0.85,
        dailyCostUsd: 2,
        workTokens: 10_000,
        maxWorkCostUsd: 1,
        maxDailyCostUsd: 10,
        maxWorkTokens: 100_000,
      }),
    ).toEqual({ allowed: true, warningReached: true });

    const blocked = evaluateFinOpsBudgetCap({
      workCostUsd: 1.05,
      dailyCostUsd: 2,
      workTokens: 10_000,
      maxWorkCostUsd: 1,
      maxDailyCostUsd: 10,
      maxWorkTokens: 100_000,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("Work cost cap reached");
  });
});

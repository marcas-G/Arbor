import { UNKNOWN_USAGE } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import {
  billedOutputTokens,
  estimateTurnCostUsd,
  evaluateFinOpsBudgetCap,
  evaluateFinOpsBudgetSnapshot,
  totalUsageTokens,
  turnUsageFromCanonical,
} from "../src/pricing-and-budget.js";

describe("Batch 2 (#213) & R2.4c: FinOps pricing & hard budget cap evaluation", () => {
  it("treats inputTokens as uncached without double-subtracting cacheReadTokens", () => {
    const claude = estimateTurnCostUsd("claude-sonnet-4-20250514", {
      inputTokens: 20_000,
      outputTokens: 10_000,
      cacheReadTokens: 80_000,
    });
    expect(claude.known).toBe(true);
    // uncached 20k * $3/M = $0.06, cacheRead 80k * $0.30/M = $0.024, output 10k * $15/M = $0.15 -> $0.234
    expect(claude.estimatedUsd).toBeCloseTo(0.234, 4);
    expect(claude.cacheSavingsUsd).toBeCloseTo(0.216, 4);
    expect(claude.billedOutputTokens).toBe(10_000);
    expect(claude.totalTokens).toBe(110_000);

    // If inputTokens is 100k uncached alongside 80k cacheRead, do NOT subtract 80k from 100k
    const claudeUncached100k = estimateTurnCostUsd("claude-sonnet-4-20250514", {
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 80_000,
    });
    // 100k * $3/M ($0.30) + 80k * $0.30/M ($0.024) + 10k * $15/M ($0.15) = $0.474
    expect(claudeUncached100k.estimatedUsd).toBeCloseTo(0.474, 4);
    expect(claudeUncached100k.totalTokens).toBe(190_000);

    const unknown = estimateTurnCostUsd("custom-local-model-xyz", {
      inputTokens: 1000,
      outputTokens: 500,
      reasoningTokens: 250,
    });
    expect(unknown.known).toBe(false);
    expect(unknown.billedOutputTokens).toBe(750);
    expect(unknown.totalTokens).toBe(1750);
  });

  it("includes reasoningTokens in billed output tokens, total tokens, and USD cost", () => {
    const gpt5 = estimateTurnCostUsd("gpt-5", {
      inputTokens: 10_000,
      outputTokens: 2_000,
      reasoningTokens: 8_000,
      cacheReadTokens: 5_000,
      cacheWriteTokens: 1_000,
    });
    expect(gpt5.known).toBe(true);
    expect(gpt5.billedOutputTokens).toBe(10_000);
    expect(gpt5.totalTokens).toBe(26_000);
    // 10k * $2.5/M (0.025) + 10k * $10/M (0.10) + 5k * $0.25/M (0.00125) + 1k * $2.5/M (0.0025) = 0.12875
    expect(gpt5.estimatedUsd).toBeCloseTo(0.12875, 5);
    expect(
      billedOutputTokens({
        inputTokens: 10,
        outputTokens: 20,
        reasoningTokens: 30,
      }),
    ).toBe(50);
    expect(
      totalUsageTokens({
        inputTokens: 10,
        outputTokens: 20,
        reasoningTokens: 30,
        cacheReadTokens: 40,
        cacheWriteTokens: 50,
      }),
    ).toBe(150);

    expect(turnUsageFromCanonical(UNKNOWN_USAGE)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(
      turnUsageFromCanonical({
        inputTokens: 100,
        outputTokens: 20,
        reasoningTokens: 40,
        cacheReadTokens: 50,
        cacheWriteTokens: null,
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 40,
      cacheReadTokens: 50,
    });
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
    expect(blocked.exceededDimension).toBe("workCostUsd");
    expect(blocked.reason).toContain("Work cost cap reached");
  });

  it("evaluates FinOpsBudgetSnapshot cleanly for pre-turn runtime admission", () => {
    const baseSnapshot = {
      settings: {
        maxWorkCostUsd: 2,
        maxDailyCostUsd: 5,
        maxWorkTokens: 50_000,
        warningRatio: 0.8,
      },
      usage: {
        workTokens: 40_000,
        workCostUsd: 1.2,
        dailyCostUsd: 3.0,
        projectTokens: 40_000,
        projectCostUsd: 3.0,
        workspaceTokens: 40_000,
        workspaceCostUsd: 1.2,
      },
    };

    expect(evaluateFinOpsBudgetSnapshot(baseSnapshot)).toEqual({
      allowed: true,
      warningReached: true,
    });

    const tokenBlocked = evaluateFinOpsBudgetSnapshot(baseSnapshot, {
      pendingTokens: 10_000,
    });
    expect(tokenBlocked.allowed).toBe(false);
    expect(tokenBlocked.exceededDimension).toBe("workTokens");

    const dailyBlocked = evaluateFinOpsBudgetSnapshot(
      {
        ...baseSnapshot,
        settings: { ...baseSnapshot.settings, maxWorkCostUsd: 10 },
      },
      {
        pendingCostUsd: 2.0,
      },
    );
    expect(dailyBlocked.allowed).toBe(false);
    expect(dailyBlocked.exceededDimension).toBe("dailyCostUsd");
  });
});

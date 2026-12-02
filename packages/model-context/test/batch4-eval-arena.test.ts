import { describe, expect, it } from "vitest";
import {
  programCaseRunner,
  rankArenaCandidates,
  runRealTaskEvalSuite,
  V3_EVAL_SUITES,
} from "../src/index.js";

describe("Batch 4 (Issue 218): Benchmark Eval Harness & Best-of-N Arena", () => {
  it("runs real-task eval suites and generates scored Markdown scorecards", async () => {
    const suite = V3_EVAL_SUITES[0];
    if (suite === undefined) throw new Error("expected V3_EVAL_SUITES[0]");
    const scorecard = await runRealTaskEvalSuite(suite, async (evalCase) => ({
      passed: programCaseRunner(evalCase),
      tokensUsed: 150,
      notes: "ok",
    }));
    expect(scorecard.passed).toBe(true);
    expect(scorecard.passRate).toBe(1);
    expect(scorecard.markdownSummary).toContain("# Eval Scorecard:");
  });

  it("ranks Best-of-N Arena candidates prioritizing verification pass then cost and latency", () => {
    const ranked = rankArenaCandidates([
      {
        candidateId: "c-fail",
        label: "Fast but failing",
        modelRef: "fast-model",
        diffSummary: "+10 -2",
        testsPassed: false,
        totalTokens: 1000,
        estimatedCostUsd: 0.01,
        durationMs: 2000,
      },
      {
        candidateId: "c-pass-slow",
        label: "Slow passing",
        modelRef: "heavy-model",
        diffSummary: "+20 -5",
        testsPassed: true,
        totalTokens: 8000,
        estimatedCostUsd: 0.5,
        durationMs: 40_000,
      },
      {
        candidateId: "c-pass-best",
        label: "Balanced passing",
        modelRef: "sonnet-4",
        diffSummary: "+12 -4",
        testsPassed: true,
        totalTokens: 3000,
        estimatedCostUsd: 0.08,
        durationMs: 6000,
      },
    ]);
    expect(ranked[0]?.candidateId).toBe("c-pass-best");
    expect(ranked[1]?.candidateId).toBe("c-pass-slow");
    expect(ranked[2]?.candidateId).toBe("c-fail");
  });
});

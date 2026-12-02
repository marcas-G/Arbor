import type { EvalCase, EvalSuite } from "./eval.js";

/**
 * Real-task Benchmark Eval Harness Runner & Prompt Manifest Inspector formatter
 * (Issue 218).
 */

export interface RealTaskEvalExecution {
  readonly caseId: string;
  readonly passed: boolean;
  readonly latencyMs: number;
  readonly tokensUsed: number;
  readonly notes?: string;
}

export interface RealTaskEvalScorecard {
  readonly suiteId: string;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly passRate: number;
  readonly avgLatencyMs: number;
  readonly totalTokens: number;
  readonly passed: boolean;
  readonly results: ReadonlyArray<RealTaskEvalExecution>;
  readonly markdownSummary: string;
}

export type AsyncEvalCaseExecutor = (evalCase: EvalCase) => Promise<{
  readonly passed: boolean;
  readonly tokensUsed: number;
  readonly notes?: string;
}>;

export const runRealTaskEvalSuite = async (
  suite: EvalSuite,
  executor: AsyncEvalCaseExecutor,
): Promise<RealTaskEvalScorecard> => {
  const results: RealTaskEvalExecution[] = [];
  for (const evalCase of suite.cases) {
    const start = Date.now();
    const outcome = await executor(evalCase);
    const latencyMs = Math.max(0, Date.now() - start);
    results.push({
      caseId: evalCase.caseId,
      passed: outcome.passed,
      latencyMs,
      tokensUsed: outcome.tokensUsed,
      ...(outcome.notes !== undefined ? { notes: outcome.notes } : {}),
    });
  }

  const totalCases = results.length;
  const passedCases = results.filter((r) => r.passed).length;
  const passRate = totalCases === 0 ? 1 : passedCases / totalCases;
  const totalLatency = results.reduce((sum, r) => sum + r.latencyMs, 0);
  const avgLatencyMs =
    totalCases === 0 ? 0 : Math.round(totalLatency / totalCases);
  const totalTokens = results.reduce((sum, r) => sum + r.tokensUsed, 0);
  const passed = passRate >= suite.acceptance.minPassRate;

  const lines = [
    `# Eval Scorecard: ${suite.suiteId}`,
    `- Pass Rate: ${(passRate * 100).toFixed(1)}% (${passedCases}/${totalCases}, threshold ${(suite.acceptance.minPassRate * 100).toFixed(1)}%)`,
    `- Status: ${passed ? "PASS" : "FAIL"}`,
    `- Avg Latency: ${avgLatencyMs}ms · Total Tokens: ${totalTokens}`,
    "",
    "| Case | Passed | Latency (ms) | Tokens | Notes |",
    "|---|---|---:|---:|---|",
    ...results.map(
      (r) =>
        `| ${r.caseId} | ${r.passed ? "PASS" : "FAIL"} | ${r.latencyMs} | ${r.tokensUsed} | ${r.notes ?? ""} |`,
    ),
  ];

  return {
    suiteId: suite.suiteId,
    totalCases,
    passedCases,
    passRate,
    avgLatencyMs,
    totalTokens,
    passed,
    results,
    markdownSummary: lines.join("\n"),
  };
};

export interface ArenaCandidateInput {
  readonly candidateId: string;
  readonly label: string;
  readonly modelRef: string;
  readonly diffSummary: string;
  readonly testsPassed: boolean;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
  readonly durationMs: number;
}

export interface ScoredArenaCandidate extends ArenaCandidateInput {
  readonly score: number;
}

/** Deterministic Best-of-N candidate scorer: verification pass dominates,
 * followed by lower cost and faster completion. */
export const rankArenaCandidates = (
  candidates: ReadonlyArray<ArenaCandidateInput>,
): ReadonlyArray<ScoredArenaCandidate> => {
  const scored = candidates.map((c) => {
    const passPoints = c.testsPassed ? 100 : 0;
    const costPenalty = Math.min(30, c.estimatedCostUsd * 10);
    const speedPenalty = Math.min(20, c.durationMs / 10_000);
    const score = Number(
      Math.max(0, passPoints - costPenalty - speedPenalty).toFixed(2),
    );
    return { ...c, score };
  });
  return [...scored].sort((a, b) => b.score - a.score);
};

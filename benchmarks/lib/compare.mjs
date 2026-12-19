import { readFileSync, writeFileSync } from "node:fs";
import { classifyFailureRootCause } from "./telemetry.mjs";

const avg = (values) => {
  const valid = values.filter(
    (v) => typeof v === "number" && Number.isFinite(v),
  );
  if (valid.length === 0) return null;
  return valid.reduce((a, b) => a + b, 0) / valid.length;
};

const sum = (values) =>
  values
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .reduce((a, b) => a + b, 0);

const pctDelta = (base, cand) => {
  if (
    typeof base !== "number" ||
    typeof cand !== "number" ||
    !Number.isFinite(base) ||
    !Number.isFinite(cand) ||
    base === 0
  ) {
    return null;
  }
  return Number((((cand - base) / base) * 100).toFixed(1));
};

const absDelta = (base, cand, digits = 1) => {
  if (
    typeof base !== "number" ||
    typeof cand !== "number" ||
    !Number.isFinite(base) ||
    !Number.isFinite(cand)
  ) {
    return null;
  }
  return Number((cand - base).toFixed(digits));
};

const taskKeyOf = (trial) => trial.taskId ?? trial.instanceId;

const dimensionOf = (trial) =>
  trial.dimension ?? trial.language ?? trial.repo ?? "general";

const normalizeTrial = (raw) => {
  const telemetry = raw.telemetry ?? raw.run?.telemetry ?? null;
  const usage = telemetry?.usage ?? raw.usage ?? raw.run?.usage ?? {};
  const verification = telemetry?.verification ?? null;
  const tools = telemetry?.tools ?? null;
  const provider = telemetry?.provider ?? null;
  const resolved = Boolean(raw.resolved ?? raw.grade?.resolved);
  const reworks = verification?.deliveryGateReworks ?? 0;
  const firstPass = resolved && reworks === 0;
  const reworkRecovered = resolved && reworks > 0;
  const providerErrors = provider
    ? Object.values(provider.errorCounts ?? {}).reduce(
        (acc, v) => acc + (typeof v === "number" ? v : 0),
        0,
      )
    : null;

  return {
    taskKey: taskKeyOf(raw),
    dimension: dimensionOf(raw),
    agent: raw.agent ?? "arbor",
    resolved,
    firstPass,
    reworkRecovered,
    reworks,
    outcome: raw.outcome ?? classifyFailureRootCause(raw),
    rootCause: raw.rootCause ?? classifyFailureRootCause(raw),
    durationMs:
      typeof raw.durationMs === "number"
        ? raw.durationMs
        : typeof raw.run?.durationMs === "number"
          ? raw.run.durationMs
          : null,
    totalTokens:
      typeof usage.totalTokens === "number" ? usage.totalTokens : null,
    estimatedUsd:
      typeof usage.estimatedUsd === "number" ? usage.estimatedUsd : null,
    cacheHitRatePct:
      typeof usage.cacheHitRatePct === "number" ? usage.cacheHitRatePct : null,
    turns: typeof usage.turns === "number" ? usage.turns : null,
    toolFailureRatePct:
      typeof tools?.failureRatePct === "number" ? tools.failureRatePct : null,
    providerErrors,
    verificationsTotal: verification?.total ?? null,
  };
};

export const aggregateTrials = (trials) => {
  const total = trials.length;
  const resolved = trials.filter((t) => t.resolved).length;
  const firstPass = trials.filter((t) => t.firstPass).length;
  const withRework = trials.filter((t) => t.reworks > 0);
  const reworkRecovered = withRework.filter((t) => t.reworkRecovered).length;

  const rootCauses = {};
  for (const t of trials) {
    rootCauses[t.rootCause] = (rootCauses[t.rootCause] ?? 0) + 1;
  }

  return {
    total,
    resolved,
    resolveRatePct:
      total > 0 ? Number(((resolved / total) * 100).toFixed(1)) : 0,
    firstPass,
    firstPassRatePct:
      total > 0 ? Number(((firstPass / total) * 100).toFixed(1)) : 0,
    reworkTriggered: withRework.length,
    reworkRecovered,
    reworkRecoveryRatePct:
      withRework.length > 0
        ? Number(((reworkRecovered / withRework.length) * 100).toFixed(1))
        : null,
    avgDurationMs: avg(trials.map((t) => t.durationMs)),
    avgTokens: avg(trials.map((t) => t.totalTokens)),
    totalUsd: trials.some((t) => t.estimatedUsd !== null)
      ? Number(sum(trials.map((t) => t.estimatedUsd)).toFixed(6))
      : null,
    avgUsd: avg(trials.map((t) => t.estimatedUsd)),
    avgCacheHitRatePct: avg(trials.map((t) => t.cacheHitRatePct)),
    avgTurns: avg(trials.map((t) => t.turns)),
    avgToolFailureRatePct: avg(trials.map((t) => t.toolFailureRatePct)),
    totalProviderErrors: trials.some((t) => t.providerErrors !== null)
      ? sum(trials.map((t) => t.providerErrors))
      : null,
    rootCauses,
  };
};

/**
 * Compare two benchmark summary objects (A = baseline, B = candidate).
 * Supports both cross-run commit/config A/B diffs and same-run head-to-head
 * comparisons via `baselineAgent` / `candidateAgent`.
 */
export const compareBenchmarkSummaries = (
  baselineSummary,
  candidateSummary,
  options = {},
) => {
  const baselineAgent =
    options.baselineAgent ?? baselineSummary?.manifest?.agents?.[0] ?? "arbor";
  const candidateAgent =
    options.candidateAgent ??
    candidateSummary?.manifest?.agents?.[0] ??
    baselineAgent;

  const baseTrials = (baselineSummary?.trials ?? [])
    .map(normalizeTrial)
    .filter((t) => t.agent === baselineAgent);
  const candTrials = (candidateSummary?.trials ?? [])
    .map(normalizeTrial)
    .filter((t) => t.agent === candidateAgent);

  const baseMap = new Map(baseTrials.map((t) => [t.taskKey, t]));
  const candMap = new Map(candTrials.map((t) => [t.taskKey, t]));

  const sharedKeys = [...baseMap.keys()].filter((k) => candMap.has(k)).sort();
  const baseOnlyKeys = [...baseMap.keys()]
    .filter((k) => !candMap.has(k))
    .sort();
  const candOnlyKeys = [...candMap.keys()]
    .filter((k) => !baseMap.has(k))
    .sort();

  const pairedBase = sharedKeys.map((k) => baseMap.get(k));
  const pairedCand = sharedKeys.map((k) => candMap.get(k));

  const fixed = [];
  const regressed = [];
  const bothPassed = [];
  const bothFailed = [];

  for (const key of sharedKeys) {
    const b = baseMap.get(key);
    const c = candMap.get(key);
    const entry = {
      taskKey: key,
      dimension: c.dimension,
      baselineOutcome: b.rootCause,
      candidateOutcome: c.rootCause,
      durationDeltaPct: pctDelta(b.durationMs, c.durationMs),
      tokensDeltaPct: pctDelta(b.totalTokens, c.totalTokens),
      usdDeltaPct: pctDelta(b.estimatedUsd, c.estimatedUsd),
      cacheHitDeltaPts: absDelta(b.cacheHitRatePct, c.cacheHitRatePct, 1),
    };
    if (!b.resolved && c.resolved) fixed.push(entry);
    else if (b.resolved && !c.resolved) regressed.push(entry);
    else if (b.resolved && c.resolved) bothPassed.push(entry);
    else bothFailed.push(entry);
  }

  const baseAgg = aggregateTrials(pairedBase);
  const candAgg = aggregateTrials(pairedCand);

  const dimensions = [
    ...new Set(sharedKeys.map((k) => candMap.get(k).dimension)),
  ].sort();
  const byDimension = dimensions.map((dim) => {
    const dimBase = aggregateTrials(
      pairedBase.filter((t) => t.dimension === dim),
    );
    const dimCand = aggregateTrials(
      pairedCand.filter((t) => t.dimension === dim),
    );
    return {
      dimension: dim,
      sharedTasks: dimBase.total,
      baselineResolveRatePct: dimBase.resolveRatePct,
      candidateResolveRatePct: dimCand.resolveRatePct,
      resolveDeltaPts: absDelta(
        dimBase.resolveRatePct,
        dimCand.resolveRatePct,
        1,
      ),
      durationDeltaPct: pctDelta(dimBase.avgDurationMs, dimCand.avgDurationMs),
      tokensDeltaPct: pctDelta(dimBase.avgTokens, dimCand.avgTokens),
      usdDeltaPct: pctDelta(dimBase.totalUsd, dimCand.totalUsd),
    };
  });

  const deltas = {
    resolveRateDeltaPts: absDelta(
      baseAgg.resolveRatePct,
      candAgg.resolveRatePct,
      1,
    ),
    firstPassRateDeltaPts: absDelta(
      baseAgg.firstPassRatePct,
      candAgg.firstPassRatePct,
      1,
    ),
    avgDurationDeltaPct: pctDelta(baseAgg.avgDurationMs, candAgg.avgDurationMs),
    avgTokensDeltaPct: pctDelta(baseAgg.avgTokens, candAgg.avgTokens),
    totalUsdDeltaPct: pctDelta(baseAgg.totalUsd, candAgg.totalUsd),
    avgCacheHitDeltaPts: absDelta(
      baseAgg.avgCacheHitRatePct,
      candAgg.avgCacheHitRatePct,
      1,
    ),
    avgToolFailureDeltaPts: absDelta(
      baseAgg.avgToolFailureRatePct,
      candAgg.avgToolFailureRatePct,
      1,
    ),
    providerErrorsDelta: absDelta(
      baseAgg.totalProviderErrors,
      candAgg.totalProviderErrors,
      0,
    ),
  };

  return {
    schema: "arbor/benchmark-compare/v1",
    baseline: {
      runId: baselineSummary?.manifest?.runId ?? "baseline",
      commit: baselineSummary?.manifest?.arborCommit ?? "unknown",
      model: baselineSummary?.manifest?.provider?.model ?? "unknown",
      agent: baselineAgent,
      metrics: baseAgg,
    },
    candidate: {
      runId: candidateSummary?.manifest?.runId ?? "candidate",
      commit: candidateSummary?.manifest?.arborCommit ?? "unknown",
      model: candidateSummary?.manifest?.provider?.model ?? "unknown",
      agent: candidateAgent,
      metrics: candAgg,
    },
    coverage: {
      sharedTasks: sharedKeys.length,
      baselineOnlyTasks: baseOnlyKeys.length,
      candidateOnlyTasks: candOnlyKeys.length,
    },
    deltas,
    transitions: {
      fixed,
      regressed,
      bothPassed,
      bothFailed,
    },
    byDimension,
    verdict:
      regressed.length > 0
        ? "REGRESSION_DETECTED"
        : fixed.length > 0
          ? "IMPROVED"
          : "NEUTRAL",
  };
};

const fmtSigned = (v, suffix = "") => {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  const prefix = v > 0 ? "+" : "";
  return `${prefix}${v}${suffix}`;
};

const fmtNum = (v, digits = 1, suffix = "") => {
  if (v === null || v === undefined || Number.isNaN(v)) return "—";
  return `${Number(v).toFixed(digits)}${suffix}`;
};

const fmtSec = (ms) =>
  typeof ms === "number" && Number.isFinite(ms)
    ? `${(ms / 1000).toFixed(1)}s`
    : "—";

const fmtUsd = (usd) =>
  typeof usd === "number" && Number.isFinite(usd) ? `$${usd.toFixed(4)}` : "—";

export const renderComparisonMarkdown = (comparison) => {
  const b = comparison.baseline;
  const c = comparison.candidate;
  const d = comparison.deltas;
  const lines = [
    "# Arbor Benchmark A/B Comparison Scorecard",
    "",
    `- **Verdict**: \`${comparison.verdict}\``,
    `- **Baseline**: \`${b.runId}\` (agent: \`${b.agent}\`, commit: \`${b.commit}\`, model: \`${b.model}\`)`,
    `- **Candidate**: \`${c.runId}\` (agent: \`${c.agent}\`, commit: \`${c.commit}\`, model: \`${c.model}\`)`,
    `- **Paired Tasks**: \`${comparison.coverage.sharedTasks}\` (baseline-only: ${comparison.coverage.baselineOnlyTasks}, candidate-only: ${comparison.coverage.candidateOnlyTasks})`,
    "",
    "## Overall Deltas (Paired Tasks)",
    "",
    "| Metric | Baseline | Candidate | Delta |",
    "| :--- | :---: | :---: | :---: |",
    `| Resolve Rate | ${b.metrics.resolved}/${b.metrics.total} (${fmtNum(b.metrics.resolveRatePct, 1, "%")}) | ${c.metrics.resolved}/${c.metrics.total} (${fmtNum(c.metrics.resolveRatePct, 1, "%")}) | **${fmtSigned(d.resolveRateDeltaPts, " pts")}** |`,
    `| First-Pass Rate | ${b.metrics.firstPass}/${b.metrics.total} (${fmtNum(b.metrics.firstPassRatePct, 1, "%")}) | ${c.metrics.firstPass}/${c.metrics.total} (${fmtNum(c.metrics.firstPassRatePct, 1, "%")}) | ${fmtSigned(d.firstPassRateDeltaPts, " pts")} |`,
    `| Avg Duration | ${fmtSec(b.metrics.avgDurationMs)} | ${fmtSec(c.metrics.avgDurationMs)} | ${fmtSigned(d.avgDurationDeltaPct, "%")} |`,
    `| Avg Tokens | ${fmtNum(b.metrics.avgTokens, 0)} | ${fmtNum(c.metrics.avgTokens, 0)} | ${fmtSigned(d.avgTokensDeltaPct, "%")} |`,
    `| Total Est. Cost | ${fmtUsd(b.metrics.totalUsd)} | ${fmtUsd(c.metrics.totalUsd)} | ${fmtSigned(d.totalUsdDeltaPct, "%")} |`,
    `| Avg Prompt Cache Hit | ${fmtNum(b.metrics.avgCacheHitRatePct, 1, "%")} | ${fmtNum(c.metrics.avgCacheHitRatePct, 1, "%")} | ${fmtSigned(d.avgCacheHitDeltaPts, " pts")} |`,
    `| Avg Tool Error Rate | ${fmtNum(b.metrics.avgToolFailureRatePct, 1, "%")} | ${fmtNum(c.metrics.avgToolFailureRatePct, 1, "%")} | ${fmtSigned(d.avgToolFailureDeltaPts, " pts")} |`,
    `| Provider Errors (400/429/etc.) | ${b.metrics.totalProviderErrors ?? "—"} | ${c.metrics.totalProviderErrors ?? "—"} | ${fmtSigned(d.providerErrorsDelta)} |`,
    "",
  ];

  if (comparison.byDimension.length > 0) {
    lines.push("## Per-Dimension Breakdown", "");
    lines.push(
      "| Dimension | Tasks | Baseline % | Candidate % | Resolve Δ | Time Δ | Cost Δ |",
    );
    lines.push("| :--- | :---: | :---: | :---: | :---: | :---: | :---: |");
    for (const dim of comparison.byDimension) {
      lines.push(
        `| \`${dim.dimension}\` | ${dim.sharedTasks} | ${fmtNum(dim.baselineResolveRatePct, 1, "%")} | ${fmtNum(dim.candidateResolveRatePct, 1, "%")} | ${fmtSigned(dim.resolveDeltaPts, " pts")} | ${fmtSigned(dim.durationDeltaPct, "%")} | ${fmtSigned(dim.usdDeltaPct, "%")} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Task Transitions", "");
  lines.push(
    `- **Fixed (FAIL -> PASS)**: ${comparison.transitions.fixed.length}`,
  );
  for (const t of comparison.transitions.fixed) {
    lines.push(
      `  - \`${t.taskKey}\` (${t.dimension}): \`${t.baselineOutcome}\` -> \`RESOLVED\` (time ${fmtSigned(t.durationDeltaPct, "%")}, cost ${fmtSigned(t.usdDeltaPct, "%")})`,
    );
  }
  lines.push(
    `- **Regressed (PASS -> FAIL)**: ${comparison.transitions.regressed.length}`,
  );
  for (const t of comparison.transitions.regressed) {
    lines.push(
      `  - \`${t.taskKey}\` (${t.dimension}): \`RESOLVED\` -> \`${t.candidateOutcome}\``,
    );
  }
  lines.push(`- **Both Passed**: ${comparison.transitions.bothPassed.length}`);
  lines.push(`- **Both Failed**: ${comparison.transitions.bothFailed.length}`);
  lines.push("");

  return `${lines.join("\n")}\n`;
};

export const compareSummaryFiles = ({
  baselinePath,
  candidatePath,
  baselineAgent,
  candidateAgent,
  outJsonPath,
  outMdPath,
}) => {
  const baselineSummary = JSON.parse(readFileSync(baselinePath, "utf8"));
  const candidateSummary = JSON.parse(readFileSync(candidatePath, "utf8"));
  const comparison = compareBenchmarkSummaries(
    baselineSummary,
    candidateSummary,
    { baselineAgent, candidateAgent },
  );
  const markdown = renderComparisonMarkdown(comparison);
  if (outJsonPath) {
    writeFileSync(
      outJsonPath,
      `${JSON.stringify(comparison, null, 2)}\n`,
      "utf8",
    );
  }
  if (outMdPath) {
    writeFileSync(outMdPath, markdown, "utf8");
  }
  return { comparison, markdown };
};

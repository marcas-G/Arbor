import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { aggregateTrials } from "../../lib/compare.mjs";
import { classifyFailureRootCause } from "../../lib/telemetry.mjs";

const fmtDuration = (ms) => {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60)
    .toString()
    .padStart(2, "0");
  return `${min}m${rem}s`;
};

const fmtTokens = (n) => {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
};

const fmtUsd = (usd) =>
  typeof usd === "number" && Number.isFinite(usd) ? `$${usd.toFixed(4)}` : "—";

const fmtPct = (pct) =>
  typeof pct === "number" && Number.isFinite(pct) ? `${pct.toFixed(1)}%` : "—";

const toNormalizedSummaryTrial = (trial) => {
  const telemetry = trial.run?.telemetry ?? null;
  const usage = telemetry?.usage ?? trial.run?.usage ?? null;
  const rootCause = trial.skipped ? "SKIPPED" : classifyFailureRootCause(trial);
  return {
    taskId: trial.taskId,
    instanceId: trial.taskId,
    dimension: trial.dimension,
    tier: trial.tier,
    language: trial.language,
    agent: trial.agent,
    skipped: Boolean(trial.skipped),
    outcome: rootCause,
    rootCause,
    resolved: Boolean(trial.grade?.resolved),
    testsPassed: Boolean(trial.grade?.testsPassed),
    failedInvariants: trial.grade?.failedInvariants ?? [],
    durationMs: trial.run?.durationMs ?? null,
    gradeDurationMs: trial.grade?.durationMs ?? null,
    patchBytes: trial.patch?.patchBytes ?? null,
    usage,
    telemetry,
    extra: trial.run?.extra ?? null,
    error: trial.run?.error ?? null,
  };
};

export const writeE2eReport = ({
  runDir,
  manifest,
  tasks,
  trials,
  daemonBoundaryCheck = null,
}) => {
  const summaryTrials = trials.map(toNormalizedSummaryTrial);
  const agents = manifest.agents;

  const agentStats = agents.map((agent) => {
    const mine = summaryTrials.filter((t) => t.agent === agent && !t.skipped);
    const agg = aggregateTrials(
      mine.map((t) => ({
        taskKey: t.taskId,
        dimension: t.dimension,
        agent: t.agent,
        resolved: t.resolved,
        firstPass:
          t.resolved &&
          (t.telemetry?.verification?.deliveryGateReworks ?? 0) === 0,
        reworkRecovered:
          t.resolved &&
          (t.telemetry?.verification?.deliveryGateReworks ?? 0) > 0,
        reworks: t.telemetry?.verification?.deliveryGateReworks ?? 0,
        outcome: t.outcome,
        rootCause: t.rootCause,
        durationMs: t.durationMs,
        totalTokens: t.usage?.totalTokens ?? null,
        estimatedUsd: t.usage?.estimatedUsd ?? null,
        cacheHitRatePct: t.usage?.cacheHitRatePct ?? null,
        turns: t.usage?.turns ?? null,
        toolFailureRatePct: t.telemetry?.tools?.failureRatePct ?? null,
        providerErrors: t.telemetry?.provider
          ? Object.values(t.telemetry.provider.errorCounts ?? {}).reduce(
              (a, b) => a + b,
              0,
            )
          : null,
      })),
    );
    return { agent, ...agg };
  });

  const dimensions = [...new Set(tasks.map((t) => t.dimension))].sort();
  const byDimension = dimensions.map((dim) => {
    const dimTrials = summaryTrials.filter(
      (t) => t.dimension === dim && !t.skipped,
    );
    const perAgent = {};
    for (const agent of agents) {
      const aTrials = dimTrials.filter((t) => t.agent === agent);
      const passed = aTrials.filter((t) => t.resolved).length;
      perAgent[agent] = {
        resolved: passed,
        total: aTrials.length,
        resolveRatePct:
          aTrials.length > 0
            ? Number(((passed / aTrials.length) * 100).toFixed(1))
            : 0,
      };
    }
    return { dimension: dim, perAgent };
  });

  const summary = {
    schema: "arbor/e2e-benchmark-summary/v1",
    manifest,
    agentStats,
    byDimension,
    daemonBoundaryCheck,
    trials: summaryTrials,
  };

  const summaryPath = join(runDir, "summary.json");
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

  const lines = [
    "# Arbor End-to-End Capability Benchmark Report",
    "",
    "## Run Metadata",
    "",
    `- **Run ID**: \`${manifest.runId}\``,
    `- **Mode**: \`${manifest.mode}\` (tier: \`${manifest.tier}\`, tasks: \`${tasks.length}\`)`,
    `- **Timestamp**: \`${manifest.startedAt}\``,
    `- **Arbor Commit**: \`${manifest.arborCommit}\``,
    `- **Provider**: \`${manifest.provider.model}\` (\`${manifest.provider.protocolFamily ?? "none"}\`, reasoning: \`${manifest.provider.reasoningEffort ?? "none"}\`)`,
    `- **Per-Task Timeout**: \`${manifest.timeoutSec}s\``,
    "",
    "## Agent Summary",
    "",
    "| Agent | Resolved | First-Pass | Rework Rec. | Avg Time | Avg Tokens | Est. USD | Cache % | Tool Err % | P-Errs |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
  ];

  for (const s of agentStats) {
    const reworkCell =
      s.reworkTriggered > 0
        ? `${s.reworkRecovered}/${s.reworkTriggered} (${fmtPct(s.reworkRecoveryRatePct)})`
        : "—";
    lines.push(
      `| **${s.agent}** | ${s.resolved}/${s.total} (${fmtPct(s.resolveRatePct)}) | ${s.firstPass}/${s.total} (${fmtPct(s.firstPassRatePct)}) | ${reworkCell} | ${fmtDuration(s.avgDurationMs)} | ${fmtTokens(s.avgTokens)} | ${fmtUsd(s.totalUsd)} | ${fmtPct(s.avgCacheHitRatePct)} | ${fmtPct(s.avgToolFailureRatePct)} | ${s.totalProviderErrors ?? "—"} |`,
    );
  }
  lines.push("");

  lines.push("## Dimension Scorecard", "");
  lines.push(`| Dimension | ${agents.map((a) => `\`${a}\``).join(" | ")} |`);
  lines.push(`| :--- | ${agents.map(() => ":---:").join(" | ")} |`);
  for (const dim of byDimension) {
    const cells = agents.map((a) => {
      const st = dim.perAgent[a];
      return st && st.total > 0
        ? `${st.resolved}/${st.total} (${st.resolveRatePct.toFixed(1)}%)`
        : "—";
    });
    lines.push(`| \`${dim.dimension}\` | ${cells.join(" | ")} |`);
  }
  lines.push("");

  lines.push("## Per-Task Matrix", "");
  lines.push(
    `| Task | Dim | Tier | ${agents.map((a) => `\`${a}\``).join(" | ")} |`,
  );
  lines.push(
    `| :--- | :--- | :---: | ${agents.map(() => ":---:").join(" | ")} |`,
  );
  for (const task of tasks) {
    const cells = agents.map((agent) => {
      const t = summaryTrials.find(
        (x) => x.taskId === task.id && x.agent === agent,
      );
      if (!t) return "—";
      if (t.skipped) return "SKIP";
      const badge = t.resolved ? "PASS" : t.rootCause;
      const meta = [fmtDuration(t.durationMs)];
      if (t.usage?.totalTokens != null)
        meta.push(fmtTokens(t.usage.totalTokens));
      if (t.usage?.cacheHitRatePct != null) {
        meta.push(`cache:${t.usage.cacheHitRatePct}%`);
      }
      if ((t.telemetry?.verification?.deliveryGateReworks ?? 0) > 0) {
        meta.push(`rework:${t.telemetry.verification.deliveryGateReworks}`);
      }
      if (t.failedInvariants.length > 0) {
        meta.push(`inv:${t.failedInvariants[0]}`);
      }
      return `${badge} (${meta.join(", ")})`;
    });
    lines.push(
      `| \`${task.id}\` | \`${task.dimension}\` | ${task.tier} | ${cells.join(" | ")} |`,
    );
  }
  lines.push("");

  lines.push("## Root-Cause Breakdown", "");
  for (const s of agentStats) {
    const items = Object.entries(s.rootCauses)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    lines.push(`- **${s.agent}**: ${items || "none"}`);
  }
  lines.push("");

  if (daemonBoundaryCheck) {
    lines.push("## Deterministic Production Daemon Boundary Check", "");
    lines.push(
      `- **Status**: \`${daemonBoundaryCheck.passed ? "PASS" : daemonBoundaryCheck.skipped ? "SKIPPED" : "FAIL"}\``,
    );
    lines.push(
      `- **Sandbox Mode**: \`${daemonBoundaryCheck.sandboxMode ?? "n/a"}\``,
    );
    lines.push(
      `- **Restart Recovery**: \`${daemonBoundaryCheck.restartRecovered ? "PASS" : "n/a"}\``,
    );
    lines.push(
      `- **Telemetry Extracted**: \`${daemonBoundaryCheck.telemetryVerified ? "PASS" : "n/a"}\``,
    );
    if (daemonBoundaryCheck.detail) {
      lines.push(`- **Detail**: ${daemonBoundaryCheck.detail}`);
    }
    lines.push("");
  }

  const reportPath = join(runDir, "report.md");
  writeFileSync(reportPath, `${lines.join("\n")}\n`, "utf8");
  return { summaryPath, reportPath, summary };
};

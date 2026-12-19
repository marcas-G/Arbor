import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyFailureRootCause } from "./telemetry.mjs";

const formatDuration = (ms) => {
  if (typeof ms !== "number" || Number.isNaN(ms)) return "—";
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = (sec % 60).toFixed(0).padStart(2, "0");
  return `${min}m${rem}s`;
};

const formatTokens = (n) => {
  if (typeof n !== "number" || Number.isNaN(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
};

const shortTaskLabel = (instanceId) => {
  const m = /^instance_([^_]+__[^-]+)-([0-9a-f]{8})/u.exec(instanceId);
  if (m) return `${m[1].replace("__", "/")}@${m[2]}`;
  return instanceId.slice(0, 36);
};

export const classifyOutcome = (trial) => {
  if (trial.grade?.resolved) return "RESOLVED";
  if (trial.run?.timedOut) return "TIMEOUT";
  if (trial.run?.status === "error") return "AGENT_ERROR";
  if ((trial.patch?.patchBytes ?? 0) === 0) return "NO_PATCH";
  if (trial.grade?.applyStatus === "APPLY_FAILED") return "APPLY_FAILED";
  if (trial.grade?.timedOut) return "GRADE_TIMEOUT";
  return "TEST_FAILED";
};

export const summarizeByAgent = (agents, trials) =>
  agents.map((agent) => {
    const mine = trials.filter((t) => t.agent === agent);
    const total = mine.length;
    const resolved = mine.filter((t) => t.grade?.resolved).length;
    const patched = mine.filter((t) => (t.patch?.patchBytes ?? 0) > 0).length;
    const timeouts = mine.filter((t) => t.run?.timedOut).length;
    const errors = mine.filter((t) => t.run?.status === "error").length;

    const durations = mine
      .map((t) => t.run?.durationMs)
      .filter((v) => typeof v === "number");
    const avgDurationMs =
      durations.length > 0
        ? durations.reduce((a, b) => a + b, 0) / durations.length
        : null;

    const tokens = mine
      .map((t) => t.run?.usage?.totalTokens)
      .filter((v) => typeof v === "number");
    const avgTokens =
      tokens.length > 0
        ? tokens.reduce((a, b) => a + b, 0) / tokens.length
        : null;

    const turns = mine
      .map((t) => t.run?.usage?.turns)
      .filter((v) => typeof v === "number");
    const avgTurns =
      turns.length > 0 ? turns.reduce((a, b) => a + b, 0) / turns.length : null;

    const cacheRates = mine
      .map((t) => t.run?.telemetry?.usage?.cacheHitRatePct)
      .filter((v) => typeof v === "number");
    const avgCacheHitRatePct =
      cacheRates.length > 0
        ? Number(
            (cacheRates.reduce((a, b) => a + b, 0) / cacheRates.length).toFixed(
              1,
            ),
          )
        : null;

    const usdCosts = mine
      .map((t) => t.run?.telemetry?.usage?.estimatedUsd)
      .filter((v) => typeof v === "number");
    const totalUsd =
      usdCosts.length > 0
        ? Number(usdCosts.reduce((a, b) => a + b, 0).toFixed(6))
        : null;

    const toolErrRates = mine
      .map((t) => t.run?.telemetry?.tools?.failureRatePct)
      .filter((v) => typeof v === "number");
    const avgToolFailureRatePct =
      toolErrRates.length > 0
        ? Number(
            (
              toolErrRates.reduce((a, b) => a + b, 0) / toolErrRates.length
            ).toFixed(1),
          )
        : null;

    const outcomes = {};
    const rootCauses = {};
    for (const trial of mine) {
      const cat = classifyOutcome(trial);
      outcomes[cat] = (outcomes[cat] ?? 0) + 1;
      const rc = classifyFailureRootCause(trial);
      rootCauses[rc] = (rootCauses[rc] ?? 0) + 1;
    }

    return {
      agent,
      total,
      resolved,
      resolveRatePct:
        total > 0 ? Number(((resolved / total) * 100).toFixed(1)) : 0,
      patched,
      patchRatePct:
        total > 0 ? Number(((patched / total) * 100).toFixed(1)) : 0,
      timeouts,
      errors,
      avgDurationMs,
      avgTokens,
      avgTurns,
      avgCacheHitRatePct,
      totalUsd,
      avgToolFailureRatePct,
      outcomes,
      rootCauses,
    };
  });

export const writeComparisonReport = ({ runDir, manifest, tasks, trials }) => {
  const agents = manifest.agents;
  const agentStats = summarizeByAgent(agents, trials);

  const summary = {
    manifest,
    agentStats,
    trials: trials.map((t) => ({
      instanceId: t.instanceId,
      repo: t.repo,
      language: t.language,
      agent: t.agent,
      outcome: classifyOutcome(t),
      rootCause: classifyFailureRootCause(t),
      resolved: Boolean(t.grade?.resolved),
      durationMs: t.run?.durationMs ?? null,
      gradeDurationMs: t.grade?.durationMs ?? null,
      patchBytes: t.patch?.patchBytes ?? 0,
      applyStatus: t.grade?.applyStatus ?? null,
      usage: t.run?.usage ?? null,
      telemetry: t.run?.telemetry ?? null,
      extra: t.run?.extra ?? null,
      error: t.run?.error ?? null,
    })),
  };

  const summaryPath = join(runDir, "summary.json");
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

  const lines = [];
  lines.push("# Multi-Agent SWE-bench Pro V2 Comparison Report");
  lines.push("");
  lines.push("## Run Metadata");
  lines.push("");
  lines.push(`- **Run ID**: \`${manifest.runId}\``);
  lines.push(`- **Timestamp**: \`${manifest.startedAt}\``);
  lines.push(`- **Arbor Commit**: \`${manifest.arborCommit}\``);
  lines.push(
    `- **Benchmark**: \`SWE-bench Pro V2\` (preset: \`${manifest.preset}\`, tasks: \`${tasks.length}\`)`,
  );
  lines.push(
    `- **Execution Mode**: \`${manifest.executionMode}\` (fair shared host checkout + pristine official Docker verifier)`,
  );
  lines.push(
    `- **Model**: \`${manifest.provider.model}\` (reasoning: \`${manifest.provider.reasoningEffort}\`)`,
  );
  lines.push(`- **Per-Task Timeout**: \`${manifest.timeoutSec}s\``);
  lines.push("");

  lines.push("## Agent Summary");
  lines.push("");
  lines.push(
    "| Agent | Resolved | Resolve % | Patch % | Avg Time | Avg Tokens | Est. USD | Cache % | Tool Err % | Avg Turns | Timeouts | Errors |",
  );
  lines.push(
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
  );
  for (const s of agentStats) {
    const usdCell = s.totalUsd === null ? "—" : `$${s.totalUsd.toFixed(4)}`;
    const cacheCell =
      s.avgCacheHitRatePct === null
        ? "—"
        : `${s.avgCacheHitRatePct.toFixed(1)}%`;
    const toolErrCell =
      s.avgToolFailureRatePct === null
        ? "—"
        : `${s.avgToolFailureRatePct.toFixed(1)}%`;
    lines.push(
      `| **${s.agent}** | ${s.resolved}/${s.total} | ${s.resolveRatePct.toFixed(1)}% | ${s.patchRatePct.toFixed(1)}% | ${formatDuration(s.avgDurationMs)} | ${formatTokens(s.avgTokens)} | ${usdCell} | ${cacheCell} | ${toolErrCell} | ${s.avgTurns === null ? "—" : s.avgTurns.toFixed(1)} | ${s.timeouts} | ${s.errors} |`,
    );
  }
  lines.push("");

  lines.push("## Per-Task Head-to-Head Matrix");
  lines.push("");
  const headerCols = ["Task", "Lang", ...agents.map((a) => `\`${a}\``)];
  lines.push(`| ${headerCols.join(" | ")} |`);
  lines.push(
    `| ${headerCols.map((_, idx) => (idx < 2 ? ":---" : ":---:")).join(" | ")} |`,
  );

  for (const task of tasks) {
    const row = [shortTaskLabel(task.instanceId), task.language];
    for (const agent of agents) {
      const trial = trials.find(
        (t) => t.instanceId === task.instanceId && t.agent === agent,
      );
      if (!trial) {
        row.push("—");
        continue;
      }
      const outcome = classifyOutcome(trial);
      const icon = outcome === "RESOLVED" ? "PASS" : outcome;
      const dur = formatDuration(trial.run?.durationMs);
      const tok = formatTokens(trial.run?.usage?.totalTokens);
      const verifyTag =
        trial.run?.extra?.arborVerificationVerdict !== undefined
          ? ` / ver:${trial.run.extra.arborVerificationVerdict}`
          : "";
      const diagTag =
        Array.isArray(trial.run?.extra?.arborAttentionDiagnostics) &&
        trial.run.extra.arborAttentionDiagnostics.length > 0
          ? ` / attn:${trial.run.extra.arborAttentionDiagnostics[0]}`
          : "";
      row.push(`${icon} (${dur}, ${tok}${verifyTag}${diagTag})`);
    }
    lines.push(`| ${row.join(" | ")} |`);
  }
  lines.push("");

  lines.push("## Outcome Breakdown");
  lines.push("");
  for (const s of agentStats) {
    const parts = Object.entries(s.outcomes)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    lines.push(`- **${s.agent}**: ${parts || "none"}`);
  }
  lines.push("");

  lines.push("## Root-Cause Attribution");
  lines.push("");
  for (const s of agentStats) {
    const parts = Object.entries(s.rootCauses)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    lines.push(`- **${s.agent}**: ${parts || "none"}`);
  }
  lines.push("");

  lines.push("## Agent Versions & Endpoints");
  lines.push("");
  for (const [agent, version] of Object.entries(manifest.agentVersions ?? {})) {
    lines.push(`- \`${agent}\`: \`${version}\``);
  }
  lines.push("");

  const reportPath = join(runDir, "report.md");
  writeFileSync(reportPath, `${lines.join("\n")}\n`, "utf8");

  return { summaryPath, reportPath, summary };
};

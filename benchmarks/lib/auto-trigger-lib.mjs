import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const AUTO_TRIGGER_STATE_SCHEMA =
  "arbor/benchmark-auto-trigger-state/v1";
export const DEFAULT_BENCHMARK_LEDGER_TITLE =
  "[Benchmark Ledger] Arbor E2E Optimization Scorecard";

const PR_SUFFIX_RE = /\(#(\d+)\)/gu;
const MERGE_PR_RE = /Merge pull request #(\d+)\b/iu;

/**
 * Parse unique merged PR numbers from `git log --first-parent --format=%H%x09%s`.
 * Deduplicates PR numbers while preserving newest-first order.
 */
export const parseMergedPrsFromLog = (logOutput) => {
  const seen = new Set();
  const prs = [];
  const commits = [];
  for (const rawLine of String(logOutput ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf("\t");
    const sha = tabIdx >= 0 ? line.slice(0, tabIdx).trim() : "";
    const subject = tabIdx >= 0 ? line.slice(tabIdx + 1).trim() : line;
    commits.push({ sha, subject });

    const mergeMatch = MERGE_PR_RE.exec(subject);
    if (mergeMatch) {
      const prNum = Number.parseInt(mergeMatch[1], 10);
      if (Number.isFinite(prNum) && !seen.has(prNum)) {
        seen.add(prNum);
        prs.push({ number: prNum, sha, subject });
      }
      continue;
    }

    const matches = [...subject.matchAll(PR_SUFFIX_RE)];
    if (matches.length > 0) {
      // Take the trailing PR reference on squash commits (e.g. "fix: foo (#343) (#345)" -> #345)
      const last = matches[matches.length - 1];
      const prNum = Number.parseInt(last[1], 10);
      if (Number.isFinite(prNum) && !seen.has(prNum)) {
        seen.add(prNum);
        prs.push({ number: prNum, sha, subject });
      }
    }
  }
  return { prs, commits };
};

export const readAutoTriggerState = (statePath) => {
  let raw;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") return null;
  return parsed;
};

export const writeAutoTriggerState = (statePath, state) => {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(
    statePath,
    `${JSON.stringify({ schema: AUTO_TRIGGER_STATE_SCHEMA, ...state }, null, 2)}\n`,
    "utf8",
  );
};

/**
 * Decide whether the benchmark should trigger given previous state, latest
 * `origin/master` SHA, newly merged PR list, and threshold.
 */
export const evaluateAutoTrigger = ({
  state,
  targetSha,
  mergedPrs,
  threshold = 5,
  force = false,
}) => {
  const safeThreshold = Math.max(1, Math.floor(threshold));
  if (force) {
    return {
      shouldRun: true,
      reason: "forced",
      mergedPrCount: mergedPrs.length,
      threshold: safeThreshold,
    };
  }
  if (!state?.lastBenchmarkedSha) {
    return {
      shouldRun: true,
      reason: "initial_baseline",
      mergedPrCount: mergedPrs.length,
      threshold: safeThreshold,
    };
  }
  if (state.lastBenchmarkedSha === targetSha) {
    return {
      shouldRun: false,
      reason: "up_to_date",
      mergedPrCount: 0,
      threshold: safeThreshold,
    };
  }
  if (mergedPrs.length >= safeThreshold) {
    return {
      shouldRun: true,
      reason: "threshold_reached",
      mergedPrCount: mergedPrs.length,
      threshold: safeThreshold,
    };
  }
  return {
    shouldRun: false,
    reason: "below_threshold",
    mergedPrCount: mergedPrs.length,
    threshold: safeThreshold,
  };
};

const isPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
};

const tryWriteLockExclusive = (lockPath, payload) => {
  try {
    writeFileSync(lockPath, `${JSON.stringify(payload, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") return false;
    throw err;
  }
};

const readLockHolder = (lockPath) => {
  try {
    return JSON.parse(readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
};

/**
 * Acquire an exclusive lockfile with automatic stale-PID recovery so
 * overlapping hourly ticks never launch concurrent E2E benchmark runs.
 */
export const acquireAutoTriggerLock = (lockPath, maxAgeMs = 4 * 3600_000) => {
  mkdirSync(dirname(lockPath), { recursive: true });
  const payload = {
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };

  if (tryWriteLockExclusive(lockPath, payload)) {
    return {
      acquired: true,
      holder: payload,
      release: () => {
        rmSync(lockPath, { force: true });
      },
    };
  }

  const existing = readLockHolder(lockPath);
  if (existing) {
    const ageMs = Date.now() - Date.parse(existing.acquiredAt ?? 0);
    if (isPidAlive(existing.pid) && ageMs < maxAgeMs) {
      return {
        acquired: false,
        holder: existing,
        release: () => {},
      };
    }
  }

  // Reclaim stale or malformed lockfile, then atomically re-attempt O_EXCL create.
  rmSync(lockPath, { force: true });
  if (!tryWriteLockExclusive(lockPath, payload)) {
    return {
      acquired: false,
      holder: readLockHolder(lockPath),
      release: () => {},
    };
  }

  return {
    acquired: true,
    holder: payload,
    release: () => {
      rmSync(lockPath, { force: true });
    },
  };
};

const fmtPct = (v) =>
  typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(1)}%` : "—";

const fmtSigned = (v, suffix = "") => {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return `${v > 0 ? "+" : ""}${v}${suffix}`;
};

const fmtUsd = (v) =>
  typeof v === "number" && Number.isFinite(v) ? `$${v.toFixed(4)}` : "—";

const fmtSec = (ms) =>
  typeof ms === "number" && Number.isFinite(ms)
    ? `${(ms / 1000).toFixed(1)}s`
    : "—";

/**
 * Format a concise Markdown comment for the single GitHub Benchmark Ledger
 * Issue, highlighting A/B deltas and calling out regressions prominently.
 */
export const formatLedgerComment = ({
  runId,
  mode,
  tier,
  previousSha,
  targetSha,
  mergedPrs,
  triggerReason,
  summary,
  comparison,
}) => {
  const shortPrev = previousSha ? previousSha.slice(0, 8) : "none";
  const shortTarget = targetSha.slice(0, 8);
  const prRefs =
    mergedPrs.length > 0
      ? mergedPrs
          .slice(0, 20)
          .map((p) => `#${p.number}`)
          .join(", ")
      : "initial baseline";
  const primaryAgent = summary?.manifest?.agents?.[0] ?? "arbor";
  const stats = (summary?.agentStats ?? []).find(
    (s) => s.agent === primaryAgent,
  );
  const verdict = comparison?.verdict ?? "BASELINE";

  const lines = [];
  if (verdict === "REGRESSION_DETECTED") {
    lines.push(
      `> [!CAUTION]`,
      `> **E2E Benchmark 检测到退化（\`REGRESSION_DETECTED\`）**：共 ${comparison.transitions.regressed.length} 项任务由 PASS 退化为 FAIL，请优先排查本批合入 PR！`,
      "",
    );
  }
  lines.push(
    `### Benchmark Run \`${runId}\` — \`${verdict}\``,
    "",
    `- **Commit 区间**：\`${shortPrev}\` → \`${shortTarget}\`（触发原因：\`${triggerReason}\`）`,
    `- **本批合入 PR（${mergedPrs.length}）**：${prRefs}`,
    `- **配置**：mode=\`${mode}\`, tier=\`${tier}\`, agent=\`${primaryAgent}\`, model=\`${summary?.manifest?.provider?.model ?? "unknown"}\` (\`${summary?.manifest?.provider?.protocolFamily ?? "none"}\`)`,
    "",
  );

  if (stats) {
    lines.push(
      "| Metric | Value | Delta vs Previous |",
      "| :--- | :---: | :---: |",
      `| Resolve Rate | ${stats.resolved}/${stats.total} (${fmtPct(stats.resolveRatePct)}) | **${fmtSigned(comparison?.deltas?.resolveRateDeltaPts, " pts")}** |`,
      `| First-Pass Rate | ${stats.firstPass}/${stats.total} (${fmtPct(stats.firstPassRatePct)}) | ${fmtSigned(comparison?.deltas?.firstPassRateDeltaPts, " pts")} |`,
      `| Avg Duration | ${fmtSec(stats.avgDurationMs)} | ${fmtSigned(comparison?.deltas?.avgDurationDeltaPct, "%")} |`,
      `| Total Est. Cost | ${fmtUsd(stats.totalUsd)} | ${fmtSigned(comparison?.deltas?.totalUsdDeltaPct, "%")} |`,
      `| Avg Cache Hit | ${fmtPct(stats.avgCacheHitRatePct)} | ${fmtSigned(comparison?.deltas?.avgCacheHitDeltaPts, " pts")} |`,
      `| Tool Error Rate | ${fmtPct(stats.avgToolFailureRatePct)} | ${fmtSigned(comparison?.deltas?.avgToolFailureDeltaPts, " pts")} |`,
      `| Provider Errors | ${stats.totalProviderErrors ?? "—"} | ${fmtSigned(comparison?.deltas?.providerErrorsDelta)} |`,
      "",
    );
  }

  if (comparison?.transitions) {
    const { fixed, regressed } = comparison.transitions;
    if (fixed.length > 0) {
      lines.push(
        `**Fixed (${fixed.length})**: ${fixed.map((t) => `\`${t.taskKey}\``).join(", ")}`,
      );
    }
    if (regressed.length > 0) {
      lines.push(
        `**Regressed (${regressed.length})**: ${regressed.map((t) => `\`${t.taskKey}\` (\`${t.candidateOutcome}\`)`).join(", ")}`,
      );
    }
    if (fixed.length > 0 || regressed.length > 0) lines.push("");
  }

  return `${lines.join("\n")}\n`;
};

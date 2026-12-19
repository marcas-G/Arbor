#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  acquireAutoTriggerLock,
  DEFAULT_BENCHMARK_LEDGER_TITLE,
  evaluateAutoTrigger,
  formatLedgerComment,
  parseMergedPrsFromLog,
  readAutoTriggerState,
  writeAutoTriggerState,
} from "./lib/auto-trigger-lib.mjs";
import { compareSummaryFiles } from "./lib/compare.mjs";
import { BENCH_CACHE_ROOT, REPO_ROOT } from "./lib/tasks.mjs";

const parseArgs = (argv) => {
  const opts = {
    threshold: 5,
    remote: "origin",
    branch: "master",
    mode: "live",
    tier: "fast",
    agents: undefined,
    timeoutSec: 300,
    repoSlug: "marcas-G/Arbor",
    stateFile: join(BENCH_CACHE_ROOT, "auto-trigger-state.json"),
    ledgerTitle: DEFAULT_BENCHMARK_LEDGER_TITLE,
    publishGithub: false,
    seedOnly: false,
    force: false,
    dryRun: false,
    noFetch: false,
    skipWorktreeBuild: false,
    failOnRegression: false,
    model: undefined,
    endpoint: undefined,
    protocolFamily: undefined,
    reasoningEffort: undefined,
    arborConfig: undefined,
    apiKeyFile: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--threshold") {
      opts.threshold = Number.parseInt(next() ?? "5", 10);
    } else if (arg === "--remote") opts.remote = next();
    else if (arg === "--branch") opts.branch = next();
    else if (arg === "--mode") opts.mode = next();
    else if (arg === "--tier") opts.tier = next();
    else if (arg === "--agents") opts.agents = next();
    else if (arg === "--timeout") {
      opts.timeoutSec = Number.parseInt(next() ?? "300", 10);
    } else if (arg === "--repo") opts.repoSlug = next();
    else if (arg === "--state-file") opts.stateFile = resolve(next());
    else if (arg === "--ledger-title") opts.ledgerTitle = next();
    else if (arg === "--publish-github") opts.publishGithub = true;
    else if (arg === "--seed-only") opts.seedOnly = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--no-fetch") opts.noFetch = true;
    else if (arg === "--skip-worktree-build") opts.skipWorktreeBuild = true;
    else if (arg === "--fail-on-regression") opts.failOnRegression = true;
    else if (arg === "--model") opts.model = next();
    else if (arg === "--endpoint") opts.endpoint = next();
    else if (arg === "--protocol") opts.protocolFamily = next();
    else if (arg === "--reasoning") opts.reasoningEffort = next();
    else if (arg === "--arbor-config") opts.arborConfig = next();
    else if (arg === "--api-key-file") opts.apiKeyFile = next();
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
};

const printHelp = () => {
  console.log(`Arbor PR-Count Auto-Triggered E2E Benchmark Gate

Usage:
  node benchmarks/auto-trigger.mjs [options]

Options:
  --threshold <N>          Merged PR count required to trigger a run (default: 5)
  --mode <mode>            live | deterministic (default: live)
  --tier <tier>            fast | standard | full (default: fast)
  --agents <list>          Passed through to benchmarks/e2e/run.mjs (default: arbor in live, oracle,nop in deterministic)
  --timeout <sec>          Per-turn timeout in seconds (default: 300)
  --publish-github         Append A/B Scorecard comment to the single GitHub Benchmark Ledger Issue
  --repo <owner/name>      GitHub repository slug (default: marcas-G/Arbor)
  --state-file <path>      State JSON path (default: .arbor/benchmarks/auto-trigger-state.json)
  --seed-only              Record current origin/master as baseline anchor without running benchmark
  --force                  Trigger immediately even when merged PR count < threshold
  --dry-run                Evaluate PR count & trigger decision without executing benchmark
  --no-fetch               Skip git fetch (use current local origin/master ref)
  --skip-worktree-build    Run against current REPO_ROOT dist instead of building an isolated worktree
  --fail-on-regression     Exit 2 when A/B compare detects regressions
  --model / --endpoint / --protocol / --reasoning / --arbor-config / --api-key-file`);
};

const runChecked = (cmd, args, options = {}) => {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: options.env ?? process.env,
    stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    throw new Error(
      `Command failed (${cmd} ${args.join(" ")}): ${(res.stderr || res.stdout || "").trim().slice(0, 600)}`,
    );
  }
  return res;
};

const ensureLedgerIssue = ({ repoSlug, title, cachedNumber }) => {
  if (typeof cachedNumber === "number" && cachedNumber > 0) {
    const check = spawnSync(
      "gh",
      [
        "issue",
        "view",
        "-R",
        repoSlug,
        String(cachedNumber),
        "--json",
        "number,state,url",
      ],
      { encoding: "utf8" },
    );
    if (check.status === 0) {
      const parsed = JSON.parse(check.stdout);
      if (parsed.state === "OPEN") {
        return { number: parsed.number, url: parsed.url };
      }
    }
  }

  const list = runChecked("gh", [
    "issue",
    "list",
    "-R",
    repoSlug,
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    "number,title,url",
  ]);
  const openIssues = JSON.parse(list.stdout);
  const existing = openIssues.find((i) => i.title === title);
  if (existing) {
    return { number: existing.number, url: existing.url };
  }

  const created = runChecked("gh", [
    "issue",
    "create",
    "-R",
    repoSlug,
    "--title",
    title,
    "--label",
    "type/testing",
    "--label",
    "priority/p2",
    "--label",
    "area/testing",
    "--body",
    "本追踪 Issue 由 `benchmarks/auto-trigger.mjs` 自动维护：每累计合入达阈值的 PR 后，自动在独立 worktree 构建最新 `origin/master`、执行端到端 Benchmark 并与上一轮基线做 A/B 对比，在下方评论区追加精简 Scorecard（若发生退化会置顶标红提示）。",
  ]);
  const url = created.stdout.trim().split("\n").pop()?.trim() ?? "";
  const numMatch = /\/issues\/(\d+)$/u.exec(url);
  return {
    number: numMatch ? Number.parseInt(numMatch[1], 10) : null,
    url,
  };
};

const publishScorecardToGithub = ({
  repoSlug,
  ledgerTitle,
  cachedIssueNumber,
  commentBody,
}) => {
  const issue = ensureLedgerIssue({
    repoSlug,
    title: ledgerTitle,
    cachedNumber: cachedIssueNumber,
  });
  if (!issue.number) {
    throw new Error(
      "Failed to resolve or create GitHub Benchmark Ledger issue",
    );
  }
  const res = runChecked("gh", [
    "issue",
    "comment",
    "-R",
    repoSlug,
    String(issue.number),
    "--body",
    commentBody,
  ]);
  return {
    issueNumber: issue.number,
    issueUrl: issue.url,
    commentUrl: res.stdout.trim().split("\n").pop()?.trim() ?? "",
  };
};

const prepareIsolatedWorktree = (targetSha, runId) => {
  const wtRoot = join(BENCH_CACHE_ROOT, "worktrees");
  mkdirSync(wtRoot, { recursive: true });
  const wtDir = join(wtRoot, `wt-${runId}`);
  rmSync(wtDir, { recursive: true, force: true });
  runChecked("git", ["worktree", "add", "--detach", wtDir, targetSha]);
  try {
    runChecked("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], {
      cwd: wtDir,
    });
    runChecked("pnpm", ["build"], { cwd: wtDir });
    return wtDir;
  } catch (err) {
    spawnSync("git", ["worktree", "remove", "--force", wtDir], {
      cwd: REPO_ROOT,
      stdio: "ignore",
    });
    rmSync(wtDir, { recursive: true, force: true });
    throw err;
  }
};

const cleanupWorktree = (wtDir) => {
  if (!wtDir) return;
  spawnSync("git", ["worktree", "remove", "--force", wtDir], {
    cwd: REPO_ROOT,
    stdio: "ignore",
  });
  rmSync(wtDir, { recursive: true, force: true });
};

const main = () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!opts.noFetch) {
    runChecked("git", ["fetch", opts.remote, opts.branch]);
  }
  const targetRef = `${opts.remote}/${opts.branch}`;
  const targetSha = runChecked("git", ["rev-parse", targetRef]).stdout.trim();
  const state = readAutoTriggerState(opts.stateFile);

  let mergedPrs = [];
  if (state?.lastBenchmarkedSha && state.lastBenchmarkedSha !== targetSha) {
    const isAncestor =
      spawnSync(
        "git",
        ["merge-base", "--is-ancestor", state.lastBenchmarkedSha, targetSha],
        { cwd: REPO_ROOT },
      ).status === 0;
    const range = isAncestor
      ? `${state.lastBenchmarkedSha}..${targetSha}`
      : `${targetSha}~50..${targetSha}`;
    const logOut = runChecked("git", [
      "log",
      "--first-parent",
      "--format=%H\t%s",
      range,
    ]).stdout;
    mergedPrs = parseMergedPrsFromLog(logOut).prs;
  }

  if (opts.seedOnly) {
    writeAutoTriggerState(opts.stateFile, {
      lastBenchmarkedSha: targetSha,
      lastBenchmarkedAt: new Date().toISOString(),
      lastRunId: state?.lastRunId ?? null,
      lastSummaryPath: state?.lastSummaryPath ?? null,
      trackingIssueNumber: state?.trackingIssueNumber ?? null,
      threshold: opts.threshold,
      history: state?.history ?? [],
    });
    console.log(
      JSON.stringify(
        {
          status: "seeded",
          targetSha,
          stateFile: opts.stateFile,
        },
        null,
        2,
      ),
    );
    return;
  }

  const decision = evaluateAutoTrigger({
    state,
    targetSha,
    mergedPrs,
    threshold: opts.threshold,
    force: opts.force,
  });

  if (opts.dryRun || !decision.shouldRun) {
    console.log(
      JSON.stringify(
        {
          status: decision.shouldRun ? "would_trigger" : "skipped",
          reason: decision.reason,
          previousSha: state?.lastBenchmarkedSha ?? null,
          targetSha,
          mergedPrCount: decision.mergedPrCount,
          threshold: decision.threshold,
          mergedPrNumbers: mergedPrs.map((p) => p.number),
          lastSummaryPath: state?.lastSummaryPath ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }

  const lockPath = join(BENCH_CACHE_ROOT, "auto-trigger.lock");
  const lock = acquireAutoTriggerLock(lockPath);
  if (!lock.acquired) {
    console.log(
      JSON.stringify(
        {
          status: "skipped",
          reason: "already_running",
          holder: lock.holder,
        },
        null,
        2,
      ),
    );
    return;
  }

  let wtDir = null;
  try {
    const shortSha = targetSha.slice(0, 8);
    const stamp = new Date()
      .toISOString()
      .replaceAll(":", "-")
      .replace(/\..+/u, "");
    const runId = `auto-${opts.mode}-${opts.tier}-${shortSha}-${stamp}`;
    const runDir = resolve(BENCH_CACHE_ROOT, "e2e-runs", runId);

    let arborRootForRun = REPO_ROOT;
    if (!opts.skipWorktreeBuild) {
      wtDir = prepareIsolatedWorktree(targetSha, runId);
      arborRootForRun = wtDir;
    }

    const runnerArgs = [
      resolve(REPO_ROOT, "benchmarks/e2e/run.mjs"),
      "--mode",
      opts.mode,
      "--tier",
      opts.tier,
      "--timeout",
      String(opts.timeoutSec),
      "--run-id",
      runId,
    ];
    if (opts.agents) runnerArgs.push("--agents", opts.agents);
    if (opts.model) runnerArgs.push("--model", opts.model);
    if (opts.endpoint) runnerArgs.push("--endpoint", opts.endpoint);
    if (opts.protocolFamily) runnerArgs.push("--protocol", opts.protocolFamily);
    if (opts.reasoningEffort) {
      runnerArgs.push("--reasoning", opts.reasoningEffort);
    }
    if (opts.arborConfig) runnerArgs.push("--arbor-config", opts.arborConfig);
    if (opts.apiKeyFile) runnerArgs.push("--api-key-file", opts.apiKeyFile);

    const prevSummary =
      state?.lastSummaryPath && existsSync(state.lastSummaryPath)
        ? state.lastSummaryPath
        : null;

    runChecked(process.execPath, runnerArgs, {
      cwd: REPO_ROOT,
      env: { ...process.env, BENCH_ARBOR_ROOT: arborRootForRun },
      inherit: true,
    });

    const summaryPath = join(runDir, "summary.json");
    const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
    let comparison = null;
    if (prevSummary) {
      const cmp = compareSummaryFiles({
        baselinePath: prevSummary,
        candidatePath: summaryPath,
        outJsonPath: join(runDir, "compare.json"),
        outMdPath: join(runDir, "compare.md"),
      });
      comparison = cmp.comparison;
    }

    let githubResult = null;
    if (opts.publishGithub) {
      const commentBody = formatLedgerComment({
        runId,
        mode: opts.mode,
        tier: opts.tier,
        previousSha: state?.lastBenchmarkedSha ?? null,
        targetSha,
        mergedPrs,
        triggerReason: decision.reason,
        summary,
        comparison,
      });
      githubResult = publishScorecardToGithub({
        repoSlug: opts.repoSlug,
        ledgerTitle: opts.ledgerTitle,
        cachedIssueNumber: state?.trackingIssueNumber ?? null,
        commentBody,
      });
    }

    const nextHistory = [
      ...(state?.history ?? []).slice(-29),
      {
        runId,
        sha: targetSha,
        mode: opts.mode,
        tier: opts.tier,
        mergedPrNumbers: mergedPrs.map((p) => p.number),
        verdict: comparison?.verdict ?? "BASELINE",
        summaryPath,
        completedAt: new Date().toISOString(),
      },
    ];
    writeAutoTriggerState(opts.stateFile, {
      lastBenchmarkedSha: targetSha,
      lastBenchmarkedAt: new Date().toISOString(),
      lastRunId: runId,
      lastSummaryPath: summaryPath,
      trackingIssueNumber:
        githubResult?.issueNumber ?? state?.trackingIssueNumber ?? null,
      threshold: opts.threshold,
      history: nextHistory,
    });

    console.log(
      JSON.stringify(
        {
          status: "completed",
          runId,
          targetSha,
          mergedPrCount: mergedPrs.length,
          verdict: comparison?.verdict ?? "BASELINE",
          summaryPath,
          comparePath: comparison ? join(runDir, "compare.md") : null,
          github: githubResult,
        },
        null,
        2,
      ),
    );

    if (
      opts.failOnRegression &&
      comparison?.transitions?.regressed?.length > 0
    ) {
      process.exitCode = 2;
    }
  } finally {
    cleanupWorktree(wtDir);
    lock.release();
  }
};

main();

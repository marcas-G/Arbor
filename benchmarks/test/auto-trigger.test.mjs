import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acquireAutoTriggerLock,
  evaluateAutoTrigger,
  formatLedgerComment,
  parseMergedPrsFromLog,
  readAutoTriggerState,
  writeAutoTriggerState,
} from "../lib/auto-trigger-lib.mjs";

test("parseMergedPrsFromLog extracts unique PR numbers from squash and merge commits", () => {
  const sampleLog = [
    "aaaa1111\tfix(web): button wrapping (#375)",
    "bbbb2222\tfix(runtime): harden Dreaming (#343) and Delivery Gate (#344) (#345)",
    "cccc3333\tMerge pull request #371 from marcas-G/feat-lsp",
    "dddd4444\tchore: local commit without PR tag",
    "eeee5555\tfix(web): duplicate tag (#375)",
  ].join("\n");

  const { prs, commits } = parseMergedPrsFromLog(sampleLog);
  assert.equal(commits.length, 5);
  assert.deepEqual(
    prs.map((p) => p.number),
    [375, 345, 371],
  );
});

test("evaluateAutoTrigger enforces initial baseline, up-to-date, threshold, and force semantics", () => {
  const prs4 = [1, 2, 3, 4].map((number) => ({ number }));
  const prs5 = [1, 2, 3, 4, 5].map((number) => ({ number }));

  assert.deepEqual(
    evaluateAutoTrigger({
      state: null,
      targetSha: "sha-new",
      mergedPrs: [],
      threshold: 5,
    }),
    {
      shouldRun: true,
      reason: "initial_baseline",
      mergedPrCount: 0,
      threshold: 5,
    },
  );

  assert.equal(
    evaluateAutoTrigger({
      state: { lastBenchmarkedSha: "sha-same" },
      targetSha: "sha-same",
      mergedPrs: prs5,
      threshold: 5,
    }).shouldRun,
    false,
  );

  const below = evaluateAutoTrigger({
    state: { lastBenchmarkedSha: "sha-old" },
    targetSha: "sha-new",
    mergedPrs: prs4,
    threshold: 5,
  });
  assert.equal(below.shouldRun, false);
  assert.equal(below.reason, "below_threshold");

  const reached = evaluateAutoTrigger({
    state: { lastBenchmarkedSha: "sha-old" },
    targetSha: "sha-new",
    mergedPrs: prs5,
    threshold: 5,
  });
  assert.equal(reached.shouldRun, true);
  assert.equal(reached.reason, "threshold_reached");

  const forced = evaluateAutoTrigger({
    state: { lastBenchmarkedSha: "sha-old" },
    targetSha: "sha-new",
    mergedPrs: [],
    threshold: 5,
    force: true,
  });
  assert.equal(forced.shouldRun, true);
  assert.equal(forced.reason, "forced");
});

test("acquireAutoTriggerLock blocks concurrent live PID and reclaims stale dead PID", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-auto-lock-"));
  const lockPath = join(dir, "auto.lock");
  try {
    const first = acquireAutoTriggerLock(lockPath);
    assert.equal(first.acquired, true);

    const second = acquireAutoTriggerLock(lockPath);
    assert.equal(second.acquired, false);
    assert.equal(second.holder.pid, process.pid);

    first.release();

    // Write a dead PID lockfile and confirm it is reclaimed cleanly
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999999, acquiredAt: new Date().toISOString() }),
    );
    const reclaimed = acquireAutoTriggerLock(lockPath);
    assert.equal(reclaimed.acquired, true);
    reclaimed.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatLedgerComment highlights REGRESSION_DETECTED and A/B metric deltas", () => {
  const body = formatLedgerComment({
    runId: "auto-live-fast-abc123",
    mode: "live",
    tier: "fast",
    previousSha: "11111111aaaa",
    targetSha: "22222222bbbb",
    mergedPrs: [{ number: 371 }, { number: 373 }, { number: 375 }],
    triggerReason: "threshold_reached",
    summary: {
      manifest: {
        agents: ["arbor"],
        provider: { model: "gpt-5", protocolFamily: "openai-responses" },
      },
      agentStats: [
        {
          agent: "arbor",
          resolved: 2,
          total: 3,
          resolveRatePct: 66.7,
          firstPass: 2,
          firstPassRatePct: 66.7,
          avgDurationMs: 42000,
          totalUsd: 0.1234,
          avgCacheHitRatePct: 68.5,
          avgToolFailureRatePct: 4.2,
          totalProviderErrors: 1,
        },
      ],
    },
    comparison: {
      verdict: "REGRESSION_DETECTED",
      deltas: {
        resolveRateDeltaPts: -33.3,
        firstPassRateDeltaPts: -33.3,
        avgDurationDeltaPct: 12.5,
        totalUsdDeltaPct: 8.1,
        avgCacheHitDeltaPts: -5.0,
        avgToolFailureDeltaPts: 2.1,
        providerErrorsDelta: 1,
      },
      transitions: {
        fixed: [],
        regressed: [
          {
            taskKey: "verify-rework-invariant-guard",
            candidateOutcome: "PROVIDER_400_PROTOCOL",
          },
        ],
      },
    },
  });

  assert.match(body, /\[!CAUTION\]/);
  assert.match(body, /REGRESSION_DETECTED/);
  assert.match(body, /#371, #373, #375/);
  assert.match(body, /-33\.3 pts/);
  assert.match(body, /verify-rework-invariant-guard/);
});

test("auto-trigger CLI supports seed-only and dry-run threshold evaluation against real git refs", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-auto-cli-"));
  const stateFile = join(dir, "state.json");
  try {
    // Seed state at origin/master~10 so dry-run detects newly merged PRs
    const oldSha = spawnSync("git", ["rev-parse", "origin/master~10"], {
      encoding: "utf8",
    }).stdout.trim();
    assert.ok(oldSha.length >= 7);
    writeAutoTriggerState(stateFile, {
      lastBenchmarkedSha: oldSha,
      lastRunId: "seed-old",
      lastSummaryPath: null,
      trackingIssueNumber: null,
    });
    assert.equal(readAutoTriggerState(stateFile).lastBenchmarkedSha, oldSha);

    const dry = spawnSync(
      process.execPath,
      [
        "benchmarks/auto-trigger.mjs",
        "--no-fetch",
        "--threshold",
        "5",
        "--state-file",
        stateFile,
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    assert.equal(dry.status, 0, dry.stderr);
    const parsed = JSON.parse(dry.stdout);
    assert.equal(parsed.status, "would_trigger");
    assert.equal(parsed.reason, "threshold_reached");
    assert.ok(parsed.mergedPrCount >= 5);

    // Seed to current origin/master -> subsequent dry-run must skip as up_to_date
    const seed = spawnSync(
      process.execPath,
      [
        "benchmarks/auto-trigger.mjs",
        "--no-fetch",
        "--state-file",
        stateFile,
        "--seed-only",
      ],
      { encoding: "utf8" },
    );
    assert.equal(seed.status, 0, seed.stderr);

    const dryUpToDate = spawnSync(
      process.execPath,
      [
        "benchmarks/auto-trigger.mjs",
        "--no-fetch",
        "--threshold",
        "5",
        "--state-file",
        stateFile,
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    assert.equal(dryUpToDate.status, 0, dryUpToDate.stderr);
    const parsed2 = JSON.parse(dryUpToDate.stdout);
    assert.equal(parsed2.status, "skipped");
    assert.equal(parsed2.reason, "up_to_date");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

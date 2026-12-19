import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ALL_E2E_TASKS, selectE2eTasks } from "../e2e/tasks/index.mjs";
import {
  compareBenchmarkSummaries,
  renderComparisonMarkdown,
} from "../lib/compare.mjs";
import {
  classifyFailureRootCause,
  collectArborSqliteTelemetry,
  estimateCostUsd,
} from "../lib/telemetry.mjs";

const createMinimalSchema61Db = (dbPath) => {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL,
      model_ref TEXT NOT NULL,
      finish_reason TEXT,
      usage_json TEXT,
      started_at TEXT NOT NULL,
      settled_at TEXT
    );
    CREATE TABLE provider_attempts (
      provider_turn_id TEXT NOT NULL,
      attempt_no INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      provider_error_kind TEXT,
      canonical_event_prefix_json TEXT,
      transport_metadata_json TEXT,
      PRIMARY KEY (provider_turn_id, attempt_no)
    );
    CREATE TABLE tool_invocations (
      invocation_id TEXT PRIMARY KEY,
      execution_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      settlement_kind TEXT
    );
    CREATE TABLE verifications (
      verification_id TEXT PRIMARY KEY,
      work_id TEXT,
      trigger_kind TEXT NOT NULL,
      verification_tier TEXT NOT NULL,
      state TEXT NOT NULL,
      verdict TEXT,
      conclusion_reason TEXT,
      changeset_digest TEXT
    );
    CREATE TABLE conversation_response_jobs (
      message_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      verification_id TEXT,
      verification_verdict TEXT,
      baseline_changeset_digest TEXT,
      verification_rework_count INTEGER NOT NULL DEFAULT 0,
      attention_reason TEXT,
      last_failure_class TEXT
    );
    CREATE TABLE conversation_attempts (
      message_id TEXT NOT NULL,
      attempt_no INTEGER NOT NULL,
      settlement_kind TEXT,
      failure_class TEXT,
      PRIMARY KEY (message_id, attempt_no)
    );
    CREATE TABLE workspaces (
      workspace_id TEXT PRIMARY KEY,
      parent_workspace_id TEXT,
      lifecycle TEXT NOT NULL
    );
    CREATE TABLE works (
      work_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      lifecycle TEXT NOT NULL
    );
    CREATE TABLE executions (
      execution_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      binding_kind TEXT,
      episode_kind TEXT,
      settlement_kind TEXT,
      settled_at TEXT
    );
    CREATE TABLE messages (
      message_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL
    );
    CREATE TABLE cpu_warm_sessions (
      workspace_id TEXT NOT NULL,
      frontier_epoch INTEGER NOT NULL,
      warm_epoch INTEGER NOT NULL,
      step_count INTEGER NOT NULL,
      estimated_tokens INTEGER NOT NULL
    );
    CREATE TABLE workspace_dream_runs (
      dream_run_id TEXT PRIMARY KEY,
      trigger_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      error_detail TEXT
    );
    CREATE TABLE cpu_working_notes (
      note_key TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE cpu_irq_queue (
      irq_id TEXT PRIMARY KEY,
      source_kind TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE session_entries (
      entry_id TEXT PRIMARY KEY,
      item_type TEXT NOT NULL
    );
    CREATE TABLE sandbox_provider_unavailable_facts (
      failure_code TEXT NOT NULL
    );
  `);
  return db;
};

test("collectArborSqliteTelemetry extracts full Schema-61 cost, cache, verification, and endurance signals", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-bench-tel-"));
  const dbPath = join(dir, "arbor.db");
  try {
    const db = createMinimalSchema61Db(dbPath);
    db.prepare(`INSERT INTO provider_turns VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      "ptn_1",
      "exe_1",
      "model-openai-responses",
      "EndTurn",
      JSON.stringify({
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 9000,
        cacheWriteTokens: 0,
        reasoningTokens: 100,
      }),
      "2026-12-19T00:00:00Z",
      "2026-12-19T00:00:05Z",
    );
    db.prepare(`INSERT INTO provider_attempts VALUES (?, ?, ?, ?, ?, ?)`).run(
      "ptn_1",
      0,
      "RetryableFailure",
      "RateLimited",
      "[]",
      null,
    );
    db.prepare(`INSERT INTO provider_attempts VALUES (?, ?, ?, ?, ?, ?)`).run(
      "ptn_1",
      1,
      "Success",
      null,
      "[]",
      JSON.stringify({
        wireModelName: "gpt-5",
        usage: {
          inputTokens: 1000,
          outputTokens: 500,
          cacheReadTokens: 9000,
          reasoningTokens: 100,
        },
      }),
    );
    db.prepare(`INSERT INTO tool_invocations VALUES (?, ?, ?, ?, ?)`).run(
      "inv_1",
      "exe_1",
      "ws_root",
      "read",
      "Succeeded",
    );
    db.prepare(`INSERT INTO tool_invocations VALUES (?, ?, ?, ?, ?)`).run(
      "inv_2",
      "exe_1",
      "ws_root",
      "shell",
      "Failed",
    );
    db.prepare(`INSERT INTO verifications VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "ver_1",
      null,
      "DeliveryGate",
      "Standard",
      "Concluded",
      "Fail",
      null,
      "sha256:a",
    );
    db.prepare(`INSERT INTO verifications VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "ver_2",
      null,
      "DeliveryGate",
      "Standard",
      "Concluded",
      "Pass",
      null,
      "sha256:b",
    );
    db.prepare(
      `INSERT INTO conversation_response_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("msg_1", "Answered", "ver_2", "Pass", "sha256:0", 1, null, null);
    db.prepare(`INSERT INTO conversation_attempts VALUES (?, ?, ?, ?)`).run(
      "msg_1",
      0,
      "DeliveryGateRework",
      null,
    );
    db.prepare(`INSERT INTO workspaces VALUES (?, ?, ?)`).run(
      "ws_root",
      null,
      "Active",
    );
    db.prepare(`INSERT INTO workspaces VALUES (?, ?, ?)`).run(
      "ws_child",
      "ws_root",
      "Retired",
    );
    db.prepare(`INSERT INTO executions VALUES (?, ?, ?, ?, ?, ?)`).run(
      "exe_1",
      "ws_root",
      "WorkspaceExecution",
      "ConversationResponseEpisode",
      "Completed",
      "2026-12-19T00:00:10Z",
    );
    db.prepare(`INSERT INTO session_entries VALUES (?, ?)`).run(
      "se_1",
      "CompactionCheckpoint",
    );
    db.prepare(`INSERT INTO cpu_warm_sessions VALUES (?, ?, ?, ?, ?)`).run(
      "ws_root",
      1,
      2,
      5,
      42000,
    );
    db.prepare(`INSERT INTO workspace_dream_runs VALUES (?, ?, ?, ?)`).run(
      "drm_1",
      "MANUAL",
      "COMPLETED",
      null,
    );
    db.close();

    const tel = collectArborSqliteTelemetry(dbPath, { wireModelName: "gpt-5" });
    assert.ok(tel);
    assert.equal(tel.usage.turns, 1);
    assert.equal(tel.usage.totalTokens, 10600);
    assert.equal(tel.usage.cacheHitRatePct, 90);
    assert.ok(tel.usage.estimatedUsd > 0);
    assert.equal(tel.provider.errorCounts.RateLimited, 1);
    assert.equal(tel.tools.totalCalls, 2);
    assert.equal(tel.tools.failureRatePct, 50);
    assert.equal(tel.verification.deliveryGateReworks, 1);
    assert.equal(tel.verification.verdicts.Fail, 1);
    assert.equal(tel.verification.verdicts.Pass, 1);
    assert.equal(tel.endurance.compactionCheckpoints, 1);
    assert.equal(tel.endurance.warmMaxStepCount, 5);
    assert.equal(tel.endurance.dreamRuns.COMPLETED, 1);
    assert.equal(tel.endurance.dreamRuns.completedWithStaleError, 0);
    assert.equal(tel.multiWorkspace.childWorkspacesTotal, 1);
    assert.equal(tel.multiWorkspace.retiredChildrenCount, 1);
    assert.equal(tel.hygiene.unsettledExecutions, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("estimateCostUsd and classifyFailureRootCause handle pricing and protocol failures accurately", () => {
  const cost = estimateCostUsd("gpt-5", {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheReadTokens: 1_000_000,
  });
  assert.equal(cost.known, true);
  assert.equal(cost.estimatedUsd, 3.75);
  assert.equal(cost.cacheSavingsUsd, 2.25);

  assert.equal(
    classifyFailureRootCause({
      grade: { resolved: false },
      run: {
        telemetry: { provider: { errorCounts: { RequestRejected: 2 } } },
      },
    }),
    "PROVIDER_400_PROTOCOL",
  );
  assert.equal(
    classifyFailureRootCause({
      grade: {
        resolved: false,
        testsPassed: true,
        failedInvariants: ["dirty_parent_file_was_clobbered_or_reverted"],
      },
      run: {},
    }),
    "INVARIANT_VIOLATION",
  );
});

test("compareBenchmarkSummaries computes paired deltas, transitions, and regression exit codes", () => {
  const baseline = {
    manifest: {
      runId: "base-1",
      arborCommit: "aaaa1111",
      agents: ["arbor"],
      provider: { model: "gpt-5" },
    },
    trials: [
      {
        taskId: "t1",
        dimension: "coding",
        agent: "arbor",
        resolved: true,
        durationMs: 20000,
        usage: { totalTokens: 10000, estimatedUsd: 0.05, cacheHitRatePct: 40 },
      },
      {
        taskId: "t2",
        dimension: "verification",
        agent: "arbor",
        resolved: false,
        rootCause: "PROVIDER_400_PROTOCOL",
        durationMs: 30000,
        usage: { totalTokens: 20000, estimatedUsd: 0.1, cacheHitRatePct: 20 },
      },
    ],
  };

  const improvedCandidate = {
    manifest: {
      runId: "cand-2",
      arborCommit: "bbbb2222",
      agents: ["arbor"],
      provider: { model: "gpt-5" },
    },
    trials: [
      {
        taskId: "t1",
        dimension: "coding",
        agent: "arbor",
        resolved: true,
        durationMs: 15000,
        usage: { totalTokens: 8000, estimatedUsd: 0.04, cacheHitRatePct: 70 },
      },
      {
        taskId: "t2",
        dimension: "verification",
        agent: "arbor",
        resolved: true,
        durationMs: 25000,
        usage: { totalTokens: 16000, estimatedUsd: 0.08, cacheHitRatePct: 60 },
      },
    ],
  };

  const cmp = compareBenchmarkSummaries(baseline, improvedCandidate);
  assert.equal(cmp.verdict, "IMPROVED");
  assert.equal(cmp.deltas.resolveRateDeltaPts, 50);
  assert.equal(cmp.transitions.fixed.length, 1);
  assert.equal(cmp.transitions.regressed.length, 0);
  assert.equal(cmp.deltas.avgCacheHitDeltaPts, 35);
  const md = renderComparisonMarkdown(cmp);
  assert.match(md, /IMPROVED/);
  assert.match(md, /\+50 pts/);

  // Verify CLI exits 2 on --fail-on-regression when a passing task regresses
  const dir = mkdtempSync(join(tmpdir(), "arbor-bench-cmp-"));
  try {
    const basePath = join(dir, "base.json");
    const regPath = join(dir, "reg.json");
    writeFileSync(basePath, JSON.stringify(improvedCandidate));
    writeFileSync(regPath, JSON.stringify(baseline));
    const cliRes = spawnSync(
      process.execPath,
      ["benchmarks/compare.mjs", basePath, regPath, "--fail-on-regression"],
      { encoding: "utf8" },
    );
    assert.equal(cliRes.status, 2);
    assert.match(cliRes.stdout, /REGRESSION_DETECTED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("selectE2eTasks tiers and every Tier 1 E2E task satisfies nop=FAIL and oracle=PASS", () => {
  assert.equal(selectE2eTasks({ tier: "fast" }).length, 3);
  assert.equal(selectE2eTasks({ tier: "standard" }).length, 6);
  assert.equal(selectE2eTasks({ tier: "full" }).length, 8);
  assert.equal(
    selectE2eTasks({ tier: "full", dimensions: ["verification"] }).length,
    2,
  );

  const rootDir = mkdtempSync(join(tmpdir(), "arbor-e2e-oracle-"));
  try {
    for (const task of ALL_E2E_TASKS) {
      const nopRepo = join(rootDir, task.id, "nop", "repo");
      const nopGrader = join(rootDir, task.id, "nop", "grader");
      task.materialize(nopRepo);
      const nopGrade = task.grade({
        repoDir: nopRepo,
        graderDir: nopGrader,
        mode: "deterministic",
        agent: "nop",
      });
      assert.equal(
        nopGrade.resolved,
        false,
        `Task ${task.id} nop control unexpectedly passed`,
      );

      const oracleRepo = join(rootDir, task.id, "oracle", "repo");
      const oracleGrader = join(rootDir, task.id, "oracle", "grader");
      task.materialize(oracleRepo);
      task.applyOracle(oracleRepo);
      const oracleGrade = task.grade({
        repoDir: oracleRepo,
        graderDir: oracleGrader,
        mode: "deterministic",
        agent: "oracle",
      });
      assert.equal(
        oracleGrade.resolved,
        true,
        `Task ${task.id} oracle control failed: ${oracleGrade.details}`,
      );
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

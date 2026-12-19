#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { claudeCodeAdapter } from "../adapters/claude-code.mjs";
import { codexAdapter } from "../adapters/codex.mjs";
import { miniSweAgentAdapter } from "../adapters/mini-swe-agent.mjs";
import { compareSummaryFiles } from "../lib/compare.mjs";
import { resolveProviderConfig } from "../lib/provider.mjs";
import { BENCH_CACHE_ROOT, REPO_ROOT } from "../lib/tasks.mjs";
import { captureGitPatch } from "../lib/workspace.mjs";
import { ArborBenchmarkSession } from "./lib/arbor-session.mjs";
import { writeE2eReport } from "./lib/e2e-report.mjs";
import { initGitFixtureRepo } from "./lib/git-fixture.mjs";
import { E2E_DIMENSIONS, selectE2eTasks } from "./tasks/index.mjs";

const EXTERNAL_ADAPTERS = {
  codex: codexAdapter,
  "claude-code": claudeCodeAdapter,
  "mini-swe-agent": miniSweAgentAdapter,
};

const parseArgs = (argv) => {
  const opts = {
    mode: "live",
    tier: undefined,
    dimensions: [],
    taskIds: [],
    limit: undefined,
    agents: undefined,
    timeoutSec: 300,
    runId: undefined,
    resume: false,
    dryRun: false,
    skipDaemonCheck: false,
    compareBaseline: undefined,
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
    else if (arg === "--mode") opts.mode = next();
    else if (arg === "--tier") opts.tier = next();
    else if (arg === "--dimensions") {
      opts.dimensions = (next() ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--tasks") {
      opts.taskIds = (next() ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--limit") {
      opts.limit = Number.parseInt(next() ?? "0", 10);
    } else if (arg === "--agents") {
      opts.agents = (next() ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--timeout") {
      opts.timeoutSec = Number.parseInt(next() ?? "300", 10);
    } else if (arg === "--run-id") opts.runId = next();
    else if (arg === "--resume") opts.resume = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--skip-daemon-check") opts.skipDaemonCheck = true;
    else if (arg === "--compare") opts.compareBaseline = next();
    else if (arg === "--fail-on-regression") opts.failOnRegression = true;
    else if (arg === "--model") opts.model = next();
    else if (arg === "--endpoint") opts.endpoint = next();
    else if (arg === "--protocol") opts.protocolFamily = next();
    else if (arg === "--reasoning") opts.reasoningEffort = next();
    else if (arg === "--arbor-config") opts.arborConfig = next();
    else if (arg === "--api-key-file") opts.apiKeyFile = next();
    else throw new Error(`Unknown option: ${arg}`);
  }

  if (opts.mode !== "live" && opts.mode !== "deterministic") {
    throw new Error(
      `Unknown --mode "${opts.mode}". Expected: live | deterministic`,
    );
  }
  opts.tier ??= opts.mode === "deterministic" ? "full" : "fast";
  opts.agents ??= opts.mode === "deterministic" ? ["oracle", "nop"] : ["arbor"];
  return opts;
};

const printHelp = () => {
  console.log(`Arbor End-to-End Capability Benchmark Runner (Tier 1, Zero-Docker)

Usage:
  node benchmarks/e2e/run.mjs [options]

Options:
  --mode <mode>            live | deterministic (default: live)
                           deterministic runs $0 oracle/nop grader checks + real daemon boot/restart self-check
  --tier <tier>            fast (3 tasks) | standard (6 tasks) | full (8 tasks)
  --dimensions <list>      Subset of: ${E2E_DIMENSIONS.join(",")}
  --tasks <id1,id2,...>    Explicit task IDs
  --limit <N>              Limit to first N selected tasks
  --agents <list>          arbor,oracle,nop,codex,claude-code,mini-swe-agent
  --timeout <sec>          Per-turn / per-trial timeout in seconds (default: 300)
  --run-id <id>            Explicit run directory under .arbor/benchmarks/e2e-runs/
  --resume                 Reuse already completed (task, agent) trials
  --skip-daemon-check      In deterministic mode, skip real Arbor daemon boot/restart check
  --compare <summary.json> Auto-generate A/B compare.md & compare.json against baseline
  --fail-on-regression     Exit 2 if any task regressed vs baseline (or if deterministic control fails)
  --model <name>           Unified model name
  --endpoint <url>         Unified provider endpoint
  --protocol <family>      openai-responses | anthropic-messages | gemini-generate-content
  --reasoning <level>      none | low | medium | high | xhigh (default: medium)
  --arbor-config <path>    Path to arbor.config.json
  --api-key-file <path>    Path to plain-text API key file
  --dry-run                Print resolved manifest without running`);
};

const gitCommitSha = () => {
  const arborRoot = process.env.BENCH_ARBOR_ROOT
    ? resolve(process.env.BENCH_ARBOR_ROOT)
    : REPO_ROOT;
  const r = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], {
    cwd: arborRoot,
    encoding: "utf8",
  });
  return r.status === 0 ? r.stdout.trim() : "unknown";
};

const runArborLiveTask = async ({
  task,
  repoDir,
  trialDir,
  provider,
  timeoutSec,
}) => {
  const startMs = Date.now();
  const session = new ArborBenchmarkSession({
    trialDir,
    repoDir,
    projectName: `e2e-${task.id}`,
    provider,
    permissionMode: "Bypass",
  });

  let status = "ok";
  let timedOut = false;
  let errorMessage = null;
  let telemetry = null;
  const sessionExtras = {
    turns: [],
    restarted: false,
    dreamHttpOk: null,
  };

  try {
    await session.initializeDatabaseAndConfig();
    await session.startDaemon();
    await session.bootstrapProject();

    for (const step of task.steps) {
      if (step.kind === "turn") {
        const res = await session.sendTurnAndWait(step.prompt, { timeoutSec });
        sessionExtras.turns.push({
          label: step.label ?? "turn",
          durationMs: res.durationMs,
          timedOut: res.timedOut,
          verificationVerdict: res.verificationVerdict,
          attentionSources: res.attentionSources,
        });
        if (res.timedOut) {
          timedOut = true;
          status = "timeout";
          break;
        }
      } else if (step.kind === "restart-daemon") {
        await session.restartDaemon();
        sessionExtras.restarted = true;
      } else if (step.kind === "dream") {
        const dreamRes = await session.triggerManualDream();
        sessionExtras.dreamHttpOk = Boolean(dreamRes.ok);
        sessionExtras.dreamBody = dreamRes.parsed?.body ?? dreamRes.parsed;
      }
    }
  } catch (err) {
    status = "error";
    errorMessage = err instanceof Error ? err.message : String(err);
  } finally {
    try {
      telemetry = await session.cleanupAndCollectTelemetry();
    } catch {
      // ignore telemetry extraction error if DB was never initialized
    }
  }

  return {
    status,
    timedOut,
    durationMs: Date.now() - startMs,
    usage: telemetry?.usage ?? { totalTokens: null, turns: null },
    telemetry,
    extra: {
      sandboxMode: session.sandboxMode,
      arborAttentionSources: sessionExtras.turns.flatMap(
        (t) => t.attentionSources ?? [],
      ),
      ...sessionExtras,
    },
    error: errorMessage,
  };
};

const runExternalAgentTask = async ({
  agentName,
  task,
  repoDir,
  trialDir,
  provider,
  timeoutSec,
}) => {
  const adapter = EXTERNAL_ADAPTERS[agentName];
  const combinedPrompt = task.steps
    .filter((s) => s.kind === "turn")
    .map((s) => s.prompt)
    .join("\n\n");
  return adapter.run({
    task: { instanceId: task.id, repo: task.id, language: task.language },
    repoDir,
    trialDir,
    prompt: combinedPrompt,
    provider,
    timeoutSec,
  });
};

/**
 * Zero-LLM-cost production Arbor daemon boundary self-check:
 * boots the real daemon in NativeOsSupportedOnly bwrap sandbox, creates a real
 * project + IsolatedGitWorktree child workspace, restarts via SIGTERM against
 * the exact same Schema-61 DB, and validates telemetry extraction.
 */
const runDeterministicDaemonBoundaryCheck = async (runDir) => {
  const checkDir = join(runDir, "daemon-boundary-check");
  const repoDir = join(checkDir, "repo");
  initGitFixtureRepo({
    repoDir,
    files: {
      "README.md": "# Boundary Check Fixture\n",
      "src/hello.mjs": "export const hello = () => 'ok';\n",
    },
  });

  const session = new ArborBenchmarkSession({
    trialDir: checkDir,
    repoDir,
    projectName: "e2e-boundary-check",
    provider: {
      model: "gpt-5",
      protocolFamily: "openai-responses",
      responsesUrl: "https://api.openai.com/v1/responses",
      apiKey: "sk-deterministic-boundary-check-no-calls",
      reasoningEffort: "none",
    },
    permissionMode: "Bypass",
  });

  const startMs = Date.now();
  try {
    await session.initializeDatabaseAndConfig();
    await session.startDaemon();
    const { projectId, rootWorkspaceId } = await session.bootstrapProject();

    // Verify graceful SIGTERM restart recovery on identical DB & authority
    await session.restartDaemon();
    const wsDetail = await session.fetchView("workspace-detail", {
      workspaceId: rootWorkspaceId,
    });
    if (
      wsDetail?.responsibility?.purpose !== "e2e-boundary-check" ||
      wsDetail?.permissionMode !== "Bypass"
    ) {
      throw new Error(
        `Post-restart workspace-detail check failed for ${rootWorkspaceId} (got purpose=${String(wsDetail?.responsibility?.purpose)}, permissionMode=${String(wsDetail?.permissionMode)})`,
      );
    }

    const telemetry = await session.cleanupAndCollectTelemetry();
    const telemetryVerified =
      telemetry !== null &&
      telemetry.schema === "arbor/benchmark-telemetry/v1" &&
      telemetry.multiWorkspace.workspacesTotal >= 1 &&
      telemetry.hygiene.unsettledExecutions === 0;

    return {
      passed:
        telemetryVerified && session.sandboxMode === "NativeOsSupportedOnly",
      skipped: false,
      durationMs: Date.now() - startMs,
      projectId,
      sandboxMode: session.sandboxMode,
      restartRecovered: true,
      telemetryVerified,
      detail: `Booted real daemon, created project ${projectId}, restarted cleanly via SIGTERM, verified Schema-61 telemetry`,
    };
  } catch (err) {
    await session.stopDaemon().catch(() => {});
    return {
      passed: false,
      skipped: false,
      durationMs: Date.now() - startMs,
      sandboxMode: session.sandboxMode,
      restartRecovered: false,
      telemetryVerified: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
};

const main = async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const tasks = selectE2eTasks({
    tier: opts.tier,
    dimensions: opts.dimensions,
    taskIds: opts.taskIds,
    limit: opts.limit,
  });
  if (tasks.length === 0) {
    throw new Error("No E2E tasks matched the selected filters.");
  }

  const needsLlm =
    opts.mode === "live" &&
    opts.agents.some((a) => a !== "oracle" && a !== "nop");
  const provider = needsLlm
    ? resolveProviderConfig(opts)
    : {
        model: "deterministic-control",
        protocolFamily: "none",
        reasoningEffort: "none",
        safeSummary: {
          model: "deterministic-control",
          protocolFamily: "none",
          reasoningEffort: "none",
        },
      };

  const runId =
    opts.runId ??
    `e2e-${opts.mode}-${opts.tier}-${new Date().toISOString().replaceAll(":", "-").replace(/\..+/u, "")}`;
  const runDir = resolve(BENCH_CACHE_ROOT, "e2e-runs", runId);

  const manifest = {
    schema: "arbor/e2e-benchmark-manifest/v1",
    runId,
    mode: opts.mode,
    tier: opts.tier,
    startedAt: new Date().toISOString(),
    arborCommit: gitCommitSha(),
    benchmark: "Arbor E2E Capability Suite (Tier 1)",
    agents: opts.agents,
    provider: provider.safeSummary,
    timeoutSec: opts.timeoutSec,
    taskIds: tasks.map((t) => t.id),
  };

  if (opts.dryRun) {
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  console.log(
    `[e2e-bench] Run ${runId} | mode=${opts.mode} | tier=${opts.tier} | tasks=${tasks.length} | agents=${opts.agents.join(",")}`,
  );
  console.log(`[e2e-bench] Output: ${runDir}`);

  const trials = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    console.log(
      `\n[e2e-bench] Task ${i + 1}/${tasks.length}: ${task.id} (${task.dimension}, ${task.tier})`,
    );

    for (const agentName of opts.agents) {
      const trialDir = join(runDir, "trials", task.id, agentName);
      const resultPath = join(trialDir, "trial-result.json");
      if (opts.resume && existsSync(resultPath)) {
        const cached = JSON.parse(readFileSync(resultPath, "utf8"));
        trials.push(cached);
        console.log(
          `  [${agentName}] resumed -> ${cached.grade?.resolved ? "PASS" : "FAIL"}`,
        );
        continue;
      }

      if (agentName in EXTERNAL_ADAPTERS && !task.supportsExternalAgents) {
        const skippedRecord = {
          taskId: task.id,
          dimension: task.dimension,
          tier: task.tier,
          language: task.language,
          agent: agentName,
          skipped: true,
          run: { status: "skipped", durationMs: 0, usage: null, error: null },
          patch: { patchBytes: 0, diffStat: "", error: null },
          grade: { resolved: false, testsPassed: false, failedInvariants: [] },
        };
        mkdirSync(trialDir, { recursive: true });
        writeFileSync(
          resultPath,
          `${JSON.stringify(skippedRecord, null, 2)}\n`,
        );
        trials.push(skippedRecord);
        console.log(`  [${agentName}] SKIP (Arbor-specific lifecycle task)`);
        continue;
      }

      const repoDir = join(trialDir, "repo");
      const graderDir = join(trialDir, "grader");
      mkdirSync(trialDir, { recursive: true });
      const { baseHead } = task.materialize(repoDir);

      let runOutcome;
      const t0 = Date.now();
      if (agentName === "nop") {
        runOutcome = {
          status: "ok",
          timedOut: false,
          durationMs: Date.now() - t0,
          usage: { totalTokens: 0, turns: 0 },
          telemetry: null,
          extra: { control: "nop" },
          error: null,
        };
      } else if (agentName === "oracle") {
        task.applyOracle(repoDir);
        runOutcome = {
          status: "ok",
          timedOut: false,
          durationMs: Date.now() - t0,
          usage: { totalTokens: 0, turns: 0 },
          telemetry: null,
          extra: { control: "oracle" },
          error: null,
        };
      } else if (agentName === "arbor") {
        runOutcome = await runArborLiveTask({
          task,
          repoDir,
          trialDir,
          provider,
          timeoutSec: opts.timeoutSec,
        });
      } else if (agentName in EXTERNAL_ADAPTERS) {
        runOutcome = await runExternalAgentTask({
          agentName,
          task,
          repoDir,
          trialDir,
          provider,
          timeoutSec: opts.timeoutSec,
        });
      } else {
        throw new Error(`Unsupported agent "${agentName}"`);
      }

      const patchInfo = captureGitPatch(repoDir, join(trialDir, "model.patch"));
      const grade = task.grade({
        repoDir,
        graderDir,
        telemetry: runOutcome.telemetry ?? null,
        sessionExtras: runOutcome.extra ?? null,
        mode: opts.mode,
        agent: agentName,
      });

      const trialRecord = {
        taskId: task.id,
        dimension: task.dimension,
        tier: task.tier,
        language: task.language,
        agent: agentName,
        baseHead,
        skipped: false,
        run: runOutcome,
        patch: patchInfo,
        grade,
      };
      writeFileSync(resultPath, `${JSON.stringify(trialRecord, null, 2)}\n`);
      trials.push(trialRecord);

      console.log(
        `  [${agentName}] => ${grade.resolved ? "PASS" : "FAIL"} | time=${(runOutcome.durationMs / 1000).toFixed(1)}s | patch=${patchInfo.patchBytes}B${grade.failedInvariants?.length ? ` | inv=${grade.failedInvariants.join(",")}` : ""}`,
      );
      writeE2eReport({ runDir, manifest, tasks, trials });
    }
  }

  let daemonBoundaryCheck = null;
  if (opts.mode === "deterministic" && !opts.skipDaemonCheck) {
    console.log(
      "\n[e2e-bench] Running zero-LLM production daemon + sandbox + restart boundary check...",
    );
    daemonBoundaryCheck = await runDeterministicDaemonBoundaryCheck(runDir);
    console.log(
      `[e2e-bench] Daemon boundary check => ${daemonBoundaryCheck.passed ? "PASS" : "FAIL"} (${daemonBoundaryCheck.detail})`,
    );
  }

  const { summaryPath, reportPath } = writeE2eReport({
    runDir,
    manifest,
    tasks,
    trials,
    daemonBoundaryCheck,
  });

  console.log(`\n[e2e-bench] Report : ${reportPath}`);
  console.log(`[e2e-bench] Summary: ${summaryPath}`);

  if (opts.mode === "deterministic") {
    const oracleFailed = trials.filter(
      (t) => t.agent === "oracle" && !t.grade.resolved,
    );
    const nopPassed = trials.filter(
      (t) => t.agent === "nop" && t.grade.resolved,
    );
    if (
      oracleFailed.length > 0 ||
      nopPassed.length > 0 ||
      (daemonBoundaryCheck && !daemonBoundaryCheck.passed)
    ) {
      console.error(
        `[e2e-bench] Deterministic integrity check FAILED (oracleFailed=${oracleFailed.length}, nopPassed=${nopPassed.length}, daemonOk=${daemonBoundaryCheck?.passed ?? "skipped"})`,
      );
      process.exitCode = 1;
    }
  }

  if (opts.compareBaseline) {
    const { comparison } = compareSummaryFiles({
      baselinePath: resolve(opts.compareBaseline),
      candidatePath: summaryPath,
      outJsonPath: join(runDir, "compare.json"),
      outMdPath: join(runDir, "compare.md"),
    });
    console.log(
      `[e2e-bench] A/B Compare vs ${opts.compareBaseline} => ${comparison.verdict} (fixed=${comparison.transitions.fixed.length}, regressed=${comparison.transitions.regressed.length})`,
    );
    console.log(`[e2e-bench] Compare: ${join(runDir, "compare.md")}`);
    if (opts.failOnRegression && comparison.transitions.regressed.length > 0) {
      process.exitCode = 2;
    }
  }
};

main().catch((err) => {
  console.error("[e2e-bench] Fatal:", err instanceof Error ? err.stack : err);
  process.exitCode = 1;
});

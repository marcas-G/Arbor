#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { arborAdapter } from "./adapters/arbor.mjs";
import { claudeCodeAdapter } from "./adapters/claude-code.mjs";
import { codexAdapter } from "./adapters/codex.mjs";
import { nopAdapter, oracleAdapter } from "./adapters/controls.mjs";
import { miniSweAgentAdapter } from "./adapters/mini-swe-agent.mjs";
import { compareSummaryFiles } from "./lib/compare.mjs";
import { gradePatchInPristineDocker } from "./lib/grader.mjs";
import { resolveProviderConfig } from "./lib/provider.mjs";
import { classifyOutcome, writeComparisonReport } from "./lib/report.mjs";
import { BENCH_CACHE_ROOT, REPO_ROOT, resolveTasks } from "./lib/tasks.mjs";
import {
  buildFairPrompt,
  captureGitPatch,
  ensureCachedRepoSnapshot,
  prepareTrialWorkspace,
  pruneTaskDiskCache,
  safeRemoveDir,
} from "./lib/workspace.mjs";

const ADAPTERS = {
  arbor: arborAdapter,
  codex: codexAdapter,
  "claude-code": claudeCodeAdapter,
  "mini-swe-agent": miniSweAgentAdapter,
  oracle: oracleAdapter,
  nop: nopAdapter,
};

const parseArgs = (argv) => {
  const opts = {
    preset: "smoke-2",
    taskIds: [],
    limit: undefined,
    agents: ["arbor", "codex", "claude-code", "mini-swe-agent"],
    timeoutSec: 600,
    gradeTimeoutSec: 600,
    runId: undefined,
    resume: false,
    skipGrade: false,
    pruneDisk: false,
    dryRun: false,
    compareBaseline: undefined,
    failOnRegression: false,
    model: undefined,
    endpoint: undefined,
    protocolFamily: undefined,
    reasoningEffort: undefined,
    arborConfig: undefined,
    apiKeyFile: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--preset") {
      opts.preset = next();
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
      opts.timeoutSec = Number.parseInt(next() ?? "600", 10);
    } else if (arg === "--grade-timeout") {
      opts.gradeTimeoutSec = Number.parseInt(next() ?? "600", 10);
    } else if (arg === "--run-id") {
      opts.runId = next();
    } else if (arg === "--resume") {
      opts.resume = true;
    } else if (arg === "--skip-grade") {
      opts.skipGrade = true;
    } else if (arg === "--prune-disk") {
      opts.pruneDisk = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--compare") {
      opts.compareBaseline = next();
    } else if (arg === "--fail-on-regression") {
      opts.failOnRegression = true;
    } else if (arg === "--model") {
      opts.model = next();
    } else if (arg === "--endpoint") {
      opts.endpoint = next();
    } else if (arg === "--protocol") {
      opts.protocolFamily = next();
    } else if (arg === "--reasoning") {
      opts.reasoningEffort = next();
    } else if (arg === "--arbor-config") {
      opts.arborConfig = next();
    } else if (arg === "--api-key-file") {
      opts.apiKeyFile = next();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
};

const printHelp = () => {
  console.log(`Arbor Multi-Agent SWE-bench Pro V2 Benchmark Harness

Usage:
  node benchmarks/run.mjs [options]

Options:
  --preset <name>          smoke-2 | curated-30 | hard-51 | all (default: smoke-2)
  --tasks <id1,id2,...>    Explicit SWE-bench Pro V2 instance IDs
  --limit <N>              Limit to first N tasks in preset
  --agents <list>          Comma-separated: arbor,codex,claude-code,mini-swe-agent,oracle,nop
  --timeout <sec>          Per-trial agent timeout in seconds (default: 600)
  --grade-timeout <sec>    Per-trial Docker verifier timeout in seconds (default: 600)
  --run-id <id>            Explicit run directory name under .arbor/benchmarks/runs/
  --resume                 Skip already-completed (task, agent) trials inside --run-id
  --skip-grade             Only generate patches, skip Docker grading
  --prune-disk             Remove per-trial repo checkout after grading and prune task cache/image after all agents finish the task
  --dry-run                Validate tasks, adapters, and provider without executing trials
  --compare <summary.json> Auto-generate A/B compare.md & compare.json against a baseline run
  --fail-on-regression     Exit 2 if any previously passing task regressed vs --compare
  --model <name>           Unified model name for all agents
  --endpoint <url>         Unified provider endpoint
  --protocol <family>      openai-responses | anthropic-messages | gemini-generate-content
  --reasoning <level>      none | low | medium | high | xhigh (default: medium)
  --arbor-config <path>    Path to arbor.config.json (default: ~/.config/arbor/arbor.config.json)
  --api-key-file <path>    Path to plain-text API key file
`);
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

const main = async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  for (const name of opts.agents) {
    if (!(name in ADAPTERS)) {
      throw new Error(
        `Unknown agent "${name}". Supported: ${Object.keys(ADAPTERS).join(", ")}`,
      );
    }
  }

  const tasks = resolveTasks({
    preset: opts.preset,
    taskIds: opts.taskIds,
    limit: opts.limit,
  });
  if (tasks.length === 0) {
    throw new Error("No tasks resolved.");
  }

  const needsLlm = opts.agents.some((a) => a !== "oracle" && a !== "nop");
  const provider = needsLlm
    ? resolveProviderConfig(opts)
    : {
        model: "none",
        reasoningEffort: "none",
        safeSummary: { model: "none", reasoningEffort: "none" },
      };

  const agentVersions = {};
  for (const name of opts.agents) {
    agentVersions[name] = ADAPTERS[name].version();
  }

  const runId =
    opts.runId ??
    `run-${new Date().toISOString().replaceAll(":", "-").replace(/\..+/u, "")}`;
  const runDir = resolve(BENCH_CACHE_ROOT, "runs", runId);

  const manifest = {
    runId,
    startedAt: new Date().toISOString(),
    arborCommit: gitCommitSha(),
    benchmark: "SWE-bench Pro V2",
    executionMode: "host-fair",
    preset: opts.taskIds.length > 0 ? "custom" : opts.preset,
    agents: opts.agents,
    agentVersions,
    provider: provider.safeSummary,
    timeoutSec: opts.timeoutSec,
    gradeTimeoutSec: opts.gradeTimeoutSec,
    taskIds: tasks.map((t) => t.instanceId),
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
    `[bench] Run ${runId} | tasks=${tasks.length} | agents=${opts.agents.join(",")} | model=${provider.safeSummary.model}`,
  );
  console.log(`[bench] Output dir: ${runDir}`);

  const trials = [];

  for (let tIdx = 0; tIdx < tasks.length; tIdx += 1) {
    const task = tasks[tIdx];
    console.log(
      `\n[bench] Task ${tIdx + 1}/${tasks.length}: ${task.instanceId} (${task.repo}, ${task.language})`,
    );

    const hasPendingAgent = opts.agents.some((agentName) => {
      const resultPath = join(
        runDir,
        "trials",
        task.instanceId,
        agentName,
        "trial-result.json",
      );
      return !(opts.resume && existsSync(resultPath));
    });
    if (hasPendingAgent) {
      try {
        ensureCachedRepoSnapshot(task);
      } catch (snapErr) {
        const msg =
          snapErr instanceof Error ? snapErr.message : String(snapErr);
        console.error(
          `[bench] Task ${task.instanceId} image/snapshot preparation failed (skipping task for all pending agents): ${msg}`,
        );
        continue;
      }
    }

    for (const agentName of opts.agents) {
      const adapter = ADAPTERS[agentName];
      const trialDir = join(runDir, "trials", task.instanceId, agentName);
      const trialResultPath = join(trialDir, "trial-result.json");

      if (opts.resume && existsSync(trialResultPath)) {
        const cached = JSON.parse(readFileSync(trialResultPath, "utf8"));
        trials.push(cached);
        console.log(
          `  [${agentName}] resumed -> ${classifyOutcome(cached)} (${cached.grade?.resolved ? "PASS" : "FAIL"})`,
        );
        continue;
      }

      console.log(`  [${agentName}] preparing clean workspace...`);
      let ws;
      try {
        ws = prepareTrialWorkspace(task, trialDir);
      } catch (wsErr) {
        const errMsg = wsErr instanceof Error ? wsErr.message : String(wsErr);
        console.error(
          `  [${agentName}] workspace preparation failed: ${errMsg}`,
        );
        const failedRecord = {
          instanceId: task.instanceId,
          repo: task.repo,
          language: task.language,
          agent: agentName,
          baseHead: null,
          run: {
            status: "error",
            timedOut: false,
            durationMs: 0,
            usage: { totalTokens: null, turns: null },
            extra: { stage: "workspace-prep" },
            error: errMsg,
          },
          patch: { patchBytes: 0, diffStat: "", error: null },
          grade: null,
        };
        mkdirSync(trialDir, { recursive: true });
        writeFileSync(
          trialResultPath,
          `${JSON.stringify(failedRecord, null, 2)}\n`,
          "utf8",
        );
        trials.push(failedRecord);
        writeComparisonReport({ runDir, manifest, tasks, trials });
        continue;
      }
      const prompt = buildFairPrompt(task, ws.repoDir, ws.containerRepoPath);
      writeFileSync(join(trialDir, "prompt.md"), prompt, "utf8");

      console.log(`  [${agentName}] running (timeout=${opts.timeoutSec}s)...`);
      let runOutcome;
      try {
        runOutcome = await adapter.run({
          task,
          repoDir: ws.repoDir,
          trialDir,
          prompt,
          provider,
          timeoutSec: opts.timeoutSec,
        });
      } catch (err) {
        runOutcome = {
          status: "error",
          timedOut: false,
          durationMs: 0,
          usage: { totalTokens: null, turns: null },
          extra: {},
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const patchPath = join(trialDir, "model.patch");
      const patchInfo = captureGitPatch(
        ws.repoDir,
        patchPath,
        ws.baselineUntracked,
      );

      let gradeInfo = null;
      if (
        !opts.skipGrade &&
        !(runOutcome.status === "error" && patchInfo.patchBytes === 0)
      ) {
        console.log(
          `  [${agentName}] patch=${patchInfo.patchBytes}B, grading in pristine Docker...`,
        );
        gradeInfo = gradePatchInPristineDocker({
          task,
          patchPath,
          verifierDir: join(trialDir, "verifier"),
          timeoutSec: opts.gradeTimeoutSec,
        });
      }

      const trialRecord = {
        instanceId: task.instanceId,
        repo: task.repo,
        language: task.language,
        agent: agentName,
        baseHead: ws.baseHead,
        run: runOutcome,
        patch: patchInfo,
        grade: gradeInfo,
      };
      writeFileSync(
        trialResultPath,
        `${JSON.stringify(trialRecord, null, 2)}\n`,
        "utf8",
      );
      trials.push(trialRecord);

      if (opts.pruneDisk) {
        try {
          safeRemoveDir(ws.repoDir);
        } catch (cleanupErr) {
          console.warn(
            `  [${agentName}] warning: failed to prune ${ws.repoDir}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
          );
        }
      }

      const outcome = classifyOutcome(trialRecord);
      const sec = (runOutcome.durationMs / 1000).toFixed(1);
      const tok = runOutcome.usage?.totalTokens ?? "n/a";
      console.log(
        `  [${agentName}] => ${outcome} | time=${sec}s | tokens=${tok} | patch=${patchInfo.patchBytes}B${runOutcome.error ? ` | err=${runOutcome.error.slice(0, 120)}` : ""}`,
      );

      // Update live comparison report after every trial
      writeComparisonReport({ runDir, manifest, tasks, trials });
    }

    if (opts.pruneDisk) {
      try {
        pruneTaskDiskCache(task);
      } catch (pruneErr) {
        console.warn(
          `[bench] warning: failed to prune task cache for ${task.instanceId}: ${pruneErr instanceof Error ? pruneErr.message : String(pruneErr)}`,
        );
      }
    }
  }

  const { reportPath, summaryPath } = writeComparisonReport({
    runDir,
    manifest,
    tasks,
    trials,
  });
  console.log(`\n[bench] Done.`);
  console.log(`[bench] Report : ${reportPath}`);
  console.log(`[bench] Summary: ${summaryPath}`);

  if (opts.compareBaseline) {
    const { comparison } = compareSummaryFiles({
      baselinePath: resolve(opts.compareBaseline),
      candidatePath: summaryPath,
      outJsonPath: join(runDir, "compare.json"),
      outMdPath: join(runDir, "compare.md"),
    });
    console.log(
      `[bench] A/B Compare vs ${opts.compareBaseline} => ${comparison.verdict} (fixed=${comparison.transitions.fixed.length}, regressed=${comparison.transitions.regressed.length})`,
    );
    console.log(`[bench] Compare: ${join(runDir, "compare.md")}`);
    if (opts.failOnRegression && comparison.transitions.regressed.length > 0) {
      process.exitCode = 2;
    }
  }
};

main().catch((error) => {
  console.error("[bench] Fatal:", error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});

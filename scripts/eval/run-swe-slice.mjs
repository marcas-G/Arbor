import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runArborWorkTask } from "./arbor-eval-harness.mjs";
import { resolveEvalProviderConfig } from "./provider-config.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const manifestPath = join(
  repoRoot,
  ".test-results",
  "eval-datasets",
  "manifest.json",
);
const reportsDir = join(repoRoot, ".test-results", "eval-reports");
const workspacesDir = join(repoRoot, ".test-results", "eval-workspaces");

const extractPatchedTestFiles = (patchPath) => {
  const raw = readFileSync(patchPath, "utf8");
  const files = new Set();
  for (const match of raw.matchAll(/^\+\+\+\s+b\/(.+)$/gm)) {
    const file = match[1].trim();
    if (file && file !== "/dev/null") files.add(file);
  }
  return [...files];
};

const gradeRepoFeature = (workDir, testsPatchPath) => {
  const diffFiles = execFileSync(
    "git",
    ["-C", workDir, "diff", "--name-only"],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);

  const testFiles = extractPatchedTestFiles(testsPatchPath);
  for (const tf of testFiles) {
    try {
      execFileSync("git", ["-C", workDir, "checkout", "--", tf], {
        stdio: "pipe",
      });
    } catch {
      // File may be newly added by tests.patch
    }
  }

  let patchApplied = true;
  let patchError = null;
  try {
    execFileSync("git", ["-C", workDir, "apply", testsPatchPath], {
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (err) {
    patchApplied = false;
    patchError = err instanceof Error ? err.message : String(err);
  }

  if (!patchApplied) {
    return {
      passed: false,
      patchApplied,
      patchError,
      diffFiles,
      exitCode: -1,
      output: patchError,
    };
  }

  const pytestArgs = testFiles.length > 0 ? ["-q", ...testFiles] : ["-q"];
  const run = spawnSync(join(workDir, ".venv", "bin", "pytest"), pytestArgs, {
    cwd: workDir,
    env: {
      ...process.env,
      PYTHONPATH: `${workDir}:${join(workDir, "src")}`,
    },
    encoding: "utf8",
    timeout: 60_000,
  });

  return {
    passed: run.status === 0,
    patchApplied,
    patchError: null,
    diffFiles,
    exitCode: run.status ?? -1,
    output: `${run.stdout ?? ""}\n${run.stderr ?? ""}`.slice(-900),
  };
};

export const runSweSliceSuite = async (options = {}) => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const providerConfig = resolveEvalProviderConfig(options.providerOverrides);
  const limit = options.limit ?? manifest.sweSliceTasks.length;
  const tasks = manifest.sweSliceTasks.slice(0, limit);

  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(workspacesDir, { recursive: true });
  const results = [];

  for (const task of tasks) {
    const workDir = mkdtempSync(join(workspacesDir, `repo-${task.id}-`));
    cpSync(task.baseRepoDir, workDir, { recursive: true });
    const spec = readFileSync(task.featureMdPath, "utf8");

    const objective = [
      `Implement the following feature/fix in this Python repository (${task.repoKey}).`,
      "Explore the codebase with grep/glob/read first, make minimal and idiomatic source changes (do NOT modify existing files under `tests/`), and verify with `PYTHONPATH=.:src .venv/bin/pytest -q`.",
      "When finished and verified, call `claim_completion`.",
      "",
      "Specification:",
      spec,
    ].join("\n");

    const run = await runArborWorkTask({
      taskId: task.id,
      repoDir: workDir,
      objective,
      providerConfig,
      timeoutMs: options.timeoutMs ?? 210_000,
    });

    const grade = gradeRepoFeature(workDir, task.testsPatchPath);
    rmSync(workDir, { recursive: true, force: true });

    const record = {
      id: task.id,
      repoKey: task.repoKey,
      feature: task.feature,
      resolved: grade.passed,
      grade,
      elapsedMs: run.elapsedMs,
      executionsDriven: run.executionsDriven,
      error: run.error,
      telemetry: run.telemetry,
    };
    results.push(record);
    console.log(
      `[Repo-SWE] ${task.id}: ${record.resolved ? "PASS" : "FAIL"} | ${(record.elapsedMs / 1000).toFixed(1)}s | turns=${record.telemetry.turnCount} | tokens=${record.telemetry.tokens.totalTokens} | search:write=${record.telemetry.tools.searchTotal}:${record.telemetry.tools.writeTotal}`,
    );
  }

  const resolvedCount = results.filter((r) => r.resolved).length;
  const totalSearch = results.reduce(
    (sum, r) => sum + r.telemetry.tools.searchTotal,
    0,
  );
  const totalWrite = results.reduce(
    (sum, r) => sum + r.telemetry.tools.writeTotal,
    0,
  );
  const totalTokens = results.reduce(
    (sum, r) => sum + r.telemetry.tokens.totalTokens,
    0,
  );

  const summary = {
    suite: "repo-swe-slice",
    provider: providerConfig.publicSummary,
    executedAt: new Date().toISOString(),
    total: results.length,
    resolved: resolvedCount,
    resolveRate: Number(
      (resolvedCount / Math.max(1, results.length)).toFixed(4),
    ),
    totalSearchCalls: totalSearch,
    totalWriteCalls: totalWrite,
    aggregateSearchToWriteRatio: Number(
      (totalSearch / Math.max(1, totalWrite)).toFixed(2),
    ),
    totalTokens,
    results,
  };

  const outPath = join(reportsDir, "dim4-swe-slice.json");
  writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(
    `\nRepo-SWE Slice complete: ${resolvedCount}/${results.length} (${(summary.resolveRate * 100).toFixed(1)}%) -> ${outPath}`,
  );
  return summary;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const limitArg = process.argv.find((a) => a.startsWith("--limit="));
  const limit = limitArg
    ? Number(limitArg.slice("--limit=".length))
    : undefined;
  await runSweSliceSuite({ limit });
}

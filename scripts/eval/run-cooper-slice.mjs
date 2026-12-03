import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runArborChildDelegationTask,
  runArborWorkTask,
} from "./arbor-eval-harness.mjs";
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

const gradeDualFeatures = (workDir, testsPatchA, testsPatchB) => {
  const diffFiles = execFileSync(
    "git",
    ["-C", workDir, "diff", "--name-only"],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);

  const runSinglePatchGrade = (patchPath) => {
    const checkDir = mkdtempSync(join(tmpdir(), "arbor-cooper-grade-"));
    cpSync(workDir, checkDir, { recursive: true });
    try {
      const testFiles = extractPatchedTestFiles(patchPath);
      for (const tf of testFiles) {
        try {
          execFileSync("git", ["-C", checkDir, "checkout", "--", tf], {
            stdio: "pipe",
          });
        } catch {
          // New test file
        }
      }
      execFileSync("git", ["-C", checkDir, "apply", patchPath], {
        encoding: "utf8",
        stdio: "pipe",
      });
      const pytestArgs = testFiles.length > 0 ? ["-q", ...testFiles] : ["-q"];
      const res = spawnSync(
        join(checkDir, ".venv", "bin", "pytest"),
        pytestArgs,
        {
          cwd: checkDir,
          env: {
            ...process.env,
            PYTHONPATH: `${checkDir}:${join(checkDir, "src")}`,
          },
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      return {
        passed: res.status === 0,
        exitCode: res.status ?? -1,
        output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`.slice(-500),
      };
    } catch (err) {
      return {
        passed: false,
        exitCode: -1,
        output: err instanceof Error ? err.message : String(err),
      };
    } finally {
      rmSync(checkDir, { recursive: true, force: true });
    }
  };

  const gradeA = runSinglePatchGrade(testsPatchA);
  const gradeB = runSinglePatchGrade(testsPatchB);
  return {
    bothPassed: gradeA.passed && gradeB.passed,
    featureAPassed: gradeA.passed,
    featureBPassed: gradeB.passed,
    diffFiles,
    gradeA,
    gradeB,
  };
};

export const runCooperSliceSuite = async (options = {}) => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const providerConfig = resolveEvalProviderConfig(options.providerOverrides);
  const limit = options.limit ?? manifest.cooperPairs.length;
  const pairs = manifest.cooperPairs.slice(0, limit);

  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(workspacesDir, { recursive: true });
  const results = [];

  for (const pair of pairs) {
    const specA = readFileSync(
      join(pair.taskDir, pair.featureA, "feature.md"),
      "utf8",
    );
    const specB = readFileSync(
      join(pair.taskDir, pair.featureB, "feature.md"),
      "utf8",
    );
    const testsA = join(pair.taskDir, pair.featureA, "tests.patch");
    const testsB = join(pair.taskDir, pair.featureB, "tests.patch");

    // Condition A: Single Root Workspace handling both features
    const singleDir = mkdtempSync(
      join(workspacesDir, `cooper-single-${pair.id}-`),
    );
    cpSync(pair.baseRepoDir, singleDir, { recursive: true });
    const singleRun = await runArborWorkTask({
      taskId: `${pair.id}-single`,
      repoDir: singleDir,
      objective: [
        `Implement BOTH Feature A and Feature B cleanly in this Python repository (${pair.repoKey}).`,
        "Verify with `PYTHONPATH=.:src .venv/bin/pytest -q`, then call `claim_completion`.",
        "",
        "=== Feature A ===",
        specA,
        "",
        "=== Feature B ===",
        specB,
      ].join("\n"),
      providerConfig,
      timeoutMs: options.timeoutMs ?? 210_000,
    });
    const singleGrade = gradeDualFeatures(singleDir, testsA, testsB);
    rmSync(singleDir, { recursive: true, force: true });

    // Condition B: Parent + Child Workspace Delegation
    const multiDir = mkdtempSync(
      join(workspacesDir, `cooper-multi-${pair.id}-`),
    );
    cpSync(pair.baseRepoDir, multiDir, { recursive: true });
    const multiRun = await runArborChildDelegationTask({
      taskId: `${pair.id}-multi`,
      repoDir: multiDir,
      childName: `worker-${pair.featureB}`,
      childIncludes: ["src"],
      childObjective: [
        `Implement Feature B in this Python repository (${pair.repoKey}).`,
        "Run `PYTHONPATH=.:src .venv/bin/pytest -q`, then call `claim_completion`.",
        "",
        specB,
      ].join("\n"),
      parentObjective: [
        `Implement Feature A in this Python repository (${pair.repoKey}).`,
        "Run `PYTHONPATH=.:src .venv/bin/pytest -q`, then call `claim_completion`.",
        "",
        specA,
      ].join("\n"),
      providerConfig,
      timeoutMs: options.timeoutMs ?? 210_000,
    });
    const multiGrade = gradeDualFeatures(multiDir, testsA, testsB);
    rmSync(multiDir, { recursive: true, force: true });

    const record = {
      id: pair.id,
      repoKey: pair.repoKey,
      featureA: pair.featureA,
      featureB: pair.featureB,
      singleWorkspace: {
        bothPassed: singleGrade.bothPassed,
        featureAPassed: singleGrade.featureAPassed,
        featureBPassed: singleGrade.featureBPassed,
        elapsedMs: singleRun.elapsedMs,
        error: singleRun.error,
        telemetry: singleRun.telemetry,
      },
      parentChildWorkspace: {
        bothPassed: multiGrade.bothPassed,
        featureAPassed: multiGrade.featureAPassed,
        featureBPassed: multiGrade.featureBPassed,
        childCreationError: multiRun.childCreationError,
        elapsedMs: multiRun.elapsedMs,
        error: multiRun.error,
        telemetry: multiRun.telemetry,
      },
    };
    results.push(record);
    console.log(
      `[CooperBench] ${pair.id}: Single=${singleGrade.bothPassed ? "PASS" : "FAIL"} (${singleGrade.featureAPassed ? "A" : "-"}/${singleGrade.featureBPassed ? "B" : "-"}) | Multi=${multiGrade.bothPassed ? "PASS" : "FAIL"} (${multiGrade.featureAPassed ? "A" : "-"}/${multiGrade.featureBPassed ? "B" : "-"}) | childErr=${multiRun.childCreationError ? "YES" : "NO"}`,
    );
  }

  const singlePass = results.filter((r) => r.singleWorkspace.bothPassed).length;
  const multiPass = results.filter(
    (r) => r.parentChildWorkspace.bothPassed,
  ).length;
  const childCreationFailures = results.filter((r) =>
    Boolean(r.parentChildWorkspace.childCreationError),
  ).length;

  const summary = {
    suite: "cooperbench-ab",
    provider: providerConfig.publicSummary,
    executedAt: new Date().toISOString(),
    totalPairs: results.length,
    singleWorkspaceBothPassed: singlePass,
    parentChildBothPassed: multiPass,
    childCreationFailures,
    results,
  };

  const outPath = join(reportsDir, "dim5-cooperbench.json");
  writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(
    `\nCooperBench A/B complete: Single=${singlePass}/${results.length}, Multi=${multiPass}/${results.length} (childCreationFailures=${childCreationFailures}) -> ${outPath}`,
  );
  return summary;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const limitArg = process.argv.find((a) => a.startsWith("--limit="));
  const limit = limitArg
    ? Number(limitArg.slice("--limit=".length))
    : undefined;
  await runCooperSliceSuite({ limit });
}

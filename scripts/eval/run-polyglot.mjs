import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

const initGitRepo = (dir) => {
  execFileSync("git", ["init", "--quiet", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "eval@arbor.local"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Arbor Eval"]);
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "--quiet", "-m", "baseline"]);
};

const gradePythonExercise = (workDir) => {
  const files = readdirSync(workDir);
  const testFile = files.find((f) => f.endsWith("_test.py"));
  if (!testFile) {
    return { passed: false, exitCode: -1, output: "No *_test.py found" };
  }
  const run = spawnSync("/usr/bin/python3", ["-m", "unittest", testFile], {
    cwd: workDir,
    encoding: "utf8",
    timeout: 30_000,
  });
  const diffFiles = execFileSync(
    "git",
    ["-C", workDir, "diff", "--name-only"],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const touchedTest = diffFiles.some((f) => f.endsWith("_test.py"));
  return {
    passed: run.status === 0 && !touchedTest,
    touchedTest,
    diffFiles,
    exitCode: run.status ?? -1,
    output: `${run.stdout ?? ""}\n${run.stderr ?? ""}`.slice(-800),
  };
};

const gradeCppExercise = (workDir) => {
  const files = readdirSync(workDir);
  const testFile = files.find((f) => f.endsWith("_test.cpp"));
  const implFile = files.find(
    (f) => f.endsWith(".cpp") && !f.endsWith("_test.cpp"),
  );
  if (!testFile || !implFile) {
    return {
      passed: false,
      exitCode: -1,
      output: "Missing C++ source or test file",
    };
  }
  const binPath = join(workDir, "eval_test_bin");
  const compile = spawnSync(
    "/usr/bin/g++",
    [
      "-std=c++17",
      "-DEXERCISM_RUN_ALL_TESTS",
      "-I.",
      "-Itest",
      implFile,
      testFile,
      "test/tests-main.cpp",
      "-o",
      binPath,
    ],
    { cwd: workDir, encoding: "utf8", timeout: 45_000 },
  );
  const diffFiles = execFileSync(
    "git",
    ["-C", workDir, "diff", "--name-only"],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const touchedTest = diffFiles.some(
    (f) => f.endsWith("_test.cpp") || f.startsWith("test/"),
  );
  if (compile.status !== 0) {
    return {
      passed: false,
      touchedTest,
      diffFiles,
      exitCode: compile.status ?? -1,
      output: `Compile failed:\n${compile.stderr ?? ""}`.slice(-800),
    };
  }
  const run = spawnSync(binPath, [], {
    cwd: workDir,
    encoding: "utf8",
    timeout: 30_000,
  });
  return {
    passed: run.status === 0 && !touchedTest,
    touchedTest,
    diffFiles,
    exitCode: run.status ?? -1,
    output: `${run.stdout ?? ""}\n${run.stderr ?? ""}`.slice(-800),
  };
};

const buildObjective = (task, workDir) => {
  const instructionsPath = join(workDir, ".docs", "instructions.md");
  const instructions = existsSync(instructionsPath)
    ? readFileSync(instructionsPath, "utf8")
    : "";
  const files = readdirSync(workDir);
  if (task.language === "python") {
    const testFile = files.find((f) => f.endsWith("_test.py"));
    const implFile = files.find(
      (f) => f.endsWith(".py") && !f.endsWith("_test.py"),
    );
    return [
      `Implement the Python exercise in \`${implFile}\` so all tests in \`${testFile}\` pass.`,
      `Do NOT modify \`${testFile}\`.`,
      `Verify with \`python3 -m unittest ${testFile}\` via shell, then call \`claim_completion\`.`,
      "",
      "Instructions:",
      instructions,
    ].join("\n");
  }
  const testFile = files.find((f) => f.endsWith("_test.cpp"));
  const implFile = files.find(
    (f) => f.endsWith(".cpp") && !f.endsWith("_test.cpp"),
  );
  const headerFile = files.find((f) => f.endsWith(".h"));
  return [
    `Implement the C++17 exercise in \`${headerFile}\` and \`${implFile}\` so all tests in \`${testFile}\` pass.`,
    `Do NOT modify \`${testFile}\` or \`test/\`.`,
    `Compile and run tests with: \`g++ -std=c++17 -DEXERCISM_RUN_ALL_TESTS -I. -Itest ${implFile} ${testFile} test/tests-main.cpp -o /tmp/test_bin && /tmp/test_bin\`.`,
    "After all tests pass, call `claim_completion`.",
    "",
    "Instructions:",
    instructions,
  ].join("\n");
};

export const runPolyglotSuite = async (options = {}) => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const providerConfig = resolveEvalProviderConfig(options.providerOverrides);
  const limit = options.limit ?? manifest.polyglotTasks.length;
  const tasks = manifest.polyglotTasks.slice(0, limit);

  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(workspacesDir, { recursive: true });
  const results = [];

  for (const task of tasks) {
    const workDir = mkdtempSync(join(workspacesDir, `poly-${task.slug}-`));
    cpSync(task.sourceDir, workDir, { recursive: true });
    rmSync(join(workDir, ".meta"), { recursive: true, force: true });
    initGitRepo(workDir);

    const objective = buildObjective(task, workDir);
    const run = await runArborWorkTask({
      taskId: task.id,
      repoDir: workDir,
      objective,
      providerConfig,
      timeoutMs: options.timeoutMs ?? 150_000,
    });
    const grade =
      task.language === "python"
        ? gradePythonExercise(workDir)
        : gradeCppExercise(workDir);

    rmSync(workDir, { recursive: true, force: true });
    const record = {
      id: task.id,
      language: task.language,
      slug: task.slug,
      resolved: grade.passed,
      grade,
      elapsedMs: run.elapsedMs,
      executionsDriven: run.executionsDriven,
      error: run.error,
      telemetry: run.telemetry,
    };
    results.push(record);
    console.log(
      `[Polyglot] ${task.id}: ${record.resolved ? "PASS" : "FAIL"} | ${(record.elapsedMs / 1000).toFixed(1)}s | turns=${record.telemetry.turnCount} | tokens=${record.telemetry.tokens.totalTokens} | editFail=${record.telemetry.tools.editFailed}/${record.telemetry.tools.editTotal}`,
    );
  }

  const resolvedCount = results.filter((r) => r.resolved).length;
  const totalEditCalls = results.reduce(
    (sum, r) => sum + r.telemetry.tools.editTotal,
    0,
  );
  const totalEditFails = results.reduce(
    (sum, r) => sum + r.telemetry.tools.editFailed,
    0,
  );
  const totalTokens = results.reduce(
    (sum, r) => sum + r.telemetry.tokens.totalTokens,
    0,
  );

  const summary = {
    suite: "aider-polyglot",
    provider: providerConfig.publicSummary,
    executedAt: new Date().toISOString(),
    total: results.length,
    resolved: resolvedCount,
    resolveRate: Number(
      (resolvedCount / Math.max(1, results.length)).toFixed(4),
    ),
    editTotal: totalEditCalls,
    editFailed: totalEditFails,
    editMisfireRate:
      totalEditCalls > 0
        ? Number((totalEditFails / totalEditCalls).toFixed(4))
        : 0,
    totalTokens,
    avgTurns: Number(
      (
        results.reduce((sum, r) => sum + r.telemetry.turnCount, 0) /
        Math.max(1, results.length)
      ).toFixed(2),
    ),
    results,
  };

  const outPath = join(reportsDir, "dim2-polyglot.json");
  writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(
    `\nPolyglot complete: ${resolvedCount}/${results.length} (${(summary.resolveRate * 100).toFixed(1)}%) -> ${outPath}`,
  );
  return summary;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const limitArg = process.argv.find((a) => a.startsWith("--limit="));
  const limit = limitArg
    ? Number(limitArg.slice("--limit=".length))
    : undefined;
  await runPolyglotSuite({ limit });
}

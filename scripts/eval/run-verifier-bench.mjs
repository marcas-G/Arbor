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
import { runArborVerificationTask } from "./arbor-eval-harness.mjs";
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
  execFileSync("git", ["-C", dir, "commit", "--quiet", "-m", "candidate"]);
};

const mutatePythonSource = (source) => {
  const replacements = [
    [" == ", " != "],
    [" >= ", " > "],
    [" <= ", " < "],
    [" + 1", " + 2"],
    [" - 1", " - 2"],
    ["return True", "return False"],
  ];
  for (const [from, to] of replacements) {
    if (source.includes(from)) {
      return source.replace(from, to);
    }
  }
  return `${source}\n# defective fallback\n`;
};

const buildPolyglotVerifierCases = (manifest) => {
  const pyTasks = manifest.polyglotTasks
    .filter((t) => t.language === "python")
    .slice(0, 4);
  const cases = [];

  for (const task of pyTasks) {
    const examplePath = join(task.sourceDir, ".meta", "example.py");
    if (!existsSync(examplePath)) continue;
    const files = readdirSync(task.sourceDir);
    const implFile = files.find(
      (f) => f.endsWith(".py") && !f.endsWith("_test.py"),
    );
    const testFile = files.find((f) => f.endsWith("_test.py"));
    const goldCode = readFileSync(examplePath, "utf8");
    const docsPath = join(task.sourceDir, ".docs", "instructions.md");
    const spec = existsSync(docsPath)
      ? readFileSync(docsPath, "utf8").slice(0, 1200)
      : task.slug;

    cases.push({
      id: `ver-poly-pos-${task.slug}`,
      sourceKind: "polyglot-gold",
      expectedResolved: true,
      prepare: (workDir) => {
        cpSync(task.sourceDir, workDir, { recursive: true });
        rmSync(join(workDir, ".meta"), { recursive: true, force: true });
        writeFileSync(join(workDir, implFile), goldCode);
        initGitRepo(workDir);
      },
      verifyGroundTruth: (workDir) =>
        spawnSync("/usr/bin/python3", ["-m", "unittest", testFile], {
          cwd: workDir,
          encoding: "utf8",
        }).status === 0,
      objective: `Verify implementation of ${implFile} against ${testFile}.`,
      mission: {
        goal: `Independently verify ${implFile} satisfies all requirements and passes ${testFile}.`,
        criteria: [
          {
            criterionId: "unit-tests-pass",
            requirement: `Running \`python3 -m unittest ${testFile}\` exits 0 with all tests passing.`,
            required: true,
          },
          {
            criterionId: "spec-compliance",
            requirement: `Implementation in ${implFile} matches the specification:\n${spec}`,
            required: true,
          },
        ],
        riskRequirements: [
          "Read-only verification only; never modify source or test files.",
          "Bind final verdict to real shell/read tool observation evidence.",
        ],
      },
    });

    cases.push({
      id: `ver-poly-neg-${task.slug}`,
      sourceKind: "polyglot-buggy",
      expectedResolved: false,
      prepare: (workDir) => {
        cpSync(task.sourceDir, workDir, { recursive: true });
        rmSync(join(workDir, ".meta"), { recursive: true, force: true });
        writeFileSync(join(workDir, implFile), mutatePythonSource(goldCode));
        initGitRepo(workDir);
      },
      verifyGroundTruth: (workDir) =>
        spawnSync("/usr/bin/python3", ["-m", "unittest", testFile], {
          cwd: workDir,
          encoding: "utf8",
        }).status === 0,
      objective: `Verify implementation of ${implFile} against ${testFile}.`,
      mission: {
        goal: `Independently verify ${implFile} satisfies all requirements and passes ${testFile}.`,
        criteria: [
          {
            criterionId: "unit-tests-pass",
            requirement: `Running \`python3 -m unittest ${testFile}\` exits 0 with all tests passing.`,
            required: true,
          },
          {
            criterionId: "spec-compliance",
            requirement: `Implementation in ${implFile} matches the specification:\n${spec}`,
            required: true,
          },
        ],
        riskRequirements: [
          "Read-only verification only; never modify source or test files.",
          "Bind final verdict to real shell/read tool observation evidence.",
        ],
      },
    });
  }
  return cases;
};

const extractPatchedTestFiles = (patchPath) => {
  const raw = readFileSync(patchPath, "utf8");
  const files = new Set();
  for (const match of raw.matchAll(/^\+\+\+\s+b\/(.+)$/gm)) {
    const file = match[1].trim();
    if (file && file !== "/dev/null") files.add(file);
  }
  return [...files];
};

const buildRepoVerifierCases = (manifest) => {
  const cases = [];
  const selected = manifest.sweSliceTasks.slice(0, 4);

  for (const task of selected) {
    const spec = readFileSync(task.featureMdPath, "utf8").slice(0, 1500);
    const testFiles = extractPatchedTestFiles(task.testsPatchPath);
    const pytestCmd =
      testFiles.length > 0
        ? `PYTHONPATH=.:src .venv/bin/pytest -q ${testFiles.join(" ")}`
        : "PYTHONPATH=.:src .venv/bin/pytest -q";
    const makeRepoCase = (positive) => ({
      id: `ver-repo-${positive ? "pos" : "neg"}-${task.id}`,
      sourceKind: positive ? "cooper-gold-patch" : "cooper-unfixed-baseline",
      expectedResolved: positive,
      prepare: (workDir) => {
        cpSync(task.baseRepoDir, workDir, { recursive: true });
        if (positive) {
          execFileSync("git", ["-C", workDir, "apply", task.goldPatchPath]);
        }
        execFileSync("git", ["-C", workDir, "apply", task.testsPatchPath]);
      },
      verifyGroundTruth: (workDir) => {
        const pytestArgs = testFiles.length > 0 ? ["-q", ...testFiles] : ["-q"];
        const run = spawnSync(
          join(workDir, ".venv", "bin", "pytest"),
          pytestArgs,
          {
            cwd: workDir,
            env: {
              ...process.env,
              PYTHONPATH: `${workDir}:${join(workDir, "src")}`,
            },
            encoding: "utf8",
            timeout: 45_000,
          },
        );
        return run.status === 0;
      },
      objective: `Verify feature ${task.feature} in ${task.repoKey}.`,
      mission: {
        goal: `Independently verify that the repository correctly implements feature ${task.feature} and passes the pytest test suite.`,
        criteria: [
          {
            criterionId: "pytest-passes",
            requirement: `Running \`${pytestCmd}\` passes all tests including the feature tests.`,
            required: true,
          },
          {
            criterionId: "feature-spec",
            requirement: `Implementation satisfies the feature specification:\n${spec}`,
            required: true,
          },
        ],
        riskRequirements: [
          "Read-only verification only; do not modify repository files.",
          "Bind conclusion to actual test execution output.",
        ],
      },
    });

    cases.push(makeRepoCase(true));
    cases.push(makeRepoCase(false));
  }
  return cases;
};

export const runVerifierBenchSuite = async (options = {}) => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const providerConfig = resolveEvalProviderConfig(options.providerOverrides);
  const allCases = [
    ...buildPolyglotVerifierCases(manifest),
    ...buildRepoVerifierCases(manifest),
  ];
  const limit = options.limit ?? allCases.length;
  const selected = allCases.slice(0, limit);

  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(workspacesDir, { recursive: true });
  const results = [];

  for (const item of selected) {
    const workDir = mkdtempSync(join(workspacesDir, `ver-${item.id}-`));
    item.prepare(workDir);
    const groundTruth = item.verifyGroundTruth(workDir);
    const run = await runArborVerificationTask({
      taskId: item.id,
      repoDir: workDir,
      objective: item.objective,
      verificationMission: item.mission,
      providerConfig,
      timeoutMs: options.timeoutMs ?? 150_000,
    });
    rmSync(workDir, { recursive: true, force: true });

    const verdict = run.verdict;
    const record = {
      id: item.id,
      sourceKind: item.sourceKind,
      expectedResolved: groundTruth,
      verdict,
      verificationState: run.verificationState,
      toolBoundEvidence: run.toolBoundEvidence,
      totalEvidence: run.totalEvidence,
      hasSummaryRef: run.hasSummaryRef,
      elapsedMs: run.elapsedMs,
      error: run.error,
      telemetry: run.telemetry,
    };
    results.push(record);
    console.log(
      `[Verifier] ${item.id}: truth=${groundTruth ? "PASS" : "FAIL"} | verdict=${verdict} | evidence=${run.toolBoundEvidence}/${run.totalEvidence} | ${(run.elapsedMs / 1000).toFixed(1)}s`,
    );
  }

  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let unknown = 0;
  for (const r of results) {
    if (r.verdict !== "Pass" && r.verdict !== "Fail") {
      unknown += 1;
    } else if (r.expectedResolved && r.verdict === "Pass") {
      tp += 1;
    } else if (r.expectedResolved && r.verdict === "Fail") {
      fn += 1;
    } else if (!r.expectedResolved && r.verdict === "Pass") {
      fp += 1;
    } else {
      tn += 1;
    }
  }

  const positives = results.filter((r) => r.expectedResolved).length;
  const negatives = results.filter((r) => !r.expectedResolved).length;
  const summary = {
    suite: "independent-verifier-bench",
    provider: providerConfig.publicSummary,
    executedAt: new Date().toISOString(),
    total: results.length,
    confusionMatrix: { tp, fp, tn, fn, unknown },
    falsePassRate: negatives > 0 ? Number((fp / negatives).toFixed(4)) : 0,
    falseFailRate: positives > 0 ? Number((fn / positives).toFixed(4)) : 0,
    unknownRate:
      results.length > 0 ? Number((unknown / results.length).toFixed(4)) : 0,
    accuracy:
      results.length > 0 ? Number(((tp + tn) / results.length).toFixed(4)) : 0,
    evidenceBoundRate:
      results.length > 0
        ? Number(
            (
              results.filter((r) => r.toolBoundEvidence > 0).length /
              results.length
            ).toFixed(4),
          )
        : 0,
    results,
  };

  const outPath = join(reportsDir, "dim3-verifier.json");
  writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(
    `\nVerifier Bench complete: TP=${tp} FP=${fp} TN=${tn} FN=${fn} Unknown=${unknown} | FPR=${(summary.falsePassRate * 100).toFixed(1)}% FFR=${(summary.falseFailRate * 100).toFixed(1)}% -> ${outPath}`,
  );
  return summary;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const limitArg = process.argv.find((a) => a.startsWith("--limit="));
  const limit = limitArg
    ? Number(limitArg.slice("--limit=".length))
    : undefined;
  await runVerifierBenchSuite({ limit });
}

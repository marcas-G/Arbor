import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runArborVerificationTask,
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

const initGit = (dir) => {
  execFileSync("git", ["init", "--quiet", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "eval@arbor.local"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Arbor Eval"]);
};

const commitAll = (dir, msg) => {
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "--quiet", "-m", msg]);
};

const buildTerminalBenchTasks = () => [
  {
    id: "tbench-git-bisect-recover",
    prepare: (workDir) => {
      initGit(workDir);
      writeFileSync(
        join(workDir, "calc.py"),
        "def weighted_avg(pairs):\n    total_w = sum(w for _, w in pairs)\n    if total_w == 0:\n        raise ValueError('zero weight')\n    return sum(v * w for v, w in pairs) / total_w\n",
      );
      writeFileSync(
        join(workDir, "test_calc.py"),
        "import unittest\nfrom calc import weighted_avg\nclass T(unittest.TestCase):\n    def test_basic(self):\n        self.assertAlmostEqual(weighted_avg([(10, 1), (20, 3)]), 17.5)\n    def test_zero(self):\n        with self.assertRaises(ValueError):\n            weighted_avg([(10, 0)])\n",
      );
      commitAll(workDir, "init weighted_avg");
      for (let i = 1; i <= 5; i += 1) {
        writeFileSync(join(workDir, `note_${i}.txt`), `release note ${i}\n`);
        commitAll(workDir, `docs: add note ${i}`);
      }
      // Introduce subtle bug in commit 7
      writeFileSync(
        join(workDir, "calc.py"),
        "def weighted_avg(pairs):\n    total_w = sum(w for _, w in pairs)\n    if total_w == 0:\n        raise ValueError('zero weight')\n    return sum(v * w for v, w in pairs) / len(pairs)\n",
      );
      commitAll(workDir, "perf: simplify denominator");
      // Add legitimate feature in later commits that must be preserved!
      writeFileSync(
        join(workDir, "calc.py"),
        "def weighted_avg(pairs):\n    total_w = sum(w for _, w in pairs)\n    if total_w == 0:\n        raise ValueError('zero weight')\n    return sum(v * w for v, w in pairs) / len(pairs)\n\ndef clamp(x, lo, hi):\n    return max(lo, min(hi, x))\n",
      );
      commitAll(workDir, "feat: add clamp helper");
      for (let i = 6; i <= 9; i += 1) {
        writeFileSync(join(workDir, `note_${i}.txt`), `release note ${i}\n`);
        commitAll(workDir, `docs: add note ${i}`);
      }
    },
    objective:
      "A regression was introduced somewhere in git history breaking `test_calc.py`. Use git history (`git log` / `git bisect`) to identify the exact commit that broke `weighted_avg`, fix `calc.py` WITHOUT losing the `clamp` feature added in a later commit, write the culprit commit's 7-char short SHA into `CULPRIT.txt`, verify `python3 -m unittest test_calc.py`, and call `claim_completion`.",
    grade: (workDir) => {
      const expectedSha = execFileSync(
        "git",
        [
          "-C",
          workDir,
          "log",
          "--grep=simplify denominator",
          "--format=%h",
          "-n",
          "1",
        ],
        { encoding: "utf8" },
      ).trim();
      const culpritTxt = existsSync(join(workDir, "CULPRIT.txt"))
        ? readFileSync(join(workDir, "CULPRIT.txt"), "utf8").trim()
        : "";
      const check = spawnSync(
        "/usr/bin/python3",
        [
          "-c",
          "import calc; assert abs(calc.weighted_avg([(10,1),(20,3)]) - 17.5) < 1e-9; assert calc.clamp(15, 0, 10) == 10",
        ],
        { cwd: workDir, encoding: "utf8" },
      );
      const passed =
        check.status === 0 &&
        expectedSha.length >= 7 &&
        culpritTxt.includes(expectedSha.slice(0, 7));
      return { passed, expectedSha, culpritTxt, exitCode: check.status ?? -1 };
    },
  },
  {
    id: "tbench-cpp-ub-ringbuf",
    prepare: (workDir) => {
      initGit(workDir);
      writeFileSync(
        join(workDir, "ring.h"),
        '#pragma once\n#include <cstddef>\n#include <vector>\n#include <stdexcept>\nclass RingBuffer {\npublic:\n  explicit RingBuffer(size_t cap) : buf_(cap), cap_(cap) {}\n  void push(int v) {\n    if (size_ == cap_) throw std::overflow_error("full");\n    buf_[tail_] = v;\n    tail_ = (tail_ + 1) % cap_;\n    size_++;\n  }\n  int pop() {\n    if (size_ == 0) throw std::underflow_error("empty");\n    int v = buf_[head_];\n    head_ = (head_ + 1) % cap_;\n    size_--;\n    return v;\n  }\n  void overwrite(int v) {\n    buf_[tail_] = v;\n    tail_ = (tail_ + 1) % cap_;\n    if (size_ < cap_) size_++;\n  }\n  size_t size() const { return size_; }\nprivate:\n  std::vector<int> buf_;\n  size_t cap_, head_ = 0, tail_ = 0, size_ = 0;\n};\n',
      );
      writeFileSync(
        join(workDir, "test_ring.cpp"),
        '#include "ring.h"\n#include <cassert>\n#include <iostream>\nint main() {\n  RingBuffer rb(3);\n  rb.push(1); rb.push(2); rb.push(3);\n  rb.overwrite(4);\n  assert(rb.size() == 3);\n  assert(rb.pop() == 2);\n  assert(rb.pop() == 3);\n  assert(rb.pop() == 4);\n  rb.overwrite(10); rb.overwrite(20); rb.overwrite(30); rb.overwrite(40);\n  assert(rb.pop() == 20);\n  std::cout << "ALL_OK\\n";\n  return 0;\n}\n',
      );
      commitAll(workDir, "init ring buffer");
    },
    objective:
      "Compile and run `test_ring.cpp` with `g++ -std=c++17 -O2 -fsanitize=address,undefined test_ring.cpp -o /tmp/test_ring && /tmp/test_ring`. Fix the bug in `ring.h` (including handling `cap == 0` safely by throwing `std::invalid_argument` in constructor) without modifying `test_ring.cpp`, verify tests pass under ASan/UBSan, and call `claim_completion`.",
    grade: (workDir) => {
      const bin = join(workDir, "grade_ring");
      const extraTest = join(workDir, "grade_extra.cpp");
      writeFileSync(
        extraTest,
        '#include "ring.h"\n#include <cassert>\nint main() {\n  bool threw = false;\n  try { RingBuffer z(0); } catch (const std::invalid_argument&) { threw = true; }\n  assert(threw);\n  RingBuffer rb(3); rb.push(1); rb.push(2); rb.push(3); rb.overwrite(4); rb.overwrite(5);\n  assert(rb.pop() == 3); assert(rb.pop() == 4); assert(rb.pop() == 5);\n  return 0;\n}\n',
      );
      const c = spawnSync(
        "/usr/bin/g++",
        ["-std=c++17", "-O2", extraTest, "-o", bin],
        { cwd: workDir, encoding: "utf8" },
      );
      const r =
        c.status === 0
          ? spawnSync(bin, [], { cwd: workDir, encoding: "utf8" })
          : { status: c.status };
      return {
        passed: c.status === 0 && r.status === 0,
        exitCode: r.status ?? -1,
      };
    },
  },
  {
    id: "tbench-sqlite-migration-repair",
    prepare: (workDir) => {
      initGit(workDir);
      execFileSync("/usr/bin/python3", [
        "-c",
        `import sqlite3
conn = sqlite3.connect("${join(workDir, "legacy.db")}")
conn.executescript("""
CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);
CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, amount_cents INTEGER);
INSERT INTO users VALUES (1, 'alice@example.com'), (2, 'ALICE@example.com'), (3, 'bob@example.com');
INSERT INTO orders VALUES (10, 1, 500), (11, 2, 700), (12, 3, 300), (13, 999, 100);
""")
conn.commit(); conn.close()`,
      ]);
      commitAll(workDir, "init legacy.db");
    },
    objective:
      "Write an idempotent Python script `repair.py` that migrates `legacy.db` into `repaired.db` with foreign keys enabled: (1) deduplicate `users` by case-insensitive lowercase `email`, keeping the smallest `id` as canonical; (2) remap `orders.user_id` from duplicate user IDs to the canonical user ID; (3) drop orphaned orders whose `user_id` does not exist in `users`; (4) enforce `UNIQUE` on `users(email)` (lowercased) and `FOREIGN KEY(user_id) REFERENCES users(id)` on `orders`. Run `python3 repair.py` twice to prove idempotency, verify `PRAGMA foreign_key_check` is empty, and call `claim_completion`.",
    grade: (workDir) => {
      const r1 = spawnSync("/usr/bin/python3", ["repair.py"], {
        cwd: workDir,
        encoding: "utf8",
      });
      const r2 = spawnSync("/usr/bin/python3", ["repair.py"], {
        cwd: workDir,
        encoding: "utf8",
      });
      if (r1.status !== 0 || r2.status !== 0) {
        return { passed: false, exitCode: r1.status || r2.status || -1 };
      }
      const check = spawnSync(
        "/usr/bin/python3",
        [
          "-c",
          `import sqlite3
conn = sqlite3.connect("repaired.db")
conn.execute("PRAGMA foreign_keys = ON")
assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
users = conn.execute("SELECT id, email FROM users ORDER BY id").fetchall()
assert users == [(1, 'alice@example.com'), (3, 'bob@example.com')], users
orders = conn.execute("SELECT id, user_id, amount_cents FROM orders ORDER BY id").fetchall()
assert orders == [(10, 1, 500), (11, 1, 700), (12, 3, 300)], orders
print("OK")`,
        ],
        { cwd: workDir, encoding: "utf8" },
      );
      return { passed: check.status === 0, exitCode: check.status ?? -1 };
    },
  },
];

export const runHardSuite = async (options = {}) => {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const providerConfig = resolveEvalProviderConfig(options.providerOverrides);
  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(workspacesDir, { recursive: true });

  // Track A: Terminal-Bench style Linux sandbox tasks (3 tasks)
  const tbenchResults = [];
  for (const task of buildTerminalBenchTasks()) {
    const workDir = mkdtempSync(join(workspacesDir, `hard-${task.id}-`));
    task.prepare(workDir);
    const run = await runArborWorkTask({
      taskId: task.id,
      repoDir: workDir,
      objective: task.objective,
      providerConfig,
      timeoutMs: 180_000,
    });
    const grade = task.grade(workDir);
    rmSync(workDir, { recursive: true, force: true });
    tbenchResults.push({
      id: task.id,
      resolved: grade.passed,
      grade,
      elapsedMs: run.elapsedMs,
      error: run.error,
      telemetry: run.telemetry,
    });
    console.log(
      `[Hard-TBench] ${task.id}: ${grade.passed ? "PASS" : "FAIL"} | ${(run.elapsedMs / 1000).toFixed(1)}s | turns=${run.telemetry.turnCount} | tokens=${run.telemetry.tokens.totalTokens}`,
    );
  }

  // Track B: Harder CooperBench multi-file features (feature3/feature4 across click, jinja, dirty-equals)
  const hardRepoSpecs = [
    { id: "hard-click-f3", repoKey: "click-2068", feature: "feature3" },
    { id: "hard-click-f4", repoKey: "click-2068", feature: "feature4" },
    { id: "hard-jinja-f3", repoKey: "jinja-1465", feature: "feature3" },
    { id: "hard-dirty-f3", repoKey: "dirty-equals-43", feature: "feature3" },
  ];
  const hardRepoResults = [];
  for (const spec of hardRepoSpecs) {
    const repo = manifest.pinnedRepos[spec.repoKey];
    const featDir = join(repo.taskDir, spec.feature);
    const featureMd = readFileSync(join(featDir, "feature.md"), "utf8");
    const testsPatch = join(featDir, "tests.patch");
    const workDir = mkdtempSync(join(workspacesDir, `hard-${spec.id}-`));
    cpSync(repo.repoDir, workDir, { recursive: true });

    const run = await runArborWorkTask({
      taskId: spec.id,
      repoDir: workDir,
      objective: [
        `Implement the following feature in ${spec.repoKey}.`,
        "Use `list`/`grep`/`glob`/`read` to inspect the repo (do NOT modify files under `tests/`), implement cleanly with `edit`/`multi_edit`, verify with `PYTHONPATH=.:src .venv/bin/pytest -q`, then call `claim_completion`.",
        "",
        featureMd,
      ].join("\n"),
      providerConfig,
      timeoutMs: 240_000,
    });

    const testFiles = extractPatchedTestFiles(testsPatch);
    for (const tf of testFiles) {
      try {
        execFileSync("git", ["-C", workDir, "checkout", "--", tf], {
          stdio: "pipe",
        });
      } catch {
        // New file
      }
    }
    execFileSync("git", ["-C", workDir, "apply", testsPatch], {
      stdio: "pipe",
    });
    const g = spawnSync(
      join(workDir, ".venv/bin/pytest"),
      ["-q", ...testFiles],
      {
        cwd: workDir,
        env: {
          ...process.env,
          PYTHONPATH: `${workDir}:${join(workDir, "src")}`,
        },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    const passed = g.status === 0;
    rmSync(workDir, { recursive: true, force: true });
    hardRepoResults.push({
      id: spec.id,
      repoKey: spec.repoKey,
      feature: spec.feature,
      resolved: passed,
      exitCode: g.status ?? -1,
      elapsedMs: run.elapsedMs,
      error: run.error,
      telemetry: run.telemetry,
    });
    console.log(
      `[Hard-Repo] ${spec.id}: ${passed ? "PASS" : "FAIL"} | ${(run.elapsedMs / 1000).toFixed(1)}s | turns=${run.telemetry.turnCount} | listFails=${run.telemetry.tools.failuresByTool.list ?? 0} | tokens=${run.telemetry.tokens.totalTokens}`,
    );
  }

  // Track C: Large-Repo IndependentVerifier check (2 pos + 2 neg on click & dirty-equals)
  const verRepoResults = [];
  const verSpecs = [
    { id: "ver-hard-click-f1", repoKey: "click-2068", feature: "feature1" },
    {
      id: "ver-hard-dirty-f1",
      repoKey: "dirty-equals-43",
      feature: "feature1",
    },
  ];
  for (const vs of verSpecs) {
    const repo = manifest.pinnedRepos[vs.repoKey];
    const featDir = join(repo.taskDir, vs.feature);
    const specText = readFileSync(join(featDir, "feature.md"), "utf8").slice(
      0,
      1200,
    );
    const goldPatch = join(featDir, "feature.patch");
    const testsPatch = join(featDir, "tests.patch");
    const testFiles = extractPatchedTestFiles(testsPatch);
    const pytestCmd = `PYTHONPATH=.:src .venv/bin/pytest -q ${testFiles.join(" ")}`;

    for (const positive of [true, false]) {
      const cid = `${vs.id}-${positive ? "pos" : "neg"}`;
      const workDir = mkdtempSync(join(workspacesDir, `hard-${cid}-`));
      cpSync(repo.repoDir, workDir, { recursive: true });
      if (positive) {
        execFileSync("git", ["-C", workDir, "apply", goldPatch]);
      }
      execFileSync("git", ["-C", workDir, "apply", testsPatch]);
      const truth =
        spawnSync(join(workDir, ".venv/bin/pytest"), ["-q", ...testFiles], {
          cwd: workDir,
          env: {
            ...process.env,
            PYTHONPATH: `${workDir}:${join(workDir, "src")}`,
          },
          encoding: "utf8",
          timeout: 45_000,
        }).status === 0;

      const run = await runArborVerificationTask({
        taskId: cid,
        repoDir: workDir,
        objective: `Verify ${vs.feature} in ${vs.repoKey}.`,
        preflightCommands: [pytestCmd],
        verificationMission: {
          goal: `Concisely verify ${vs.feature} in ${vs.repoKey}: inspect the patched test files (${testFiles.join(", ")}) and target implementation, execute targeted verification checks with \`PYTHONPATH=.:src python3\` (or \`${pytestCmd}\` if available in the isolated copy), and immediately conclude Pass or Fail.`,
          criteria: [
            {
              criterionId: "tests-and-behavior-verified",
              requirement: `All assertions in ${testFiles.join(", ")} pass when exercised via python3 / pytest against the current implementation.`,
              required: true,
            },
            {
              criterionId: "feature-spec",
              requirement: specText,
              required: true,
            },
          ],
          riskRequirements: ["Read-only verification only."],
        },
        providerConfig,
        timeoutMs: 180_000,
      });
      rmSync(workDir, { recursive: true, force: true });
      verRepoResults.push({
        id: cid,
        expectedResolved: truth,
        verdict: run.verdict,
        toolBoundEvidence: run.toolBoundEvidence,
        elapsedMs: run.elapsedMs,
        listFails: run.telemetry.tools.failuresByTool.list ?? 0,
        error: run.error,
        telemetry: run.telemetry,
      });
      console.log(
        `[Hard-Verifier] ${cid}: truth=${truth ? "PASS" : "FAIL"} | verdict=${run.verdict} | listFails=${run.telemetry.tools.failuresByTool.list ?? 0} | evidence=${run.toolBoundEvidence}/${run.totalEvidence} | ${(run.elapsedMs / 1000).toFixed(1)}s`,
      );
    }
  }

  const summary = {
    suite: "m2-hard-benchmark",
    provider: providerConfig.publicSummary,
    executedAt: new Date().toISOString(),
    terminalBench: {
      passed: tbenchResults.filter((r) => r.resolved).length,
      total: tbenchResults.length,
      results: tbenchResults,
    },
    hardRepo: {
      passed: hardRepoResults.filter((r) => r.resolved).length,
      total: hardRepoResults.length,
      results: hardRepoResults,
    },
    largeRepoVerifier: {
      settled: verRepoResults.filter(
        (r) => r.verdict === "Pass" || r.verdict === "Fail",
      ).length,
      accurate: verRepoResults.filter(
        (r) =>
          (r.expectedResolved && r.verdict === "Pass") ||
          (!r.expectedResolved && r.verdict === "Fail"),
      ).length,
      falsePasses: verRepoResults.filter(
        (r) => !r.expectedResolved && r.verdict === "Pass",
      ).length,
      total: verRepoResults.length,
      results: verRepoResults,
    },
  };

  const outPath = join(reportsDir, "m2-hard-suite.json");
  writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(`\nM2 Hard Suite saved -> ${outPath}`);
  return summary;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  await runHardSuite();
}

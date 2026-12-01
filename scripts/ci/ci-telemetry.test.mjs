import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildTelemetryScorecard,
  discoverTimingFiles,
  normalizeTestFilePath,
  parseVitestReport,
  rebalanceTimings,
  renderMarkdownSummary,
} from "./ci-telemetry.mjs";

const CLI_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "ci-telemetry.mjs",
);

function makeTempDir(prefix = "arbor-telemetry-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function vitestSuite(
  name,
  startMs,
  durationMs,
  assertions = [{ status: "passed", duration: durationMs }],
  status = "passed",
) {
  return {
    name,
    status,
    startTime: startMs,
    endTime: startMs + durationMs,
    message: status === "failed" ? "boom" : "",
    assertionResults: assertions,
  };
}

test("normalizeTestFilePath strips runner workspace prefixes deterministically", () => {
  assert.equal(
    normalizeTestFilePath(
      "/__w/Arbor/Arbor/tests/functional/process/a.functional.test.ts",
    ),
    "tests/functional/process/a.functional.test.ts",
  );
  assert.equal(
    normalizeTestFilePath(
      "C:\\work\\Arbor\\packages\\domain\\test\\id.test.ts",
    ),
    "packages/domain/test/id.test.ts",
  );
});

test("parses Vitest JSON across unit and functional shards with skew and top slowest", () => {
  const dir = makeTempDir();
  try {
    const inputDir = join(dir, "shards");
    writeJson(join(inputDir, "shard-1", "timings-functional-shard-1.json"), {
      success: true,
      startTime: 10_000,
      testResults: [
        vitestSuite(
          "/home/runner/work/Arbor/Arbor/tests/functional/process/a.functional.test.ts",
          10_000,
          100_000,
        ),
        vitestSuite(
          "/home/runner/work/Arbor/Arbor/tests/functional/process/b.functional.test.ts",
          110_000,
          50_000,
        ),
      ],
    });
    writeJson(join(inputDir, "shard-2", "timings-functional-shard-2.json"), {
      success: true,
      startTime: 20_000,
      testResults: [
        vitestSuite(
          "/home/runner/work/Arbor/Arbor/tests/functional/process/c.functional.test.ts",
          20_000,
          300_000,
        ),
      ],
    });
    // Parallel unit shard: two overlapping 40s files in 50s total wall time
    writeJson(join(inputDir, "unit", "timings-unit-shard-1.json"), {
      success: true,
      startTime: 1_000,
      testResults: [
        vitestSuite(
          "/home/runner/work/Arbor/Arbor/packages/domain/test/x.test.ts",
          1_000,
          40_000,
        ),
        vitestSuite(
          "/home/runner/work/Arbor/Arbor/packages/ports/test/y.test.ts",
          11_000,
          40_000,
        ),
      ],
    });
    writeJson(join(inputDir, "unit", "timings-unit-shard-2.json"), {
      success: true,
      startTime: 1_000,
      testResults: [
        vitestSuite(
          "/home/runner/work/Arbor/Arbor/packages/application/test/z.test.ts",
          1_000,
          25_000,
        ),
      ],
    });
    const manifestPath = join(dir, "manifest.json");
    writeJson(manifestPath, {
      groups: {
        functionalVitest: [
          "tests/functional/process/a.functional.test.ts",
          "tests/functional/process/b.functional.test.ts",
          "tests/functional/process/c.functional.test.ts",
          "tests/functional/process/missing.functional.test.ts",
        ],
      },
    });
    const timingsPath = join(dir, "ci-timings.json");
    writeJson(timingsPath, {
      schemaVersion: 1,
      sourceRunId: "100",
      defaultWeightSeconds: 30,
      files: {
        "tests/functional/process/a.functional.test.ts": 100,
        "tests/functional/process/b.functional.test.ts": 0,
        "tests/functional/process/c.functional.test.ts": 100,
        "tests/functional/process/retired.functional.test.ts": 42,
      },
    });

    assert.equal(discoverTimingFiles(inputDir).length, 4);
    const sc = buildTelemetryScorecard({
      inputDir,
      timingsPath,
      manifestPath,
      sourceRunId: "200",
      shardCount: 2,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    assert.equal(sc.lanes.functional.shardCount, 2);
    assert.equal(sc.lanes.functional.minSeconds, 150);
    assert.equal(sc.lanes.functional.maxSeconds, 300);
    assert.equal(sc.lanes.functional.skewRatio, 2);
    assert.equal(sc.lanes.functional.stragglerShard, "2");

    assert.equal(sc.lanes.unit.shardCount, 2);
    assert.equal(sc.lanes.unit.shards[0].wallSeconds, 50);
    assert.equal(sc.lanes.unit.shards[0].fileSumSeconds, 80);
    assert.equal(sc.lanes.unit.skewRatio, 2);

    assert.equal(
      sc.slowestFunctional[0].file,
      "tests/functional/process/c.functional.test.ts",
    );
    assert.equal(sc.slowestFunctional[0].durationSeconds, 300);
    assert.equal(sc.slowestUnit.length, 3);
    assert.deepEqual(sc.manifestCoverage.missingFromTimings, [
      "tests/functional/process/missing.functional.test.ts",
    ]);
    assert.deepEqual(sc.manifestCoverage.zeroWeightFiles, [
      "tests/functional/process/b.functional.test.ts",
    ]);
    assert.deepEqual(sc.manifestCoverage.staleTimingsFiles, [
      "tests/functional/process/retired.functional.test.ts",
    ]);
    assert.equal(sc.drift.needsRebalance, true);

    const md = renderMarkdownSummary(sc);
    assert.match(md, /## CI Telemetry & Shard Skew Scorecard/);
    assert.match(md, /Skew: \*\*2x\*\*/);
    assert.match(md, /Rebalance recommended: \*\*YES\*\*/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extracts flaky, retried, and failed test files across retryCount, meta, and invocations", () => {
  const report = {
    success: false,
    startTime: 1_000,
    testResults: [
      vitestSuite(
        "/repo/tests/functional/process/retried.functional.test.ts",
        1_000,
        12_000,
        [{ status: "passed", duration: 12_000, retryCount: 2 }],
      ),
      vitestSuite(
        "/repo/tests/functional/process/invoked.functional.test.ts",
        13_000,
        5_000,
        [{ status: "passed", duration: 5_000, invocations: 3 }],
      ),
      vitestSuite(
        "/repo/tests/functional/process/failed.functional.test.ts",
        18_000,
        7_000,
        [{ status: "failed", duration: 7_000, meta: { retryCount: 1 } }],
        "failed",
      ),
    ],
  };
  const parsed = parseVitestReport(
    report,
    "timings-functional-shard-3.json",
    "/repo",
  );
  assert.ok(parsed);
  assert.equal(parsed.retriedTests, 5);
  assert.equal(parsed.failedTests, 1);
  assert.equal(parsed.files[0].retryCount, 2);
  assert.equal(parsed.files[1].retryCount, 2);
  assert.equal(parsed.files[2].status, "failed");
  assert.equal(parsed.files[2].retryCount, 1);
});

test("EMA rebalancer applies alpha=0.5, rejects zero/failed/skipped outliers, prunes retired files, and improves LPT skew", () => {
  const existingTimings = {
    schemaVersion: 1,
    sourceRunId: "old-run",
    defaultWeightSeconds: 30,
    files: {
      "tests/functional/process/heavy-a.functional.test.ts": 40,
      "tests/functional/process/heavy-b.functional.test.ts": 40,
      "tests/functional/process/mid-a.functional.test.ts": 220,
      "tests/functional/process/mid-b.functional.test.ts": 10,
      "tests/functional/process/failed.functional.test.ts": 60,
      "tests/functional/process/skipped.functional.test.ts": 45,
      "tests/functional/process/zero.functional.test.ts": 25,
      "tests/functional/process/retired.functional.test.ts": 99,
    },
  };
  const manifestFiles = [
    "tests/functional/process/zero.functional.test.ts",
    "tests/functional/process/heavy-b.functional.test.ts",
    "tests/functional/process/heavy-a.functional.test.ts",
    "tests/functional/process/mid-a.functional.test.ts",
    "tests/functional/process/mid-b.functional.test.ts",
    "tests/functional/process/failed.functional.test.ts",
    "tests/functional/process/skipped.functional.test.ts",
    "tests/functional/process/new-file.functional.test.ts",
  ];
  const measuredFiles = [
    {
      file: "tests/functional/process/heavy-a.functional.test.ts",
      durationSeconds: 200,
      failedTests: 0,
      status: "passed",
    },
    {
      file: "tests/functional/process/heavy-b.functional.test.ts",
      durationSeconds: 200,
      failedTests: 0,
      status: "passed",
    },
    {
      file: "tests/functional/process/mid-a.functional.test.ts",
      durationSeconds: 220,
      failedTests: 0,
      status: "passed",
    },
    {
      file: "tests/functional/process/mid-b.functional.test.ts",
      durationSeconds: 10,
      failedTests: 0,
      status: "passed",
    },
    {
      file: "tests/functional/process/failed.functional.test.ts",
      durationSeconds: 5,
      failedTests: 1,
      status: "failed",
    },
    {
      file: "tests/functional/process/skipped.functional.test.ts",
      durationSeconds: 0.01,
      failedTests: 0,
      status: "skipped",
    },
    {
      file: "tests/functional/process/zero.functional.test.ts",
      durationSeconds: 0,
      failedTests: 0,
      status: "passed",
    },
    {
      file: "tests/functional/process/new-file.functional.test.ts",
      durationSeconds: 55,
      failedTests: 0,
      status: "passed",
    },
  ];

  const result = rebalanceTimings({
    existingTimings,
    measuredFiles,
    manifestFiles,
    alpha: 0.5,
    sourceRunId: "999",
    updatedAt: "2026-12-01T12:00:00.000Z",
    shardCount: 2,
  });

  // EMA alpha=0.5: 0.5*200 + 0.5*40 = 120
  assert.equal(
    result.proposedTimings.files[
      "tests/functional/process/heavy-a.functional.test.ts"
    ],
    120,
  );
  assert.equal(
    result.proposedTimings.files[
      "tests/functional/process/heavy-b.functional.test.ts"
    ],
    120,
  );
  // New file adopts measured weight directly
  assert.equal(
    result.proposedTimings.files[
      "tests/functional/process/new-file.functional.test.ts"
    ],
    55,
  );
  // Failed, skipped, and zero-duration runs preserve existing non-zero weights
  assert.equal(
    result.proposedTimings.files[
      "tests/functional/process/failed.functional.test.ts"
    ],
    60,
  );
  assert.equal(
    result.proposedTimings.files[
      "tests/functional/process/skipped.functional.test.ts"
    ],
    45,
  );
  assert.equal(
    result.proposedTimings.files[
      "tests/functional/process/zero.functional.test.ts"
    ],
    25,
  );
  // Retired file pruned and keys deterministically sorted
  assert.deepEqual(result.prunedFiles, [
    "tests/functional/process/retired.functional.test.ts",
  ]);
  assert.equal(
    Object.hasOwn(
      result.proposedTimings.files,
      "tests/functional/process/retired.functional.test.ts",
    ),
    false,
  );
  const keys = Object.keys(result.proposedTimings.files);
  assert.deepEqual(keys, [...keys].sort());
  assert.equal(result.proposedTimings.sourceRunId, "999");
  assert.equal(result.proposedTimings.updatedAt, "2026-12-01T12:00:00.000Z");

  // Simulated LPT skew improves after rebalancing
  assert.equal(result.needsRebalance, true);
  assert.ok(
    result.simulation.after.skewRatio < result.simulation.before.skewRatio,
  );
  assert.ok(
    result.simulation.after.maxSeconds < result.simulation.before.maxSeconds,
  );
});

test("fails open cleanly on missing input directory and corrupt timing JSON files", () => {
  const dir = makeTempDir();
  try {
    const missingScorecard = buildTelemetryScorecard({
      inputDir: join(dir, "does-not-exist"),
      timingsPath: join(dir, "missing-timings.json"),
      manifestPath: join(dir, "missing-manifest.json"),
    });
    assert.equal(missingScorecard.inputFilesDiscovered, 0);
    assert.equal(missingScorecard.lanes.functional.shardCount, 0);
    assert.equal(missingScorecard.parseWarnings.length, 0);

    const corruptDir = join(dir, "corrupt");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(
      join(corruptDir, "timings-functional-shard-1.json"),
      "{not valid json",
      "utf8",
    );
    writeJson(join(corruptDir, "timings-functional-shard-2.json"), {
      hello: "not vitest",
    });
    writeJson(join(corruptDir, "timings-functional-shard-3.json"), {
      success: true,
      startTime: 1000,
      testResults: [
        vitestSuite(
          "/repo/tests/functional/process/ok.functional.test.ts",
          1000,
          15_000,
        ),
      ],
    });
    const sc = buildTelemetryScorecard({
      inputDir: corruptDir,
      timingsPath: join(dir, "missing-timings.json"),
      manifestPath: join(dir, "missing-manifest.json"),
    });
    assert.equal(sc.inputFilesDiscovered, 3);
    assert.equal(sc.parseWarnings.length, 2);
    assert.equal(sc.lanes.functional.shardCount, 1);
    assert.equal(sc.lanes.functional.shards[0].wallSeconds, 15);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI writes summary, JSON scorecard, and conditional --check-drift rebalance output", () => {
  const dir = makeTempDir();
  try {
    const inputDir = join(dir, "input");
    const manifestPath = join(dir, "manifest.json");
    const timingsPath = join(dir, "timings.json");
    const summaryOut = join(dir, "out/summary.md");
    const jsonOut = join(dir, "out/telemetry.json");
    const rebalanceOut = join(dir, "out/rebalanced.json");

    writeJson(manifestPath, {
      groups: {
        functionalVitest: [
          "tests/functional/process/alpha.functional.test.ts",
          "tests/functional/process/beta.functional.test.ts",
        ],
      },
    });
    writeJson(timingsPath, {
      schemaVersion: 1,
      sourceRunId: "1",
      defaultWeightSeconds: 30,
      files: {
        "tests/functional/process/alpha.functional.test.ts": 100,
        "tests/functional/process/beta.functional.test.ts": 100,
      },
    });
    writeJson(join(inputDir, "timings-functional-shard-1.json"), {
      success: true,
      startTime: 1_000,
      testResults: [
        vitestSuite(
          "/repo/tests/functional/process/alpha.functional.test.ts",
          1_000,
          102_000,
        ),
      ],
    });
    writeJson(join(inputDir, "timings-functional-shard-2.json"), {
      success: true,
      startTime: 1_000,
      testResults: [
        vitestSuite(
          "/repo/tests/functional/process/beta.functional.test.ts",
          1_000,
          98_000,
        ),
      ],
    });

    // Low drift -> --check-drift should NOT emit rebalanceOut
    const out1 = execFileSync(
      process.execPath,
      [
        CLI_PATH,
        "--input-dir",
        inputDir,
        "--manifest",
        manifestPath,
        "--timings",
        timingsPath,
        "--summary-out",
        summaryOut,
        "--json-out",
        jsonOut,
        "--rebalance-out",
        rebalanceOut,
        "--source-run-id",
        "555",
        "--shards",
        "2",
        "--check-drift",
      ],
      { encoding: "utf8" },
    );
    const parsedOut1 = JSON.parse(out1.trim());
    assert.equal(parsedOut1.needsRebalance, false);
    assert.match(
      readFileSync(summaryOut, "utf8"),
      /Rebalance recommended: \*\*NO\*\*/,
    );
    const json1 = JSON.parse(readFileSync(jsonOut, "utf8"));
    assert.equal(json1.sourceRunId, "555");
    assert.throws(() => readFileSync(rebalanceOut, "utf8"), { code: "ENOENT" });

    // High drift -> --check-drift MUST emit rebalanceOut
    writeJson(join(inputDir, "timings-functional-shard-2.json"), {
      success: true,
      startTime: 1_000,
      testResults: [
        vitestSuite(
          "/repo/tests/functional/process/beta.functional.test.ts",
          1_000,
          180_000,
        ),
      ],
    });
    const out2 = execFileSync(
      process.execPath,
      [
        CLI_PATH,
        "--input-dir",
        inputDir,
        "--manifest",
        manifestPath,
        "--timings",
        timingsPath,
        "--rebalance-out",
        rebalanceOut,
        "--source-run-id",
        "556",
        "--shards",
        "2",
        "--check-drift",
      ],
      { encoding: "utf8" },
    );
    assert.equal(JSON.parse(out2.trim()).needsRebalance, true);
    const rebalanced = JSON.parse(readFileSync(rebalanceOut, "utf8"));
    assert.equal(rebalanced.sourceRunId, "556");
    assert.equal(
      rebalanced.files["tests/functional/process/beta.functional.test.ts"],
      140,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

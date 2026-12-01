import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCoverageSummary,
  isProductionCoveragePath,
  mergeCoverageMaps,
  normalizeCoverageFilePath,
} from "./merge-coverage.mjs";

test("normalizeCoverageFilePath collapses distinct runner workspace roots without truncating nested directories", () => {
  assert.equal(
    normalizeCoverageFilePath(
      "/home/lgao/actions-runner/arbor-ci-3/_work/Arbor/Arbor/packages/domain/src/work.ts",
    ),
    "packages/domain/src/work.ts",
  );
  assert.equal(
    normalizeCoverageFilePath(
      "/home/runner/work/Arbor/Arbor/adapters/persistence-sqlite/src/migrations.ts",
    ),
    "adapters/persistence-sqlite/src/migrations.ts",
  );
  assert.equal(
    normalizeCoverageFilePath(
      "/home/runner/work/Arbor/Arbor/apps/single-workspace/src/adapters/fake.ts",
    ),
    "apps/single-workspace/src/adapters/fake.ts",
  );
  assert.equal(
    normalizeCoverageFilePath(
      "/home/lgao/actions-runner/arbor-ci-4/_work/Arbor/Arbor/adapters/sandbox-windows/scripts/probe.ts",
    ),
    "adapters/sandbox-windows/scripts/probe.ts",
  );
});

test("mergeCoverageMaps merges shifted V8 statement/branch IDs across runners", () => {
  const shard1 = {
    "/home/lgao/actions-runner/arbor-ci-1/_work/Arbor/Arbor/packages/domain/src/a.ts":
      {
        path: "/home/lgao/actions-runner/arbor-ci-1/_work/Arbor/Arbor/packages/domain/src/a.ts",
        statementMap: {
          0: { start: { line: 10, column: 0 }, end: { line: 10, column: 20 } },
          1: { start: { line: 12, column: 0 }, end: { line: 12, column: 20 } },
        },
        fnMap: {
          0: {
            name: "alpha",
            loc: {
              start: { line: 9, column: 0 },
              end: { line: 15, column: 1 },
            },
          },
        },
        branchMap: {
          0: {
            type: "if",
            loc: {
              start: { line: 10, column: 0 },
              end: { line: 12, column: 20 },
            },
            locations: [
              { start: { line: 10, column: 0 }, end: { line: 10, column: 20 } },
              { start: { line: 12, column: 0 }, end: { line: 12, column: 20 } },
            ],
          },
        },
        s: { 0: 1, 1: 0 },
        f: { 0: 1 },
        b: { 0: [1, 0] },
      },
  };

  // Same file from another runner with reversed V8 statement IDs and the other branch covered.
  const shard2 = {
    "/home/lgao/actions-runner/arbor-ci-9/_work/Arbor/Arbor/packages/domain/src/a.ts":
      {
        path: "/home/lgao/actions-runner/arbor-ci-9/_work/Arbor/Arbor/packages/domain/src/a.ts",
        statementMap: {
          0: { start: { line: 12, column: 0 }, end: { line: 12, column: 20 } },
          1: { start: { line: 10, column: 0 }, end: { line: 10, column: 20 } },
        },
        fnMap: {
          0: {
            name: "alpha",
            loc: {
              start: { line: 9, column: 0 },
              end: { line: 15, column: 1 },
            },
          },
        },
        branchMap: {
          0: {
            type: "if",
            loc: {
              start: { line: 10, column: 0 },
              end: { line: 12, column: 20 },
            },
            locations: [
              { start: { line: 10, column: 0 }, end: { line: 10, column: 20 } },
              { start: { line: 12, column: 0 }, end: { line: 12, column: 20 } },
            ],
          },
        },
        s: { 0: 2, 1: 3 },
        f: { 0: 2 },
        b: { 0: [0, 2] },
      },
  };

  const merged = mergeCoverageMaps([shard1, shard2]);
  assert.deepEqual(Object.keys(merged), ["packages/domain/src/a.ts"]);
  const file = merged["packages/domain/src/a.ts"];
  assert.equal(file.s["0"], 4);
  assert.equal(file.s["1"], 2);
  assert.equal(file.f["0"], 3);
  assert.deepEqual(file.b["0"], [1, 2]);

  const summary = buildCoverageSummary(merged);
  assert.equal(summary.total.statements.pct, 100);
  assert.equal(summary.total.branches.pct, 100);
  assert.equal(summary.total.functions.pct, 100);
  assert.equal(summary.total.lines.pct, 100);
});

test("CLI merges shards and fails closed when expected shard count is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-merge-cov-test-"));
  try {
    const inDir = join(dir, "shards");
    const outDir = join(dir, "out");
    mkdirSync(join(inDir, "shard-1"), { recursive: true });
    mkdirSync(join(inDir, "shard-2"), { recursive: true });
    const sample = {
      "/work/packages/domain/src/x.ts": {
        path: "/work/packages/domain/src/x.ts",
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
        },
        fnMap: {},
        branchMap: {},
        s: { 0: 1 },
        f: {},
        b: {},
      },
    };
    writeFileSync(
      join(inDir, "shard-1", "coverage-final.json"),
      JSON.stringify(sample),
    );
    writeFileSync(
      join(inDir, "shard-2", "coverage-final.json"),
      JSON.stringify(sample),
    );

    const failMissing = spawnSync(
      process.execPath,
      [
        "scripts/ci/merge-coverage.mjs",
        "--input-dir",
        inDir,
        "--output-dir",
        outDir,
        "--expected-shards",
        "3",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(failMissing.status, 0);
    assert.match(failMissing.stderr, /expected 3 coverage shards, found 2/);

    const pass = spawnSync(
      process.execPath,
      [
        "scripts/ci/merge-coverage.mjs",
        "--input-dir",
        inDir,
        "--output-dir",
        outDir,
        "--expected-shards",
        "2",
      ],
      { encoding: "utf8" },
    );
    assert.equal(pass.status, 0, pass.stderr);
    const summary = JSON.parse(
      readFileSync(join(outDir, "coverage-summary.json"), "utf8"),
    );
    assert.equal(summary.total.statements.covered, 1);
    assert.equal(summary.total.statements.pct, 100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildCoverageSummary excludes scripts, tests, and packages/testkit from production totals", () => {
  assert.equal(
    isProductionCoveragePath(
      "/tmp/test-runner/packages/domain/src/work.ts",
      null,
    ),
    true,
  );
  assert.equal(
    isProductionCoveragePath("adapters/persistence-sqlite/src/client.ts", null),
    true,
  );
  assert.equal(
    isProductionCoveragePath("apps/web/src/components/App.tsx", null),
    true,
  );
  assert.equal(isProductionCoveragePath("scripts/ci/plan.mjs", null), false);
  assert.equal(
    isProductionCoveragePath("tests/support/windows-test-setup.ts", null),
    false,
  );
  assert.equal(
    isProductionCoveragePath("packages/testkit/src/driver-layer.ts", null),
    false,
  );
  assert.equal(
    isProductionCoveragePath("packages/domain/test/work.test.ts", null),
    false,
  );
  assert.equal(
    isProductionCoveragePath("adapters/sandbox-windows/scripts/probe.ts", null),
    false,
  );
  assert.equal(
    isProductionCoveragePath(
      "apps/web/public/fonts/noto-sans-sc/index.css",
      null,
    ),
    false,
  );
  assert.equal(
    isProductionCoveragePath("apps/web/src/public/asset.ts", null),
    false,
  );

  const merged = mergeCoverageMaps([
    {
      "/runner/_work/Arbor/packages/domain/src/prod.ts": {
        path: "/runner/_work/Arbor/packages/domain/src/prod.ts",
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
          1: { start: { line: 2, column: 0 }, end: { line: 2, column: 10 } },
        },
        fnMap: {},
        branchMap: {},
        s: { 0: 1, 1: 0 },
        f: {},
        b: {},
      },
      "/runner/_work/Arbor/packages/testkit/src/harness.ts": {
        path: "/runner/_work/Arbor/packages/testkit/src/harness.ts",
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
          1: { start: { line: 2, column: 0 }, end: { line: 2, column: 10 } },
        },
        fnMap: {},
        branchMap: {},
        s: { 0: 5, 1: 5 },
        f: {},
        b: {},
      },
      "/runner/_work/Arbor/scripts/testing/helper.mjs": {
        path: "/runner/_work/Arbor/scripts/testing/helper.mjs",
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
        },
        fnMap: {},
        branchMap: {},
        s: { 0: 3 },
        f: {},
        b: {},
      },
      "/runner/_work/Arbor/tests/support/setup.ts": {
        path: "/runner/_work/Arbor/tests/support/setup.ts",
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
        },
        fnMap: {},
        branchMap: {},
        s: { 0: 3 },
        f: {},
        b: {},
      },
    },
  ]);

  const summary = buildCoverageSummary(merged, null);
  assert.deepEqual(
    Object.keys(summary).filter((key) => key !== "total"),
    ["packages/domain/src/prod.ts"],
  );
  assert.equal(summary.total.statements.total, 2);
  assert.equal(summary.total.statements.covered, 1);
  assert.equal(summary.total.statements.pct, 50);

  const emptySummary = buildCoverageSummary({}, null);
  assert.equal(emptySummary.total.statements.total, 0);
  assert.equal(emptySummary.total.statements.pct, 0);
  assert.equal(emptySummary.total.functions.pct, 0);
  assert.equal(emptySummary.total.branches.pct, 0);
  assert.equal(emptySummary.total.lines.pct, 0);
});

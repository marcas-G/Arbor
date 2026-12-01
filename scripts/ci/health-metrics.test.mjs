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
  analyzeSourceComplexity,
  buildStructuralDebt,
  computeChangeCouplingFromHistory,
  coverageFromReport,
  evaluateCoverageGate,
  evaluateFunctionComplexityRatchet,
  evaluateTrackerArchiveBlockers,
  MAX_NEW_FUNCTION_COMPLEXITY,
  MIN_FULL_STATEMENT_COVERAGE_PCT,
  parseKnownProblems,
} from "./health-metrics.mjs";

const makeBranchyFunctionSource = (fnName, branchCount, extraInner = false) => {
  const lines = [`export function ${fnName}(input: number): number {`];
  lines.push("  let acc = 0;");
  for (let i = 0; i < branchCount; i += 1) {
    lines.push(`  if (input === ${i}) acc += ${i};`);
  }
  if (extraInner) {
    lines.push(
      "  const nested = [1, 2].map((item) => (item > 1 ? item : 0));",
      "  return acc + nested.length;",
    );
  } else {
    lines.push("  return acc;");
  }
  lines.push("}");
  return lines.join("\n");
};

test("analyzeSourceComplexity attributes own branches and line spans per function without leaking nested callbacks", () => {
  const source = [
    "export const outer = (items: number[]) => {",
    "  if (items.length === 0) return 0;",
    "  const filtered = items.filter((value) => value > 0 && value < 10);",
    "  return filtered.length > 2 ? 1 : 0;",
    "};",
    "export const effectProg = Effect.gen(function* () {",
    "  for (const x of [1, 2]) {",
    "    if (x > 1) yield* doWork(x);",
    "  }",
    "});",
  ].join("\n");

  const result = analyzeSourceComplexity(
    source,
    "packages/domain/src/sample.ts",
  );
  assert.equal(result.lines, 10);
  assert.equal(result.functions, 3);
  // Total file branches: outer (if + ternary = 2) + filter callback (&& = 1) + generator (for..of + if = 2) = 5
  assert.equal(result.branches, 5);
  assert.equal(result.complexity, 6);
  assert.equal(result.maxFunctionBranches, 2);

  const byName = new Map(result.functionDetails.map((fn) => [fn.name, fn]));
  const outer = byName.get("outer");
  assert.ok(outer);
  assert.equal(outer.startLine, 1);
  assert.equal(outer.endLine, 5);
  assert.equal(outer.lines, 5);
  assert.equal(outer.branches, 2);
  assert.equal(outer.complexity, 3);

  const generator = byName.get("<Effect.gen>");
  assert.ok(generator);
  assert.equal(generator.startLine, 6);
  assert.equal(generator.endLine, 10);
  assert.equal(generator.branches, 2);

  const callback = byName.get("<items.filter>");
  assert.ok(callback);
  assert.equal(callback.branches, 1);
});

test("evaluateFunctionComplexityRatchet grandfathers legacy hotspots unless worsened and blocks new >80-branch functions", () => {
  const compliant = analyzeSourceComplexity(
    makeBranchyFunctionSource("withinCeiling", MAX_NEW_FUNCTION_COMPLEXITY),
    "packages/domain/src/compliant.ts",
  );
  const newMega = analyzeSourceComplexity(
    makeBranchyFunctionSource("brandNewMega", MAX_NEW_FUNCTION_COMPLEXITY + 1),
    "packages/domain/src/new-mega.ts",
  );
  const legacyImproved = analyzeSourceComplexity(
    makeBranchyFunctionSource("legacyHotspot", 118, true),
    "packages/application/src/legacy-improved.ts",
  );
  const legacyWorsened = analyzeSourceComplexity(
    makeBranchyFunctionSource("legacyHotspot", 121),
    "packages/application/src/legacy-worsened.ts",
  );

  const baselines = new Map([
    [
      "packages/application/src/legacy-improved.ts",
      makeBranchyFunctionSource("legacyHotspot", 120),
    ],
    [
      "packages/application/src/legacy-worsened.ts",
      makeBranchyFunctionSource("legacyHotspot", 120),
    ],
  ]);

  const ratchet = evaluateFunctionComplexityRatchet({
    changedFilesAnalysis: [compliant, newMega, legacyImproved, legacyWorsened],
    getBaselineSource: (filePath) => baselines.get(filePath) ?? null,
  });

  assert.equal(ratchet.findings.length, 3);
  const improvedFinding = ratchet.findings.find(
    (entry) => entry.file === "packages/application/src/legacy-improved.ts",
  );
  assert.ok(improvedFinding);
  assert.equal(improvedFinding.grandfathered, true);
  assert.equal(improvedFinding.baselineMax, 120);

  assert.deepEqual(
    ratchet.blocking.map((entry) => ({
      file: entry.file,
      branches: entry.branches,
      baselineMax: entry.baselineMax,
    })),
    [
      {
        file: "packages/application/src/legacy-worsened.ts",
        branches: 121,
        baselineMax: 120,
      },
      {
        file: "packages/domain/src/new-mega.ts",
        branches: MAX_NEW_FUNCTION_COMPLEXITY + 1,
        baselineMax: null,
      },
    ],
  );
});

test("computeChangeCouplingFromHistory detects missing coupled production partners and ignores >30-file bulk commits", () => {
  const fileA = "packages/application/src/commands/assign-work.ts";
  const partnerB = "adapters/persistence-sqlite/src/work-store.ts";
  const noisyC = "packages/domain/src/work.ts";
  const deletedD = "packages/application/src/legacy-deleted.ts";
  const testFile = "tests/assign-work.test.ts";

  const bulkFiller = Array.from(
    { length: 31 },
    (_, idx) => `packages/domain/src/bulk-${idx}.ts`,
  );

  // 8 normal commits for fileA: partnerB co-changes in 6/8 (75% >= 50%, >= 5).
  // noisyC only co-changes in 2 normal commits + 6 bulk (>30 files) commits;
  // without bulk filtering noisyC would falsely hit 8/14 (57%), with filtering it is 2/8 (25%).
  const commitMap = new Map([
    ["c1", [fileA, partnerB, deletedD, testFile]],
    ["c2", [fileA, partnerB, deletedD]],
    ["c3", [fileA, partnerB, deletedD]],
    ["c4", [fileA, partnerB, deletedD]],
    ["c5", [fileA, partnerB, deletedD]],
    ["c6", [fileA, partnerB, noisyC]],
    ["c7", [fileA, noisyC]],
    ["c8", [fileA]],
    ["b1", [fileA, noisyC, ...bulkFiller]],
    ["b2", [fileA, noisyC, ...bulkFiller]],
    ["b3", [fileA, noisyC, ...bulkFiller]],
    ["b4", [fileA, noisyC, ...bulkFiller]],
    ["b5", [fileA, noisyC, ...bulkFiller]],
    ["b6", [fileA, noisyC, ...bulkFiller]],
  ]);

  const coupling = computeChangeCouplingFromHistory({
    changedProductionFiles: new Set([fileA]),
    commitsForFile: () => [...commitMap.keys()],
    filesForCommit: (sha) => commitMap.get(sha) ?? [],
    existingProductionFiles: new Set([fileA, partnerB, noisyC]),
  });

  assert.deepEqual(coupling.coChangedInPr, []);
  assert.deepEqual(coupling.missingCoupledPartners, [
    {
      file: fileA,
      missingPartner: partnerB,
      coChanges: 6,
      totalCommits: 8,
      ratio: 0.75,
    },
  ]);

  // When partnerB IS included in the PR diff, it moves from missingCoupledPartners to coChangedInPr.
  const bothChanged = computeChangeCouplingFromHistory({
    changedProductionFiles: new Set([fileA, partnerB]),
    commitsForFile: () => [...commitMap.keys()],
    filesForCommit: (sha) => commitMap.get(sha) ?? [],
    existingProductionFiles: new Set([fileA, partnerB, noisyC]),
  });
  assert.deepEqual(bothChanged.missingCoupledPartners, []);
  assert.deepEqual(bothChanged.coChangedInPr, [
    {
      pair: `${partnerB} :: ${fileA}`,
      commits: 6,
    },
  ]);
});

test("coverageFromReport flattens branch hit arrays, excludes non-production files, and enforces full-mode floor", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-health-cov-test-"));
  try {
    mkdirSync(join(dir, "coverage"), { recursive: true });
    const finalReport = {
      "packages/domain/src/work.ts": {
        path: "packages/domain/src/work.ts",
        statementMap: {
          0: { start: { line: 10, column: 0 }, end: { line: 10, column: 12 } },
          1: { start: { line: 10, column: 14 }, end: { line: 10, column: 25 } },
          2: { start: { line: 14, column: 0 }, end: { line: 14, column: 12 } },
          3: { start: { line: 18, column: 0 }, end: { line: 18, column: 12 } },
        },
        s: { 0: 3, 1: 0, 2: 1, 3: 0 },
        f: { 0: 2, 1: 0 },
        b: {
          0: [2, 0],
          1: [1, 3],
          2: [0, 0],
        },
      },
      "packages/testkit/src/fake-driver.ts": {
        path: "packages/testkit/src/fake-driver.ts",
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
        },
        s: { 0: 10 },
        f: { 0: 10 },
        b: { 0: [10, 10] },
      },
      "scripts/ci/helper.mjs": {
        path: "scripts/ci/helper.mjs",
        statementMap: {
          0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
        },
        s: { 0: 10 },
        f: { 0: 10 },
        b: { 0: [10, 10] },
      },
    };
    writeFileSync(
      join(dir, "coverage", "coverage-final.json"),
      JSON.stringify(finalReport),
    );

    const report = coverageFromReport(dir);
    assert.equal(report.source, "coverage-final.json");
    assert.deepEqual(report.statements, { total: 4, covered: 2, pct: 50 });
    assert.deepEqual(report.functions, { total: 2, covered: 1, pct: 50 });
    // 3 two-arm branches -> 6 arms total, 3 covered ([2,0], [1,3], [0,0]) -> 50%
    assert.deepEqual(report.branches, { total: 6, covered: 3, pct: 50 });
    // Line 10 has one hit statement and one unhit statement -> covered (Math.max = 3); lines 10 & 14 covered out of 10, 14, 18
    assert.equal(report.lines.total, 3);
    assert.equal(report.lines.covered, 2);

    const passAtFloor = evaluateCoverageGate(report, "full");
    assert.equal(passAtFloor.status, "pass");
    assert.deepEqual(passAtFloor.blockers, []);

    const belowFloor = evaluateCoverageGate(
      {
        source: "coverage-summary.json",
        statements: { total: 100, covered: 49, pct: 49 },
      },
      "full",
    );
    assert.equal(belowFloor.status, "fail");
    assert.equal(belowFloor.blockers.length, 1);
    assert.match(
      belowFloor.blockers[0],
      new RegExp(`below ${MIN_FULL_STATEMENT_COVERAGE_PCT}% floor`),
    );

    const focusedMode = evaluateCoverageGate(
      {
        source: "coverage-summary.json",
        statements: { total: 100, covered: 10, pct: 10 },
      },
      "focused",
    );
    assert.equal(focusedMode.status, "focused");
    assert.deepEqual(focusedMode.blockers, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluateFunctionComplexityRatchet blocks newly added >80-branch function in an already-grandfathered file", () => {
  const file = "packages/application/src/multi-hotspot.ts";
  const baseline = [
    makeBranchyFunctionSource("legacyHotspot", 120),
    "export const anonTask = Effect.gen(function* () {",
    ...Array.from(
      { length: 12 },
      (_, idx) => `  if (x === ${idx}) yield* step(${idx});`,
    ),
    "});",
  ].join("\n");

  const updated = [
    makeBranchyFunctionSource("legacyHotspot", 120),
    makeBranchyFunctionSource("addedMega", 85),
    "export const anonTask = Effect.gen(function* () {",
    ...Array.from(
      { length: 85 },
      (_, idx) => `  if (x === ${idx}) yield* step(${idx});`,
    ),
    "});",
  ].join("\n");

  const analysis = analyzeSourceComplexity(updated, file);
  const ratchet = evaluateFunctionComplexityRatchet({
    changedFilesAnalysis: [analysis],
    getBaselineSource: (f) => (f === file ? baseline : null),
  });

  assert.equal(ratchet.findings.length, 3);
  const legacyFinding = ratchet.findings.find(
    (entry) => entry.functionName === "legacyHotspot",
  );
  assert.ok(legacyFinding);
  assert.equal(legacyFinding.grandfathered, true);
  assert.equal(legacyFinding.baselineMax, 120);

  assert.deepEqual(
    ratchet.blocking.map((entry) => ({
      functionName: entry.functionName,
      branches: entry.branches,
      baselineMax: entry.baselineMax,
      grandfathered: entry.grandfathered,
    })),
    [
      {
        functionName: "addedMega",
        branches: 85,
        baselineMax: null,
        grandfathered: false,
      },
      {
        functionName: "<Effect.gen>",
        branches: 85,
        baselineMax: 12,
        grandfathered: false,
      },
    ],
  );
});

test("evaluateFunctionComplexityRatchet tracks multiple grandfathered functions independently", () => {
  const file = "packages/application/src/two-hotspots.ts";
  const baseline = [
    makeBranchyFunctionSource("alphaHotspot", 120),
    makeBranchyFunctionSource("betaHotspot", 95),
  ].join("\n");

  const bothSafe = analyzeSourceComplexity(
    [
      makeBranchyFunctionSource("alphaHotspot", 119),
      makeBranchyFunctionSource("betaHotspot", 95),
    ].join("\n"),
    file,
  );
  const passRatchet = evaluateFunctionComplexityRatchet({
    changedFilesAnalysis: [bothSafe],
    getBaselineSource: () => baseline,
  });
  assert.equal(passRatchet.findings.length, 2);
  assert.deepEqual(passRatchet.blocking, []);

  const secondWorsened = analyzeSourceComplexity(
    [
      makeBranchyFunctionSource("alphaHotspot", 119),
      makeBranchyFunctionSource("betaHotspot", 96),
    ].join("\n"),
    file,
  );
  const failRatchet = evaluateFunctionComplexityRatchet({
    changedFilesAnalysis: [secondWorsened],
    getBaselineSource: () => baseline,
  });
  assert.deepEqual(
    failRatchet.blocking.map((entry) => ({
      functionName: entry.functionName,
      branches: entry.branches,
      baselineMax: entry.baselineMax,
    })),
    [{ functionName: "betaHotspot", branches: 96, baselineMax: 95 }],
  );
});

test("coverageFromReport and evaluateCoverageGate fail closed on empty/non-production reports and handle not-run mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-health-cov-failclosed-"));
  try {
    mkdirSync(join(dir, "coverage"), { recursive: true });

    // Empty coverage-final.json (0 production statements) must report pct: 0 and fail full mode,
    // even if a stale coverage-summary.json claims 100%.
    writeFileSync(
      join(dir, "coverage", "coverage-summary.json"),
      JSON.stringify({
        total: {
          statements: { total: 10, covered: 10, pct: 100 },
          functions: { total: 2, covered: 2, pct: 100 },
          branches: { total: 4, covered: 4, pct: 100 },
          lines: { total: 10, covered: 10, pct: 100 },
        },
      }),
    );
    writeFileSync(
      join(dir, "coverage", "coverage-final.json"),
      JSON.stringify({
        "scripts/ci/helper.mjs": {
          path: "scripts/ci/helper.mjs",
          statementMap: {
            0: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
          },
          s: { 0: 1 },
          f: {},
          b: {},
        },
      }),
    );

    const preferFinal = coverageFromReport(dir);
    assert.equal(preferFinal.source, "coverage-final.json");
    assert.deepEqual(preferFinal.statements, { total: 0, covered: 0, pct: 0 });
    assert.deepEqual(preferFinal.functions, { total: 0, covered: 0, pct: 0 });
    assert.deepEqual(preferFinal.branches, { total: 0, covered: 0, pct: 0 });
    assert.deepEqual(preferFinal.lines, { total: 0, covered: 0, pct: 0 });

    const zeroStmtsGate = evaluateCoverageGate(preferFinal, "full");
    assert.equal(zeroStmtsGate.status, "fail");
    assert.deepEqual(zeroStmtsGate.blockers, [
      "coverage report contains zero production src statements",
    ]);

    const notRunGate = evaluateCoverageGate(preferFinal, "not-run");
    assert.deepEqual(notRunGate, {
      status: "not-collected",
      blockers: [],
      minStatementsPct: MIN_FULL_STATEMENT_COVERAGE_PCT,
    });

    // When only coverage-summary.json exists, filter non-production per-file entries.
    rmSync(join(dir, "coverage", "coverage-final.json"));
    writeFileSync(
      join(dir, "coverage", "coverage-summary.json"),
      JSON.stringify({
        total: {
          statements: { total: 12, covered: 11, pct: 91.67 },
          functions: { total: 2, covered: 2, pct: 100 },
          branches: { total: 2, covered: 2, pct: 100 },
          lines: { total: 12, covered: 11, pct: 91.67 },
        },
        "packages/domain/src/work.ts": {
          statements: { total: 4, covered: 2, pct: 50 },
          functions: { total: 1, covered: 1, pct: 100 },
          branches: { total: 2, covered: 1, pct: 50 },
          lines: { total: 4, covered: 2, pct: 50 },
        },
        "packages/testkit/src/harness.ts": {
          statements: { total: 8, covered: 8, pct: 100 },
          functions: { total: 1, covered: 1, pct: 100 },
          branches: { total: 0, covered: 0, pct: 0 },
          lines: { total: 8, covered: 8, pct: 100 },
        },
        "apps/web/public/fonts/noto-sans-sc/index.css": {
          statements: { total: 1, covered: 1, pct: 100 },
          functions: { total: 0, covered: 0, pct: 0 },
          branches: { total: 0, covered: 0, pct: 0 },
          lines: { total: 1, covered: 1, pct: 100 },
        },
      }),
    );

    const filteredSummary = coverageFromReport(dir);
    assert.equal(filteredSummary.source, "coverage-summary.json");
    assert.deepEqual(filteredSummary.statements, {
      total: 4,
      covered: 2,
      pct: 50,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildStructuralDebt replaces SonarQube not-configured placeholder with real repository metrics", () => {
  const debt = buildStructuralDebt({
    filesOver800Lines: 29,
    functionsOver80Branches: 18,
    openP0Count: 12,
    openP1Count: 6,
  });
  assert.deepEqual(debt, {
    source: "repository structural census",
    filesOver800Lines: 29,
    functionsOver80Branches: 18,
    openP0Count: 12,
    openP1Count: 6,
  });

  const cli = spawnSync(process.execPath, ["scripts/ci/health-metrics.mjs"], {
    encoding: "utf8",
    env: { ...process.env, ARBOR_COVERAGE_MODE: "not-run" },
  });
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.structuralDebt.source, "repository structural census");
  assert.equal(typeof parsed.structuralDebt.filesOver800Lines, "number");
  assert.equal(typeof parsed.structuralDebt.functionsOver80Branches, "number");
  assert.equal(typeof parsed.structuralDebt.openP0Count, "number");
  assert.equal(typeof parsed.structuralDebt.openP1Count, "number");
  assert.equal(parsed.metricChecks.structuralDebt.status, "reported");
  assert.equal(parsed.metricChecks.technicalDebtRatio.status, "reported");
  assert.ok(Array.isArray(parsed.source.topFunctions));
  assert.equal(parsed.source.topFunctions.length, 20);
  assert.ok(Array.isArray(parsed.changeCoupling.missingCoupledPartners));
  assert.ok(!cli.stdout.includes("SonarQube"));
});

test("parseKnownProblems and health-metrics --enforce stay green on KNOWN_PROBLEMS stub and fail closed on new ### KP- blocks", () => {
  const stubText = readFileSync("docs/KNOWN_PROBLEMS.md", "utf8");
  assert.deepEqual(parseKnownProblems(stubText), []);
  assert.deepEqual(evaluateTrackerArchiveBlockers(stubText, process.cwd()), []);

  const regressedH3 = `${stubText}\n\n### KP-022: Reintroduced inline problem block\n\n**优先级**\nP1\n`;
  const parsedH3 = parseKnownProblems(regressedH3);
  assert.deepEqual(parsedH3, [{ id: "KP-022", priority: "P1" }]);

  const regressedBlockers = evaluateTrackerArchiveBlockers(
    regressedH3,
    process.cwd(),
  );
  assert.ok(
    regressedBlockers.some((b) =>
      b.includes("inline KP blocks in docs/KNOWN_PROBLEMS.md: KP-022"),
    ),
  );

  const legacyHistorical = [
    "## KP-001：历史问题",
    "",
    "**优先级**",
    "P0 — 发布前阻断。",
  ].join("\n");
  assert.deepEqual(parseKnownProblems(legacyHistorical), [
    { id: "KP-001", priority: "P0 — 发布前阻断。" },
  ]);

  const enforceCli = spawnSync(
    process.execPath,
    ["scripts/ci/health-metrics.mjs", "--enforce"],
    {
      encoding: "utf8",
      env: { ...process.env, ARBOR_COVERAGE_MODE: "not-run" },
    },
  );
  assert.equal(enforceCli.status, 0, enforceCli.stderr);
});

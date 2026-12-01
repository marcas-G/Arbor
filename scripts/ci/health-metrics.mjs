import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateTrackerArchiveBlockers,
  parseKnownProblems,
} from "../governance/check-planning-archive.mjs";
import {
  analyzeSourceComplexity,
  complexityFor,
  evaluateFunctionComplexityRatchet,
  MAX_NEW_FUNCTION_COMPLEXITY,
} from "./health-metrics-complexity.mjs";
import { isProductionCoveragePath } from "./merge-coverage.mjs";

export { evaluateTrackerArchiveBlockers, parseKnownProblems };

const root = resolve(import.meta.dirname, "../..");
const sourceRoots = ["packages", "adapters", "apps"];

export {
  analyzeSourceComplexity,
  complexityFor,
  evaluateFunctionComplexityRatchet,
  MAX_NEW_FUNCTION_COMPLEXITY,
};
export const MIN_FULL_STATEMENT_COVERAGE_PCT = 50;

export const isProductionSourceFile = (repoRelativePath) => {
  const posix = String(repoRelativePath).replaceAll("\\", "/");
  return (
    !/(?:^|\/)(?:dist|node_modules|public|test|tests|scripts)\//.test(posix) &&
    !/^packages\/testkit(?:\/|$)/.test(posix) &&
    /^(?:packages|adapters|apps)\/[^/]+\/src\/.+\.(?:ts|tsx)$/.test(posix)
  );
};

const ignoredWalkDirs = new Set(
  "dist node_modules public test tests".split(" "),
);
const walk = (directory) => {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (ignoredWalkDirs.has(entry.name)) continue;
    const file = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(file));
    else if (/\.(ts|tsx)$/.test(entry.name)) files.push(file);
  }
  return files;
};

export const computeChangeCouplingFromHistory = (opts) => {
  const { commitsForFile, filesForCommit, existingProductionFiles } = opts;
  const maxCommitSize = opts.maxCommitSize ?? 30;
  const minCoChanges = opts.minCoChanges ?? 5;
  const minRatio = opts.minRatio ?? 0.5;
  const changedSet = new Set(opts.changedProductionFiles);
  if (changedSet.size === 0) {
    return { coChangedInPr: [], missingCoupledPartners: [] };
  }
  const cache = new Map();
  const getFiles = (sha) => {
    if (!cache.has(sha)) cache.set(sha, filesForCommit(sha));
    return cache.get(sha);
  };
  const coChangeCounts = new Map();
  const seenPrCommits = new Set();
  const missing = [];

  for (const file of [...changedSet].sort()) {
    let totalCommits = 0;
    const partnerCounts = new Map();
    for (const sha of commitsForFile(file).slice(0, 50)) {
      const commitFiles = getFiles(sha);
      if (!commitFiles.length || commitFiles.length > maxCommitSize) continue;
      totalCommits += 1;
      if (changedSet.size >= 2 && !seenPrCommits.has(sha)) {
        seenPrCommits.add(sha);
        const inPr = commitFiles.filter((c) => changedSet.has(c)).sort();
        for (let i = 0; i < inPr.length; i += 1) {
          for (let j = i + 1; j < inPr.length; j += 1) {
            const key = `${inPr[i]} :: ${inPr[j]}`;
            coChangeCounts.set(key, (coChangeCounts.get(key) ?? 0) + 1);
          }
        }
      }
      for (const cand of new Set(commitFiles)) {
        if (cand === file || changedSet.has(cand)) continue;
        if (!isProductionSourceFile(cand)) continue;
        if (existingProductionFiles && !existingProductionFiles.has(cand))
          continue;
        partnerCounts.set(cand, (partnerCounts.get(cand) ?? 0) + 1);
      }
    }
    if (totalCommits < minCoChanges) continue;
    for (const [missingPartner, coChanges] of partnerCounts.entries()) {
      const ratio = coChanges / totalCommits;
      if (coChanges >= minCoChanges && ratio >= minRatio) {
        missing.push({
          file,
          missingPartner,
          coChanges,
          totalCommits,
          ratio: Number(ratio.toFixed(3)),
        });
      }
    }
  }

  const coChangedInPr = [...coChangeCounts.entries()]
    .map(([pair, commits]) => ({ pair, commits }))
    .sort((a, b) => b.commits - a.commits || a.pair.localeCompare(b.pair))
    .slice(0, 20);
  const rankMissing = (a, b) =>
    b.ratio - a.ratio ||
    b.coChanges - a.coChanges ||
    a.file.localeCompare(b.file) ||
    a.missingPartner.localeCompare(b.missingPartner);
  return {
    coChangedInPr,
    missingCoupledPartners: missing.sort(rankMissing).slice(0, 20),
  };
};

const readJsonFile = (file) => {
  if (!file) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

const withPct = (v) => ({
  ...v,
  pct: v.total ? (v.covered / v.total) * 100 : 0,
});

const normalizeSummaryMetric = (metric) => {
  const total = Number(metric?.total ?? 0);
  const covered = Number(metric?.covered ?? 0);
  return {
    ...metric,
    total,
    covered,
    pct: total > 0 ? Number(metric?.pct ?? (covered / total) * 100) : 0,
  };
};

export const coverageFromReport = (reportRoot = root) => {
  const covDir = join(reportRoot, "coverage");
  const final = readJsonFile(join(covDir, "coverage-final.json"));
  const zero = () => ({ total: 0, covered: 0 });
  if (final && typeof final === "object") {
    const totals = {
      statements: zero(),
      functions: zero(),
      branches: zero(),
      lines: zero(),
    };
    for (const [rawKey, file] of Object.entries(final)) {
      if (!file || typeof file !== "object") continue;
      if (!isProductionCoveragePath(file.path ?? rawKey, reportRoot)) continue;
      const pairs = [
        ["statements", file.s],
        ["functions", file.f],
        ["branches", file.b],
      ];
      for (const [key, map] of pairs) {
        if (!map) continue;
        const vals = Object.values(map);
        const flat = key === "branches" ? vals.flat() : vals;
        totals[key].total += flat.length;
        totals[key].covered += flat.filter((v) => Number(v) > 0).length;
      }
      const lines = new Map();
      for (const [id, loc] of Object.entries(file.statementMap ?? {})) {
        const line = loc?.start?.line;
        if (line === undefined) continue;
        lines.set(
          line,
          Math.max(lines.get(line) ?? 0, Number(file.s?.[id] ?? 0)),
        );
      }
      totals.lines.total += lines.size;
      totals.lines.covered += [...lines.values()].filter((v) => v > 0).length;
    }
    return {
      source: "coverage-final.json",
      statements: withPct(totals.statements),
      functions: withPct(totals.functions),
      branches: withPct(totals.branches),
      lines: withPct(totals.lines),
    };
  }
  const summary = readJsonFile(join(covDir, "coverage-summary.json"));
  if (!summary || typeof summary !== "object") {
    return { source: "not-collected" };
  }
  const fileEntries = Object.entries(summary).filter(
    ([key, value]) => key !== "total" && value && typeof value === "object",
  );
  if (fileEntries.length > 0) {
    const totals = {
      statements: zero(),
      functions: zero(),
      branches: zero(),
      lines: zero(),
    };
    for (const [fileKey, entry] of fileEntries) {
      if (!isProductionCoveragePath(fileKey, reportRoot)) continue;
      for (const key of Object.keys(totals)) {
        totals[key].total += Number(entry[key]?.total ?? 0);
        totals[key].covered += Number(entry[key]?.covered ?? 0);
      }
    }
    return {
      source: "coverage-summary.json",
      statements: withPct(totals.statements),
      functions: withPct(totals.functions),
      branches: withPct(totals.branches),
      lines: withPct(totals.lines),
    };
  }
  if (summary.total && typeof summary.total === "object") {
    return {
      source: "coverage-summary.json",
      statements: normalizeSummaryMetric(summary.total.statements),
      functions: normalizeSummaryMetric(summary.total.functions),
      branches: normalizeSummaryMetric(summary.total.branches),
      lines: normalizeSummaryMetric(summary.total.lines),
    };
  }
  return { source: "not-collected" };
};

export const evaluateCoverageGate = (
  coverage,
  mode = "full",
  minStatementsPct = MIN_FULL_STATEMENT_COVERAGE_PCT,
) => {
  if (mode === "not-run") {
    return { status: "not-collected", blockers: [], minStatementsPct };
  }
  if (coverage.source === "not-collected") {
    const fail = mode === "full";
    return {
      status: fail ? "fail" : "not-collected",
      blockers: fail ? ["coverage report missing"] : [],
      minStatementsPct,
    };
  }
  if (mode === "focused") {
    return { status: "focused", blockers: [], minStatementsPct };
  }
  const stmtTotal = Number(coverage.statements?.total ?? 0);
  if (mode === "full" && stmtTotal === 0) {
    return {
      status: "fail",
      blockers: ["coverage report contains zero production src statements"],
      minStatementsPct,
    };
  }
  const stmtPct = Number(coverage.statements?.pct ?? 0);
  if (mode === "full" && stmtPct < minStatementsPct) {
    const msg = `statement coverage below ${minStatementsPct}% floor: ${stmtPct.toFixed(2)}%`;
    return { status: "fail", blockers: [msg], minStatementsPct };
  }
  return { status: "pass", blockers: [], minStatementsPct };
};

export const buildStructuralDebt = (counts) => ({
  source: "repository structural census",
  ...counts,
});

const collectPackageCycles = () => {
  const packageGraph = new Map();
  for (const directory of sourceRoots) {
    const absolute = join(root, directory);
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const m = readJsonFile(join(absolute, entry.name, "package.json"));
      if (typeof m?.name !== "string") continue;
      const deps = Object.keys({
        ...m.dependencies,
        ...m.devDependencies,
        ...m.peerDependencies,
      })
        .filter((name) => name.startsWith("@arbor/"))
        .map((name) => name.slice("@arbor/".length));
      packageGraph.set(m.name.slice("@arbor/".length), deps);
    }
  }
  const cycles = [];
  const visitPkg = (name, path = []) => {
    const idx = path.indexOf(name);
    if (idx >= 0) return void cycles.push([...path.slice(idx), name]);
    for (const dep of packageGraph.get(name) ?? []) {
      if (packageGraph.has(dep)) visitPkg(dep, [...path, name]);
    }
  };
  for (const name of packageGraph.keys()) visitPkg(name);
  return { packageCount: packageGraph.size, cycles };
};

const runJscpd = () => {
  const output = mkdtempSync(join(tmpdir(), "arbor-health-jscpd-"));
  try {
    const args = [
      ..."exec jscpd packages adapters apps --pattern **/src/**/*.{ts,tsx} --format typescript,tsx --ignore **/test/**,**/tests/**,**/public/**,**/dist/** --min-lines 8 --min-tokens 50 --reporters json --report-name health --output".split(
        " ",
      ),
      output,
      ..."--no-colors --silent --exit-code 0".split(" "),
    ];
    execFileSync("pnpm", args, { cwd: root, stdio: "ignore" });
    const t =
      JSON.parse(readFileSync(join(output, "health.json"), "utf8")).statistics
        ?.total ?? {};
    return {
      files: t.sources ?? 0,
      lines: t.lines ?? 0,
      clones: t.clones ?? 0,
      duplicatedLines: t.duplicatedLines ?? 0,
      duplicatedTokens: t.duplicatedTokens ?? 0,
      duplicatedLineRatio: t.percentage ?? 0,
    };
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
};

const runCli = () => {
  const sourceFiles = sourceRoots.flatMap((dir) =>
    readdirSync(join(root, dir), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .flatMap((e) => walk(join(root, dir, e.name, "src"))),
  );
  const { packageCount, cycles } = collectPackageCycles();
  const git = (args) => {
    try {
      return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  const gitLines = (args) => git(args).split(/\r?\n/).filter(Boolean);
  const gitShowAtRef = (ref, filePath) => {
    if (!ref) return null;
    try {
      const opts = {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      };
      return execFileSync("git", ["show", `${ref}:${filePath}`], opts);
    } catch {
      return null;
    }
  };

  const baseSha =
    process.env.ARBOR_BASE_SHA ||
    git(["merge-base", "HEAD", "origin/master"]) ||
    "";
  const knownProblemsRaw = readFileSync(
    join(root, "docs/KNOWN_PROBLEMS.md"),
    "utf8",
  );
  const problems = parseKnownProblems(knownProblemsRaw);
  const archiveBlockers = evaluateTrackerArchiveBlockers(
    knownProblemsRaw,
    root,
  );
  const baseProblemText = gitShowAtRef(baseSha, "docs/KNOWN_PROBLEMS.md");
  const baseById = new Map(
    (baseProblemText ? parseKnownProblems(baseProblemText) : []).map((p) => [
      p.id,
      p,
    ]),
  );
  const baselineInitialized = baseProblemText === null;
  const newPriorityZeroProblems = baselineInitialized
    ? []
    : problems.filter(
        (p) =>
          p.priority.startsWith("P0") &&
          !baseById.get(p.id)?.priority.startsWith("P0"),
      );

  const changedFiles = baseSha
    ? gitLines(["diff", "--name-only", `${baseSha}...HEAD`])
    : [];
  const changedProductionFiles = new Set(
    changedFiles.filter(isProductionSourceFile),
  );
  const diffStats = { files: 0, addedLines: 0, deletedLines: 0 };
  if (baseSha) {
    for (const line of gitLines(["diff", "--numstat", `${baseSha}...HEAD`])) {
      const [a, d] = line.split(/\s+/);
      if (/^\d+$/.test(a)) diffStats.addedLines += Number(a);
      if (/^\d+$/.test(d)) diffStats.deletedLines += Number(d);
      diffStats.files += 1;
    }
  }

  let whitespaceErrors = [];
  if (baseSha) {
    try {
      execFileSync("git", ["diff", "--check", `${baseSha}...HEAD`], {
        cwd: root,
        encoding: "utf8",
      });
    } catch (error) {
      whitespaceErrors = String(error.stdout ?? "")
        .split(/\r?\n/)
        .filter(Boolean);
    }
  }

  const auditReport = readJsonFile(process.env.ARBOR_AUDIT_JSON);
  const auditVulns =
    auditReport?.metadata?.vulnerabilities ??
    auditReport?.vulnerabilities ??
    null;
  const auditFailed =
    Boolean(process.env.ARBOR_AUDIT_STATUS) &&
    process.env.ARBOR_AUDIT_STATUS !== "success";
  const auditReportMissing =
    Boolean(process.env.ARBOR_AUDIT_JSON) && !auditReport;
  const coverageMode = process.env.ARBOR_COVERAGE_MODE ?? "full";
  const num = (k) => Number(auditVulns?.[k] ?? 0);
  const security = auditVulns
    ? {
        source: "pnpm audit --prod --audit-level high",
        status: "collected",
        critical: num("critical"),
        high: num("high"),
        moderate: num("moderate"),
        low: num("low"),
        info: num("info"),
      }
    : { source: "not-collected", status: auditFailed ? "failed" : "not-run" };

  const prCreatedAt = readJsonFile(process.env.GITHUB_EVENT_PATH)?.pull_request
    ?.created_at;
  const prCycleTimeHours = prCreatedAt
    ? (Date.now() - Date.parse(prCreatedAt)) / 3_600_000
    : null;

  const complexityAnalyses = sourceFiles.map((file) => complexityFor(file));
  const complexity = complexityAnalyses.map(
    ({ file, lines, complexity: c, branches, functions }) => ({
      file,
      lines,
      complexity: c,
      branches,
      functions,
    }),
  );
  const allFunctions = complexityAnalyses.flatMap((e) => e.functionDetails);
  const topFunctions = [...allFunctions]
    .sort(
      (a, b) =>
        b.branches - a.branches ||
        b.lines - a.lines ||
        a.file.localeCompare(b.file),
    )
    .slice(0, 20);
  const functionsOver80Branches = allFunctions.filter(
    (fn) => fn.branches > MAX_NEW_FUNCTION_COMPLEXITY,
  ).length;
  const filesOver800Lines = complexity.filter((f) => f.lines > 800).length;

  const functionRatchet = baseSha
    ? evaluateFunctionComplexityRatchet({
        changedFilesAnalysis: complexityAnalyses.filter((e) =>
          changedProductionFiles.has(e.file),
        ),
        getBaselineSource: (filePath) => gitShowAtRef(baseSha, filePath),
      })
    : { findings: [], blocking: [] };

  const existingProductionFiles = new Set(
    complexity.map((e) => e.file).filter(isProductionSourceFile),
  );
  const changeCoupling = baseSha
    ? computeChangeCouplingFromHistory({
        changedProductionFiles,
        commitsForFile: (f) =>
          gitLines(["log", "--format=%H", "-n", "50", "--", f]),
        filesForCommit: (sha) =>
          gitLines(["diff-tree", "--no-commit-id", "--name-only", "-r", sha]),
        existingProductionFiles,
      })
    : { coChangedInPr: [], missingCoupledPartners: [] };

  const changedHotspots = complexity
    .filter((f) => changedProductionFiles.has(f.file))
    .map((f) => {
      const n = gitLines(["log", "--format=%H", "-n100", "--", f.file]).length;
      return {
        file: f.file,
        complexity: f.complexity,
        lines: f.lines,
        recentCommits: n,
        riskScore: f.complexity * (1 + n),
      };
    })
    .sort((a, b) => b.riskScore - a.riskScore)
    .slice(0, 20);

  const coverage = coverageFromReport();
  const coverageGate = evaluateCoverageGate(coverage, coverageMode);
  const duplication = runJscpd();
  const openPriorityZeroCount = problems.filter((p) =>
    p.priority.startsWith("P0"),
  ).length;
  const openPriorityOneCount = problems.filter((p) =>
    p.priority.startsWith("P1"),
  ).length;
  const structuralDebt = buildStructuralDebt({
    filesOver800Lines,
    functionsOver80Branches,
    openP0Count: openPriorityZeroCount,
    openP1Count: openPriorityOneCount,
  });

  const blockers = [];
  if (cycles.length > 0) blockers.push(`package cycles: ${cycles.length}`);
  if (newPriorityZeroProblems.length > 0)
    blockers.push(
      `new P0 problems: ${newPriorityZeroProblems.map((p) => p.id).join(", ")}`,
    );
  if (whitespaceErrors.length > 0)
    blockers.push(`diff check errors: ${whitespaceErrors.length}`);
  if (security.critical > 0 || security.high > 0)
    blockers.push(
      `security vulnerabilities: critical=${security.critical}, high=${security.high}`,
    );
  if (auditReportMissing)
    blockers.push("dependency audit did not produce a report");
  if (
    auditFailed &&
    auditReport &&
    security.critical === 0 &&
    security.high === 0
  )
    blockers.push("dependency audit failed without high/critical findings");
  if (duplication.duplicatedLineRatio > 5)
    blockers.push(
      `duplication ratio above 5%: ${duplication.duplicatedLineRatio}`,
    );
  for (const v of functionRatchet.blocking) {
    blockers.push(
      `function branch complexity above ${MAX_NEW_FUNCTION_COMPLEXITY}: ${v.file}#${v.functionName} (${v.branches} branches, baseline max ${v.baselineMax ?? "new"})`,
    );
  }
  blockers.push(...archiveBlockers, ...coverageGate.blockers);

  const topComplexity = [...complexity]
    .sort((a, b) => b.complexity - a.complexity)
    .slice(0, 20);
  const change = {
    baseSha: baseSha || null,
    ...diffStats,
    churn: diffStats.addedLines + diffStats.deletedLines,
    whitespaceErrors,
  };
  const securityStatus =
    auditFailed || auditReportMissing
      ? "fail"
      : security.source === "not-collected"
        ? "required"
        : security.critical > 0 || security.high > 0
          ? "fail"
          : "pass";

  const newPriorityZeroIds = newPriorityZeroProblems.map((p) => p.id);
  const defectStatus =
    newPriorityZeroIds.length > 0
      ? "fail"
      : baselineInitialized
        ? "baseline-required"
        : "pass";
  const prSource =
    prCycleTimeHours === null
      ? "not-a-pull-request"
      : "pull_request.created_at";
  const sumBy = (fn) => complexity.reduce((sum, f) => sum + fn(f), 0);

  const summary = {
    generatedAt: new Date().toISOString(),
    commit: git(["rev-parse", "HEAD"]),
    dirty: git(["status", "--porcelain"]).length > 0,
    source: {
      files: complexity.length,
      lines: sumBy((f) => f.lines),
      complexitySum: sumBy((f) => f.complexity),
      filesOver500Lines: complexity.filter((f) => f.lines > 500).length,
      filesOver800Lines,
      filesOver1000Lines: complexity.filter((f) => f.lines > 1000).length,
      functionsOver80Branches,
      topComplexity,
      topFunctions,
    },
    change,
    coverage,
    duplication,
    hotspotRisk: changedHotspots,
    changeCoupling,
    pullRequest: { cycleTimeHours: prCycleTimeHours, source: prSource },
    packages: { count: packageCount, cycles },
    knownProblems: {
      p0: openPriorityZeroCount,
      p1: openPriorityOneCount,
      newP0: newPriorityZeroIds.length,
      newP0Ids: newPriorityZeroIds,
      baselineInitialized,
      ids: problems,
    },
    security,
    structuralDebt,
    technicalDebt: { ...structuralDebt },
    releaseStatus: { status: "requires-ci-results", blockers },
    metricChecks: {
      buildAndTests: {
        source: "CI quality steps",
        status: "required",
        note: "Build, lint, typecheck, architecture, core, coverage and Web checks run before this snapshot.",
      },
      newSevereDefects: {
        source: "docs/KNOWN_PROBLEMS.md delta",
        status: defectStatus,
        newP0: newPriorityZeroIds.length,
        newP0Ids: newPriorityZeroIds,
      },
      security: {
        source: "CodeQL + pnpm audit --prod --audit-level high",
        ...security,
        status: securityStatus,
      },
      complexity: {
        source: "TypeScript AST",
        status: functionRatchet.blocking.length > 0 ? "fail" : "pass",
        maxNewFunctionBranches: MAX_NEW_FUNCTION_COMPLEXITY,
        files: complexity.length,
        functionsOver80Branches,
        top: topComplexity,
        topFunctions,
        ratchetFindings: functionRatchet.findings,
      },
      duplication: {
        source: "jscpd",
        status: duplication.duplicatedLineRatio > 5 ? "fail" : "pass",
        ratio: duplication.duplicatedLineRatio,
      },
      coverage: {
        source: coverage.source,
        mode: coverageMode,
        minStatementsPct: coverageGate.minStatementsPct,
        status: coverageGate.status,
        report: coverage,
      },
      structuralDebt: { ...structuralDebt, status: "reported" },
      technicalDebtRatio: { ...structuralDebt, status: "reported" },
      codeChurn: { source: "git diff", status: "reported", ...change },
      hotspotRisk: {
        source: "git history + TypeScript AST",
        status: "reported",
        files: changedHotspots,
      },
      circularDependencies: {
        source: "package dependency graph",
        status: cycles.length > 0 ? "fail" : "pass",
        cycles,
      },
      changeCoupling: {
        source: "git co-change history",
        status: "reported",
        ...changeCoupling,
        pairs: changeCoupling.coChangedInPr,
      },
      prCycleTime: {
        source: "GitHub pull_request.created_at",
        status: prCycleTimeHours === null ? "unavailable" : "reported",
        cycleTimeHours: prCycleTimeHours,
      },
    },
  };

  if (process.argv.includes("--enforce") && blockers.length > 0) {
    console.error(`health gate failed: ${blockers.join("; ")}`);
    process.exitCode = 1;
  }
  console.log(JSON.stringify(summary, null, 2));
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runCli();
}

#!/usr/bin/env node
// CI Telemetry Scorecard & EMA Shard-Timing Auto-Rebalancer.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TIMING_WEIGHT_SECONDS as DEF_WT,
  packShards,
} from "../testing/functional-shard.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ANCHOR_RE = /(?:^|\/)((?:packages|adapters|apps|scripts|tests)\/.+)$/;
const SHARD_RE = /^timings-(unit|functional)-(?:shard-)?([^./]+)\.json$/i;
const FN_RE = /(?:^tests\/functional\/|s1-s4-public-api\.test\.ts$)/;
export const DEFAULT_EMA_ALPHA = 0.5;
export const SKEW_DRIFT_THRESHOLD = 1.25;
export const RELATIVE_WEIGHT_DRIFT_THRESHOLD = 0.2;
export const MIN_DRIFT_WEIGHT_SECONDS = 10;
export const DEFAULT_FUNCTIONAL_SHARDS = 10;

const r2 = (n) => Number(n.toFixed(2));
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const pos = (v) =>
  typeof v === "number" && v > 0 && Number.isFinite(v) ? v : null;
const sumBy = (xs, fn) => xs.reduce((a, x) => a + fn(x), 0);
const cmpShard = (a, b) =>
  Number.isFinite(+a) && Number.isFinite(+b) ? +a - +b : cmp(`${a}`, `${b}`);
const retriesOf = (a) =>
  pos(Number(a?.retryCount ?? a?.meta?.retryCount)) ??
  (a?.invocations > 1 ? a.invocations - 1 : 0);

export function normalizeTestFilePath(filePath, repoRoot = ROOT) {
  const p = String(filePath ?? "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
  const b = repoRoot ? repoRoot.replaceAll("\\", "/").replace(/\/+$/, "") : "";
  return b && p.startsWith(`${b}/`)
    ? p.slice(b.length + 1)
    : (ANCHOR_RE.exec(p)?.[1] ?? p);
}

function readJson(filePath, warnings, ignoreMissing = false) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    if (!ignoreMissing || err?.code !== "ENOENT")
      warnings?.push({ file: filePath, reason: String(err?.message ?? err) });
    return null;
  }
}

export function discoverTimingFiles(inputDir) {
  const found = [];
  const walk = (dir) => {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && /^timings-.*\.json$/i.test(e.name))
          found.push(full);
      }
    } catch {
      /* ignore unreadable dir */
    }
  };
  if (inputDir) walk(inputDir);
  return found.sort(cmp);
}

export function parseVitestReport(report, sourceFile, repoRoot = ROOT) {
  if (!report || !Array.isArray(report.testResults)) return null;
  const files = [];
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = 0;
  for (const s of report.testResults) {
    if (!s || typeof s.name !== "string") continue;
    const tests = Array.isArray(s.assertionResults) ? s.assertionResults : [];
    const passed = tests.filter((a) => a?.status === "passed").length;
    const failedTests = tests.filter((a) => a?.status === "failed").length;
    const sumMs = sumBy(tests, (a) => pos(a?.duration) ?? 0);
    const retryCount =
      (Number(s.retryCount ?? 0) || 0) + sumBy(tests, retriesOf);
    const sT = Number(s.startTime);
    const eT = Number(s.endTime);
    const span = Number.isFinite(sT) && Number.isFinite(eT) && eT > sT;
    if (span) {
      minStart = Math.min(minStart, sT);
      maxEnd = Math.max(maxEnd, eT);
    }
    let status = "passed";
    if (s.status === "failed" || failedTests > 0) status = "failed";
    else if (tests.length && !passed) status = "skipped";
    files.push({
      file: normalizeTestFilePath(s.name, repoRoot),
      durationSeconds: r2((span ? eT - sT : sumMs) / 1000),
      passedTests: passed,
      failedTests,
      retryCount,
      status,
    });
  }
  const name = basename(sourceFile);
  const m = SHARD_RE.exec(name);
  const fnHit = files.some((f) => FN_RE.test(f.file));
  const lane = m ? m[1].toLowerCase() : fnHit ? "functional" : "unit";
  const shard = m ? m[2] : name.replace(/^timings-|\.json$/gi, "") || "1";
  const fileSumSeconds = r2(sumBy(files, (f) => f.durationSeconds));
  const wStart = Math.min(pos(Number(report.startTime)) ?? minStart, minStart);
  const wallSeconds =
    wStart < maxEnd ? r2((maxEnd - wStart) / 1000) : fileSumSeconds;
  return {
    lane,
    shard,
    wallSeconds,
    fileSumSeconds,
    fileCount: files.length,
    failedTests: sumBy(files, (f) => f.failedTests),
    retriedTests: sumBy(files, (f) => f.retryCount),
    files: files.map((f) => ({ ...f, lane, shard })),
  };
}

function rangeStats(items, getVal) {
  const vals = items.map(getVal);
  const maxRaw = vals.length ? Math.max(...vals) : 0;
  const minSeconds = vals.length ? r2(Math.min(...vals)) : 0;
  const maxSeconds = r2(maxRaw);
  return {
    minSeconds,
    maxSeconds,
    spreadSeconds: r2(maxSeconds - minSeconds),
    skewRatio: minSeconds > 0 ? r2(maxSeconds / minSeconds) : null,
    stragglerShard: vals.length ? items[vals.indexOf(maxRaw)].shard : null,
  };
}

function summarizeLane(shards) {
  const ordered = [...shards].sort((a, b) => cmpShard(a.shard, b.shard));
  return {
    shardCount: ordered.length,
    ...rangeStats(ordered, (s) => s.wallSeconds),
    shards: ordered.map(({ files: _f, lane: _l, ...r }) => r),
  };
}

function simulateLpt(files, shardCount, timings, actuals) {
  const fb = timings.defaultWeightSeconds ?? DEF_WT;
  const shards = packShards(files, shardCount, timings, "").map((b) => ({
    shard: String(b.index),
    fileCount: b.files.length,
    estimatedSeconds: b.weightSeconds,
    actualSeconds: r2(sumBy(b.files, (f) => actuals.get(f) ?? fb)),
  }));
  return { ...rangeStats(shards, (s) => s.actualSeconds), shards };
}

export function rebalanceTimings(opts) {
  const old = opts.existingTimings;
  const alpha = opts.alpha ?? DEFAULT_EMA_ALPHA;
  const shardCount = opts.shardCount ?? DEFAULT_FUNCTIONAL_SHARDS;
  const updatedAt = opts.updatedAt ?? new Date().toISOString();
  const defWt = pos(old?.defaultWeightSeconds) ?? DEF_WT;
  const oldMap = old?.files ?? {};
  const measMap = new Map();
  for (const e of opts.measuredFiles) {
    if (e.status === "passed" && !e.failedTests && pos(e.durationSeconds))
      measMap.set(
        e.file,
        Math.max(measMap.get(e.file) ?? 0, e.durationSeconds),
      );
  }
  const targetFiles = [
    ...new Set(
      opts.manifestFiles.length
        ? opts.manifestFiles
        : [...Object.keys(oldMap), ...measMap.keys()],
    ),
  ].sort(cmp);
  const prunedFiles = Object.keys(oldMap)
    .filter((f) => !targetFiles.includes(f))
    .sort(cmp);
  const nextFiles = {};
  const actuals = new Map();
  const drifts = [];
  let updatedCount = 0;
  for (const file of targetFiles) {
    const oldW = pos(oldMap[file]);
    const meas = measMap.get(file) ?? null;
    if (meas !== null) {
      nextFiles[file] = oldW ? r2(alpha * meas + (1 - alpha) * oldW) : r2(meas);
      updatedCount += 1;
    } else nextFiles[file] = oldW ? r2(oldW) : 0;
    actuals.set(file, meas ?? (nextFiles[file] || defWt));
    if (meas && Math.max(oldW ?? 0, meas) >= MIN_DRIFT_WEIGHT_SECONDS) {
      const base = oldW ?? defWt;
      drifts.push({
        file,
        oldWeightSeconds: oldW ?? 0,
        measuredSeconds: meas,
        proposedSeconds: nextFiles[file],
        relativeDrift: r2(Math.abs(meas - base) / base),
      });
    }
  }
  drifts.sort(
    (a, b) => b.relativeDrift - a.relativeDrift || cmp(a.file, b.file),
  );
  const maxRelativeDrift = drifts[0]?.relativeDrift ?? 0;
  const proposedTimings = {
    schemaVersion: 1,
    sourceRunId: opts.sourceRunId ?? old?.sourceRunId ?? "local",
    updatedAt,
    defaultWeightSeconds: defWt,
    files: nextFiles,
  };
  const sim = (t) => simulateLpt(targetFiles, shardCount, t, actuals);
  const simulation = targetFiles.length
    ? {
        shardCount,
        before: sim({ defaultWeightSeconds: defWt, files: oldMap }),
        after: sim(proposedTimings),
      }
    : null;
  const skew =
    opts.observedFunctionalSkewRatio ?? simulation?.before?.skewRatio ?? null;
  const reasons = [];
  if (skew && skew > SKEW_DRIFT_THRESHOLD)
    reasons.push(`functional shard skew ${skew}x > ${SKEW_DRIFT_THRESHOLD}x`);
  if (maxRelativeDrift >= RELATIVE_WEIGHT_DRIFT_THRESHOLD)
    reasons.push(
      `max weight drift ${(maxRelativeDrift * 100).toFixed(0)}% >= 20% (${drifts[0].file})`,
    );
  return {
    needsRebalance: reasons.length > 0,
    reasons,
    alpha,
    updatedCount,
    prunedFiles,
    maxRelativeDrift,
    topDrifts: drifts.slice(0, 10),
    simulation,
    proposedTimings,
  };
}

export function buildTelemetryScorecard(opts = {}) {
  const timingsPath = opts.timingsPath ?? join(ROOT, "tests/ci-timings.json");
  const manifestPath = opts.manifestPath ?? join(ROOT, "tests/manifest.json");
  const updatedAt = opts.updatedAt ?? new Date().toISOString();
  const sourceRunId = opts.sourceRunId ?? process.env.GITHUB_RUN_ID ?? null;
  const parseWarnings = [];
  const discovered = discoverTimingFiles(opts.inputDir);
  const shards = { functional: [], unit: [] };
  const files = { functional: [], unit: [] };
  for (const fp of discovered) {
    const raw = readJson(fp, parseWarnings);
    const p = raw ? parseVitestReport(raw, fp, opts.repoRoot ?? ROOT) : null;
    if (raw && !p)
      parseWarnings.push({ file: fp, reason: "invalid Vitest JSON report" });
    if (p) {
      shards[p.lane].push(p);
      files[p.lane].push(...p.files);
    }
  }
  const mData = readJson(manifestPath, parseWarnings, true);
  const mFiles = [...new Set(mData?.groups?.functionalVitest ?? [])].sort(cmp);
  const oldT = readJson(timingsPath, parseWarnings, true) ?? {};
  const entries = oldT.files ?? {};
  const byDur = (a, b) =>
    b.durationSeconds - a.durationSeconds || cmp(a.file, b.file);
  const top10 = (xs) => [...xs].sort(byDur).slice(0, 10);
  const isFlaky = (e) =>
    e.retryCount > 0 || e.failedTests > 0 || e.status === "failed";
  const byFlake = (a, b) =>
    b.failedTests - a.failedTests ||
    b.retryCount - a.retryCount ||
    cmp(a.file, b.file);
  const flakyFiles = [...files.functional, ...files.unit]
    .filter(isFlaky)
    .sort(byFlake);
  const functionalLane = summarizeLane(shards.functional);
  const drift = rebalanceTimings({
    existingTimings: oldT,
    measuredFiles: files.functional,
    manifestFiles: mFiles,
    alpha: opts.alpha,
    sourceRunId,
    updatedAt,
    shardCount: opts.shardCount,
    observedFunctionalSkewRatio: functionalLane.skewRatio,
  });
  return {
    schemaVersion: 1,
    generatedAt: updatedAt,
    sourceRunId: sourceRunId ?? oldT.sourceRunId ?? null,
    inputFilesDiscovered: discovered.length,
    parseWarnings,
    lanes: { functional: functionalLane, unit: summarizeLane(shards.unit) },
    slowestFunctional: top10(files.functional),
    slowestUnit: top10(files.unit),
    flakyFiles,
    manifestCoverage: {
      totalManifestFiles: mFiles.length,
      missingFromTimings: mFiles.filter((f) => !Object.hasOwn(entries, f)),
      zeroWeightFiles: mFiles.filter(
        (f) => Object.hasOwn(entries, f) && !pos(entries[f]),
      ),
      staleTimingsFiles: Object.keys(entries)
        .filter((f) => mFiles.length && !mFiles.includes(f))
        .sort(cmp),
    },
    drift,
  };
}

export function renderMarkdownSummary(sc) {
  const out = ["## CI Telemetry & Shard Skew Scorecard", ""];
  const tbl = (hdr, items, keys) => {
    const [cols, ks] = [hdr.split(","), keys.split(",")];
    out.push(
      `| ${cols.join(" | ")} |`,
      `| ${cols.map(() => "---").join(" | ")} |`,
    );
    for (const x of items)
      out.push(
        `| ${ks.map((k) => (k === "file" ? `\`${x[k]}\`` : x[k])).join(" | ")} |`,
      );
    out.push("");
  };
  const pushLane = (label, l) => {
    out.push(`### ${label} Shards (${l.shardCount})`);
    if (!l.shardCount) return out.push("_No timing reports discovered._", "");
    out.push(
      `- Min: **${l.minSeconds}s** | Max: **${l.maxSeconds}s** (shard \`${l.stragglerShard}\`) | Spread: **${l.spreadSeconds}s** | Skew: **${l.skewRatio ?? "n/a"}x**`,
      "",
    );
    tbl(
      "Shard,Wall (s),File Sum (s),Files,Failed,Retries",
      l.shards,
      "shard,wallSeconds,fileSumSeconds,fileCount,failedTests,retriedTests",
    );
  };
  const pushTop = (title, xs) => {
    if (!xs.length) return;
    out.push(`### ${title}`);
    tbl(
      "File,Shard,Duration (s),Status",
      xs,
      "file,shard,durationSeconds,status",
    );
  };
  pushLane("Functional", sc.lanes.functional);
  pushLane("Unit", sc.lanes.unit);
  pushTop("Top-10 Slowest Functional Files", sc.slowestFunctional);
  pushTop("Top-10 Slowest Unit Files", sc.slowestUnit);
  out.push("### Flaky / Retried / Failed Files");
  if (!sc.flakyFiles.length) out.push("None detected.", "");
  else
    tbl(
      "Lane,Shard,File,Retries,Failed,Status",
      sc.flakyFiles,
      "lane,shard,file,retryCount,failedTests,status",
    );
  const { manifestCoverage: c, drift: d } = sc;
  out.push(
    "### Manifest Timing Coverage & Drift",
    `- Manifest functional files: **${c.totalManifestFiles}** | Missing: **${c.missingFromTimings.length}** | Zero-weight: **${c.zeroWeightFiles.length}** | Stale: **${c.staleTimingsFiles.length}**`,
    `- Rebalance recommended: **${d.needsRebalance ? "YES" : "NO"}** (max relative drift: **${(d.maxRelativeDrift * 100).toFixed(0)}%**)`,
  );
  if (d.reasons.length) out.push(`- Drift triggers: ${d.reasons.join("; ")}`);
  if (d.simulation) {
    const { before: b, after: a, shardCount } = d.simulation;
    out.push(
      `- Simulated ${shardCount}-shard LPT: **${b.minSeconds}s–${b.maxSeconds}s (${b.skewRatio ?? "n/a"}x)** -> **${a.minSeconds}s–${a.maxSeconds}s (${a.skewRatio ?? "n/a"}x)**`,
    );
  }
  return `${out.join("\n")}\n`;
}

function runCli(args) {
  const opts = { checkDrift: false };
  for (let i = 0; i < args.length; i += 1) {
    const k = args[i];
    if (k === "--check-drift") {
      opts.checkDrift = true;
      continue;
    }
    const v = args[++i] ?? "";
    if (k === "--alpha") opts.alpha = Number(v);
    else if (k === "--shards") opts.shardCount = Number(v);
    else if (k === "--source-run-id") opts.sourceRunId = v;
    else if (k === "--input-dir") opts.inputDir = resolve(v);
    else if (k === "--timings") opts.timingsPath = resolve(v);
    else if (k === "--manifest") opts.manifestPath = resolve(v);
    else if (k === "--summary-out") opts.summaryOut = resolve(v);
    else if (k === "--json-out") opts.jsonOut = resolve(v);
    else if (k === "--rebalance-out") opts.rebalanceOut = resolve(v);
    else if (k === "--update-timings")
      opts.timingsPath = opts.updateTimings = resolve(v);
    else throw new Error(`unknown argument: ${k}`);
  }
  if (opts.alpha !== undefined && (!pos(opts.alpha) || opts.alpha > 1))
    throw new Error("--alpha must be in (0, 1]");
  if (
    opts.shardCount !== undefined &&
    (!Number.isInteger(opts.shardCount) || opts.shardCount < 1)
  )
    throw new Error("--shards must be a positive integer");
  const sc = buildTelemetryScorecard(opts);
  const { proposedTimings, ...drift } = sc.drift;
  const write = (p, data) => {
    if (!p) return;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(
      p,
      typeof data === "string" ? data : `${JSON.stringify(data, null, 2)}\n`,
      "utf8",
    );
  };
  write(opts.summaryOut, renderMarkdownSummary(sc));
  write(opts.jsonOut, { ...sc, drift });
  write(opts.updateTimings, proposedTimings);
  if (!opts.checkDrift || sc.drift.needsRebalance)
    write(opts.rebalanceOut, proposedTimings);
  console.log(
    JSON.stringify({
      discovered: sc.inputFilesDiscovered,
      skew: sc.lanes.functional.skewRatio,
      flaky: sc.flakyFiles.length,
      needsRebalance: sc.drift.needsRebalance,
    }),
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(
      `ci-telemetry: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
  }
}

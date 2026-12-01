#!/usr/bin/env node
// Merge sharded Istanbul/V8 `coverage-final.json` reports into a single
// `coverage-final.json` and `coverage-summary.json`.
//
// Key guarantees:
//   - Normalizes absolute paths from distinct runner workspaces (e.g.
//     arbor-ci-1..12) to repo-relative keys so identical files merge cleanly.
//   - Merges statement, function, and branch entries by source span rather
//     than trusting V8's per-shard numeric IDs.
//   - Fails closed when `--expected-shards` does not match discovered shards.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRepoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const REPO_ROOT_ANCHOR_RE =
  /(?:^|\/)((?:packages|adapters|apps|scripts|tests)\/.+)$/;

export function normalizeCoverageFilePath(
  filePath,
  repoRoot = defaultRepoRoot,
) {
  const posix = String(filePath).replaceAll("\\", "/").replace(/^\.\//, "");
  // Collect all candidate relative suffixes starting at a known top-level repo
  // directory, ordered from longest (leftmost anchor) to shortest.
  const candidates = [];
  let cursor = 0;
  while (cursor < posix.length) {
    const slice = posix.slice(cursor);
    const match = REPO_ROOT_ANCHOR_RE.exec(slice);
    if (!match) break;
    const candidate = match[1];
    candidates.push(candidate);
    const candidateStart = cursor + slice.indexOf(candidate);
    const nextSlash = posix.indexOf("/", candidateStart);
    if (nextSlash < 0) break;
    cursor = nextSlash + 1;
  }
  if (candidates.length === 0) return posix;
  if (repoRoot) {
    for (const candidate of candidates) {
      if (existsSync(join(repoRoot, candidate))) return candidate;
    }
  }
  // Fall back to the longest (leftmost top-level directory) match so nested
  // subdirectories like `apps/single-workspace/src/adapters/x.ts` are never
  // truncated to `adapters/x.ts`.
  return candidates[0];
}

export function isProductionCoveragePath(filePath, repoRoot = defaultRepoRoot) {
  const rel = normalizeCoverageFilePath(filePath, repoRoot);
  if (
    /(?:^|\/)(?:scripts|tests|test|dist|node_modules|public)\//.test(rel) ||
    /^packages\/testkit(?:\/|$)/.test(rel)
  ) {
    return false;
  }
  return /^(?:packages|adapters|apps)\/[^/]+\/src\//.test(rel);
}

const posKey = (pos) => (pos ? `${pos.line ?? ""}:${pos.column ?? ""}` : "");
const spanKey = (loc) => (loc ? `${posKey(loc.start)}-${posKey(loc.end)}` : "");

function mergeFileEntry(target, incoming) {
  // 1. Statements
  const stmtKeyToId = new Map();
  let nextStmtId = 0;
  for (const [id, loc] of Object.entries(target.statementMap ?? {})) {
    stmtKeyToId.set(spanKey(loc), id);
    const num = Number(id);
    if (Number.isInteger(num) && num >= nextStmtId) nextStmtId = num + 1;
  }
  for (const [id, loc] of Object.entries(incoming.statementMap ?? {})) {
    const key = spanKey(loc);
    const hit = Number(incoming.s?.[id] ?? 0);
    const existingId = stmtKeyToId.get(key);
    if (existingId !== undefined) {
      target.s[existingId] = Number(target.s[existingId] ?? 0) + hit;
    } else {
      const assigned = String(nextStmtId++);
      stmtKeyToId.set(key, assigned);
      target.statementMap[assigned] = loc;
      target.s[assigned] = hit;
    }
  }

  // 2. Functions
  const fnKeyToId = new Map();
  let nextFnId = 0;
  for (const [id, fn] of Object.entries(target.fnMap ?? {})) {
    fnKeyToId.set(`${fn.name ?? ""}@${spanKey(fn.loc ?? fn.decl)}`, id);
    const num = Number(id);
    if (Number.isInteger(num) && num >= nextFnId) nextFnId = num + 1;
  }
  for (const [id, fn] of Object.entries(incoming.fnMap ?? {})) {
    const key = `${fn.name ?? ""}@${spanKey(fn.loc ?? fn.decl)}`;
    const hit = Number(incoming.f?.[id] ?? 0);
    const existingId = fnKeyToId.get(key);
    if (existingId !== undefined) {
      target.f[existingId] = Number(target.f[existingId] ?? 0) + hit;
    } else {
      const assigned = String(nextFnId++);
      fnKeyToId.set(key, assigned);
      target.fnMap[assigned] = fn;
      target.f[assigned] = hit;
    }
  }

  // 3. Branches
  const branchKeyToId = new Map();
  let nextBranchId = 0;
  const branchKey = (br) =>
    `${br.type ?? ""}@${spanKey(br.loc)}[${(br.locations ?? []).map(spanKey).join(",")}]`;
  for (const [id, br] of Object.entries(target.branchMap ?? {})) {
    branchKeyToId.set(branchKey(br), id);
    const num = Number(id);
    if (Number.isInteger(num) && num >= nextBranchId) nextBranchId = num + 1;
  }
  for (const [id, br] of Object.entries(incoming.branchMap ?? {})) {
    const key = branchKey(br);
    const hits = Array.isArray(incoming.b?.[id])
      ? incoming.b[id].map((value) => Number(value ?? 0))
      : [];
    const existingId = branchKeyToId.get(key);
    if (existingId !== undefined) {
      const current = Array.isArray(target.b[existingId])
        ? target.b[existingId]
        : [];
      const len = Math.max(current.length, hits.length);
      const summed = [];
      for (let i = 0; i < len; i += 1) {
        summed.push(Number(current[i] ?? 0) + Number(hits[i] ?? 0));
      }
      target.b[existingId] = summed;
    } else {
      const assigned = String(nextBranchId++);
      branchKeyToId.set(key, assigned);
      target.branchMap[assigned] = br;
      target.b[assigned] = hits;
    }
  }
}

export function mergeCoverageMaps(maps) {
  const merged = {};
  for (const map of maps) {
    if (!map || typeof map !== "object") continue;
    for (const [rawKey, entry] of Object.entries(map)) {
      if (!entry || typeof entry !== "object") continue;
      const normPath = normalizeCoverageFilePath(entry.path ?? rawKey);
      if (!merged[normPath]) {
        merged[normPath] = {
          path: normPath,
          statementMap: structuredClone(entry.statementMap ?? {}),
          fnMap: structuredClone(entry.fnMap ?? {}),
          branchMap: structuredClone(entry.branchMap ?? {}),
          s: structuredClone(entry.s ?? {}),
          f: structuredClone(entry.f ?? {}),
          b: structuredClone(entry.b ?? {}),
        };
      } else {
        mergeFileEntry(merged[normPath], entry);
      }
    }
  }
  return Object.fromEntries(
    Object.entries(merged).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

const metric = (covered, total) => ({
  total,
  covered,
  skipped: 0,
  pct: total === 0 ? 0 : Number(((covered / total) * 100).toFixed(2)),
});

function summarizeFile(entry) {
  const stmtValues = Object.values(entry.s ?? {});
  const fnValues = Object.values(entry.f ?? {});
  const branchValues = Object.values(entry.b ?? {}).flat();
  const lines = new Map();
  for (const [id, loc] of Object.entries(entry.statementMap ?? {})) {
    const line = loc?.start?.line;
    if (line !== undefined) {
      const hit = Number(entry.s?.[id] ?? 0);
      lines.set(line, Math.max(lines.get(line) ?? 0, hit));
    }
  }
  const lineValues = [...lines.values()];
  return {
    lines: metric(lineValues.filter((v) => v > 0).length, lineValues.length),
    statements: metric(
      stmtValues.filter((v) => v > 0).length,
      stmtValues.length,
    ),
    functions: metric(fnValues.filter((v) => v > 0).length, fnValues.length),
    branches: metric(
      branchValues.filter((v) => v > 0).length,
      branchValues.length,
    ),
  };
}

export function buildCoverageSummary(mergedMap, repoRoot = defaultRepoRoot) {
  const totals = {
    lines: { total: 0, covered: 0 },
    statements: { total: 0, covered: 0 },
    functions: { total: 0, covered: 0 },
    branches: { total: 0, covered: 0 },
  };
  const summary = { total: null };
  for (const [filePath, entry] of Object.entries(mergedMap)) {
    if (!isProductionCoveragePath(entry?.path ?? filePath, repoRoot)) continue;
    const fileSummary = summarizeFile(entry);
    summary[filePath] = fileSummary;
    for (const key of Object.keys(totals)) {
      totals[key].total += fileSummary[key].total;
      totals[key].covered += fileSummary[key].covered;
    }
  }
  summary.total = Object.fromEntries(
    Object.entries(totals).map(([key, val]) => [
      key,
      metric(val.covered, val.total),
    ]),
  );
  return summary;
}

export function findCoverageJsonFiles(directory) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stats = statSync(full);
      if (stats.isDirectory()) walk(full);
      else if (entry === "coverage-final.json") found.push(full);
    }
  };
  walk(directory);
  return found.sort();
}

function parseArguments(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i + 1];
    switch (args[i]) {
      case "--input-dir":
        if (!value) throw new Error("--input-dir requires a path");
        options.inputDir = resolve(value);
        i += 1;
        break;
      case "--output-dir":
        if (!value) throw new Error("--output-dir requires a path");
        options.outputDir = resolve(value);
        i += 1;
        break;
      case "--expected-shards":
        if (!value || !/^\d+$/.test(value))
          throw new Error("--expected-shards requires a positive integer");
        options.expectedShards = Number(value);
        i += 1;
        break;
      default:
        throw new Error(`unknown argument: ${args[i]}`);
    }
  }
  if (!options.inputDir || !options.outputDir) {
    throw new Error("--input-dir and --output-dir are required");
  }
  return options;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const options = parseArguments(process.argv.slice(2));
    const files = findCoverageJsonFiles(options.inputDir);
    if (files.length === 0) {
      throw new Error(
        `no coverage-final.json files found under ${options.inputDir}`,
      );
    }
    if (
      options.expectedShards !== undefined &&
      files.length !== options.expectedShards
    ) {
      throw new Error(
        `expected ${options.expectedShards} coverage shards, found ${files.length}`,
      );
    }
    const maps = files.map((file) => JSON.parse(readFileSync(file, "utf8")));
    const merged = mergeCoverageMaps(maps);
    const summary = buildCoverageSummary(merged);
    mkdirSync(options.outputDir, { recursive: true });
    writeFileSync(
      join(options.outputDir, "coverage-final.json"),
      `${JSON.stringify(merged)}\n`,
      "utf8",
    );
    writeFileSync(
      join(options.outputDir, "coverage-summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    );
    console.log(
      JSON.stringify({
        shardsMerged: files.length,
        filesCovered: Object.keys(merged).length,
        total: summary.total,
      }),
    );
  } catch (error) {
    console.error(
      `merge-coverage: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

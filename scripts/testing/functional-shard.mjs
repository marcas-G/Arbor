#!/usr/bin/env node
// Deterministic functional-lane sharding for CI.
//
// Inventory is read directly from tests/manifest.json (functionalVitest) so
// every configured functional test — including black-box capability suites
// like tests/capability/black-box/s1-s4-public-api.test.ts — is assigned to a
// shard with zero manifest drift.
//
// Sharding uses Longest Processing Time first (LPT) greedy bin-packing over
// measured durations in tests/ci-timings.json (falling back to a conservative
// default weight for newly added files). This eliminates the 3x+ shard skew
// observed with alphabetical round-robin sharding while remaining 100%
// deterministic.
//
// Usage: node scripts/testing/functional-shard.mjs <index> <total>
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_TIMING_WEIGHT_SECONDS = 30;
export const MAX_FUNCTIONAL_SHARDS = 10;
export const TARGET_FUNCTIONAL_SHARD_SECONDS = 450;

const toRepoRelative = (filePath, base = root) => {
  const normalizedBase = base.replaceAll("\\", "/").replace(/\/+$/, "");
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return normalized.startsWith(`${normalizedBase}/`)
    ? normalized.slice(normalizedBase.length + 1)
    : normalized;
};

export function loadFunctionalTimings(base = root) {
  const timingsPath = join(base, "tests/ci-timings.json");
  let raw;
  try {
    raw = readFileSync(timingsPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        defaultWeightSeconds: DEFAULT_TIMING_WEIGHT_SECONDS,
        files: {},
      };
    }
    throw error;
  }
  const parsed = JSON.parse(raw);
  return {
    defaultWeightSeconds:
      typeof parsed.defaultWeightSeconds === "number" &&
      parsed.defaultWeightSeconds > 0
        ? parsed.defaultWeightSeconds
        : DEFAULT_TIMING_WEIGHT_SECONDS,
    files: parsed.files && typeof parsed.files === "object" ? parsed.files : {},
  };
}

export function collectFunctionalShardFiles(base = root) {
  const manifestPath = join(base, "tests/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const files = manifest.groups?.functionalVitest ?? [];
  return [...new Set(files)].map((relPath) => join(base, relPath)).sort();
}

export function fileTimingWeight(filePath, timings, base = root) {
  const rel = toRepoRelative(filePath, base);
  const measured = timings?.files?.[rel];
  if (
    typeof measured === "number" &&
    Number.isFinite(measured) &&
    measured > 0
  ) {
    return measured;
  }
  return timings?.defaultWeightSeconds ?? DEFAULT_TIMING_WEIGHT_SECONDS;
}

export function computeFunctionalShardTotal(
  selectedFiles,
  timings = loadFunctionalTimings(),
  {
    scope = "selected",
    maxShards = MAX_FUNCTIONAL_SHARDS,
    targetSeconds = TARGET_FUNCTIONAL_SHARD_SECONDS,
    base = root,
  } = {},
) {
  if (!Array.isArray(selectedFiles) || selectedFiles.length === 0) return 0;
  if (scope === "full") {
    return Math.min(maxShards, selectedFiles.length);
  }
  const totalEstimatedSeconds = selectedFiles.reduce(
    (sum, file) => sum + fileTimingWeight(file, timings, base),
    0,
  );
  return Math.min(
    maxShards,
    Math.max(
      1,
      Math.min(
        selectedFiles.length,
        Math.ceil(totalEstimatedSeconds / targetSeconds),
      ),
    ),
  );
}

export function packShards(
  files,
  total,
  timings = loadFunctionalTimings(),
  base = root,
) {
  if (!Number.isInteger(total) || total < 1) {
    throw new Error(`total shards must be a positive integer; got ${total}`);
  }
  const bins = Array.from({ length: total }, (_, index) => ({
    index: index + 1,
    weightSeconds: 0,
    files: [],
  }));
  const weighted = files
    .map((file) => ({
      file,
      rel: toRepoRelative(file, base),
      weight: fileTimingWeight(file, timings, base),
    }))
    .sort((left, right) => {
      if (right.weight !== left.weight) return right.weight - left.weight;
      return left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0;
    });

  for (const item of weighted) {
    let target = bins[0];
    for (let i = 1; i < bins.length; i += 1) {
      if (bins[i].weightSeconds < target.weightSeconds) {
        target = bins[i];
      }
    }
    target.files.push(item.file);
    target.weightSeconds = Number(
      (target.weightSeconds + item.weight).toFixed(2),
    );
  }

  for (const bin of bins) {
    bin.files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  }
  return bins;
}

export function shardFiles(
  files,
  index,
  total,
  timings = loadFunctionalTimings(),
  base = root,
) {
  if (!Number.isInteger(index) || index < 1 || index > total) {
    throw new Error(`shard index must be 1..${total}; got ${index}`);
  }
  return packShards(files, total, timings, base)[index - 1].files;
}

function parseShardArgs(args) {
  const index = Number(args[0]);
  const total = Number(args[1]);
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    index < 1 ||
    total < 1 ||
    index > total
  ) {
    return null;
  }
  return { index, total };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const shard = parseShardArgs(process.argv.slice(2));
  if (!shard) {
    console.error("usage: functional-shard.mjs <index 1..total> <total>");
    process.exit(2);
  }
  const timings = loadFunctionalTimings();
  const all = collectFunctionalShardFiles();
  const bins = packShards(all, shard.total, timings);
  const mine = bins[shard.index - 1];
  console.log(mine.files.join("\n"));
  console.error(
    `shard ${shard.index}/${shard.total}: ${mine.files.length} of ${all.length} files (est. ${mine.weightSeconds}s)`,
  );
}

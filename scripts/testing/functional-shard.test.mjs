import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  collectFunctionalShardFiles,
  computeFunctionalShardTotal,
  loadFunctionalTimings,
  packShards,
  shardFiles,
} from "./functional-shard.mjs";

const manifest = JSON.parse(
  readFileSync(new URL("../../tests/manifest.json", import.meta.url), "utf8"),
);

test("collectFunctionalShardFiles matches manifest functionalVitest exactly", () => {
  const root = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
  const collected = collectFunctionalShardFiles()
    .map((path) => path.slice(root.length + 1))
    .sort();
  const expected = [...manifest.groups.functionalVitest].sort();
  assert.deepEqual(collected, expected);
  assert.ok(
    collected.includes("tests/capability/black-box/s1-s4-public-api.test.ts"),
  );
});

test("computeFunctionalShardTotal sizes shards dynamically from real timings", () => {
  const timings = loadFunctionalTimings();
  const smoke = [...new Set(manifest.groups.smoke)].sort();
  const smokeRisk = [
    ...new Set([...manifest.groups.smoke, ...manifest.groups.prCrashSentinels]),
  ].sort();
  const full = [...new Set(manifest.groups.functionalVitest)].sort();

  assert.equal(computeFunctionalShardTotal([], timings), 0);
  assert.equal(
    computeFunctionalShardTotal(smoke, timings, { scope: "smoke" }),
    1,
  );
  const riskShards = computeFunctionalShardTotal(smokeRisk, timings, {
    scope: "smoke+risk-selected",
  });
  assert.ok(
    riskShards >= 2 && riskShards <= 3,
    `expected 2-3 shards for smoke+risk-selected, got ${riskShards}`,
  );
  assert.equal(
    computeFunctionalShardTotal(full, timings, { scope: "full" }),
    10,
  );
});

test("LPT sharding covers every file exactly once and balances total weight tightly", () => {
  const timings = loadFunctionalTimings();
  const all = collectFunctionalShardFiles();
  const bins = packShards(all, 10, timings);
  assert.equal(bins.length, 10);

  const flattened = bins.flatMap((bin) => bin.files).sort();
  assert.deepEqual(flattened, [...all].sort());

  const weights = bins.map((bin) => bin.weightSeconds);
  const spread = Math.max(...weights) - Math.min(...weights);
  // Measured timings pack all 74+ files into 10 shards within < 40s spread.
  assert.ok(
    spread < 40,
    `expected tight LPT shard balance (<40s spread), got spread=${spread.toFixed(1)}s (${weights.join(", ")})`,
  );

  for (let index = 1; index <= 10; index += 1) {
    assert.deepEqual(
      shardFiles(all, index, 10, timings),
      bins[index - 1].files,
    );
  }
});

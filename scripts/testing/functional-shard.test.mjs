import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  collectFunctionalShardFiles,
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

test("LPT sharding covers every file exactly once and balances total weight tightly", () => {
  const timings = loadFunctionalTimings();
  const all = collectFunctionalShardFiles();
  const bins = packShards(all, 6, timings);
  assert.equal(bins.length, 6);

  const flattened = bins.flatMap((bin) => bin.files).sort();
  assert.deepEqual(flattened, [...all].sort());

  const weights = bins.map((bin) => bin.weightSeconds);
  const spread = Math.max(...weights) - Math.min(...weights);
  // Measured timings pack all 110 files into 6 shards within < 30s spread (vs > 1300s before).
  assert.ok(
    spread < 30,
    `expected tight LPT shard balance (<30s spread), got spread=${spread.toFixed(1)}s (${weights.join(", ")})`,
  );

  for (let index = 1; index <= 6; index += 1) {
    assert.deepEqual(shardFiles(all, index, 6, timings), bins[index - 1].files);
  }
});

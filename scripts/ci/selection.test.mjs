import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildCiPlan } from "./plan.mjs";
import { parseShardSpec, resolveSelectionFiles } from "./selection.mjs";

const selectionCli = new URL("./selection.mjs", import.meta.url).pathname;

test("parseShardSpec validates 1-based index/total pairs", () => {
  assert.deepEqual(parseShardSpec("1/4"), { index: 1, total: 4 });
  assert.deepEqual(parseShardSpec("4/4"), { index: 4, total: 4 });
  for (const invalid of ["0/4", "5/4", "1/0", "abc", "1/2/3", ""]) {
    assert.throws(() => parseShardSpec(invalid), /invalid --shard/, invalid);
  }
});

test("resolveSelectionFiles supports core --files-only with and without --shard", () => {
  const plan = buildCiPlan(["apps/single-workspace/src/runtime/scheduler.ts"]);
  assert.equal(plan.selection.core.scope, "selected");
  assert.ok(plan.selection.core.files.length > 0);

  const all = resolveSelectionFiles(plan, "core");
  assert.deepEqual(all, plan.selection.core.files);

  const total = plan.selection.core.shardTotal;
  assert.ok(total >= 2 && total <= 3, `expected 2-3 core shards, got ${total}`);
  const combined = [];
  for (let i = 1; i <= total; i += 1) {
    const part = resolveSelectionFiles(plan, "core", {
      shard: `${i}/${total}`,
    });
    assert.ok(part.length > 0, `shard ${i}/${total} must be non-empty`);
    combined.push(...part);
  }
  assert.equal(combined.length, all.length);
  assert.deepEqual(combined.sort(), [...all].sort());
});

test("resolveSelectionFiles supports dynamic functional shard totals", () => {
  const smokePlan = buildCiPlan(["packages/domain/src/work.ts"]);
  assert.equal(smokePlan.selection.functional.shardTotal, 1);
  const smokeFiles = resolveSelectionFiles(smokePlan, "functional", {
    shard: "1/1",
  });
  assert.deepEqual(smokeFiles, smokePlan.selection.functional.files);

  const riskPlan = buildCiPlan([
    "apps/single-workspace/src/runtime/scheduler.ts",
  ]);
  const riskTotal = riskPlan.selection.functional.shardTotal;
  assert.ok(riskTotal >= 2 && riskTotal <= 3, `got ${riskTotal}`);
  const combined = [];
  for (let i = 1; i <= riskTotal; i += 1) {
    const part = resolveSelectionFiles(riskPlan, "functional", {
      shard: `${i}/${riskTotal}`,
    });
    assert.ok(part.length > 0, `shard ${i}/${riskTotal} must be non-empty`);
    combined.push(...part);
  }
  assert.deepEqual(
    combined.sort(),
    [...riskPlan.selection.functional.files].sort(),
  );
});

test("selection.mjs CLI emits selected core and functional files cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-selection-test-"));
  try {
    const planPath = join(dir, "ci-plan.json");
    const plan = buildCiPlan(["packages/domain/src/work.ts"]);
    writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");

    const coreRes = spawnSync(
      process.execPath,
      [
        selectionCli,
        "--plan",
        planPath,
        "--lane",
        "core",
        "--shard",
        "1/1",
        "--files-only",
      ],
      { encoding: "utf8" },
    );
    assert.equal(coreRes.status, 0, coreRes.stderr);
    const coreLines = coreRes.stdout.trim().split("\n").filter(Boolean);
    assert.deepEqual(coreLines, plan.selection.core.files);

    const fnRes = spawnSync(
      process.execPath,
      [
        selectionCli,
        "--plan",
        planPath,
        "--lane",
        "functional",
        "--shard",
        "1/1",
        "--files-only",
      ],
      { encoding: "utf8" },
    );
    assert.equal(fnRes.status, 0, fnRes.stderr);
    const fnLines = fnRes.stdout.trim().split("\n").filter(Boolean);
    assert.deepEqual(fnLines, plan.selection.functional.files);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

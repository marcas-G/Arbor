import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { collectFunctionalShardFiles } from "../testing/functional-shard.mjs";
import {
  buildCiPlan,
  checkSummaryMarkdown,
  FUNCTIONAL_SHARD_TOTAL,
  generatePlan,
  githubOutputsFromPlan,
  POLICY,
  planSummaryMarkdown,
  policyDigest,
  resolveComparisonBase,
  shardSummaryMarkdown,
  UNIT_SHARD_TOTAL,
} from "./plan.mjs";

const manifest = JSON.parse(
  readFileSync(new URL("../../tests/manifest.json", import.meta.url), "utf8"),
);
const smokeFiles = [...new Set(manifest.groups.smoke)].sort();
const smokeAndPrSentinels = [
  ...new Set([...manifest.groups.smoke, ...manifest.groups.prCrashSentinels]),
].sort();
const root = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const inventory = collectFunctionalShardFiles().map((path) =>
  path.slice(root.length + 1),
);

test("policy digest binds the policy version via sha256", () => {
  const digest = policyDigest();
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(policyDigest(), digest);
  const mutated = structuredClone(POLICY);
  mutated.buckets.find((b) => b.name === "docs-only").all.push("examples/**");
  assert.notEqual(policyDigest(mutated), digest);
});

test("full mode overrides active selection for push-to-master and full-ci", () => {
  const plan = buildCiPlan(["docs/engineering/ci-architecture.md"], {
    mode: "full",
    baseSha: "1111111111111111111111111111111111111111",
    sourceSha: "2222222222222222222222222222222222222222",
  });
  assert.equal(plan.mode, "full");
  assert.equal(plan.classification, "full-override");
  assert.equal(plan.static.profile, "full");
  assert.equal(plan.static.runAudit, true);
  assert.equal(plan.selection.core.scope, "full");
  assert.equal(plan.selection.core.shardTotal, UNIT_SHARD_TOTAL);
  assert.equal(plan.selection.functional.scope, "full");
  assert.equal(plan.selection.functional.shardTotal, FUNCTIONAL_SHARD_TOTAL);
  assert.equal(plan.selection.functionalUi.scope, "full");
  assert.equal(plan.requiredChecks.unit.required, true);
  assert.equal(plan.requiredChecks.web.required, true);
  assert.equal(plan.requiredChecks.functional.required, true);
  assert.equal(
    plan.requiredChecks.functional.shards.length,
    FUNCTIONAL_SHARD_TOTAL,
  );
  assert.equal(plan.requiredChecks["functional-ui"].required, true);
  assert.equal(plan.requiredChecks.health.required, true);
  assert.deepEqual(plan.audit.wouldSkipChecks, []);
  assert.deepEqual(plan.audit.wouldSkipFunctionalFiles, []);

  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.mode, "full");
  assert.equal(outputs.static_profile, "full");
  assert.equal(outputs.run_audit, "true");
  assert.equal(outputs.run_health, "true");
  assert.equal(outputs.collect_coverage, "true");
  assert.equal(outputs.coverage_mode, "full");
  assert.equal(outputs.unit_shards_json, "[1,2,3,4]");
  assert.equal(outputs.unit_shard_total, "4");
  assert.equal(outputs.functional_shard_total, "10");
  assert.equal(outputs.run_build, "true");
  assert.equal(outputs.build_web, "true");
  assert.equal(outputs.base_sha, "1111111111111111111111111111111111111111");
});

test("L0 docs-only PR plans docs static profile only with build, tests, and health skipped", () => {
  const plan = buildCiPlan([
    "docs/engineering/ci-architecture.md",
    "README.md",
    ".github/pull_request_template.md",
    ".gitignore",
  ]);
  assert.equal(plan.status, "ok");
  assert.equal(plan.classification, "docs-only");
  assert.deepEqual(plan.riskTags, ["docs-only"]);
  assert.equal(plan.static.profile, "docs");
  assert.equal(plan.static.runAudit, false);
  assert.equal(plan.build.required, false);
  assert.equal(plan.selection.core.scope, "none");
  assert.equal(plan.selection.core.shardTotal, 0);
  assert.equal(plan.selection.functional.scope, "none");
  assert.equal(plan.selection.functional.shardTotal, 0);
  assert.equal(plan.selection.functionalUi.scope, "none");
  assert.deepEqual(plan.selection.functional.files, []);
  assert.equal(plan.requiredChecks.static.required, true);
  assert.equal(plan.requiredChecks.unit.required, false);
  assert.equal(plan.requiredChecks.web.required, false);
  assert.equal(plan.requiredChecks.functional.required, false);
  assert.deepEqual(plan.requiredChecks.functional.shards, []);
  assert.equal(plan.requiredChecks["functional-ui"].required, false);
  assert.equal(plan.requiredChecks.health.required, false);
  assert.deepEqual(plan.audit.wouldSkipChecks.sort(), [
    "functional",
    "functional-ui",
    "health",
    "unit",
    "web",
  ]);
  assert.deepEqual(plan.audit.wouldSkipFunctionalFiles, [...inventory].sort());
  assert.equal(plan.mode, "active");

  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.static_profile, "docs");
  assert.equal(outputs.run_audit, "false");
  assert.equal(outputs.run_health, "false");
  assert.equal(outputs.run_build, "false");
  assert.equal(outputs.run_unit, "false");
  assert.equal(outputs.unit_shard_total, "0");
  assert.equal(outputs.run_functional, "false");
  assert.equal(outputs.functional_shard_total, "0");
  assert.equal(outputs.required_shards_json, "[]");
  assert.equal(outputs.coverage_mode, "not-run");
});

test("scripts/governance PR runs static-only with build, unit, functional, and health skipped", () => {
  const plan = buildCiPlan(["scripts/governance/check-doc-links.mjs"]);
  assert.equal(plan.classification, "scripts-static");
  assert.equal(plan.static.profile, "full");
  assert.equal(plan.build.required, false);
  assert.equal(plan.selection.core.scope, "none");
  assert.equal(plan.selection.functional.scope, "none");
  assert.equal(plan.requiredChecks.unit.required, false);
  assert.equal(plan.requiredChecks.functional.required, false);
  assert.equal(plan.requiredChecks.web.required, false);
  assert.equal(plan.requiredChecks.health.required, false);

  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.static_profile, "full");
  assert.equal(outputs.run_build, "false");
  assert.equal(outputs.run_unit, "false");
  assert.equal(outputs.run_functional, "false");
  assert.equal(outputs.run_health, "false");
});

test("packages/domain PR plans selected unit (1 shard) plus functional smoke (1 shard)", () => {
  const plan = buildCiPlan(["packages/domain/src/work.ts"]);
  assert.equal(plan.classification, "domain");
  assert.equal(plan.static.profile, "full");
  assert.equal(plan.selection.core.scope, "selected");
  assert.ok(plan.selection.core.files.length > 0);
  assert.ok(
    plan.selection.core.files.every(
      (f) =>
        f.startsWith("packages/domain/test/") ||
        f.startsWith("tests/unit/domain/"),
    ),
  );
  assert.equal(plan.selection.core.shardTotal, 1);
  assert.equal(plan.selection.functional.scope, "smoke");
  assert.deepEqual(plan.selection.functional.files, smokeFiles);
  assert.equal(plan.selection.functional.shardTotal, 1);
  assert.deepEqual(plan.requiredChecks.functional.shards, [1]);
  assert.equal(plan.requiredChecks.web.required, false);
  assert.equal(plan.requiredChecks["functional-ui"].required, false);
  assert.equal(plan.requiredChecks.health.required, false);

  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.unit_scope, "selected");
  assert.equal(outputs.unit_shard_total, "1");
  assert.equal(outputs.unit_shards_json, "[1]");
  assert.equal(outputs.functional_shard_total, "1");
  assert.equal(outputs.required_shards_json, "[1]");
  assert.equal(outputs.collect_coverage, "false");
  assert.equal(outputs.run_health, "false");
});

test("apps/single-workspace/src/runtime PR plans selected unit (1-2 shards) + smoke+risk-selected (2-3 shards) + health false", () => {
  const plan = buildCiPlan([
    "apps/single-workspace/src/runtime/scheduler.ts",
    "apps/single-workspace/src/composition.ts",
  ]);
  assert.equal(plan.classification, "single-workspace");
  assert.equal(plan.selection.core.scope, "selected");
  assert.ok(plan.selection.core.files.length > 0);
  assert.ok(
    plan.selection.core.files.every((f) =>
      f.startsWith("apps/single-workspace/test/"),
    ),
  );
  assert.ok(
    plan.selection.core.shardTotal >= 1 && plan.selection.core.shardTotal <= 2,
    `expected 1-2 unit shards, got ${plan.selection.core.shardTotal}`,
  );
  assert.equal(plan.selection.functional.scope, "smoke+risk-selected");
  assert.deepEqual(plan.selection.functional.files, smokeAndPrSentinels);
  assert.ok(
    plan.selection.functional.shardTotal >= 2 &&
      plan.selection.functional.shardTotal <= 3,
    `expected 2-3 functional shards, got ${plan.selection.functional.shardTotal}`,
  );
  assert.equal(plan.requiredChecks.web.required, false);
  assert.equal(plan.requiredChecks["functional-ui"].required, false);
  assert.equal(plan.requiredChecks.health.required, false);

  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.run_health, "false");
  assert.equal(outputs.run_web, "false");
  assert.equal(outputs.collect_coverage, "false");
  assert.equal(
    outputs.functional_shard_total,
    String(plan.selection.functional.shardTotal),
  );
});

test("apps/single-workspace transport API change enables web and functional-ui without forcing 10 functional shards", () => {
  const plan = buildCiPlan([
    "apps/single-workspace/src/transport/v1-routes.ts",
  ]);
  assert.equal(plan.classification, "single-workspace-transport");
  assert.equal(plan.selection.core.scope, "selected");
  assert.equal(plan.selection.functional.scope, "smoke+risk-selected");
  assert.ok(
    plan.selection.functional.shardTotal >= 2 &&
      plan.selection.functional.shardTotal <= 3,
    `expected 2-3 functional shards, got ${plan.selection.functional.shardTotal}`,
  );
  assert.equal(plan.requiredChecks.web.required, true);
  assert.equal(plan.requiredChecks["functional-ui"].required, true);
  assert.equal(plan.requiredChecks.health.required, false);
});

test("agent-runtime change plans selected unit plus dynamic PR crash-sentinel shards", () => {
  const plan = buildCiPlan(["packages/agent-runtime/src/agent-loop-driver.ts"]);
  assert.equal(plan.classification, "runtime");
  assert.ok(plan.riskTags.includes("shared-runtime"));
  assert.equal(plan.selection.core.scope, "selected");
  assert.ok(
    plan.selection.core.files.some((f) =>
      f.startsWith("packages/agent-runtime/test/"),
    ),
  );
  assert.ok(
    plan.selection.core.files.some((f) =>
      f.startsWith("packages/execution-runtime/test/"),
    ),
  );
  assert.equal(plan.selection.functional.scope, "smoke+risk-selected");
  assert.deepEqual(plan.selection.functional.suites, [
    "smoke",
    "prCrashSentinels",
  ]);
  assert.deepEqual(plan.selection.functional.files, smokeAndPrSentinels);
  assert.ok(
    plan.selection.functional.shardTotal >= 2 &&
      plan.selection.functional.shardTotal <= 3,
    `expected 2-3 functional shards, got ${plan.selection.functional.shardTotal}`,
  );
  assert.equal(plan.selection.functionalUi.scope, "none");
  assert.equal(plan.requiredChecks.unit.required, true);
  assert.equal(plan.requiredChecks.functional.required, true);
  assert.equal(plan.requiredChecks["functional-ui"].required, false);
  assert.equal(plan.requiredChecks.health.required, false);
  assert.deepEqual(
    plan.audit.wouldSkipFunctionalFiles,
    inventory.filter((path) => !smokeAndPrSentinels.includes(path)).sort(),
  );
  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.collect_coverage, "false");
  assert.equal(outputs.coverage_mode, "focused");
});

test("execution-runtime change with docs riders stays in runtime bucket", () => {
  const withDocs = buildCiPlan([
    "docs/engineering/test-effectiveness.md",
    "./packages/execution-runtime/src/admission.ts",
  ]);
  assert.equal(withDocs.classification, "runtime");
  assert.equal(withDocs.selection.core.scope, "selected");
  assert.equal(withDocs.selection.functional.scope, "smoke+risk-selected");
  assert.deepEqual(withDocs.changedPaths, [
    "docs/engineering/test-effectiveness.md",
    "packages/execution-runtime/src/admission.ts",
  ]);
});

test("web change plans web and browser UI only, with no backend unit or functional", () => {
  const plan = buildCiPlan(["apps/web/src/pages/work.tsx"]);
  assert.equal(plan.classification, "web");
  assert.equal(plan.selection.core.scope, "none");
  assert.equal(plan.selection.functional.scope, "none");
  assert.equal(plan.selection.functionalUi.scope, "full");
  assert.equal(plan.requiredChecks.web.required, true);
  assert.equal(plan.requiredChecks["functional-ui"].required, true);
  assert.equal(plan.requiredChecks.unit.required, false);
  assert.equal(plan.requiredChecks.health.required, false);
});

test("packages/ports gracefully falls back to full unit (>40% dependents) while keeping smoke+risk-selected", () => {
  const plan = buildCiPlan(["packages/ports/src/provider.ts"]);
  assert.equal(plan.classification, "ports");
  assert.equal(plan.selection.core.scope, "full");
  assert.match(plan.selection.core.fallbackReason, /^exceeded-threshold:/);
  assert.equal(plan.selection.core.shardTotal, UNIT_SHARD_TOTAL);
  assert.equal(plan.selection.functional.scope, "smoke+risk-selected");
  assert.ok(
    plan.selection.functional.shardTotal >= 2 &&
      plan.selection.functional.shardTotal <= 3,
    `expected 2-3 functional shards, got ${plan.selection.functional.shardTotal}`,
  );
  assert.equal(plan.requiredChecks.web.required, false);
  assert.equal(plan.requiredChecks.health.required, false);
});

test("provider changes run selected unit (1-2 shards) plus functional smoke (1 shard)", () => {
  const plan = buildCiPlan([
    "packages/provider-runtime/src/policy.ts",
    "docs/engineering/provider-boundaries.md",
    "tests/fixtures/provider-qualification/dep-env/qualification.json",
  ]);
  assert.equal(plan.classification, "provider");
  assert.equal(plan.selection.core.scope, "selected");
  assert.equal(plan.selection.core.shardTotal, 1);
  assert.equal(plan.selection.functional.scope, "smoke");
  assert.deepEqual(plan.selection.functional.files, smokeFiles);
  assert.equal(plan.selection.functional.shardTotal, 1);
  assert.equal(plan.selection.functionalUi.scope, "none");
  assert.equal(plan.requiredChecks.web.required, false);
  assert.equal(plan.requiredChecks.health.required, false);
});

test("contracts and multi-area PRs compose the union of their buckets", () => {
  const contracts = buildCiPlan(["packages/api-contracts/src/views.ts"]);
  assert.equal(contracts.classification, "contracts");
  assert.equal(contracts.selection.core.scope, "selected");
  assert.equal(contracts.selection.functional.scope, "smoke");
  assert.equal(contracts.selection.functional.shardTotal, 1);
  assert.equal(contracts.requiredChecks.web.required, true);
  assert.equal(contracts.requiredChecks["functional-ui"].required, true);

  const mixed = buildCiPlan([
    "packages/domain/src/work.ts",
    "packages/application/src/work-service.ts",
    "apps/web/src/pages/work.tsx",
  ]);
  assert.equal(mixed.classification, "mixed:application+domain+web");
  assert.equal(mixed.selection.core.scope, "selected");
  assert.equal(mixed.selection.functional.scope, "smoke+risk-selected");
  assert.equal(mixed.selection.functionalUi.scope, "full");
  assert.equal(mixed.requiredChecks.web.required, true);
  assert.equal(mixed.requiredChecks.health.required, false);
});

test("L2 triggers (lockfile, migration, ci-core) plan 4 unit, 10 functional, health true", () => {
  const lockfile = buildCiPlan(["docs/notes.md", "pnpm-lock.yaml"]);
  assert.equal(lockfile.classification, "lockfile");
  assert.equal(lockfile.static.runAudit, true);
  assert.equal(lockfile.selection.core.scope, "full");
  assert.equal(lockfile.selection.core.shardTotal, 4);
  assert.equal(lockfile.selection.functional.scope, "full");
  assert.equal(lockfile.selection.functional.shardTotal, 10);
  assert.equal(lockfile.selection.functionalUi.scope, "full");
  assert.equal(lockfile.requiredChecks.web.required, true);
  assert.equal(lockfile.requiredChecks.health.required, true);
  assert.deepEqual(lockfile.audit.wouldSkipFunctionalFiles, []);
  assert.deepEqual(lockfile.audit.wouldSkipChecks, []);
  assert.equal(
    lockfile.selection.functional.files.length,
    Object.values(lockfile.selection.functional.shards).reduce(
      (sum, shard) => sum + shard.total,
      0,
    ),
  );

  const migration = buildCiPlan([
    "adapters/persistence-sqlite/src/migrations/0060_add_index.ts",
  ]);
  assert.equal(migration.classification, "schema-migration");
  assert.equal(migration.selection.core.shardTotal, 4);
  assert.equal(migration.selection.functional.shardTotal, 10);
  assert.equal(migration.requiredChecks.health.required, true);

  const ciCore = buildCiPlan([
    ".github/workflows/ci.yml",
    "scripts/ci/plan.mjs",
    "scripts/ci/merge-gate.mjs",
  ]);
  assert.equal(ciCore.classification, "ci-core");
  assert.equal(ciCore.static.workflowsChanged, true);
  assert.equal(ciCore.selection.core.shardTotal, 4);
  assert.equal(ciCore.selection.functional.shardTotal, 10);
  assert.equal(ciCore.requiredChecks.health.required, true);
});

test("unclassifiable diffs fall back to conservative L2 full selection", () => {
  for (const paths of [["vendor/generated/opaque-output.bin"], []]) {
    const plan = buildCiPlan(paths);
    assert.equal(plan.classification, "unclassified", JSON.stringify(paths));
    assert.equal(plan.selection.core.scope, "full");
    assert.equal(plan.selection.functional.scope, "full");
    assert.equal(plan.selection.functional.shardTotal, 10);
    assert.equal(plan.selection.functionalUi.scope, "full");
    assert.equal(plan.requiredChecks.health.required, true);
    assert.deepEqual(plan.audit.wouldSkipFunctionalFiles, []);
  }

  const unknown = buildCiPlan(["vendor/generated/opaque-output.bin"]);
  assert.deepEqual(unknown.unknownPaths, [
    "vendor/generated/opaque-output.bin",
  ]);
});

test("impact-map risk tags escalate within the bucket, never below it", () => {
  const schema = buildCiPlan([
    "packages/execution-runtime/src/migrations/0052.ts",
  ]);
  assert.equal(schema.classification, "runtime");
  assert.ok(schema.riskTags.includes("schema"));
  assert.equal(schema.selection.core.scope, "full");
  assert.equal(schema.selection.functional.scope, "full");
  assert.equal(schema.selection.functional.shardTotal, 10);
  assert.equal(schema.selection.functionalUi.scope, "full");
  assert.equal(schema.requiredChecks.health.required, true);

  const permissions = buildCiPlan(["packages/domain/src/permission-policy.ts"]);
  assert.ok(permissions.riskTags.includes("permissions"));
  assert.equal(permissions.selection.core.scope, "selected");
  assert.equal(permissions.selection.functional.scope, "smoke+risk-selected");
  assert.ok(
    permissions.selection.functional.shardTotal >= 2 &&
      permissions.selection.functional.shardTotal <= 3,
    `expected 2-3 functional shards, got ${permissions.selection.functional.shardTotal}`,
  );
  assert.equal(permissions.selection.functionalUi.scope, "full");

  const plain = buildCiPlan(["packages/agent-runtime/src/model-decision.ts"]);
  assert.equal(plain.selection.functionalUi.scope, "none");
});

test("shard accounting uses dynamic shardTotal with zero notInShardWalk", () => {
  const plan = buildCiPlan(["packages/agent-runtime/src/agent-loop-driver.ts"]);
  const shardTotal = plan.selection.functional.shardTotal;
  assert.ok(
    shardTotal >= 2 && shardTotal <= 3,
    `expected 2-3 functional shards, got ${shardTotal}`,
  );
  const shards = plan.selection.functional.shards;
  assert.deepEqual(
    Object.keys(shards),
    Array.from({ length: shardTotal }, (_, i) => String(i + 1)),
  );
  const selectedInShards = Object.values(shards).reduce(
    (sum, shard) => sum + shard.selected,
    0,
  );
  const totalInShards = Object.values(shards).reduce(
    (sum, shard) => sum + shard.total,
    0,
  );
  assert.equal(selectedInShards, smokeAndPrSentinels.length);
  assert.equal(
    totalInShards,
    selectedInShards + plan.audit.wouldSkipFunctionalFiles.length,
  );
  assert.equal(plan.requiredChecks.functional.shards.length, shardTotal);
  assert.deepEqual(plan.selection.functional.notInShardWalk, []);
  assert.ok(
    inventory.includes("tests/capability/black-box/s1-s4-public-api.test.ts"),
  );
});

test("active summaries report dynamic shard counts and skipped lanes", () => {
  const plan = buildCiPlan(
    ["packages/agent-runtime/src/agent-loop-driver.ts"],
    {
      sourceSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
  );
  const overall = planSummaryMarkdown(plan);
  assert.match(overall, /## Arbor CI plan/);
  assert.match(overall, /smoke\+risk-selected/);
  assert.match(overall, /policy digest/i);
  assert.match(overall, /Static profile/);

  const shardTotal = plan.selection.functional.shardTotal;
  const shard = shardSummaryMarkdown(plan, 2, shardTotal);
  assert.match(shard, new RegExp(`functional shard 2/${shardTotal}`));
  assert.match(shard, /this shard runs the selected files/i);
  assert.match(shard, /selected files for this shard: \*\*\d+\*\*/i);

  const ui = checkSummaryMarkdown(plan, "functional-ui");
  assert.match(ui, /functional-ui/);
  assert.match(ui, /required by selection: \*\*no\*\*/i);

  const docsPlan = buildCiPlan(["docs/engineering/README.md"]);
  const docsShard = shardSummaryMarkdown(docsPlan, 1, 1);
  assert.match(
    docsShard,
    /selection does not require any functional file for this shard/i,
  );
});

test("L3 push: master impact mode runs L0 fast path for docs-only merges with collect_coverage false", () => {
  const plan = buildCiPlan(["README.md", "docs/CURRENT_STATE.md"], {
    mode: "impact",
    baseSha: "1111111111111111111111111111111111111111",
    sourceSha: "2222222222222222222222222222222222222222",
  });
  assert.equal(plan.mode, "impact");
  assert.equal(plan.classification, "docs-only");
  assert.equal(plan.static.profile, "docs");
  assert.equal(plan.build.required, false);
  assert.equal(plan.requiredChecks.unit.required, false);
  assert.equal(plan.requiredChecks.functional.required, false);
  assert.equal(plan.requiredChecks.web.required, false);
  assert.equal(plan.requiredChecks["functional-ui"].required, false);
  assert.equal(plan.requiredChecks.health.required, false);
  assert.equal(plan.coverage.collect, false);

  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.mode, "impact");
  assert.equal(outputs.static_profile, "docs");
  assert.equal(outputs.run_build, "false");
  assert.equal(outputs.run_unit, "false");
  assert.equal(outputs.run_functional, "false");
  assert.equal(outputs.run_health, "false");
  assert.equal(outputs.collect_coverage, "false");
  assert.equal(outputs.coverage_mode, "not-run");
});

test("L3 impact mode keeps collect_coverage false even on L2 full unit while explicit collectCoverage overrides cleanly", () => {
  const impactL2 = buildCiPlan(["pnpm-lock.yaml"], { mode: "impact" });
  assert.equal(impactL2.mode, "impact");
  assert.equal(impactL2.classification, "lockfile");
  assert.equal(impactL2.selection.core.scope, "full");
  assert.equal(impactL2.requiredChecks.health.required, true);
  assert.equal(impactL2.coverage.collect, false);
  const impactOutputs = githubOutputsFromPlan(impactL2);
  assert.equal(impactOutputs.collect_coverage, "false");
  assert.equal(impactOutputs.coverage_mode, "focused");

  const fullNoCoverage = buildCiPlan(["docs/CURRENT_STATE.md"], {
    mode: "full",
    collectCoverage: false,
  });
  const fullNoCovOutputs = githubOutputsFromPlan(fullNoCoverage);
  assert.equal(fullNoCovOutputs.mode, "full");
  assert.equal(fullNoCovOutputs.collect_coverage, "false");
  assert.equal(fullNoCovOutputs.coverage_mode, "focused");

  const impactWithCoverage = buildCiPlan(["pnpm-lock.yaml"], {
    mode: "impact",
    collectCoverage: true,
  });
  const impactWithCovOutputs = githubOutputsFromPlan(impactWithCoverage);
  assert.equal(impactWithCovOutputs.collect_coverage, "true");
  assert.equal(impactWithCovOutputs.coverage_mode, "full");
});

test("resolveComparisonBase and generatePlan handle push before..sha, zero-SHA fallback, unreachable base, and root commit", () => {
  const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const PARENT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const BEFORE = "cccccccccccccccccccccccccccccccccccccccc";
  const ZERO = "0000000000000000000000000000000000000000";

  const makeGit =
    ({
      reachable = new Set([HEAD, PARENT, BEFORE]),
      diffFiles = ["README.md"],
    }) =>
    (args) => {
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        const ref = args[2].replace(/\^\{commit\}$/, "");
        if (ref === "HEAD" || ref === HEAD) return [HEAD];
        if (ref === `${HEAD}~1`) {
          if (reachable.has(PARENT)) return [PARENT];
          throw new Error("no parent");
        }
        if (reachable.has(ref)) return [ref];
        throw new Error(`bad object ${ref}`);
      }
      if (args[0] === "diff") {
        return diffFiles;
      }
      throw new Error(`unexpected git args: ${args.join(" ")}`);
    };

  // Normal push: before..sha resolves directly.
  const direct = resolveComparisonBase(BEFORE, HEAD, { runGitFn: makeGit({}) });
  assert.deepEqual(direct, { baseSha: BEFORE, headSha: HEAD, fallback: null });

  // Zero-SHA push falls back to HEAD~1..HEAD and still takes L0 docs-only path.
  const zeroResolved = resolveComparisonBase(ZERO, HEAD, {
    runGitFn: makeGit({}),
  });
  assert.deepEqual(zeroResolved, {
    baseSha: PARENT,
    headSha: HEAD,
    fallback: "head-parent",
  });
  const zeroPlan = generatePlan(
    { changed: [], base: ZERO, head: HEAD, mode: "impact" },
    { runGitFn: makeGit({ diffFiles: ["README.md", "docs/ARCHITECTURE.md"] }) },
  );
  assert.equal(zeroPlan.mode, "impact");
  assert.equal(zeroPlan.baseSha, PARENT);
  assert.equal(zeroPlan.sourceSha, HEAD);
  assert.equal(zeroPlan.classification, "docs-only");
  assert.equal(zeroPlan.static.profile, "docs");
  assert.equal(zeroPlan.build.required, false);

  // Unreachable before commit falls back to HEAD~1..HEAD.
  const unreachable = resolveComparisonBase(
    "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    HEAD,
    { runGitFn: makeGit({}) },
  );
  assert.deepEqual(unreachable, {
    baseSha: PARENT,
    headSha: HEAD,
    fallback: "head-parent",
  });

  // Unresolvable base (root commit with no HEAD~1): impact mode throws so CLI
  // emits conservative full fallback; full mode succeeds cleanly.
  const rootGit = makeGit({ reachable: new Set([HEAD]) });
  assert.throws(
    () =>
      generatePlan(
        { changed: [], base: ZERO, head: HEAD, mode: "impact" },
        { runGitFn: rootGit },
      ),
    /unable to resolve comparison base/,
  );
  const rootFull = generatePlan(
    { changed: [], base: ZERO, head: HEAD, mode: "full" },
    { runGitFn: rootGit },
  );
  assert.equal(rootFull.mode, "full");
  assert.equal(rootFull.baseSha, HEAD);
  assert.equal(rootFull.requiredChecks.unit.required, true);
});

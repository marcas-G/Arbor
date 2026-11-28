import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { collectFunctionalShardFiles } from "../testing/functional-shard.mjs";
import {
  buildCiPlan,
  checkSummaryMarkdown,
  FUNCTIONAL_SHARD_TOTAL,
  githubOutputsFromPlan,
  POLICY,
  planSummaryMarkdown,
  policyDigest,
  shardSummaryMarkdown,
} from "./plan.mjs";

const manifest = JSON.parse(
  readFileSync(new URL("../../tests/manifest.json", import.meta.url), "utf8"),
);
const smokeFiles = [...new Set(manifest.groups.smoke)].sort();
const smokeAndSentinels = [
  ...new Set([...manifest.groups.smoke, ...manifest.groups.crashSentinels]),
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
  mutated.buckets[1].all.push("examples/**");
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
  assert.equal(plan.selection.core.scope, "full");
  assert.equal(plan.selection.functional.scope, "full");
  assert.equal(plan.selection.functionalUi.scope, "full");
  assert.equal(plan.requiredChecks.unit.required, true);
  assert.equal(plan.requiredChecks.web.required, true);
  assert.equal(plan.requiredChecks.functional.required, true);
  assert.equal(
    plan.requiredChecks.functional.shards.length,
    FUNCTIONAL_SHARD_TOTAL,
  );
  assert.equal(plan.requiredChecks["functional-ui"].required, true);
  assert.deepEqual(plan.audit.wouldSkipChecks, []);
  assert.deepEqual(plan.audit.wouldSkipFunctionalFiles, []);

  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.mode, "full");
  assert.equal(outputs.collect_coverage, "true");
  assert.equal(outputs.coverage_mode, "full");
  assert.equal(outputs.unit_shards_json, "[1,2,3]");
  assert.equal(outputs.unit_shard_total, "3");
  assert.equal(outputs.run_build, "true");
  assert.equal(outputs.build_web, "true");
  assert.equal(outputs.base_sha, "1111111111111111111111111111111111111111");
});

test("pure documentation diff plans the static lane only", () => {
  const plan = buildCiPlan([
    "docs/engineering/ci-architecture.md",
    "README.md",
  ]);
  assert.equal(plan.status, "ok");
  assert.equal(plan.classification, "docs-only");
  assert.deepEqual(plan.riskTags, ["docs-only"]);
  assert.equal(plan.selection.core.scope, "none");
  assert.equal(plan.selection.functional.scope, "none");
  assert.equal(plan.selection.functionalUi.scope, "none");
  assert.deepEqual(plan.selection.functional.files, []);
  assert.equal(plan.requiredChecks.static.required, true);
  assert.equal(plan.requiredChecks.unit.required, false);
  assert.equal(plan.requiredChecks.web.required, false);
  assert.equal(plan.requiredChecks.functional.required, false);
  assert.deepEqual(plan.requiredChecks.functional.shards, []);
  assert.equal(plan.requiredChecks["functional-ui"].required, false);
  assert.equal(plan.requiredChecks.health.required, true);
  assert.deepEqual(plan.audit.wouldSkipChecks.sort(), [
    "functional",
    "functional-ui",
    "unit",
    "web",
  ]);
  assert.deepEqual(plan.audit.wouldSkipFunctionalFiles, [...inventory].sort());
  assert.equal(plan.mode, "active");

  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.run_build, "false");
  assert.equal(outputs.run_unit, "false");
  assert.equal(outputs.run_functional, "false");
  assert.equal(outputs.required_shards_json, "[]");
  assert.equal(outputs.coverage_mode, "not-run");
});

test("agent-runtime change plans core full plus the crash-sentinel family", () => {
  const plan = buildCiPlan(["packages/agent-runtime/src/agent-loop-driver.ts"]);
  assert.equal(plan.classification, "runtime");
  assert.ok(plan.riskTags.includes("shared-runtime"));
  assert.equal(plan.selection.core.scope, "full");
  assert.equal(plan.selection.functional.scope, "smoke+risk-selected");
  assert.deepEqual(plan.selection.functional.suites, [
    "smoke",
    "crashSentinels",
  ]);
  assert.deepEqual(plan.selection.functional.files, smokeAndSentinels);
  assert.equal(plan.selection.functionalUi.scope, "none");
  assert.equal(plan.requiredChecks.unit.required, true);
  assert.equal(plan.requiredChecks.functional.required, true);
  assert.equal(plan.requiredChecks["functional-ui"].required, false);
  assert.deepEqual(
    plan.audit.wouldSkipFunctionalFiles,
    inventory.filter((path) => !smokeAndSentinels.includes(path)).sort(),
  );
  // Active PRs skip V8 coverage instrumentation overhead while keeping full unit runs.
  const outputs = githubOutputsFromPlan(plan);
  assert.equal(outputs.collect_coverage, "false");
  assert.equal(outputs.coverage_mode, "focused");
});

test("execution-runtime change and documentation riders stay in the runtime bucket", () => {
  const executionOnly = buildCiPlan([
    "packages/execution-runtime/src/commands/registry.ts",
  ]);
  assert.equal(executionOnly.classification, "runtime");
  assert.equal(executionOnly.selection.functional.scope, "smoke+risk-selected");

  const withDocs = buildCiPlan([
    "docs/engineering/test-effectiveness.md",
    "./packages/execution-runtime/src/admission.ts",
  ]);
  assert.equal(withDocs.classification, "runtime");
  assert.deepEqual(withDocs.changedPaths, [
    "docs/engineering/test-effectiveness.md",
    "packages/execution-runtime/src/admission.ts",
  ]);
});

test("web change plans the web build and the browser lane, not core", () => {
  const plan = buildCiPlan(["apps/web/src/pages/work.tsx"]);
  assert.equal(plan.classification, "web");
  assert.equal(plan.selection.core.scope, "none");
  assert.equal(plan.selection.functional.scope, "none");
  assert.equal(plan.selection.functionalUi.scope, "full");
  assert.equal(plan.requiredChecks.web.required, true);
  assert.equal(plan.requiredChecks["functional-ui"].required, true);
  assert.equal(plan.requiredChecks.unit.required, false);
});

test("provider changes select the provider core contract only, excluding shared core wiring", () => {
  const plan = buildCiPlan([
    "packages/model-context/src/model-catalog.ts",
    "docs/engineering/provider-boundaries.md",
    "planning/testing/provider-qualification/dep-env/qualification.json",
  ]);
  assert.equal(plan.classification, "provider");
  assert.equal(plan.selection.core.scope, "selected");
  assert.deepEqual(plan.selection.core.files, [
    "adapters/provider-openai/test/provider-client.test.ts",
    "apps/single-workspace/test/provider-config.test.ts",
    "packages/model-context/test/binding-fingerprint.test.ts",
    "packages/model-context/test/model-catalog.test.ts",
    "tests/provider-qualification/gate-c-l1-contracts.test.ts",
    "tests/provider-qualification/gate-c-l2.test.ts",
    "tests/providers-tools.test.ts",
  ]);
  assert.equal(plan.selection.functional.scope, "none");
  assert.equal(plan.selection.functionalUi.scope, "none");
  assert.equal(plan.requiredChecks.unit.required, true);
  assert.equal(plan.requiredChecks.functional.required, false);
  assert.equal(plan.requiredChecks["functional-ui"].required, false);
  assert.equal(plan.requiredChecks.web.required, false);
  const providerOutputs = githubOutputsFromPlan(plan);
  assert.equal(providerOutputs.unit_shards_json, "[1]");
  assert.equal(providerOutputs.unit_shard_total, "1");

  // Shared ports and composition root must NEVER be downgraded into provider-only selection.
  for (const criticalPath of [
    "packages/ports/src/provider.ts",
    "apps/single-workspace/src/composition.ts",
    "apps/single-workspace/src/main.ts",
  ]) {
    const critical = buildCiPlan([criticalPath]);
    assert.equal(critical.classification, "unclassified", criticalPath);
    assert.equal(critical.selection.core.scope, "full", criticalPath);
    assert.equal(critical.selection.functional.scope, "full", criticalPath);
  }
});

test("domain, contracts, and application buckets enable fast safe PR selection", () => {
  const domain = buildCiPlan(["packages/domain/src/work.ts"]);
  assert.equal(domain.classification, "domain");
  assert.equal(domain.selection.core.scope, "full");
  assert.equal(domain.selection.functional.scope, "smoke");
  assert.deepEqual(domain.selection.functional.files, smokeFiles);
  assert.equal(domain.requiredChecks.web.required, false);
  assert.equal(domain.requiredChecks["functional-ui"].required, false);
  // Smoke has 5 files across 6 shards -> shard 6 has 0 files and is skipped!
  assert.equal(
    domain.requiredChecks.functional.shards.length,
    smokeFiles.length,
  );

  const contracts = buildCiPlan(["packages/api-contracts/src/views.ts"]);
  assert.equal(contracts.classification, "contracts");
  assert.equal(contracts.selection.core.scope, "full");
  assert.equal(contracts.selection.functional.scope, "smoke");
  assert.equal(contracts.requiredChecks.web.required, true);
  assert.equal(contracts.requiredChecks["functional-ui"].required, true);

  const app = buildCiPlan(["packages/application/src/work-service.ts"]);
  assert.equal(app.classification, "application");
  assert.equal(app.selection.core.scope, "full");
  assert.equal(app.selection.functional.scope, "smoke+risk-selected");
});

test("multi-area PRs compose the union of their buckets instead of falling back to full", () => {
  const mixed = buildCiPlan([
    "packages/domain/src/work.ts",
    "packages/application/src/work-service.ts",
    "apps/web/src/pages/work.tsx",
  ]);
  assert.equal(mixed.classification, "mixed:application+domain+web");
  assert.equal(mixed.selection.core.scope, "full");
  assert.equal(mixed.selection.functional.scope, "smoke+risk-selected");
  assert.equal(mixed.selection.functionalUi.scope, "full");
  assert.equal(mixed.requiredChecks.web.required, true);
});

test("CI-only changes keep the static and planner checks", () => {
  const plan = buildCiPlan([
    ".github/workflows/ci.yml",
    ".github/workflows/codeql.yml",
    ".github/actions/setup-arbor/action.yml",
    "scripts/ci/plan.mjs",
    "scripts/ci/merge-gate.mjs",
  ]);
  assert.equal(plan.classification, "ci");
  assert.equal(plan.selection.core.scope, "none");
  assert.equal(plan.selection.functional.scope, "none");
  assert.equal(plan.selection.functionalUi.scope, "none");
  assert.equal(plan.requiredChecks.unit.required, false);
  assert.equal(plan.requiredChecks.functional.required, false);
  assert.equal(plan.requiredChecks["functional-ui"].required, false);
  assert.equal(plan.requiredChecks.web.required, false);
  const ciOutputs = githubOutputsFromPlan(plan);
  assert.equal(ciOutputs.unit_shards_json, "[]");
  assert.equal(ciOutputs.unit_shard_total, "0");
});

test("lockfile change plans the complete conservative full selection", () => {
  const plan = buildCiPlan(["docs/notes.md", "pnpm-lock.yaml"]);
  assert.equal(plan.classification, "lockfile");
  assert.equal(plan.selection.core.scope, "full");
  assert.equal(plan.selection.functional.scope, "full");
  assert.equal(plan.selection.functionalUi.scope, "full");
  assert.equal(plan.requiredChecks.web.required, true);
  assert.deepEqual(plan.audit.wouldSkipFunctionalFiles, []);
  assert.deepEqual(plan.audit.wouldSkipChecks, []);
  assert.equal(
    plan.selection.functional.files.length,
    Object.values(plan.selection.functional.shards).reduce(
      (sum, shard) => sum + shard.total,
      0,
    ),
  );
});

test("unclassifiable diffs fall back to conservative full selection", () => {
  for (const paths of [
    ["packages/agent-runtime/src/a.ts", "apps/single-workspace/src/b.ts"],
    ["vendor/generated/opaque-output.bin"],
    [],
  ]) {
    const plan = buildCiPlan(paths);
    assert.equal(plan.classification, "unclassified", JSON.stringify(paths));
    assert.equal(plan.selection.core.scope, "full");
    assert.equal(plan.selection.functional.scope, "full");
    assert.equal(plan.selection.functionalUi.scope, "full");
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
  assert.equal(schema.selection.functional.scope, "full");
  assert.equal(schema.selection.functionalUi.scope, "full");

  const permissions = buildCiPlan(["packages/domain/src/permission-policy.ts"]);
  assert.ok(permissions.riskTags.includes("permissions"));
  assert.equal(permissions.selection.core.scope, "full");
  assert.equal(permissions.selection.functional.scope, "smoke+risk-selected");
  assert.equal(permissions.selection.functionalUi.scope, "full");

  const plain = buildCiPlan(["packages/agent-runtime/src/model-decision.ts"]);
  assert.equal(plain.selection.functionalUi.scope, "none");
});

test("shard accounting includes s1-s4 capability suite with zero notInShardWalk", () => {
  const plan = buildCiPlan(["packages/agent-runtime/src/agent-loop-driver.ts"]);
  const shards = plan.selection.functional.shards;
  assert.deepEqual(
    Object.keys(shards),
    Array.from({ length: FUNCTIONAL_SHARD_TOTAL }, (_, i) => String(i + 1)),
  );
  assert.equal(plan.selection.functional.shardTotal, FUNCTIONAL_SHARD_TOTAL);
  const selectedInShards = Object.values(shards).reduce(
    (sum, shard) => sum + shard.selected,
    0,
  );
  const totalInShards = Object.values(shards).reduce(
    (sum, shard) => sum + shard.total,
    0,
  );
  assert.equal(selectedInShards, smokeAndSentinels.length);
  assert.equal(
    totalInShards,
    selectedInShards + plan.audit.wouldSkipFunctionalFiles.length,
  );
  assert.equal(
    plan.requiredChecks.functional.shards.length,
    FUNCTIONAL_SHARD_TOTAL,
  );
  // Every configured functionalVitest file — including s1-s4-public-api.test.ts —
  // is now part of the shard walk.
  assert.deepEqual(plan.selection.functional.notInShardWalk, []);
  assert.ok(
    inventory.includes("tests/capability/black-box/s1-s4-public-api.test.ts"),
  );
});

test("active summaries report selected and skipped lanes", () => {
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

  const shard = shardSummaryMarkdown(plan, 3, FUNCTIONAL_SHARD_TOTAL);
  assert.match(
    shard,
    new RegExp(`functional shard 3/${FUNCTIONAL_SHARD_TOTAL}`),
  );
  assert.match(shard, /this shard runs the selected files/i);
  assert.match(shard, /selected files for this shard: \*\*\d+\*\*/i);

  const ui = checkSummaryMarkdown(plan, "functional-ui");
  assert.match(ui, /functional-ui/);
  assert.match(ui, /required by selection: \*\*no\*\*/i);

  const docsPlan = buildCiPlan(["docs/engineering/README.md"]);
  const docsShard = shardSummaryMarkdown(docsPlan, 1, FUNCTIONAL_SHARD_TOTAL);
  assert.match(
    docsShard,
    /selection does not require any functional file for this shard/i,
  );
});

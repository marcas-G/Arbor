import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyPolicy,
  hasWorkflowChanges,
  POLICY,
  policyDigest,
  shouldRunAudit,
} from "./policy.mjs";

test("policyDigest is deterministic and changes when POLICY changes", () => {
  const digest = policyDigest();
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(policyDigest(), digest);
  const mutated = structuredClone(POLICY);
  mutated.buckets.find((b) => b.name === "docs-only").all.push("examples/**");
  assert.notEqual(policyDigest(mutated), digest);
});

test("L0 docs-only classifies docs, markdown, templates, and repo meta cleanly", () => {
  const paths = [
    "docs/engineering/ci-architecture.md",
    "README.md",
    "README.zh-CN.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "SUPPORT.md",
    "GOVERNANCE.md",
    "CODE_OF_CONDUCT.md",
    "AGENTS.md",
    "CLAUDE.md",
    ".github/copilot-instructions.md",
    ".github/ISSUE_TEMPLATE/bug.yml",
    ".github/pull_request_template.md",
    ".github/release.yml",
    ".github/CODEOWNERS",
    ".github/labels.json",
    ".editorconfig",
    ".gitattributes",
    ".gitignore",
  ];
  const bucket = classifyPolicy(paths);
  assert.equal(bucket.name, "docs-only");
  assert.equal(bucket.plan.staticProfile, "docs");
  assert.equal(bucket.plan.build, false);
  assert.equal(bucket.plan.unit, "none");
  assert.equal(bucket.plan.functional, "none");
  assert.equal(bucket.plan.functionalUi, "none");
  assert.equal(bucket.plan.web, false);
  assert.equal(bucket.plan.health, false);
});

test("L2 triggers force full unit + full functional + health", () => {
  const cases = [
    ["pnpm-lock.yaml", "lockfile"],
    ["tsconfig.json", "build-config"],
    ["tsconfig.base.json", "build-config"],
    ["vitest.config.ts", "build-config"],
    ["package.json", "build-config"],
    ["adapters/persistence-sqlite/src/migrate.ts", "schema-migration"],
    [
      "adapters/persistence-sqlite/src/migrations/0060_test.ts",
      "schema-migration",
    ],
    ["adapters/sandbox-linux/src/bwrap.ts", "sandbox-native"],
    ["adapters/sandbox-native-posix/src/bwrap.ts", "sandbox-native"],
    ["scripts/ci/policy.mjs", "ci-core"],
    ["scripts/ci/plan.mjs", "ci-core"],
    ["scripts/ci/selection.mjs", "ci-core"],
    ["scripts/ci/merge-gate.mjs", "ci-core"],
    [".github/workflows/ci.yml", "ci-core"],
  ];
  for (const [file, expectedName] of cases) {
    const bucket = classifyPolicy([file]);
    assert.equal(bucket.name, expectedName, file);
    assert.equal(bucket.plan.unit, "full", file);
    assert.equal(bucket.plan.functional, "full", file);
    assert.equal(bucket.plan.health, true, file);
  }
});

test("scripts buckets route governance/telemetry/report-rc to static-only and cli/testing to smoke", () => {
  for (const file of [
    "scripts/governance/check-doc-links.mjs",
    "scripts/ci/ci-telemetry.mjs",
    "scripts/ci/ci-telemetry.test.mjs",
    "scripts/release/report-rc.mjs",
    "scripts/ci/plan.test.mjs",
  ]) {
    const bucket = classifyPolicy([file]);
    assert.equal(bucket.name, "scripts-static", file);
    assert.equal(bucket.plan.staticProfile, "full", file);
    assert.equal(bucket.plan.build, false, file);
    assert.equal(bucket.plan.unit, "none", file);
    assert.equal(bucket.plan.functional, "none", file);
    assert.equal(bucket.plan.web, false, file);
    assert.equal(bucket.plan.health, false, file);
  }

  for (const file of [
    "scripts/cli/start-user.mjs",
    "scripts/dev/dev.mjs",
    "scripts/release/publish-npm.mjs",
  ]) {
    const bucket = classifyPolicy([file]);
    assert.equal(bucket.name, "scripts-runtime", file);
    assert.equal(bucket.plan.build, true, file);
    assert.equal(bucket.plan.unit, "none", file);
    assert.equal(bucket.plan.functional, "smoke", file);
    assert.equal(bucket.plan.web, false, file);
    assert.equal(bucket.plan.health, false, file);
  }

  const testingBucket = classifyPolicy(["scripts/testing/run-core-tests.mjs"]);
  assert.equal(testingBucket.name, "scripts-testing");
  assert.equal(testingBucket.plan.build, true);
  assert.equal(testingBucket.plan.unit, "selected");
  assert.equal(testingBucket.plan.functional, "smoke");
  assert.equal(testingBucket.plan.web, false);
});

test("apps/single-workspace closes the unclassified leak with fine-grained sub-buckets", () => {
  const regular = classifyPolicy([
    "apps/single-workspace/src/runtime/scheduler.ts",
    "apps/single-workspace/src/composition.ts",
    "apps/single-workspace/src/production.ts",
    "apps/single-workspace/test/daemon.test.ts",
  ]);
  assert.equal(regular.name, "single-workspace");
  assert.equal(regular.plan.unit, "selected");
  assert.equal(regular.plan.functional, "smoke+risk-selected");
  assert.equal(regular.plan.web, false);
  assert.equal(regular.plan.functionalUi, "none");
  assert.equal(regular.plan.health, false);

  const transportCore = classifyPolicy([
    "apps/single-workspace/src/transport/auth.ts",
    "apps/single-workspace/src/transport/http.ts",
  ]);
  assert.equal(transportCore.name, "single-workspace-transport-core");
  assert.equal(transportCore.plan.unit, "selected");
  assert.equal(transportCore.plan.functional, "smoke+risk-selected");
  assert.equal(transportCore.plan.web, false);
  assert.equal(transportCore.plan.functionalUi, "none");

  const transportApi = classifyPolicy([
    "apps/single-workspace/src/transport/v1-routes.ts",
  ]);
  assert.equal(transportApi.name, "single-workspace-transport");
  assert.equal(transportApi.plan.unit, "selected");
  assert.equal(transportApi.plan.functional, "smoke+risk-selected");
  assert.equal(transportApi.plan.web, true);
  assert.equal(transportApi.plan.functionalUi, "full");

  const authority = classifyPolicy([
    "apps/single-workspace/src/sandbox/sandbox-authority-default.ts",
  ]);
  assert.equal(authority.name, "single-workspace-authority");
  assert.equal(authority.plan.unit, "full");
  assert.equal(authority.plan.functional, "smoke+risk-selected");
  assert.equal(authority.plan.web, false);
});

test("shouldRunAudit and hasWorkflowChanges accurately detect trigger files", () => {
  assert.equal(shouldRunAudit(["docs/README.md"], "active"), false);
  assert.equal(
    shouldRunAudit(["packages/domain/src/work.ts"], "active"),
    false,
  );
  assert.equal(shouldRunAudit(["package.json"], "active"), true);
  assert.equal(
    shouldRunAudit(["packages/domain/package.json"], "active"),
    true,
  );
  assert.equal(shouldRunAudit(["pnpm-lock.yaml"], "active"), true);
  assert.equal(shouldRunAudit(["docs/README.md"], "full"), true);

  assert.equal(hasWorkflowChanges(["docs/README.md"]), false);
  assert.equal(hasWorkflowChanges([".github/workflows/nightly.yml"]), true);
  assert.equal(
    hasWorkflowChanges([".github/actions/setup-arbor/action.yml"]),
    true,
  );
});

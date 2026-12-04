import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  discoverScriptTestFiles,
  findCoreFunctionalOverlap,
  globToRegExp,
  validateManifest,
  validatePendingDispositions,
  validateRepoRelativePath,
  validateScriptTests,
} from "./check-manifest.mjs";
import { planTestImpact } from "./plan-test-impact.mjs";

const manifest = JSON.parse(
  readFileSync(new URL("../../tests/manifest.json", import.meta.url), "utf8"),
);
const pendingDisposition = JSON.parse(
  readFileSync(
    new URL("../../tests/pending-disposition.json", import.meta.url),
    "utf8",
  ),
);

test("checked-in profile inventory matches the configured functional suites", () => {
  const result = validateManifest(manifest);
  assert.equal(result.ok, true, result.errors?.join("\n"));
  assert.equal(
    result.functionalVitestFiles,
    manifest.groups.functionalVitest.length,
  );
  assert.equal(result.functionalUiFiles, manifest.groups.functionalUi.length);
  assert.equal(
    result.pendingDispositionFiles,
    pendingDisposition.entries.length,
  );
  assert.equal(result.pendingDispositionFiles, 10);
  assert.ok(result.scriptTestFiles >= 18);
  for (const expectedGlob of [
    "scripts/cli/*.test.mjs",
    "scripts/ci/*.test.mjs",
    "scripts/governance/*.test.mjs",
    "scripts/release/*.test.mjs",
    "scripts/testing/*.test.mjs",
  ]) {
    assert.ok(
      result.scriptTestDirectoryGlobs.includes(expectedGlob),
      expectedGlob,
    );
  }
});

test("validator rejects missing files and duplicates within a profile group", () => {
  const invalid = structuredClone(manifest);
  invalid.groups.quick.push(invalid.groups.quick[0]);
  invalid.groups.smoke.push(
    "tests/functional/process/missing.functional.test.ts",
  );
  const result = validateManifest(invalid);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) => error.includes("contains duplicate path")),
  );
  assert.ok(
    result.errors.some((error) => error.includes("contains an invalid path")),
  );
});

test("validator rejects prCrashSentinels entries outside crashSentinels", () => {
  const invalid = structuredClone(manifest);
  invalid.groups.prCrashSentinels.push(
    "tests/functional/process/human-steer.functional.test.ts",
  );
  const result = validateManifest(invalid);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) =>
      error.includes("prCrashSentinels must be a subset of crashSentinels"),
    ),
  );
});

test("manifest paths must be POSIX repository-relative file paths", () => {
  for (const path of [
    "",
    "/outside/package.json",
    "C:/Arbor/package.json",
    "C:\\Arbor\\package.json",
    "tests/D:outside/package.json",
    "\\\\server\\share\\package.json",
    "..\\Arbor\\package.json",
    "tests/../package.json",
    "tests//package.json",
    "tests/./package.json",
  ]) {
    assert.notEqual(validateRepoRelativePath(path), null, path);
    const invalid = structuredClone(manifest);
    invalid.groups.quick[0] = path;
    const result = validateManifest(invalid);
    assert.equal(result.ok, false, path);
    assert.ok(
      result.errors.some((error) => error.includes("contains an invalid path")),
      path,
    );
  }
});

test("glob parser accepts only the documented wildcard subset", () => {
  assert.equal(
    globToRegExp("tests/functional/process/**/*.functional.test.ts").test(
      "tests/functional/process/agent.functional.test.ts",
    ),
    true,
  );
  assert.equal(
    globToRegExp("tests/functional/process/**/*.functional.test.ts").test(
      "tests/functional/process/nested/agent.functional.test.ts",
    ),
    true,
  );
  assert.equal(
    globToRegExp("tests/case?.test.ts").test("tests/case1.test.ts"),
    true,
  );
  assert.equal(
    globToRegExp("tests/case?.test.ts").test("tests/case12.test.ts"),
    false,
  );
  for (const pattern of [
    "!tests/**/*.test.ts",
    "tests/[ab]/**/*.test.ts",
    "tests/{functional,core}/**/*.test.ts",
    "tests/@(functional|core)/**/*.test.ts",
    "tests/!(pending)/**/*.test.ts",
  ]) {
    assert.throws(
      () => globToRegExp(pattern),
      /unsupported glob syntax/,
      pattern,
    );
  }
});

test("release completeness requires the full Vitest and browser sets", () => {
  const invalid = structuredClone(manifest);
  invalid.profiles.release.groups = ["functionalVitest"];
  const result = validateManifest(invalid);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) =>
      error.includes("must require complete functional Vitest and UI groups"),
    ),
  );
});

test("core and functional Vitest inventories must not overlap", () => {
  const overlap = findCoreFunctionalOverlap({
    repositoryFiles: [
      "tests/capability/black-box/s1-s4-public-api.test.ts",
      "tests/functional/process/example.functional.test.ts",
    ],
    coreIncludes: ["tests/**/*.test.ts"],
    coreExcludes: ["tests/functional/**"],
    functionalFiles: [
      "tests/capability/black-box/s1-s4-public-api.test.ts",
      "tests/functional/process/example.functional.test.ts",
    ],
  });
  assert.deepEqual(overlap, [
    "tests/capability/black-box/s1-s4-public-api.test.ts",
  ]);
});

test("impact planner selects only the UI lane for a known Web change", () => {
  const plan = planTestImpact(["apps/web/src/pages/work.tsx"]);
  assert.deepEqual(plan.selectedLanes, ["ui"]);
  assert.equal(plan.lanes.ui.scope, "selected-lane");
  assert.equal(plan.completeCoverage, false);
});

test("shared runtime changes escalate core and process to full lanes", () => {
  const plan = planTestImpact([
    "packages/agent-runtime/src/agent-loop-driver.ts",
  ]);
  assert.deepEqual(plan.selectedLanes, ["core", "process"]);
  assert.ok(plan.highRiskTags.includes("shared-runtime"));
  assert.equal(plan.lanes.core.scope, "full-lane");
  assert.equal(plan.lanes.process.scope, "full-lane");
  assert.equal(plan.completeCoverage, false);
});

test("unknown paths conservatively select every lane and explain why", () => {
  const plan = planTestImpact(["vendor/generated/opaque-output.bin"]);
  assert.equal(plan.mode, "conservative-unknown");
  assert.deepEqual(plan.selectedLanes, [
    "quick",
    "core",
    "process",
    "ui",
    "provider",
    "package",
  ]);
  assert.ok(
    plan.lanes.provider.reasons.some((reason) =>
      reason.includes("unknown path"),
    ),
  );
  assert.equal(plan.completeCoverage, false);
});

test("provider-facing changes keep real-provider qualification explicit", () => {
  const plan = planTestImpact([
    "adapters/provider-openai-responses/src/client.ts",
  ]);
  assert.ok(plan.selectedLanes.includes("provider"));
  assert.match(plan.realProviderL3, /not-run/);
  assert.equal(plan.completeCoverage, false);
});

test("schema and permission labels escalate their owning lanes", () => {
  const schema = planTestImpact([
    "adapters/persistence-sqlite/src/migrations/0052.ts",
  ]);
  assert.ok(schema.highRiskTags.includes("schema"));
  assert.equal(schema.lanes.package.scope, "full-lane");
  assert.equal(schema.lanes.process.scope, "full-lane");

  const permission = planTestImpact([
    "packages/agent-runtime/src/permission-policy.ts",
  ]);
  assert.ok(permission.highRiskTags.includes("permissions"));
  assert.equal(permission.lanes.ui.scope, "full-lane");
});

test("pending disposition validator rejects undispositioned files and stale entries", () => {
  const missingOne = structuredClone(pendingDisposition);
  const dropped = missingOne.entries.pop();
  const missingResult = validateManifest(manifest, {
    pendingDisposition: missingOne,
  });
  assert.equal(missingResult.ok, false);
  assert.ok(
    missingResult.errors.some((error) =>
      error.includes(`undispositioned pending test file: ${dropped.path}`),
    ),
  );

  const withStale = structuredClone(pendingDisposition);
  withStale.entries.push({
    path: "tests/functional/pending/deleted-legacy.functional.test.ts",
    disposition: "Superseded",
    owner: "area/testing",
    replacementPaths: ["tests/functional/ui/completed-work-visibility.spec.ts"],
    rationale: "Synthetic stale entry pointing to a removed pending file.",
  });
  const staleResult = validateManifest(manifest, {
    pendingDisposition: withStale,
  });
  assert.equal(staleResult.ok, false);
  assert.ok(
    staleResult.errors.some((error) =>
      error.includes("stale pending disposition entry"),
    ),
  );
});

test("pending disposition validator enforces Superseded, BlockedByKnownProblem, and DesignGap references", () => {
  const activeSuiteFiles = new Set([
    "tests/functional/ui/completed-work-visibility.spec.ts",
  ]);
  const baseFiles = pendingDisposition.entries
    .slice(0, 3)
    .map((entry) => entry.path);
  const invalid = {
    schemaVersion: 1,
    entries: [
      {
        path: baseFiles[0],
        disposition: "Superseded",
        owner: "area/agent-runtime",
        replacementPaths: [baseFiles[1]],
        rationale:
          "Invalid replacement pointing to another pending file instead of active suite.",
      },
      {
        path: baseFiles[1],
        disposition: "BlockedByKnownProblem",
        owner: "area/tool-runtime",
        knownProblemId: "KP-999",
        issueNumber: 0,
        rationale:
          "Invalid Known Problem ID and non-positive issue reference number.",
      },
      {
        path: baseFiles[2],
        disposition: "DesignGap",
        owner: "area/web",
        designGapId: "",
        referencePath: "docs/design/missing-contract.md",
        rationale:
          "Invalid DesignGap entry with empty ID and missing reference file.",
      },
    ],
  };

  const result = validatePendingDispositions({
    pendingDisposition: invalid,
    files: baseFiles,
    activeSuiteFiles,
    knownProblemIds: new Set(["KP-004"]),
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) =>
      error.includes("cannot point replacementPath to another pending file"),
    ),
  );
  assert.ok(
    result.errors.some((error) => error.includes("cites unknown KP-999")),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("positive integer issueNumber"),
    ),
  );
  assert.ok(
    result.errors.some((error) => error.includes("non-empty designGapId")),
  );
  assert.ok(
    result.errors.some((error) => error.includes("invalid referencePath")),
  );
});

test("script test validator discovers scripts/**/*.test.mjs dynamically and enforces CI static directory globs", () => {
  const discovered = discoverScriptTestFiles();
  assert.ok(discovered.includes("scripts/cli/user-runtime.test.mjs"));
  assert.ok(
    discovered.includes("scripts/governance/semantic-naming-lib.test.mjs"),
  );
  assert.ok(discovered.includes("scripts/testing/manifest.test.mjs"));

  // Adding a sibling file inside an already-wired directory passes with zero config churn.
  const additiveResult = validateScriptTests({
    scriptTestFiles: [
      ...discovered,
      "scripts/governance/check-planning-archive.test.mjs",
    ],
  });
  assert.equal(additiveResult.ok, true, additiveResult.errors.join("\n"));

  // Adding a file in an unwired directory or using a hardcoded filename fails closed.
  const missingDirResult = validateScriptTests({
    scriptTestFiles: [
      "scripts/governance/a.test.mjs",
      "scripts/newdir/b.test.mjs",
    ],
    ciWorkflowText: [
      "jobs:",
      "  static:",
      "    steps:",
      "      - name: Hardcoded file instead of directory glob",
      "        run: node --test scripts/governance/a.test.mjs",
    ].join("\n"),
  });
  assert.equal(missingDirResult.ok, false);
  assert.ok(
    missingDirResult.errors.some((error) =>
      error.includes("scripts/governance/*.test.mjs"),
    ),
  );
  assert.ok(
    missingDirResult.errors.some((error) =>
      error.includes("scripts/newdir/*.test.mjs"),
    ),
  );
});

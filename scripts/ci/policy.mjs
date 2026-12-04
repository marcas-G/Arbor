// Declarative CI impact-classification policy and composable bucket matcher.
//
// Touching POLICY changes `policyDigest()`, keeping every generated CI plan
// auditable against the exact policy version that produced it.
import { createHash } from "node:crypto";
import { globToRegExp } from "../testing/check-manifest.mjs";

// Pure documentation and repository metadata files eligible for the L0
// docs-only fast path (and treated as non-escalating riders in mixed PRs).
export const docsPatterns = [
  "docs/**",
  "**/*.md",
  "LICENSE",
  ".github/ISSUE_TEMPLATE/**",
  ".github/pull_request_template.md",
  ".github/release.yml",
  ".github/CODEOWNERS",
  ".github/labels.json",
  ".github/dependabot.yml",
  ".editorconfig",
  ".gitattributes",
  ".gitignore",
];

// Files that trigger dependency security audit (`pnpm audit --prod`).
export const auditTriggerPatterns = [
  "package.json",
  "**/package.json",
  "pnpm-lock.yaml",
];

export const workflowTriggerPatterns = [
  ".github/workflows/**",
  ".github/actions/**",
  ".github/actionlint.yaml",
];

const PROVIDER_SINGLE_WORKSPACE_PATHS = [
  "apps/single-workspace/src/settings/model-setup.ts",
  "apps/single-workspace/src/settings/provider-config.ts",
  "apps/single-workspace/src/settings/provider-registry.table.ts",
  "apps/single-workspace/*.config.example.json",
  "apps/single-workspace/test/provider-config.test.ts",
  "apps/single-workspace/test/model-setup.test.ts",
];

// selection.core.scope is "full" | "selected" | "none".
// selection.functional.scope is "full" | "smoke+risk-selected" | "smoke" | "none".
// staticProfile is "docs" | "full".
export const POLICY = {
  schemaVersion: 3,
  buckets: [
    // --- L2 Full-regression triggers (any-match) ---
    {
      name: "lockfile",
      description: "lockfile change: dependency graph moved, L2 full selection",
      any: ["pnpm-lock.yaml"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "full",
        functional: "full",
        functionalUi: "full",
        web: true,
        health: true,
      },
    },
    {
      name: "build-config",
      description:
        "root build, workspace, test config, or manifest change: L2 full selection",
      any: [
        "package.json",
        "pnpm-workspace.yaml",
        "tsconfig.json",
        "tsconfig.base.json",
        "tsconfig.test.json",
        "vitest.config.ts",
        "tests/configs/vitest*.config.ts",
        "tests/manifest.json",
        "tests/impact-map.json",
        ".node-version",
        ".nvmrc",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "full",
        functional: "full",
        functionalUi: "full",
        web: true,
        health: true,
      },
    },
    {
      name: "schema-migration",
      description:
        "SQLite schema or migration change: L2 full selection across all lanes",
      any: [
        "adapters/persistence-sqlite/src/migrate*",
        "adapters/persistence-sqlite/src/migrations/**",
        "adapters/persistence-sqlite/src/*-migration.ts",
        "adapters/persistence-sqlite/src/schema*.ts",
        "apps/single-workspace/src/schema-upgrade.ts",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "full",
        functional: "full",
        functionalUi: "full",
        web: true,
        health: true,
      },
    },
    {
      name: "sandbox-native",
      description:
        "native OS sandbox adapter change: L2 full unit + full functional + health",
      any: ["adapters/sandbox-linux/**", "adapters/sandbox-native-posix/**"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "full",
        functional: "full",
        functionalUi: "none",
        web: false,
        health: true,
      },
    },
    {
      name: "ci-core",
      description:
        "core CI planner, policy, selection, merge-gate, or main workflow change: L2 full verification",
      any: [
        ".github/workflows/ci.yml",
        "scripts/ci/policy.mjs",
        "scripts/ci/plan.mjs",
        "scripts/ci/plan-report.mjs",
        "scripts/ci/unit-selection.mjs",
        "scripts/ci/selection.mjs",
        "scripts/ci/merge-gate.mjs",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "full",
        functional: "full",
        functionalUi: "full",
        web: true,
        health: true,
      },
    },

    // --- L0 Docs-only fast path (all-match) ---
    {
      name: "docs-only",
      description:
        "pure documentation or repository metadata diff: L0 docs-only static lane",
      all: docsPatterns,
      plan: {
        staticProfile: "docs",
        build: false,
        unit: "none",
        functional: "none",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },

    // --- L1 Composable buckets (union-merged cleanly across areas) ---
    {
      name: "scripts-static",
      composable: true,
      description:
        "governance, telemetry, report-rc, lint/arch config, or CI script test change: static lane only",
      patterns: [
        "scripts/governance/**",
        "scripts/ci/ci-telemetry*",
        "scripts/ci/*.test.mjs",
        "scripts/release/report-rc*",
        "scripts/eval/**",
        "tests/architecture/**",
        "biome.json",
        "knip.json",
      ],
      plan: {
        staticProfile: "full",
        build: false,
        unit: "none",
        functional: "none",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "scripts-testing",
      composable: true,
      description:
        "test runner or harness script change: build, selected unit, and functional smoke",
      patterns: ["scripts/testing/**"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "scripts-runtime",
      composable: true,
      description:
        "CLI, dev launcher, or release script change: build plus functional smoke",
      patterns: ["scripts/cli/**", "scripts/dev/**", "scripts/release/**"],
      exclude: ["scripts/release/report-rc*"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "none",
        functional: "smoke",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "ci-tooling",
      composable: true,
      description:
        "auxiliary CI workflow, action, or CI helper script change: build, functional smoke, and health",
      patterns: [
        ".github/workflows/**",
        ".github/actions/**",
        ".github/actionlint.yaml",
        "scripts/ci/**",
      ],
      exclude: ["scripts/ci/ci-telemetry*", "scripts/ci/*.test.mjs"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "none",
        functional: "smoke",
        functionalUi: "none",
        web: false,
        health: true,
      },
    },
    {
      name: "provider",
      composable: true,
      description:
        "provider adapter, runtime, model catalog, or provider config change: selected unit plus functional smoke",
      patterns: [
        "packages/provider-runtime/**",
        "packages/model-context/**",
        "adapters/provider-*/**",
        ...PROVIDER_SINGLE_WORKSPACE_PATHS,
        "tests/provider-qualification/**",
        "tests/provider-conformance/**",
        "tests/provider-runtime/**",
        "tests/provider-disconnect/**",
        "tests/fixtures/provider-qualification/**",
        "tests/unit/providers/**",
        "packages/model-context/test/**",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "web",
      composable: true,
      description:
        "web change: web checks plus the browser functional lane (no backend unit/functional)",
      patterns: [
        "apps/web/**",
        "tests/functional/ui/**",
        "tests/configs/playwright*.config.ts",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "none",
        functional: "none",
        functionalUi: "full",
        web: true,
        health: false,
      },
    },
    {
      name: "domain",
      composable: true,
      description:
        "domain/testkit change: selected domain unit tests plus functional smoke",
      patterns: ["packages/domain/**", "packages/testkit/**"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "ports",
      composable: true,
      description:
        "shared port contracts change: port-dependent unit tests plus smoke and crash sentinels",
      patterns: ["packages/ports/**"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "contracts",
      composable: true,
      description:
        "API contracts or projection change: selected unit, web, browser UI, and functional smoke",
      patterns: ["packages/api-contracts/**", "packages/projection-runtime/**"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke",
        functionalUi: "full",
        web: true,
        health: false,
      },
    },
    {
      name: "runtime",
      composable: true,
      description:
        "agent-runtime/execution-runtime change: selected unit plus smoke and crash sentinels",
      patterns: ["packages/agent-runtime/**", "packages/execution-runtime/**"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "application",
      composable: true,
      description:
        "application, tool-runtime, or non-provider adapter change: selected unit plus smoke and crash sentinels",
      patterns: [
        "packages/application/**",
        "packages/tool-runtime/**",
        "adapters/persistence-*/**",
        "adapters/sandbox-local/**",
        "adapters/blob-local/**",
        "adapters/secret-*/**",
        "adapters/environment-*/**",
        "adapters/worker-*/**",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "single-workspace-authority",
      composable: true,
      description:
        "single-workspace sandbox-authority or schema core change: full unit plus smoke and crash sentinels",
      patterns: [
        "apps/single-workspace/src/**/sandbox-authority*",
        "apps/single-workspace/src/**/schema*",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "full",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "single-workspace-transport",
      composable: true,
      description:
        "single-workspace HTTP/WS transport API change: selected unit, web, browser UI, and smoke+risk-selected",
      patterns: ["apps/single-workspace/src/transport/**"],
      exclude: [
        "apps/single-workspace/src/transport/auth*",
        "apps/single-workspace/src/transport/http*",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke+risk-selected",
        functionalUi: "full",
        web: true,
        health: false,
      },
    },
    {
      name: "single-workspace",
      composable: true,
      description:
        "single-workspace composition, runtime, transport core, or tests change: selected unit plus smoke and crash sentinels",
      patterns: ["apps/single-workspace/**"],
      exclude: [
        ...PROVIDER_SINGLE_WORKSPACE_PATHS,
        "apps/single-workspace/src/**/sandbox-authority*",
        "apps/single-workspace/src/**/schema*",
        "apps/single-workspace/src/transport/**",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "single-workspace-transport-core",
      composable: true,
      description:
        "single-workspace transport auth/http core change: selected unit plus smoke and crash sentinels",
      patterns: [
        "apps/single-workspace/src/transport/auth*",
        "apps/single-workspace/src/transport/http*",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "tests-core",
      composable: true,
      description:
        "core unit or scenario test change: build and selected unit tests only",
      patterns: [
        "tests/unit/**",
        "tests/application/**",
        "tests/critical-steer/**",
        "tests/harness/**",
        "tests/sandbox-authorization/**",
        "tests/scenarios/**",
        "tests/testing/**",
        "tests/worker-crash/**",
        "tests/workflow-interruption/**",
        "tests/*.test.ts",
        "tests/fixtures/storage/**",
      ],
      exclude: ["tests/unit/providers/**"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "selected",
        functional: "none",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "tests-functional",
      composable: true,
      description:
        "functional process/package test or timing fixture change: build plus smoke and risk-selected functional",
      patterns: [
        "tests/functional/process/**",
        "tests/functional/package/**",
        "tests/functional/support/**",
        "tests/functional/pending/**",
        "tests/capability/black-box/**",
        "tests/capability/gray-box/**",
        "tests/capability/real-provider/**",
        "tests/pending-disposition.json",
        "tests/ci-timings.json",
      ],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "none",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "tests-support",
      composable: true,
      description:
        "shared Vitest test support helper change: full unit plus smoke and crash sentinels",
      patterns: ["tests/support/**"],
      plan: {
        staticProfile: "full",
        build: true,
        unit: "full",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
        health: false,
      },
    },
    {
      name: "unclassified",
      description:
        "not confidently classifiable (shared wiring/unknown/empty diff): conservative L2 full selection",
      plan: {
        staticProfile: "full",
        build: true,
        unit: "full",
        functional: "full",
        functionalUi: "full",
        web: true,
        health: true,
      },
    },
  ],
  functionalSuites: {
    smoke: ["smoke"],
    "smoke+risk-selected": ["smoke", "prCrashSentinels"],
  },
  escalations: [
    {
      riskTag: "schema",
      effect: {
        unit: "full",
        functional: "full",
        functionalUi: "full",
        health: true,
      },
      reason: "schema/migration changes are cross-cutting",
    },
    {
      riskTag: "permissions",
      effect: { functional: "smoke+risk-selected", functionalUi: "full" },
      reason:
        "permission/approval changes reach crash-sentinel and browser flows",
    },
  ],
};

const staticProfileRank = { docs: 0, full: 1 };
const unitRank = { none: 0, selected: 1, full: 2 };
const functionalRank = { none: 0, smoke: 1, "smoke+risk-selected": 2, full: 3 };
const laneRank = { none: 0, full: 1 };

export function policyDigest(policy = POLICY) {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(policy))
    .digest("hex")}`;
}

export function escalateUnit(current, next) {
  return unitRank[next] > unitRank[current] ? next : current;
}

export function escalateFunctional(current, next) {
  return functionalRank[next] > functionalRank[current] ? next : current;
}

export function escalateLane(current, next) {
  return laneRank[next] > laneRank[current] ? next : current;
}

export function matchesAny(path, patterns) {
  return patterns.some((pattern) => globToRegExp(pattern).test(path));
}

function matchesBucket(path, bucket) {
  if (!matchesAny(path, bucket.patterns)) return false;
  if (bucket.exclude && matchesAny(path, bucket.exclude)) return false;
  return true;
}

export function shouldRunAudit(changedPaths, mode = "active") {
  if (mode === "full") return true;
  return changedPaths.some((path) => matchesAny(path, auditTriggerPatterns));
}

export function hasWorkflowChanges(changedPaths) {
  return changedPaths.some((path) => matchesAny(path, workflowTriggerPatterns));
}

function mergePlans(plans) {
  const merged = {
    staticProfile: "docs",
    build: false,
    unit: "none",
    coreFiles: [],
    functional: "none",
    functionalUi: "none",
    web: false,
    health: false,
  };
  for (const plan of plans) {
    const profile = plan.staticProfile ?? "full";
    if (staticProfileRank[profile] > staticProfileRank[merged.staticProfile]) {
      merged.staticProfile = profile;
    }
    if (plan.build === true) merged.build = true;
    if (unitRank[plan.unit] > unitRank[merged.unit]) {
      merged.unit = plan.unit;
    }
    if (plan.unit === "selected" && Array.isArray(plan.coreFiles)) {
      merged.coreFiles.push(...plan.coreFiles);
    }
    if (functionalRank[plan.functional] > functionalRank[merged.functional]) {
      merged.functional = plan.functional;
    }
    if (laneRank[plan.functionalUi] > laneRank[merged.functionalUi]) {
      merged.functionalUi = plan.functionalUi;
    }
    if (plan.web === true) merged.web = true;
    if (plan.health === true) merged.health = true;
  }
  merged.coreFiles =
    merged.unit === "selected" ? [...new Set(merged.coreFiles)].sort() : [];
  return merged;
}

export function classifyPolicy(changedPaths) {
  for (const bucket of POLICY.buckets) {
    if (bucket.composable || bucket.name === "unclassified") continue;
    if (
      bucket.any &&
      changedPaths.some((path) => matchesAny(path, bucket.any))
    ) {
      return bucket;
    }
    if (
      bucket.all &&
      changedPaths.length > 0 &&
      changedPaths.every((path) => matchesAny(path, bucket.all))
    ) {
      return bucket;
    }
  }

  if (changedPaths.length === 0) {
    return POLICY.buckets.find((bucket) => bucket.name === "unclassified");
  }

  const composableBuckets = POLICY.buckets.filter(
    (bucket) => bucket.composable,
  );
  const matchedBuckets = new Set();
  for (const path of changedPaths) {
    if (matchesAny(path, docsPatterns)) continue;
    const pathMatches = composableBuckets.filter((bucket) =>
      matchesBucket(path, bucket),
    );
    if (pathMatches.length === 0) {
      return POLICY.buckets.find((bucket) => bucket.name === "unclassified");
    }
    for (const bucket of pathMatches) matchedBuckets.add(bucket);
  }

  if (matchedBuckets.size === 0) {
    return POLICY.buckets.find((bucket) => bucket.name === "docs-only");
  }
  if (matchedBuckets.size === 1) {
    return [...matchedBuckets][0];
  }

  const ordered = [...matchedBuckets].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  return {
    name: `mixed:${ordered.map((b) => b.name).join("+")}`,
    description: `composed selection across ${ordered.map((b) => b.name).join(", ")}`,
    plan: mergePlans(ordered.map((b) => b.plan)),
  };
}

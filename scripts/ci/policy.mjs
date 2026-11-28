// Declarative CI impact-classification policy and composable bucket matcher.
//
// Touching POLICY changes `policyDigest()`, keeping every generated CI plan
// auditable against the exact policy version that produced it.
import { createHash } from "node:crypto";
import { globToRegExp } from "../testing/check-manifest.mjs";

export const docsPatterns = ["docs/**", "**/*.md"];

// selection.core.scope is "full" | "selected" | "none".
// selection.functional.scope is "full" | "smoke+risk-selected" | "smoke" | "none".
export const POLICY = {
  schemaVersion: 2,
  buckets: [
    {
      name: "lockfile",
      description: "lockfile change: dependency graph moved, full selection",
      any: ["pnpm-lock.yaml"],
      plan: {
        unit: "full",
        functional: "full",
        functionalUi: "full",
        web: true,
      },
    },
    {
      name: "docs-only",
      description: "pure documentation diff: static lane only",
      all: docsPatterns,
      plan: {
        unit: "none",
        functional: "none",
        functionalUi: "none",
        web: false,
      },
    },
    {
      name: "ci",
      description:
        "CI workflow, action, or CI script change: static governance and planner tests only",
      all: [
        ...docsPatterns,
        ".github/workflows/**",
        ".github/actions/**",
        ".github/actionlint.yaml",
        "scripts/ci/**",
      ],
      plan: {
        unit: "none",
        functional: "none",
        functionalUi: "none",
        web: false,
      },
    },
    {
      name: "provider",
      composable: true,
      description:
        "provider adapter, model catalog, provider config, or provider qualification change",
      patterns: [
        "packages/provider-runtime/**",
        "packages/model-context/**",
        "adapters/provider-*/**",
        "apps/single-workspace/src/model-setup.ts",
        "apps/single-workspace/src/provider-config.ts",
        "apps/single-workspace/src/provider-registry.table.ts",
        "apps/single-workspace/*.config.example.json",
        "tests/provider-qualification/**",
        "tests/provider-conformance/**",
        "tests/provider-runtime/**",
        "planning/testing/provider-qualification/**",
        "tests/providers-tools.test.ts",
        "apps/single-workspace/test/provider-config.test.ts",
        "packages/model-context/test/**",
      ],
      plan: {
        unit: "selected",
        coreFiles: [
          "adapters/provider-openai/test/provider-client.test.ts",
          "apps/single-workspace/test/provider-config.test.ts",
          "packages/model-context/test/binding-fingerprint.test.ts",
          "packages/model-context/test/model-catalog.test.ts",
          "tests/provider-qualification/gate-c-l1-contracts.test.ts",
          "tests/provider-qualification/gate-c-l2.test.ts",
          "tests/providers-tools.test.ts",
        ],
        functional: "none",
        functionalUi: "none",
        web: false,
      },
    },
    {
      name: "web",
      composable: true,
      description: "web change: web checks plus the browser functional lane",
      patterns: ["apps/web/**", "tests/functional/ui/**"],
      plan: {
        unit: "none",
        functional: "none",
        functionalUi: "full",
        web: true,
      },
    },
    {
      name: "domain",
      composable: true,
      description: "domain/testkit change: core full plus functional smoke",
      patterns: ["packages/domain/**", "packages/testkit/**"],
      plan: {
        unit: "full",
        functional: "smoke",
        functionalUi: "none",
        web: false,
      },
    },
    {
      name: "contracts",
      composable: true,
      description:
        "API contracts or projection change: core full, web, browser UI, and functional smoke",
      patterns: ["packages/api-contracts/**", "packages/projection-runtime/**"],
      plan: {
        unit: "full",
        functional: "smoke",
        functionalUi: "full",
        web: true,
      },
    },
    {
      name: "runtime",
      composable: true,
      description:
        "agent-runtime/execution-runtime change: core full plus smoke and crash sentinels",
      patterns: ["packages/agent-runtime/**", "packages/execution-runtime/**"],
      plan: {
        unit: "full",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
      },
    },
    {
      name: "application",
      composable: true,
      description:
        "application, tool-runtime, or non-provider adapter change: core full plus smoke and crash sentinels",
      patterns: [
        "packages/application/**",
        "packages/tool-runtime/**",
        "adapters/persistence-*/**",
        "adapters/sandbox-*/**",
        "adapters/blob-local/**",
        "adapters/secret-*/**",
        "adapters/environment-*/**",
        "adapters/worker-*/**",
      ],
      plan: {
        unit: "full",
        functional: "smoke+risk-selected",
        functionalUi: "none",
        web: false,
      },
    },
    {
      name: "unclassified",
      description:
        "not confidently classifiable (shared wiring/unknown/empty diff): conservative full selection",
      plan: {
        unit: "full",
        functional: "full",
        functionalUi: "full",
        web: true,
      },
    },
  ],
  functionalSuites: {
    smoke: ["smoke"],
    "smoke+risk-selected": ["smoke", "crashSentinels"],
  },
  escalations: [
    {
      riskTag: "schema",
      effect: { functional: "full", functionalUi: "full" },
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

const unitRank = { none: 0, selected: 1, full: 2 };
const functionalRank = { none: 0, smoke: 1, "smoke+risk-selected": 2, full: 3 };
const laneRank = { none: 0, full: 1 };

export function policyDigest(policy = POLICY) {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(policy))
    .digest("hex")}`;
}

export function escalateFunctional(current, next) {
  return functionalRank[next] > functionalRank[current] ? next : current;
}

export function escalateLane(current, next) {
  return laneRank[next] > laneRank[current] ? next : current;
}

function matchesAny(path, patterns) {
  return patterns.some((pattern) => globToRegExp(pattern).test(path));
}

function mergePlans(plans) {
  const merged = {
    unit: "none",
    coreFiles: [],
    functional: "none",
    functionalUi: "none",
    web: false,
  };
  for (const plan of plans) {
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
      matchesAny(path, bucket.patterns),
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

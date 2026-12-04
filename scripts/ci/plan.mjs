#!/usr/bin/env node
// CI verification-plan generator — L0/L1/L2 impact selection & full-mode gate.
//
// Reuses the checked test-impact planner (scripts/testing/plan-test-impact.mjs
// + tests/impact-map.json), policy classification (scripts/ci/policy.mjs),
// workspace-graph unit selection (scripts/ci/unit-selection.mjs), and
// manifest-backed LPT functional sharding (scripts/testing/functional-shard.mjs
// + tests/ci-timings.json) to emit an auditable CI Plan for a base..head diff.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectFunctionalShardFiles,
  computeFunctionalShardTotal,
  loadFunctionalTimings,
  MAX_FUNCTIONAL_SHARDS,
  packShards,
} from "../testing/functional-shard.mjs";
import { planTestImpact } from "../testing/plan-test-impact.mjs";
import {
  checkSummaryMarkdown,
  planSummaryMarkdown,
  shardSummaryMarkdown,
} from "./plan-report.mjs";
import {
  classifyPolicy,
  escalateFunctional,
  escalateLane,
  escalateUnit,
  hasWorkflowChanges,
  POLICY,
  policyDigest,
  shouldRunAudit,
} from "./policy.mjs";
import {
  collectCoreUnitFiles,
  computeUnitShardTotal,
  resolveSelectedCoreUnitTests,
  UNIT_SHARD_TOTAL,
} from "./unit-selection.mjs";

export {
  checkSummaryMarkdown,
  POLICY,
  planSummaryMarkdown,
  policyDigest,
  shardSummaryMarkdown,
  UNIT_SHARD_TOTAL,
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const manifest = JSON.parse(
  readFileSync(join(root, "tests/manifest.json"), "utf8"),
);
const impactMapSha256 = createHash("sha256")
  .update(readFileSync(join(root, "tests/impact-map.json")))
  .digest("hex");

// Maximum functional shard width; mirrored as max-parallel in ci.yml.
export const FUNCTIONAL_SHARD_TOTAL = MAX_FUNCTIONAL_SHARDS;

const toRelative = (path) => {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  return normalized.startsWith(`${root}/`)
    ? normalized.slice(root.length + 1)
    : normalized;
};

function functionalInventory() {
  return collectFunctionalShardFiles().map(toRelative);
}

function selectedFunctionalFiles(scope, inventory, changedPaths = []) {
  if (scope === "full") return [...inventory];
  if (scope === "smoke" || scope === "smoke+risk-selected") {
    const suites = POLICY.functionalSuites[scope] ?? [];
    const inventorySet = new Set(inventory);
    const changedFunctional = changedPaths.filter((path) =>
      inventorySet.has(path),
    );
    return [
      ...new Set([
        ...suites.flatMap((suite) => manifest.groups[suite] ?? []),
        ...changedFunctional,
      ]),
    ].sort();
  }
  return [];
}

function buildShardAccounting(inventory, selected, timings, scope) {
  const shardTotal = computeFunctionalShardTotal(selected, timings, { scope });
  if (shardTotal === 0) {
    return { shardTotal: 0, shards: {}, requiredShards: [] };
  }
  const inventoryBins = packShards(inventory, shardTotal, timings);
  const selectedBins = packShards(selected, shardTotal, timings);
  const shards = {};
  const requiredShards = [];
  for (let index = 0; index < shardTotal; index += 1) {
    const invBin = inventoryBins[index];
    const selBin = selectedBins[index];
    shards[String(index + 1)] = {
      total: invBin.files.length,
      selected: selBin.files.length,
      estimatedSeconds: selBin.weightSeconds,
    };
    if (selBin.files.length > 0) {
      requiredShards.push(index + 1);
    }
  }
  return { shardTotal, shards, requiredShards };
}

export function buildCiPlan(
  changedPathsInput,
  {
    sourceSha = null,
    baseSha = null,
    functionalFiles = null,
    coreUnitFiles = null,
    mode = "active",
    timings = loadFunctionalTimings(),
  } = {},
) {
  if (mode !== "active" && mode !== "full") {
    throw new Error(`unsupported CI plan mode: ${mode}`);
  }
  const changedPaths = [
    ...new Set(changedPathsInput.map((path) => toRelative(path))),
  ].sort();
  const impact = planTestImpact(changedPaths);
  const bucket =
    mode === "full"
      ? {
          name: "full-override",
          description:
            "full regression mode (push to master, merge_group, workflow_dispatch, or full-ci label)",
          plan: {
            staticProfile: "full",
            build: true,
            unit: "full",
            functional: "full",
            functionalUi: "full",
            web: true,
            health: true,
          },
        }
      : classifyPolicy(changedPaths);

  const selectionPlan = structuredClone(bucket.plan);
  const escalationReasons = [];
  for (const escalation of POLICY.escalations) {
    if (!impact.highRiskTags.includes(escalation.riskTag)) continue;
    if (escalation.effect.unit) {
      const before = selectionPlan.unit;
      selectionPlan.unit = escalateUnit(
        selectionPlan.unit,
        escalation.effect.unit,
      );
      if (selectionPlan.unit !== before) {
        escalationReasons.push(`${escalation.riskTag}: ${escalation.reason}`);
      }
    }
    if (escalation.effect.functional) {
      const before = selectionPlan.functional;
      selectionPlan.functional = escalateFunctional(
        selectionPlan.functional,
        escalation.effect.functional,
      );
      if (selectionPlan.functional !== before) {
        escalationReasons.push(`${escalation.riskTag}: ${escalation.reason}`);
      }
    }
    if (escalation.effect.functionalUi) {
      const before = selectionPlan.functionalUi;
      selectionPlan.functionalUi = escalateLane(
        selectionPlan.functionalUi,
        escalation.effect.functionalUi,
      );
      if (selectionPlan.functionalUi !== before) {
        escalationReasons.push(`${escalation.riskTag}: ${escalation.reason}`);
      }
    }
    if (escalation.effect.health === true && selectionPlan.health !== true) {
      selectionPlan.health = true;
      escalationReasons.push(`${escalation.riskTag}: ${escalation.reason}`);
    }
  }

  let selectedCore = [];
  let unitTotalInventory = null;
  let unitFallbackReason = null;
  if (selectionPlan.unit === "selected") {
    if (
      Array.isArray(selectionPlan.coreFiles) &&
      selectionPlan.coreFiles.length > 0
    ) {
      selectedCore = [...new Set(selectionPlan.coreFiles)].sort();
    } else {
      const coreInventory = (coreUnitFiles ?? collectCoreUnitFiles()).map(
        toRelative,
      );
      const resolved = resolveSelectedCoreUnitTests(changedPaths, {
        inventory: coreInventory,
      });
      unitTotalInventory = resolved.totalUnitFiles;
      unitFallbackReason = resolved.fallbackReason;
      selectionPlan.unit = resolved.scope;
      selectedCore = resolved.files;
    }
  }

  const unitShardTotal = computeUnitShardTotal(
    selectionPlan.unit,
    selectedCore.length,
  );
  const unitShards = Array.from(
    { length: unitShardTotal },
    (_, index) => index + 1,
  );

  const inventory = (functionalFiles ?? functionalInventory()).map(toRelative);
  const selected = selectedFunctionalFiles(
    selectionPlan.functional,
    inventory,
    changedPaths,
  );
  const selectedSet = new Set(selected);
  const notInShardWalk = selected.filter((path) => !inventory.includes(path));

  const {
    shardTotal: functionalShardTotal,
    shards,
    requiredShards,
  } = buildShardAccounting(
    inventory,
    selected,
    timings,
    selectionPlan.functional,
  );

  const staticProfile =
    mode === "full" ? "full" : (selectionPlan.staticProfile ?? "full");
  const runAudit = shouldRunAudit(changedPaths, mode);
  const workflowsChanged = hasWorkflowChanges(changedPaths);
  const runHealth = mode === "full" || selectionPlan.health === true;
  const runUnit = selectionPlan.unit !== "none";
  const runWeb = selectionPlan.web === true;
  const runFunctional = requiredShards.length > 0;
  const runFunctionalUi = selectionPlan.functionalUi === "full";
  const runBuild =
    selectionPlan.build === true ||
    runUnit ||
    runWeb ||
    runFunctional ||
    runFunctionalUi;
  const buildWeb = runWeb || runFunctional || runFunctionalUi;

  const coreReason = unitFallbackReason
    ? `${bucket.description} (fallback to full unit: ${unitFallbackReason})`
    : bucket.description;

  const requiredChecks = {
    static: {
      required: true,
      profile: staticProfile,
      runAudit,
      workflowsChanged,
      reason:
        staticProfile === "docs"
          ? "L0 docs-only static checks (doc links, design chain, planning archive, lint)"
          : "full static checks (actionlint, lint, types, architecture, manifests, script tests, governance)",
    },
    unit: {
      required: runUnit,
      shards: unitShards,
      reason:
        selectionPlan.unit === "full"
          ? `${bucket.name}: core inventory required`
          : selectionPlan.unit === "selected"
            ? `${bucket.name}: ${selectedCore.length} selected core unit files required`
            : `${bucket.name}: core inventory not required by selection`,
    },
    web: {
      required: runWeb,
      reason: runWeb
        ? `${bucket.name}: web build and unit checks required`
        : `${bucket.name}: web checks not required by selection`,
    },
    functional: {
      required: runFunctional,
      shards: requiredShards,
      reason: `${bucket.name}: functional scope ${selectionPlan.functional}`,
    },
    "functional-ui": {
      required: runFunctionalUi,
      reason: `${bucket.name}: functional-ui scope ${selectionPlan.functionalUi}`,
    },
    health: {
      required: runHealth,
      reason: runHealth
        ? `${bucket.name}: full health snapshot (audit, duplication, complexity, coverage) required`
        : `${bucket.name}: health snapshot skipped on L0/L1 PR (runs on L2 full and Nightly)`,
    },
  };

  const wouldSkipFunctionalFiles =
    selectionPlan.functional === "full"
      ? []
      : inventory.filter((path) => !selectedSet.has(path));

  return {
    schemaVersion: 3,
    mode,
    status: "ok",
    generatedAt: new Date().toISOString(),
    sourceSha,
    baseSha,
    policyDigest: policyDigest(),
    classification: bucket.name,
    classificationReason: bucket.description,
    riskTags: [...new Set([bucket.name, ...impact.highRiskTags])].sort(),
    changedPaths,
    unknownPaths: impact.unknownPaths,
    static: {
      profile: staticProfile,
      runAudit,
      workflowsChanged,
    },
    build: {
      required: runBuild,
      buildWeb,
    },
    impact: {
      selectedLanes: impact.selectedLanes,
      laneScopes: Object.fromEntries(
        Object.entries(impact.lanes).map(([lane, detail]) => [
          lane,
          detail.scope,
        ]),
      ),
      highRiskTags: impact.highRiskTags,
      matchedRules: impact.matchedRules,
      impactMapSha256,
    },
    requiredChecks,
    selection: {
      core: {
        scope: selectionPlan.unit,
        files: selectedCore,
        shardTotal: unitShardTotal,
        shards: unitShards,
        totalUnitFiles: unitTotalInventory,
        fallbackReason: unitFallbackReason,
        reason: coreReason,
      },
      functional: {
        scope: selectionPlan.functional,
        suites: POLICY.functionalSuites[selectionPlan.functional] ?? [],
        files: selected,
        notInShardWalk,
        shards,
        shardTotal: functionalShardTotal,
        reasons: [bucket.description, ...escalationReasons],
      },
      functionalUi: {
        scope: selectionPlan.functionalUi,
        files: manifest.groups.functionalUi.length,
        reason: bucket.description,
      },
    },
    audit: {
      wouldSkipChecks: Object.entries(requiredChecks)
        .filter(([, check]) => !check.required)
        .map(([name]) => name),
      wouldSkipFunctionalFiles,
      note:
        mode === "full"
          ? "full regression mode: all verification lanes are required"
          : "active selection: non-required lanes are skipped at job level and verified by Arbor Merge Gate",
    },
  };
}

function errorPlan(sourceSha, baseSha, error) {
  const digest = policyDigest();
  const allShards = Array.from(
    { length: FUNCTIONAL_SHARD_TOTAL },
    (_, i) => i + 1,
  );
  const allUnitShards = Array.from(
    { length: UNIT_SHARD_TOTAL },
    (_, i) => i + 1,
  );
  return {
    schemaVersion: 3,
    mode: "full",
    status: "error",
    error: error instanceof Error ? error.message : String(error),
    generatedAt: new Date().toISOString(),
    sourceSha,
    baseSha,
    policyDigest: digest,
    classification: "unclassified",
    classificationReason: `plan generation failed: ${error instanceof Error ? error.message : String(error)}`,
    riskTags: ["unclassified"],
    changedPaths: [],
    unknownPaths: [],
    static: {
      profile: "full",
      runAudit: true,
      workflowsChanged: true,
    },
    build: {
      required: true,
      buildWeb: true,
    },
    impact: {
      selectedLanes: [],
      laneScopes: {},
      highRiskTags: [],
      matchedRules: [],
      impactMapSha256,
    },
    requiredChecks: {
      static: {
        required: true,
        profile: "full",
        runAudit: true,
        workflowsChanged: true,
        reason: "always required",
      },
      unit: {
        required: true,
        shards: allUnitShards,
        reason: "plan error: conservative full selection",
      },
      web: {
        required: true,
        reason: "plan error: conservative full selection",
      },
      functional: {
        required: true,
        shards: allShards,
        reason: "plan error: conservative full selection",
      },
      "functional-ui": {
        required: true,
        reason: "plan error: conservative full selection",
      },
      health: { required: true, reason: "plan error: conservative full" },
    },
    selection: {
      core: {
        scope: "full",
        files: [],
        shardTotal: UNIT_SHARD_TOTAL,
        shards: allUnitShards,
        totalUnitFiles: null,
        fallbackReason: "plan-error",
        reason: "plan error: conservative full selection",
      },
      functional: {
        scope: "full",
        suites: [],
        files: [],
        notInShardWalk: [],
        shards: {},
        shardTotal: FUNCTIONAL_SHARD_TOTAL,
        reasons: ["plan error: conservative full selection"],
      },
      functionalUi: {
        scope: "full",
        files: manifest.groups.functionalUi.length,
        reason: "plan error: conservative full selection",
      },
    },
    audit: {
      wouldSkipChecks: [],
      wouldSkipFunctionalFiles: [],
      note: "plan generation failed; conservative full selection is required",
    },
  };
}

export function githubOutputsFromPlan(plan) {
  const runUnit = plan.requiredChecks?.unit?.required === true;
  const runWeb = plan.requiredChecks?.web?.required === true;
  const runFunctional = plan.requiredChecks?.functional?.required === true;
  const runFunctionalUi =
    plan.requiredChecks?.["functional-ui"]?.required === true;
  const runHealth = plan.requiredChecks?.health?.required !== false;
  const requiredShards = Array.isArray(plan.requiredChecks?.functional?.shards)
    ? plan.requiredChecks.functional.shards
    : [];
  const functionalShardTotal = runFunctional
    ? (plan.selection?.functional?.shardTotal ?? requiredShards.length)
    : 0;
  const runBuild =
    plan.build?.required === true ||
    runUnit ||
    runWeb ||
    runFunctional ||
    runFunctionalUi;
  const buildWeb =
    plan.build?.buildWeb === true || runWeb || runFunctional || runFunctionalUi;
  const unitScope = plan.selection?.core?.scope ?? "full";
  const unitShardTotal = !runUnit
    ? 0
    : typeof plan.selection?.core?.shardTotal === "number"
      ? plan.selection.core.shardTotal
      : computeUnitShardTotal(
          unitScope,
          plan.selection?.core?.files?.length ?? 0,
        );
  const unitShards = Array.from(
    { length: unitShardTotal },
    (_, index) => index + 1,
  );
  const collectCoverage =
    plan.mode === "full" && runUnit && unitScope === "full";
  const coverageMode = collectCoverage
    ? "full"
    : runUnit
      ? "focused"
      : "not-run";
  const staticProfile =
    plan.static?.profile ?? plan.requiredChecks?.static?.profile ?? "full";
  const runAudit =
    plan.static?.runAudit ??
    plan.requiredChecks?.static?.runAudit ??
    plan.mode === "full";
  const workflowsChanged =
    plan.static?.workflowsChanged ??
    plan.requiredChecks?.static?.workflowsChanged ??
    false;

  return {
    mode: plan.mode ?? "full",
    classification: plan.classification ?? "unclassified",
    base_sha: plan.baseSha ?? "",
    static_profile: staticProfile,
    workflows_changed: String(workflowsChanged),
    run_audit: String(runAudit),
    run_health: String(runHealth),
    run_build: String(runBuild),
    build_web: String(buildWeb),
    run_unit: String(runUnit),
    unit_scope: unitScope,
    unit_shards_json: JSON.stringify(unitShards),
    unit_shard_total: String(unitShardTotal),
    collect_coverage: String(collectCoverage),
    coverage_mode: coverageMode,
    run_web: String(runWeb),
    run_functional: String(runFunctional),
    functional_scope: plan.selection?.functional?.scope ?? "full",
    functional_shard_total: String(functionalShardTotal),
    required_shards_json: JSON.stringify(requiredShards),
    run_functional_ui: String(runFunctionalUi),
  };
}

function runGit(args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      result.error?.message ?? result.stderr.trim() ?? "git failed",
    );
  }
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseArguments(args) {
  const options = { changed: [], mode: "active" };
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index + 1];
    switch (args[index]) {
      case "--base":
        if (!value) throw new Error("--base requires a Git ref");
        options.base = value;
        index += 1;
        break;
      case "--head":
        if (!value) throw new Error("--head requires a Git ref");
        options.head = value;
        index += 1;
        break;
      case "--changed":
        if (!value) throw new Error("--changed requires a path");
        options.changed.push(value);
        index += 1;
        break;
      case "--mode":
        if (!value || (value !== "active" && value !== "full")) {
          throw new Error("--mode must be 'active' or 'full'");
        }
        options.mode = value;
        index += 1;
        break;
      case "--output":
        if (!value) throw new Error("--output requires a file path");
        options.output = value;
        index += 1;
        break;
      case "--github-outputs":
        if (!value)
          throw new Error("--github-outputs requires a plan JSON path");
        options.githubOutputs = value;
        index += 1;
        break;
      case "--report":
        if (!value) throw new Error("--report requires a plan JSON path");
        options.report = value;
        index += 1;
        break;
      case "--shard":
        if (!value?.includes("/"))
          throw new Error("--shard requires <index>/<total>");
        options.shard = value;
        index += 1;
        break;
      case "--check":
        if (!value) throw new Error("--check requires a check name");
        options.check = value;
        index += 1;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${args[index]}`);
    }
  }
  return options;
}

function writePlan(path, plan) {
  writeFileSync(path, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
}

function generatePlan(options) {
  if (options.changed.length > 0) {
    return buildCiPlan(options.changed, {
      mode: options.mode,
    });
  }
  const sourceSha = runGit(["rev-parse", options.head ?? "HEAD"])[0];
  const baseSha = runGit(["rev-parse", options.base])[0];
  const changedPaths = runGit([
    "diff",
    "--name-only",
    "--diff-filter=ACMRD",
    "--no-renames",
    `${baseSha}`,
    `${sourceSha}`,
  ]);
  return buildCiPlan(changedPaths, {
    sourceSha,
    baseSha,
    mode: options.mode,
  });
}

const usage = [
  "Usage:",
  "  node scripts/ci/plan.mjs --base <sha> [--head <sha>] [--mode active|full] [--output <file>]",
  "  node scripts/ci/plan.mjs --changed <path> [--changed <path> ...] [--mode active|full]",
  "  node scripts/ci/plan.mjs --github-outputs <plan.json>",
  "  node scripts/ci/plan.mjs --report <plan.json> [--shard <n>/<total> | --check <name>]",
].join("\n");

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log(usage);
    } else if (options.githubOutputs) {
      const plan = JSON.parse(readFileSync(options.githubOutputs, "utf8"));
      for (const [key, value] of Object.entries(githubOutputsFromPlan(plan))) {
        console.log(`${key}=${value}`);
      }
    } else if (options.report) {
      const plan = JSON.parse(readFileSync(options.report, "utf8"));
      if (options.shard) {
        const [index, total] = options.shard.split("/").map(Number);
        if (
          !Number.isInteger(index) ||
          !Number.isInteger(total) ||
          index < 1 ||
          total < 1 ||
          index > total
        )
          throw new Error(`invalid --shard value: ${options.shard}`);
        console.log(shardSummaryMarkdown(plan, index, total));
      } else if (options.check) {
        console.log(checkSummaryMarkdown(plan, options.check));
      } else {
        console.log(planSummaryMarkdown(plan));
      }
    } else {
      if (!options.base && options.changed.length === 0) {
        throw new Error("--base or --changed is required");
      }
      let plan;
      try {
        plan = generatePlan(options);
      } catch (error) {
        // A broken planner must never fail the workflow or drop obligations:
        // degrade to a conservative full-selection plan.
        plan = errorPlan(null, options.base ?? null, error);
        console.error(
          `ci plan: generation failed, emitting conservative fallback: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (options.output) writePlan(options.output, plan);
      else console.log(JSON.stringify(plan, null, 2));
    }
  } catch (error) {
    console.error(
      `ci plan: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 2;
  }
}

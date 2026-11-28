#!/usr/bin/env node
// CI verification-plan generator — impact-analysis selection & full-mode gate.
//
// Reuses the checked test-impact planner (scripts/testing/plan-test-impact.mjs
// + tests/impact-map.json), policy classification (scripts/ci/policy.mjs), and
// manifest-backed LPT functional sharding (scripts/testing/functional-shard.mjs
// + tests/ci-timings.json) to emit an auditable CI Plan for a base..head diff.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectFunctionalShardFiles,
  loadFunctionalTimings,
  packShards,
} from "../testing/functional-shard.mjs";
import { planTestImpact } from "../testing/plan-test-impact.mjs";
import {
  classifyPolicy,
  escalateFunctional,
  escalateLane,
  POLICY,
  policyDigest,
} from "./policy.mjs";

export { POLICY, policyDigest };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const manifest = JSON.parse(
  readFileSync(join(root, "tests/manifest.json"), "utf8"),
);
const impactMapSha256 = createHash("sha256")
  .update(readFileSync(join(root, "tests/impact-map.json")))
  .digest("hex");

// Must mirror the functional and unit matrix widths in .github/workflows/ci.yml.
export const FUNCTIONAL_SHARD_TOTAL = 10;
export const UNIT_SHARD_TOTAL = 4;

const toRelative = (path) => {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  return normalized.startsWith(`${root}/`)
    ? normalized.slice(root.length + 1)
    : normalized;
};

function functionalInventory() {
  return collectFunctionalShardFiles().map(toRelative);
}

function selectedFunctionalFiles(scope, inventory) {
  if (scope === "full") return [...inventory];
  if (scope === "smoke" || scope === "smoke+risk-selected") {
    const suites = POLICY.functionalSuites[scope] ?? [];
    return [
      ...new Set(suites.flatMap((suite) => manifest.groups[suite] ?? [])),
    ].sort();
  }
  return [];
}

function selectedCoreFiles(plan) {
  return plan.unit === "selected"
    ? [...new Set(plan.coreFiles ?? [])].sort()
    : [];
}

function buildShardAccounting(inventory, selected, timings) {
  const inventoryBins = packShards(inventory, FUNCTIONAL_SHARD_TOTAL, timings);
  const selectedBins = packShards(selected, FUNCTIONAL_SHARD_TOTAL, timings);
  const shards = {};
  const requiredShards = [];
  for (let index = 0; index < FUNCTIONAL_SHARD_TOTAL; index += 1) {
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
  return { shards, requiredShards };
}

export function buildCiPlan(
  changedPathsInput,
  {
    sourceSha = null,
    baseSha = null,
    functionalFiles = null,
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
            "full regression mode (push to master or explicit full-ci request)",
          plan: {
            unit: "full",
            functional: "full",
            functionalUi: "full",
            web: true,
          },
        }
      : classifyPolicy(changedPaths);

  const selectionPlan = structuredClone(bucket.plan);
  const escalationReasons = [];
  for (const escalation of POLICY.escalations) {
    if (!impact.highRiskTags.includes(escalation.riskTag)) continue;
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
  }

  const inventory = (functionalFiles ?? functionalInventory()).map(toRelative);
  const selected = selectedFunctionalFiles(selectionPlan.functional, inventory);
  const selectedCore = selectedCoreFiles(selectionPlan);
  const selectedSet = new Set(selected);
  const notInShardWalk = selected.filter((path) => !inventory.includes(path));

  const { shards, requiredShards } = buildShardAccounting(
    inventory,
    selected,
    timings,
  );

  const requiredChecks = {
    static: {
      required: true,
      reason:
        "always required (lint, types, architecture, naming, source-lines)",
    },
    unit: {
      required: selectionPlan.unit !== "none",
      reason:
        selectionPlan.unit === "full"
          ? `${bucket.name}: core inventory required`
          : selectionPlan.unit === "selected"
            ? `${bucket.name}: selected core files required`
            : `${bucket.name}: core inventory not required by selection`,
    },
    web: {
      required: selectionPlan.web === true,
      reason: selectionPlan.web
        ? `${bucket.name}: web build and unit checks required`
        : `${bucket.name}: web checks not required by selection`,
    },
    functional: {
      required: requiredShards.length > 0,
      shards: requiredShards,
      reason: `${bucket.name}: functional scope ${selectionPlan.functional}`,
    },
    "functional-ui": {
      required: selectionPlan.functionalUi === "full",
      reason: `${bucket.name}: functional-ui scope ${selectionPlan.functionalUi}`,
    },
    health: {
      required: true,
      reason: "always required (audit + health snapshot)",
    },
  };

  const wouldSkipFunctionalFiles =
    selectionPlan.functional === "full"
      ? []
      : inventory.filter((path) => !selectedSet.has(path));

  return {
    schemaVersion: 2,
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
        reason: bucket.description,
      },
      functional: {
        scope: selectionPlan.functional,
        suites: POLICY.functionalSuites[selectionPlan.functional] ?? [],
        files: selected,
        notInShardWalk,
        shards,
        shardTotal: FUNCTIONAL_SHARD_TOTAL,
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
  return {
    schemaVersion: 2,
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
    impact: {
      selectedLanes: [],
      laneScopes: {},
      highRiskTags: [],
      matchedRules: [],
      impactMapSha256,
    },
    requiredChecks: {
      static: { required: true, reason: "always required" },
      unit: {
        required: true,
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
      health: { required: true, reason: "always required" },
    },
    selection: {
      core: {
        scope: "full",
        files: [],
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
  const requiredShards = Array.isArray(plan.requiredChecks?.functional?.shards)
    ? plan.requiredChecks.functional.shards
    : [];
  const runBuild = runUnit || runWeb || runFunctional || runFunctionalUi;
  const buildWeb = runWeb || runFunctional || runFunctionalUi;
  const unitScope = plan.selection?.core?.scope ?? "full";
  const unitShards = !runUnit
    ? []
    : unitScope === "selected"
      ? [1]
      : Array.from({ length: UNIT_SHARD_TOTAL }, (_, index) => index + 1);
  const unitShardTotal = unitShards.length;
  const collectCoverage =
    plan.mode === "full" && runUnit && unitScope === "full";
  const coverageMode = collectCoverage
    ? "full"
    : runUnit
      ? "focused"
      : "not-run";

  return {
    mode: plan.mode ?? "full",
    classification: plan.classification ?? "unclassified",
    base_sha: plan.baseSha ?? "",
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

const shortSha = (sha) =>
  typeof sha === "string" && sha.length >= 8 ? sha.slice(0, 8) : (sha ?? "—");

function listSection(title, paths, cap = 40) {
  if (paths.length === 0) return [];
  const lines = [`- ${title} (${paths.length}):`];
  for (const path of paths.slice(0, cap)) lines.push(`  - \`${path}\``);
  if (paths.length > cap) lines.push(`  - … and ${paths.length - cap} more`);
  return lines;
}

export function planSummaryMarkdown(plan) {
  const selection = plan.selection ?? {};
  const core = selection.core?.scope ?? "—";
  const functional = selection.functional?.scope ?? "—";
  const functionalUi = selection.functionalUi?.scope ?? "—";
  const required = Object.entries(plan.requiredChecks ?? {})
    .filter(([, check]) => check.required)
    .map(([name, check]) =>
      name === "functional" && Array.isArray(check.shards)
        ? `functional (shards ${check.shards.join(",")})`
        : name,
    );
  const shardEst = Object.entries(selection.functional?.shards ?? {})
    .map(
      ([idx, s]) =>
        `#${idx}:${s.selected}f/${Math.round(s.estimatedSeconds ?? 0)}s`,
    )
    .join(" · ");
  return [
    "## Arbor CI plan",
    "",
    "| Field | Value |",
    "|---|---|",
    `| Status | ${plan.status} |`,
    `| Mode | ${plan.mode ?? "active"} |`,
    `| Source / base | \`${shortSha(plan.sourceSha)}\` / \`${shortSha(plan.baseSha)}\` |`,
    `| Classification | ${plan.classification} |`,
    `| Risk tags | ${plan.riskTags.join(", ")} |`,
    `| Policy digest | \`${plan.policyDigest}\` |`,
    `| Changed paths | ${plan.changedPaths.length} |`,
    "",
    `- Selected: core **${core}** (${selection.core?.files?.length ?? 0} files) · functional **${functional}** (${selection.functional?.files?.length ?? 0} files) · functional-ui **${functionalUi}**`,
    shardEst ? `- Functional shards (LPT): ${shardEst}` : null,
    `- Required checks: ${required.join(", ")}`,
    `- Skipped checks: ${plan.audit?.wouldSkipChecks?.join(", ") || "none"}.`,
    "",
    plan.audit?.note ?? "",
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

export function shardSummaryMarkdown(plan, index, total) {
  const selected = plan.selection?.functional?.files ?? [];
  const timings = loadFunctionalTimings();
  const bin = packShards(selected, total, timings)[index - 1];
  const scope = plan.selection?.functional?.scope ?? "—";
  const active = bin.files.length > 0;
  return [
    `## CI plan report — functional shard ${index}/${total}`,
    "",
    `- Plan status: ${plan.status}; mode: ${plan.mode ?? "active"}; classification: ${plan.classification}; functional selection: ${scope}`,
    `- Selected files for this shard: **${bin.files.length}** (est. **${bin.weightSeconds}s**).`,
    ...listSection("Assigned files", bin.files),
    active
      ? ""
      : "- Selection does not require any functional file for this shard.",
    "",
    active
      ? "- This shard runs the selected files."
      : "- This shard is not required and exits without running tests.",
    "",
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

export function checkSummaryMarkdown(plan, checkName) {
  const check = plan.requiredChecks?.[checkName];
  const required = check?.required === true;
  return [
    `## CI plan report — ${checkName}`,
    "",
    `- Plan status: ${plan.status}; mode: ${plan.mode ?? "active"}; classification: ${plan.classification}`,
    `- Required by selection: **${required ? "yes" : "no"}** — ${check?.reason ?? "unknown check"}`,
    "",
    required
      ? "- This check runs its selected inventory."
      : "- This check is not required and skipped.",
    "",
  ].join("\n");
}

function writePlan(path, plan) {
  writeFileSync(path, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
}

function generatePlan(options) {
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
      if (!options.base) throw new Error("--base is required");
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

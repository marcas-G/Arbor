// Markdown report and GitHub Actions output formatters for Arbor CI plans.
import {
  loadFunctionalTimings,
  packShards,
} from "../testing/functional-shard.mjs";
import { computeUnitShardTotal } from "./unit-selection.mjs";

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
    typeof plan.coverage?.collect === "boolean"
      ? plan.coverage.collect && runUnit && unitScope === "full"
      : plan.mode === "full" && runUnit && unitScope === "full";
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
  const coreShards = selection.core?.shardTotal ?? 0;
  const functional = selection.functional?.scope ?? "—";
  const functionalShards = selection.functional?.shardTotal ?? 0;
  const functionalUi = selection.functionalUi?.scope ?? "—";
  const staticProfile =
    plan.static?.profile ?? plan.requiredChecks?.static?.profile ?? "full";
  const required = Object.entries(plan.requiredChecks ?? {})
    .filter(([, check]) => check.required)
    .map(([name, check]) =>
      name === "functional" && Array.isArray(check.shards)
        ? `functional (${check.shards.length}/${functionalShards} shards: ${check.shards.join(",")})`
        : name === "unit" && Array.isArray(check.shards)
          ? `unit (${check.shards.length} shards)`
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
    `| Static profile | ${staticProfile} (audit: ${plan.static?.runAudit ? "yes" : "no"}) |`,
    `| Risk tags | ${plan.riskTags.join(", ")} |`,
    `| Policy digest | \`${plan.policyDigest}\` |`,
    `| Changed paths | ${plan.changedPaths.length} |`,
    "",
    `- Selected: core **${core}** (${selection.core?.files?.length ?? 0} files, ${coreShards} shards) · functional **${functional}** (${selection.functional?.files?.length ?? 0} files, ${functionalShards} shards) · functional-ui **${functionalUi}**`,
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
  const effectiveTotal = total || plan.selection?.functional?.shardTotal || 1;
  const bin = packShards(selected, effectiveTotal, timings)[index - 1];
  const scope = plan.selection?.functional?.scope ?? "—";
  const active = bin.files.length > 0;
  return [
    `## CI plan report — functional shard ${index}/${effectiveTotal}`,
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

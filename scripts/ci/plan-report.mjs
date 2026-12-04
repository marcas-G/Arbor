// Markdown report formatters for Arbor CI plans, functional shards, and checks.
import {
  loadFunctionalTimings,
  packShards,
} from "../testing/functional-shard.mjs";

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

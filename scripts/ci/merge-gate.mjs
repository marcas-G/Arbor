#!/usr/bin/env node
// Arbor Merge Gate evaluator.
//
// Validates every CI job's actual outcome against the auditable CI plan
// outputs emitted by `plan`. Prevents skipped required jobs from silently
// passing branch protection and enforces `health` (audit, duplication, P0
// defect delta, whitespace, and coverage merge) as merge-blocking.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VALID_RESULTS = new Set(["success", "failure", "cancelled", "skipped"]);

export function evaluateMergeGate({ outputs, results }) {
  const failures = [];
  const rows = [];

  const checkResult = (name, required, actual) => {
    const normalized = VALID_RESULTS.has(actual)
      ? actual
      : `unknown(${actual})`;
    let verdict = "pass";
    let detail = required ? "required check succeeded" : "not required by plan";

    if (required) {
      if (actual !== "success") {
        verdict = "fail";
        detail =
          actual === "skipped"
            ? "unexpected skip for required check"
            : `required check ended with ${normalized}`;
        failures.push(`${name}: ${detail}`);
      }
    } else if (actual !== "skipped" && actual !== "success") {
      verdict = "fail";
      detail = `non-required check ended with ${normalized}`;
      failures.push(`${name}: ${detail}`);
    }

    rows.push({
      check: name,
      required,
      result: normalized,
      verdict,
      detail,
    });
  };

  checkResult("plan", true, results.plan);
  checkResult("static", true, results.static);

  const planSucceeded = results.plan === "success";
  const bool = (value, fallback) =>
    value === "true" ? true : value === "false" ? false : fallback;

  // If `plan` failed or did not emit outputs, fail closed on every lane.
  const runBuild = planSucceeded ? bool(outputs.run_build, true) : true;
  const runUnit = planSucceeded ? bool(outputs.run_unit, true) : true;
  const runWeb = planSucceeded ? bool(outputs.run_web, true) : true;
  const runFunctional = planSucceeded
    ? bool(outputs.run_functional, true)
    : true;
  const runFunctionalUi = planSucceeded
    ? bool(outputs.run_functional_ui, true)
    : true;
  const runHealth = planSucceeded ? bool(outputs.run_health, true) : true;

  checkResult("build", runBuild, results.build);
  checkResult("unit", runUnit, results.unit);
  checkResult("web", runWeb, results.web);
  checkResult("functional", runFunctional, results.functional);
  checkResult("functional-ui", runFunctionalUi, results["functional-ui"]);
  checkResult("health", runHealth, results.health);

  return {
    ok: failures.length === 0,
    mode: outputs.mode || "unknown",
    classification: outputs.classification || "unknown",
    failures,
    rows,
  };
}

export function formatMergeGateMarkdown(verdict) {
  const lines = [
    "## Arbor Merge Gate",
    "",
    `- Verdict: **${verdict.ok ? "PASS" : "FAIL"}**`,
    `- Mode: \`${verdict.mode}\` · Classification: \`${verdict.classification}\``,
    "",
    "| Check | Required | Actual | Verdict | Detail |",
    "|---|---|---|---|---|",
    ...verdict.rows.map(
      (row) =>
        `| ${row.check} | ${row.required ? "yes" : "no"} | \`${row.result}\` | ${row.verdict === "pass" ? "PASS" : "FAIL"} | ${row.detail} |`,
    ),
    "",
  ];
  if (verdict.failures.length > 0) {
    lines.push("### Gate failures", "");
    for (const failure of verdict.failures) lines.push(`- ${failure}`);
    lines.push("");
  }
  return lines.join("\n");
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const env = process.env;
  const verdict = evaluateMergeGate({
    outputs: {
      mode: env.PLAN_MODE ?? "",
      classification: env.PLAN_CLASSIFICATION ?? "",
      run_build: env.PLAN_RUN_BUILD ?? "",
      run_unit: env.PLAN_RUN_UNIT ?? "",
      run_web: env.PLAN_RUN_WEB ?? "",
      run_functional: env.PLAN_RUN_FUNCTIONAL ?? "",
      run_functional_ui: env.PLAN_RUN_FUNCTIONAL_UI ?? "",
      run_health: env.PLAN_RUN_HEALTH ?? "",
    },
    results: {
      plan: env.RESULT_PLAN ?? "",
      static: env.RESULT_STATIC ?? "",
      build: env.RESULT_BUILD ?? "",
      unit: env.RESULT_UNIT ?? "",
      web: env.RESULT_WEB ?? "",
      functional: env.RESULT_FUNCTIONAL ?? "",
      "functional-ui": env.RESULT_FUNCTIONAL_UI ?? "",
      health: env.RESULT_HEALTH ?? "",
    },
  });
  console.log(formatMergeGateMarkdown(verdict));
  if (!verdict.ok) {
    console.error(`Arbor Merge Gate failed: ${verdict.failures.join("; ")}`);
    process.exitCode = 1;
  }
}

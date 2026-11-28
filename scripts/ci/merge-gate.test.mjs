import assert from "node:assert/strict";
import test from "node:test";
import { evaluateMergeGate, formatMergeGateMarkdown } from "./merge-gate.mjs";

test("merge gate passes when all required lanes and health succeed and non-required lanes are skipped", () => {
  const verdict = evaluateMergeGate({
    outputs: {
      mode: "active",
      classification: "docs-only",
      run_build: "false",
      run_unit: "false",
      run_web: "false",
      run_functional: "false",
      run_functional_ui: "false",
    },
    results: {
      plan: "success",
      static: "success",
      build: "skipped",
      unit: "skipped",
      web: "skipped",
      functional: "skipped",
      "functional-ui": "skipped",
      health: "success",
    },
  });
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.failures, []);
  const markdown = formatMergeGateMarkdown(verdict);
  assert.match(markdown, /Verdict: \*\*PASS\*\*/);
});

test("merge gate fails if health fails or is skipped", () => {
  for (const healthResult of ["failure", "skipped", "cancelled"]) {
    const verdict = evaluateMergeGate({
      outputs: {
        mode: "active",
        classification: "docs-only",
        run_build: "false",
        run_unit: "false",
        run_web: "false",
        run_functional: "false",
        run_functional_ui: "false",
      },
      results: {
        plan: "success",
        static: "success",
        build: "skipped",
        unit: "skipped",
        web: "skipped",
        functional: "skipped",
        "functional-ui": "skipped",
        health: healthResult,
      },
    });
    assert.equal(verdict.ok, false, healthResult);
    assert.ok(
      verdict.failures.some((msg) => msg.startsWith("health:")),
      healthResult,
    );
  }
});

test("merge gate fails if a required lane is unexpectedly skipped", () => {
  const verdict = evaluateMergeGate({
    outputs: {
      mode: "active",
      classification: "web",
      run_build: "true",
      run_unit: "false",
      run_web: "true",
      run_functional: "false",
      run_functional_ui: "true",
    },
    results: {
      plan: "success",
      static: "success",
      build: "success",
      unit: "skipped",
      web: "skipped",
      functional: "skipped",
      "functional-ui": "success",
      health: "success",
    },
  });
  assert.equal(verdict.ok, false);
  assert.ok(
    verdict.failures.some((msg) => msg.includes("web: unexpected skip")),
  );
});

test("merge gate fails closed when plan itself fails or outputs are missing", () => {
  const verdict = evaluateMergeGate({
    outputs: {},
    results: {
      plan: "failure",
      static: "success",
      build: "skipped",
      unit: "skipped",
      web: "skipped",
      functional: "skipped",
      "functional-ui": "skipped",
      health: "success",
    },
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.failures.some((msg) => msg.startsWith("plan:")));
  assert.ok(verdict.failures.some((msg) => msg.startsWith("unit:")));
  assert.ok(verdict.failures.some((msg) => msg.startsWith("functional:")));
});

test("merge gate fails when a non-required lane fails or is cancelled", () => {
  const verdict = evaluateMergeGate({
    outputs: {
      mode: "active",
      classification: "docs-only",
      run_build: "false",
      run_unit: "false",
      run_web: "false",
      run_functional: "false",
      run_functional_ui: "false",
    },
    results: {
      plan: "success",
      static: "success",
      build: "skipped",
      unit: "cancelled",
      web: "skipped",
      functional: "skipped",
      "functional-ui": "skipped",
      health: "success",
    },
  });
  assert.equal(verdict.ok, false);
  assert.ok(
    verdict.failures.some((msg) =>
      msg.includes("unit: non-required check ended with cancelled"),
    ),
  );
});

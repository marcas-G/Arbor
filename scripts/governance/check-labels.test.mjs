import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BUG_REPORT_REQUIRED_FIELD_IDS,
  checkRepositoryGovernanceLabels,
  diffLiveLabels,
  loadTemplatesFromDisk,
  parseIssueFormMetadata,
  syncLiveLabels,
  validateIssueTemplates,
  validateLabelManifest,
} from "./check-labels.mjs";

const checkedInManifest = JSON.parse(
  readFileSync(new URL("../../.github/labels.json", import.meta.url), "utf8"),
);

test("checked-in .github/labels.json and .github/ISSUE_TEMPLATE forms are valid", () => {
  const result = checkRepositoryGovernanceLabels();
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.equal(result.issueFormCount, 3);
  assert.ok(result.labelCount >= 40);
  for (const required of ["type", "priority", "area", "severity", "triage"]) {
    assert.ok(result.namespaces[required] > 0, `missing namespace ${required}`);
  }
});

test("validateLabelManifest rejects duplicates, invalid hex colors, and namespace prefix mismatches", () => {
  const broken = structuredClone(checkedInManifest);
  broken.labels.push({ ...broken.labels[0] });
  broken.labels.push({
    name: "area/bad-color",
    color: "#0E8A16",
    description: "Invalid uppercase/hash color",
    namespace: "area",
  });
  broken.labels.push({
    name: "unprefixed-priority",
    color: "fbca04",
    description: "Wrong prefix for priority namespace",
    namespace: "priority",
  });

  const result = validateLabelManifest(broken);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) => error.includes("duplicate label name")),
  );
  assert.ok(
    result.errors.some((error) => error.includes("6 lowercase hex characters")),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("must start with 'priority/'"),
    ),
  );
});

test("bug_report.yml requires only 4 core fields and keeps triage fields optional", () => {
  const templates = loadTemplatesFromDisk();
  const parsed = parseIssueFormMetadata(templates.get("bug_report.yml"));
  const requiredFieldIds = parsed.fields
    .filter((field) => field.id !== null && field.required)
    .map((field) => field.id);
  assert.deepEqual(requiredFieldIds, BUG_REPORT_REQUIRED_FIELD_IDS);

  const optionalIds = new Set(
    parsed.fields
      .filter((field) => field.id !== null && !field.required)
      .map((field) => field.id),
  );
  for (const triageField of [
    "area",
    "severity",
    "impact",
    "acceptance_criteria",
    "non_goals",
  ]) {
    assert.ok(
      optionalIds.has(triageField),
      `expected '${triageField}' to be optional in bug_report.yml`,
    );
  }
});

test("validateIssueTemplates rejects undeclared labels, blank_issues_enabled: true, and missing required fields", () => {
  const templates = loadTemplatesFromDisk();
  templates.set(
    "config.yml",
    templates
      .get("config.yml")
      .replace("blank_issues_enabled: false", "blank_issues_enabled: true"),
  );
  templates.set(
    "bug_report.yml",
    templates
      .get("bug_report.yml")
      .replace('"type/bug"', '"type/nonexistent"')
      .replace("id: steps_to_reproduce", "id: optional_notes"),
  );
  templates.set(
    "technical_debt.yml",
    templates
      .get("technical_debt.yml")
      .replace("id: non_goals", "id: optional_notes"),
  );

  const result = validateIssueTemplates({
    labelsManifest: checkedInManifest,
    templates,
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((error) =>
      error.includes("blank_issues_enabled: false"),
    ),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("undeclared label 'type/nonexistent'"),
    ),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes(
        "bug_report.yml: missing required field 'steps_to_reproduce'",
      ),
    ),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("technical_debt.yml: missing required field 'non_goals'"),
    ),
  );
});

test("diffLiveLabels and syncLiveLabels detect missing, drifted, and unexpected labels", () => {
  const sampleManifest = [
    { name: "type/bug", color: "d73a4a", description: "Confirmed defect" },
    { name: "priority/p0", color: "b60205", description: "Blocks release" },
  ];
  const sampleLive = [
    { name: "type/bug", color: "ffffff", description: "Old description" },
    { name: "legacy/extra", color: "cccccc", description: "Unexpected" },
  ];

  const diff = diffLiveLabels(sampleManifest, sampleLive);
  assert.equal(diff.inSync, false);
  assert.deepEqual(
    diff.missing.map((item) => item.name),
    ["priority/p0"],
  );
  assert.deepEqual(
    diff.drifted.map((item) => item.name),
    ["type/bug"],
  );
  assert.deepEqual(diff.unexpected, ["legacy/extra"]);

  const calls = [];
  const operations = syncLiveLabels(diff, {
    runGh: (args) => calls.push(args),
  });
  assert.equal(operations.length, 2);
  assert.deepEqual(calls[0].slice(0, 3), ["label", "create", "priority/p0"]);
  assert.deepEqual(calls[1].slice(0, 3), ["label", "edit", "type/bug"]);
});

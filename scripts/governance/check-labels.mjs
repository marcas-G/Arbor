import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const defaultManifestPath = join(root, ".github/labels.json");
const defaultTemplatesDir = join(root, ".github/ISSUE_TEMPLATE");

export const REQUIRED_NAMESPACES = [
  "type",
  "priority",
  "area",
  "severity",
  "triage",
];

export const ALLOWED_NAMESPACES = new Set([
  ...REQUIRED_NAMESPACES,
  "workflow",
  "github-default",
]);

export const EXPECTED_ISSUE_FORMS = [
  "bug_report.yml",
  "feature_or_proposal.yml",
  "technical_debt.yml",
];

export const REQUIRED_FORM_FIELD_IDS = [
  "problem",
  "current_behavior",
  "expected_behavior",
  "evidence",
  "impact",
  "acceptance_criteria",
  "non_goals",
];

export const BUG_REPORT_REQUIRED_FIELD_IDS = [
  "what_happened",
  "expected_behavior",
  "steps_to_reproduce",
  "environment",
];

export const REQUIRED_FORM_FIELD_IDS_BY_FORM = {
  "bug_report.yml": BUG_REPORT_REQUIRED_FIELD_IDS,
  "feature_or_proposal.yml": REQUIRED_FORM_FIELD_IDS,
  "technical_debt.yml": REQUIRED_FORM_FIELD_IDS,
};

export const OPTIONAL_AREA_FORMS = new Set(["bug_report.yml"]);

function stripQuotes(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function validateLabelManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") {
    return { ok: false, errors: ["labels manifest must be a JSON object"] };
  }
  if (manifest.schemaVersion !== 1) {
    errors.push(`unsupported schemaVersion: ${String(manifest.schemaVersion)}`);
  }
  if (!Array.isArray(manifest.labels) || manifest.labels.length === 0) {
    errors.push("labels manifest must contain a non-empty labels array");
    return { ok: false, errors };
  }

  const seenNames = new Set();
  const namespaceCounts = new Map();

  for (const [index, entry] of manifest.labels.entries()) {
    const labelRef = entry?.name ?? `labels[${index}]`;
    if (!entry || typeof entry !== "object") {
      errors.push(`labels[${index}] must be an object`);
      continue;
    }
    if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
      errors.push(`${labelRef}: name must be a non-empty string`);
    } else if (seenNames.has(entry.name)) {
      errors.push(`duplicate label name: ${entry.name}`);
    } else {
      seenNames.add(entry.name);
    }

    if (
      typeof entry.color !== "string" ||
      !/^[0-9a-f]{6}$/u.test(entry.color)
    ) {
      errors.push(
        `${labelRef}: color must be 6 lowercase hex characters (got ${String(entry.color)})`,
      );
    }

    if (
      typeof entry.description !== "string" ||
      entry.description.trim().length === 0 ||
      entry.description.length > 100
    ) {
      errors.push(
        `${labelRef}: description must be 1..100 characters (got ${String(entry.description?.length ?? 0)})`,
      );
    }

    if (
      typeof entry.namespace !== "string" ||
      !ALLOWED_NAMESPACES.has(entry.namespace)
    ) {
      errors.push(
        `${labelRef}: unsupported namespace ${String(entry.namespace)}`,
      );
    } else {
      namespaceCounts.set(
        entry.namespace,
        (namespaceCounts.get(entry.namespace) ?? 0) + 1,
      );
      if (REQUIRED_NAMESPACES.includes(entry.namespace)) {
        if (!entry.name?.startsWith(`${entry.namespace}/`)) {
          errors.push(
            `${labelRef}: label in namespace '${entry.namespace}' must start with '${entry.namespace}/'`,
          );
        }
      } else if (typeof entry.name === "string" && entry.name.includes("/")) {
        errors.push(
          `${labelRef}: prefixed label must belong to its matching prefix namespace`,
        );
      }
    }
  }

  for (const requiredNamespace of REQUIRED_NAMESPACES) {
    if ((namespaceCounts.get(requiredNamespace) ?? 0) === 0) {
      errors.push(`missing required label namespace: ${requiredNamespace}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    labelCount: manifest.labels.length,
    namespaces: Object.fromEntries(namespaceCounts),
  };
}

export function parseIssueFormMetadata(yamlText) {
  const lines = yamlText.split(/\r?\n/u);
  let name = null;
  let description = null;
  let title = null;
  const labels = [];
  const fields = [];

  let inLabels = false;
  let inBody = false;
  let currentField = null;
  let inOptions = false;
  let inValidations = false;

  for (const line of lines) {
    if (/^\s*(?:#|$)/u.test(line)) continue;

    if (!line.startsWith(" ")) {
      inLabels = false;
      inOptions = false;
      inValidations = false;
      if (line.startsWith("name:")) {
        inBody = false;
        name = stripQuotes(line.slice("name:".length));
      } else if (line.startsWith("description:")) {
        inBody = false;
        description = stripQuotes(line.slice("description:".length));
      } else if (line.startsWith("title:")) {
        inBody = false;
        title = stripQuotes(line.slice("title:".length));
      } else if (line.trim() === "labels:") {
        inBody = false;
        inLabels = true;
      } else if (line.trim() === "body:") {
        inBody = true;
      } else {
        inBody = false;
      }
      continue;
    }

    if (inLabels) {
      const labelMatch = /^\s*-\s+(.+)$/u.exec(line);
      if (labelMatch?.[1]) labels.push(stripQuotes(labelMatch[1]));
      continue;
    }

    if (!inBody) continue;

    const itemTypeMatch = /^ {2}-\s+type:\s*(\S+)\s*$/u.exec(line);
    if (itemTypeMatch?.[1]) {
      currentField = {
        type: stripQuotes(itemTypeMatch[1]),
        id: null,
        required: false,
        options: [],
      };
      fields.push(currentField);
      inOptions = false;
      inValidations = false;
      continue;
    }

    if (!currentField) continue;

    const idMatch = /^ {4}id:\s*(\S+)\s*$/u.exec(line);
    if (idMatch?.[1]) {
      currentField.id = stripQuotes(idMatch[1]);
      continue;
    }

    if (/^ {4}validations:\s*$/u.test(line)) {
      inValidations = true;
      inOptions = false;
      continue;
    }
    if (/^ {4}\w+:/u.test(line)) {
      inValidations = false;
      inOptions = false;
    }
    if (/^ {6}options:\s*$/u.test(line)) {
      inOptions = true;
      continue;
    }
    if (inOptions) {
      const optionMatch = /^ {8}-\s+(.+)$/u.exec(line);
      if (optionMatch?.[1]) {
        currentField.options.push(stripQuotes(optionMatch[1]));
        continue;
      }
      if (/^ {6}\w+:/u.test(line)) {
        inOptions = false;
      }
    }
    if (inValidations) {
      const requiredMatch = /^ {6}required:\s*(true|false)\s*$/u.exec(line);
      if (requiredMatch?.[1]) {
        currentField.required = requiredMatch[1] === "true";
      }
    }
  }

  return { name, description, title, labels, fields };
}

export function validateIssueTemplates({ labelsManifest, templates }) {
  const errors = [];
  const declaredLabels = new Set(
    (labelsManifest?.labels ?? []).map((entry) => entry.name),
  );
  const declaredAreas = (labelsManifest?.labels ?? [])
    .filter((entry) => entry.namespace === "area")
    .map((entry) => entry.name)
    .sort();

  const configText = templates.get("config.yml");
  if (typeof configText !== "string") {
    errors.push("missing .github/ISSUE_TEMPLATE/config.yml");
  } else {
    if (!/^blank_issues_enabled:\s*false\s*$/mu.test(configText)) {
      errors.push("config.yml must set blank_issues_enabled: false");
    }
    if (!/^contact_links:\s*$/mu.test(configText)) {
      errors.push("config.yml must declare contact_links");
    }
    const urls = [...configText.matchAll(/^\s*url:\s*(\S+)\s*$/gmu)].map(
      (match) => stripQuotes(match[1]),
    );
    if (urls.length === 0 || urls.some((url) => !url.startsWith("https://"))) {
      errors.push("config.yml contact_links must provide https:// URLs");
    }
  }

  for (const filename of EXPECTED_ISSUE_FORMS) {
    const content = templates.get(filename);
    if (typeof content !== "string") {
      errors.push(`missing issue form .github/ISSUE_TEMPLATE/${filename}`);
      continue;
    }
    const parsed = parseIssueFormMetadata(content);
    if (!parsed.name) errors.push(`${filename}: missing name`);
    if (!parsed.description) errors.push(`${filename}: missing description`);
    if (!parsed.title) errors.push(`${filename}: missing title`);
    if (parsed.labels.length === 0) {
      errors.push(`${filename}: must assign at least one default label`);
    }
    for (const label of parsed.labels) {
      if (!declaredLabels.has(label)) {
        errors.push(
          `${filename}: references undeclared label '${label}' (not in .github/labels.json)`,
        );
      }
    }

    const fieldsById = new Map(
      parsed.fields
        .filter((field) => field.id !== null)
        .map((field) => [field.id, field]),
    );

    const requiredIds =
      REQUIRED_FORM_FIELD_IDS_BY_FORM[filename] ?? REQUIRED_FORM_FIELD_IDS;

    for (const requiredId of requiredIds) {
      const field = fieldsById.get(requiredId);
      if (!field) {
        errors.push(`${filename}: missing required field '${requiredId}'`);
      } else if (!field.required) {
        errors.push(
          `${filename}: field '${requiredId}' must set required: true`,
        );
      }
    }

    const areaField = fieldsById.get("area");
    const areaRequired = !OPTIONAL_AREA_FORMS.has(filename);
    if (!areaField || (areaRequired && !areaField.required)) {
      errors.push(
        areaRequired
          ? `${filename}: must include a required 'area' dropdown`
          : `${filename}: must include an 'area' dropdown`,
      );
    } else {
      const formAreas = [...areaField.options].sort();
      if (
        formAreas.length !== declaredAreas.length ||
        formAreas.some((value, index) => value !== declaredAreas[index])
      ) {
        errors.push(
          `${filename}: 'area' dropdown options must match area/* labels in .github/labels.json`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    issueFormCount: EXPECTED_ISSUE_FORMS.filter((name) => templates.has(name))
      .length,
  };
}

export function diffLiveLabels(manifestLabels, liveLabels) {
  const liveByName = new Map(
    liveLabels.map((label) => [
      label.name,
      {
        name: label.name,
        color: String(label.color ?? "").toLowerCase(),
        description: String(label.description ?? "").trim(),
      },
    ]),
  );
  const manifestNames = new Set(manifestLabels.map((label) => label.name));

  const missing = [];
  const drifted = [];
  for (const expected of manifestLabels) {
    const actual = liveByName.get(expected.name);
    const expectedColor = expected.color.toLowerCase();
    const expectedDescription = expected.description.trim();
    if (!actual) {
      missing.push(expected);
    } else if (
      actual.color !== expectedColor ||
      actual.description !== expectedDescription
    ) {
      drifted.push({
        name: expected.name,
        expected: { color: expectedColor, description: expectedDescription },
        actual: { color: actual.color, description: actual.description },
      });
    }
  }

  const unexpected = liveLabels
    .filter((label) => !manifestNames.has(label.name))
    .map((label) => label.name)
    .sort();

  return {
    inSync:
      missing.length === 0 && drifted.length === 0 && unexpected.length === 0,
    missing,
    drifted,
    unexpected,
  };
}

export function loadTemplatesFromDisk(templatesDir = defaultTemplatesDir) {
  const templates = new Map();
  let entries;
  try {
    entries = readdirSync(templatesDir, { withFileTypes: true });
  } catch {
    return templates;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".yml") && !entry.name.endsWith(".yaml")) continue;
    templates.set(
      entry.name,
      readFileSync(join(templatesDir, entry.name), "utf8"),
    );
  }
  return templates;
}

function fetchLiveLabels() {
  const output = execFileSync(
    "gh",
    ["label", "list", "--limit", "200", "--json", "name,color,description"],
    { cwd: root, encoding: "utf8" },
  );
  return JSON.parse(output);
}

export function syncLiveLabels(diff, { dryRun = false, runGh } = {}) {
  const execute =
    runGh ??
    ((args) => execFileSync("gh", args, { cwd: root, encoding: "utf8" }));
  const operations = [];

  for (const label of diff.missing) {
    const args = [
      "label",
      "create",
      label.name,
      "--color",
      label.color,
      "--description",
      label.description,
    ];
    operations.push({ action: "create", name: label.name, args });
    if (!dryRun) execute(args);
  }

  for (const item of diff.drifted) {
    const args = [
      "label",
      "edit",
      item.name,
      "--color",
      item.expected.color,
      "--description",
      item.expected.description,
    ];
    operations.push({ action: "edit", name: item.name, args });
    if (!dryRun) execute(args);
  }

  return operations;
}

export function checkRepositoryGovernanceLabels({
  manifestPath = defaultManifestPath,
  templatesDir = defaultTemplatesDir,
  liveLabels = null,
} = {}) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const manifestResult = validateLabelManifest(manifest);
  const templateResult = validateIssueTemplates({
    labelsManifest: manifest,
    templates: loadTemplatesFromDisk(templatesDir),
  });
  const errors = [...manifestResult.errors, ...templateResult.errors];
  let liveDiff = null;

  if (liveLabels !== null && manifestResult.ok) {
    liveDiff = diffLiveLabels(manifest.labels, liveLabels);
    if (liveDiff.missing.length > 0) {
      errors.push(
        `missing labels on GitHub: ${liveDiff.missing.map((item) => item.name).join(", ")}`,
      );
    }
    if (liveDiff.drifted.length > 0) {
      errors.push(
        `drifted labels on GitHub: ${liveDiff.drifted.map((item) => item.name).join(", ")}`,
      );
    }
    if (liveDiff.unexpected.length > 0) {
      errors.push(
        `undeclared labels on GitHub: ${liveDiff.unexpected.join(", ")}`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    labelCount: manifestResult.labelCount ?? 0,
    issueFormCount: templateResult.issueFormCount,
    namespaces: manifestResult.namespaces ?? {},
    ...(liveDiff ? { liveDiff } : {}),
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = new Set(process.argv.slice(2));
  const shouldSync = args.has("--sync");
  const checkLive = shouldSync || args.has("--live");
  const dryRun = args.has("--dry-run");

  try {
    const manifest = JSON.parse(readFileSync(defaultManifestPath, "utf8"));
    let liveLabels = checkLive ? fetchLiveLabels() : null;
    let appliedOperations = [];

    if (shouldSync && liveLabels !== null) {
      const precheck = validateLabelManifest(manifest);
      if (!precheck.ok) {
        console.error(precheck.errors.map((err) => `- ${err}`).join("\n"));
        process.exitCode = 1;
      } else {
        const initialDiff = diffLiveLabels(manifest.labels, liveLabels);
        appliedOperations = syncLiveLabels(initialDiff, { dryRun });
        if (!dryRun && appliedOperations.length > 0) {
          liveLabels = fetchLiveLabels();
        }
      }
    }

    if (process.exitCode !== 1) {
      const result = checkRepositoryGovernanceLabels({
        liveLabels: shouldSync && dryRun ? null : liveLabels,
      });
      const payload =
        appliedOperations.length > 0
          ? { ...result, operations: appliedOperations, dryRun }
          : result;
      console.log(JSON.stringify(payload, null, 2));
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

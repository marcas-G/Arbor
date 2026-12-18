import { readdirSync, readFileSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const realRoot = realpathSync(root);
const manifestPath = join(root, "tests/manifest.json");
const pendingDispositionPath = join(root, "tests/pending-disposition.json");
const knownProblemsPath = join(root, "docs/KNOWN_PROBLEMS.md");
const ciWorkflowPath = join(root, ".github/workflows/ci.yml");

function fail(message) {
  throw new Error(`test manifest: ${message}`);
}

function walk(directory) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const paths = [];
  for (const entry of entries) {
    if (
      [
        ".git",
        "node_modules",
        "dist",
        ".test-results",
        ".arbor",
        ".dev-data",
      ].includes(entry.name)
    )
      continue;
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const childPath of walk(absolute)) paths.push(childPath);
    } else if (entry.isFile())
      paths.push(relative(root, absolute).split(sep).join("/"));
  }
  return paths;
}

const repositoryFiles = walk(root);

export function validateRepoRelativePath(path) {
  if (typeof path !== "string" || path.length === 0)
    return "path must be a non-empty string";
  if (path.includes("\\") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    return "path must use POSIX separators and be repository-relative";
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0))
    return "path must not contain empty segments";
  if (segments.some((segment) => /^[A-Za-z]:/.test(segment)))
    return "path must not contain drive-prefixed segments";
  if (segments.some((segment) => segment === "." || segment === ".."))
    return "path must not contain . or .. segments";

  const absolutePath = resolve(root, ...segments);
  const rootRelative = relative(root, absolutePath);
  if (
    isAbsolute(rootRelative) ||
    rootRelative === ".." ||
    rootRelative.startsWith("..")
  ) {
    return "path resolves outside the repository root";
  }
  return null;
}

function isWithinRoot(candidate) {
  const rootRelative = relative(realRoot, candidate);
  return (
    !isAbsolute(rootRelative) &&
    rootRelative !== ".." &&
    !rootRelative.startsWith("..")
  );
}

function resolveCheckedRealPath(path) {
  const validationError = validateRepoRelativePath(path);
  if (validationError) return { error: validationError };
  const absolutePath = resolve(root, ...path.split("/"));
  let realPath;
  try {
    realPath = realpathSync(absolutePath);
  } catch {
    return { error: "path does not exist" };
  }
  if (!isWithinRoot(realPath))
    return { error: "path resolves outside the repository root" };
  return { absolutePath, realPath };
}

function resolveRepoFile(path) {
  const resolved = resolveCheckedRealPath(path);
  if (resolved.error) return resolved;
  try {
    const entries = readdirSync(dirname(resolved.realPath), {
      withFileTypes: true,
    });
    const entry = entries.find(
      (candidate) => candidate.name === basename(resolved.realPath),
    );
    if (!entry?.isFile()) return { error: "path does not exist as a file" };
  } catch {
    return { error: "path does not exist as a file" };
  }
  return { absolutePath: resolved.absolutePath };
}

function resolveRepoDirectory(path) {
  const resolved = resolveCheckedRealPath(path);
  if (resolved.error) return resolved;
  try {
    readdirSync(resolved.realPath, { withFileTypes: true });
  } catch {
    return { error: "path does not exist as a directory" };
  }
  return { absolutePath: resolved.absolutePath };
}

function readRepoTextFile(path) {
  const validationError = validateRepoRelativePath(path);
  if (validationError) return { error: validationError };
  const absolutePath = resolve(root, ...path.split("/"));
  try {
    return { absolutePath, text: readFileSync(absolutePath, "utf8") };
  } catch {
    return { error: "path does not exist as a file" };
  }
}

export function globToRegExp(glob) {
  if (typeof glob !== "string" || glob.length === 0)
    fail(`glob must be a non-empty string: ${glob}`);
  if (["!", "[", "]", "{", "}", "(", ")"].some((char) => glob.includes(char)))
    fail(
      `unsupported glob syntax (only *, **, and ? wildcards are supported): ${glob}`,
    );
  const pathError = validateRepoRelativePath(glob);
  if (pathError) fail(`invalid repository-relative glob ${glob}: ${pathError}`);

  let source = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    const next = glob[index + 1];
    if (char === "*" && next === "*") {
      index += 1;
      if (glob[index + 1] === "/") {
        index += 1;
        source += "(?:.*/)?";
      } else {
        source += ".*";
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

function sorted(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function sameSet(left, right) {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function readConfigStrings(configText, field) {
  const expression = new RegExp(`${field}:\\s*\\[([\\s\\S]*?)\\]`);
  const block = configText.match(expression)?.[1];
  if (!block) fail(`could not read ${field} from its config`);
  return [...block.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
}

export function findCoreFunctionalOverlap({
  repositoryFiles: files,
  coreIncludes,
  coreExcludes,
  functionalFiles,
}) {
  const exclusionMatchers = coreExcludes.map(globToRegExp);
  const coreFiles = new Set(
    coreIncludes.flatMap((pattern) => {
      const expression = globToRegExp(pattern);
      return files.filter(
        (path) =>
          expression.test(path) &&
          !exclusionMatchers.some((excluded) => excluded.test(path)),
      );
    }),
  );
  return functionalFiles.filter((path) => coreFiles.has(path));
}

export const ALLOWED_PENDING_DISPOSITIONS = new Set([
  "Superseded",
  "BlockedByKnownProblem",
  "DesignGap",
]);

function collectKnownProblemIds(knownProblemsText) {
  return new Set(
    [...knownProblemsText.matchAll(/\b(KP-\d{3})\b/gu)].map(
      (match) => match[1],
    ),
  );
}

export function discoverScriptTestFiles(
  scriptsDirectory = join(root, "scripts"),
) {
  return sorted(
    walk(scriptsDirectory).filter((path) => path.endsWith(".test.mjs")),
  );
}

function extractStaticJobRunBlocks(ciWorkflowText) {
  let inStaticJob = false;
  let blockIndent = null;
  let currentBlock = [];
  const runCommands = [];
  const flush = () => {
    if (currentBlock.length > 0) runCommands.push(currentBlock.join("\n"));
    currentBlock = [];
    blockIndent = null;
  };
  for (const line of ciWorkflowText.split(/\r?\n/u)) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*(?:#.*)?$/u.test(line)) {
      flush();
      inStaticJob = /^ {2}static:\s*(?:#.*)?$/u.test(line);
      continue;
    }
    if (!inStaticJob || /^\s*#/u.test(line)) continue;
    if (blockIndent !== null) {
      const indent = line.match(/^ */u)?.[0].length ?? 0;
      if (line.trim().length === 0 || indent > blockIndent) {
        currentBlock.push(line.trim());
        continue;
      }
      flush();
    }
    const runMatch = line.match(/^( *)(?:-\s*)?run:\s*(.*)$/u);
    if (!runMatch) continue;
    const rest = runMatch[2].trim();
    if (/^[|>][-+]?$/u.test(rest)) blockIndent = runMatch[1].length;
    else if (rest.length > 0) runCommands.push(rest);
  }
  flush();
  return runCommands;
}

export function validateScriptTests({
  scriptTestFiles = discoverScriptTestFiles(),
  ciWorkflowText,
} = {}) {
  let workflowText = ciWorkflowText;
  if (workflowText === undefined) {
    try {
      workflowText = readFileSync(ciWorkflowPath, "utf8");
    } catch {
      return {
        ok: false,
        errors: ["CI workflow .github/workflows/ci.yml is missing"],
        scriptTestFiles: 0,
        scriptTestDirectoryGlobs: [],
      };
    }
  }
  const normalized = sorted(
    scriptTestFiles.filter(
      (path) => path.startsWith("scripts/") && path.endsWith(".test.mjs"),
    ),
  );
  const requiredGlobs = sorted(
    new Set(
      normalized.map(
        (path) => `${path.slice(0, path.lastIndexOf("/"))}/*.test.mjs`,
      ),
    ),
  );
  const runCommands = extractStaticJobRunBlocks(workflowText);
  const errors = [];
  if (normalized.length === 0)
    errors.push("no scripts/**/*.test.mjs files were discovered");
  if (runCommands.length === 0)
    errors.push("CI workflow .github/workflows/ci.yml is missing static steps");
  const executedGlobs = new Set();
  for (const commandBlock of runCommands) {
    for (const stmt of commandBlock
      .replace(/\\\s*\n/gu, " ")
      .split(/&&|;|\n/u)) {
      const tokens = stmt.trim().split(/\s+/u).filter(Boolean);
      const idx = tokens.indexOf("node");
      if (idx === -1 || tokens[idx + 1] !== "--test") continue;
      for (const raw of tokens.slice(idx + 2)) {
        const arg = raw.replace(/^["']|["']$/gu, "");
        if (/^scripts(?:\/[A-Za-z0-9_.-]+)*\/\*\.test\.mjs$/u.test(arg))
          executedGlobs.add(arg);
      }
    }
  }
  for (const glob of requiredGlobs) {
    if (!executedGlobs.has(glob))
      errors.push(
        `script test directory glob is not executed via node --test in .github/workflows/ci.yml static job: ${glob}`,
      );
  }
  return {
    ok: errors.length === 0,
    errors,
    scriptTestFiles: normalized.length,
    scriptTestDirectoryGlobs: requiredGlobs,
  };
}

export function validatePendingDispositions({
  pendingDisposition = JSON.parse(readFileSync(pendingDispositionPath, "utf8")),
  files = repositoryFiles,
  activeSuiteFiles = new Set(),
  knownProblemIds = collectKnownProblemIds(
    readFileSync(knownProblemsPath, "utf8"),
  ),
} = {}) {
  const errors = [];
  const report = (message) => errors.push(message);

  if (!pendingDisposition || typeof pendingDisposition !== "object") {
    return {
      ok: false,
      errors: ["pending disposition ledger must be a JSON object"],
    };
  }
  if (pendingDisposition.schemaVersion !== 1) {
    report(
      `unsupported pending-disposition schemaVersion ${String(pendingDisposition.schemaVersion)}`,
    );
  }
  if (!Array.isArray(pendingDisposition.entries)) {
    report("pending disposition ledger must contain an entries array");
    return { ok: false, errors };
  }

  const expectedPendingFiles = sorted(
    files.filter(
      (path) =>
        path.startsWith("tests/functional/pending/") ||
        (path.startsWith("tests/functional/") &&
          !path.startsWith("tests/functional/support/") &&
          (path.endsWith(".test.ts") || path.endsWith(".spec.ts")) &&
          !activeSuiteFiles.has(path)),
    ),
  );

  const seenPaths = new Set();
  for (const [index, entry] of pendingDisposition.entries.entries()) {
    const label = entry?.path ?? `entries[${index}]`;
    if (!entry || typeof entry !== "object") {
      report(`pending disposition ${label} must be an object`);
      continue;
    }
    if (typeof entry.path !== "string" || entry.path.length === 0) {
      report(`pending disposition ${label} must declare a non-empty path`);
      continue;
    }
    if (!entry.path.startsWith("tests/functional/pending/")) {
      report(
        `pending disposition ${entry.path} must reside under tests/functional/pending/`,
      );
    }
    const resolvedEntry = resolveRepoFile(entry.path);
    if (resolvedEntry.error) {
      report(
        `stale pending disposition entry ${entry.path}: ${resolvedEntry.error}`,
      );
    }
    if (seenPaths.has(entry.path)) {
      report(`duplicate pending disposition entry: ${entry.path}`);
    }
    seenPaths.add(entry.path);

    if (activeSuiteFiles.has(entry.path)) {
      report(
        `pending disposition entry ${entry.path} is already in an active test suite`,
      );
    }
    if (
      typeof entry.owner !== "string" ||
      !/^area\/[a-z-]+$/u.test(entry.owner)
    ) {
      report(
        `pending disposition ${entry.path} must declare an area/* owner (got ${String(entry.owner)})`,
      );
    }
    if (
      typeof entry.rationale !== "string" ||
      entry.rationale.trim().length < 20
    ) {
      report(
        `pending disposition ${entry.path} must record a substantive rationale`,
      );
    }
    if (!ALLOWED_PENDING_DISPOSITIONS.has(entry.disposition)) {
      report(
        `pending disposition ${entry.path} has unsupported disposition ${String(entry.disposition)}`,
      );
      continue;
    }

    if (entry.disposition === "Superseded") {
      if (
        !Array.isArray(entry.replacementPaths) ||
        entry.replacementPaths.length === 0
      ) {
        report(
          `Superseded pending test ${entry.path} must list at least one replacementPath`,
        );
      } else {
        const seenReplacements = new Set();
        for (const replacement of entry.replacementPaths) {
          if (seenReplacements.has(replacement)) {
            report(
              `Superseded pending test ${entry.path} lists duplicate replacementPath ${replacement}`,
            );
          }
          seenReplacements.add(replacement);
          const resolvedReplacement = resolveRepoFile(replacement);
          if (resolvedReplacement.error) {
            report(
              `Superseded pending test ${entry.path} references missing replacementPath ${replacement}: ${resolvedReplacement.error}`,
            );
          } else if (replacement.startsWith("tests/functional/pending/")) {
            report(
              `Superseded pending test ${entry.path} cannot point replacementPath to another pending file: ${replacement}`,
            );
          } else if (
            activeSuiteFiles.size > 0 &&
            !activeSuiteFiles.has(replacement)
          ) {
            report(
              `Superseded pending test ${entry.path} replacementPath is not in an active suite: ${replacement}`,
            );
          }
        }
      }
    } else if (entry.disposition === "BlockedByKnownProblem") {
      if (
        typeof entry.knownProblemId !== "string" ||
        !/^KP-\d{3}$/u.test(entry.knownProblemId)
      ) {
        report(
          `BlockedByKnownProblem pending test ${entry.path} must cite a KP-NNN knownProblemId`,
        );
      } else if (!knownProblemIds.has(entry.knownProblemId)) {
        report(
          `BlockedByKnownProblem pending test ${entry.path} cites unknown ${entry.knownProblemId} (not in docs/KNOWN_PROBLEMS.md)`,
        );
      }
      if (!Number.isInteger(entry.issueNumber) || entry.issueNumber <= 0) {
        report(
          `BlockedByKnownProblem pending test ${entry.path} must cite a positive integer issueNumber`,
        );
      }
    } else if (entry.disposition === "DesignGap") {
      if (
        typeof entry.designGapId !== "string" ||
        entry.designGapId.trim().length === 0
      ) {
        report(
          `DesignGap pending test ${entry.path} must declare a non-empty designGapId`,
        );
      }
      const resolvedRef = resolveRepoFile(entry.referencePath);
      if (resolvedRef.error) {
        report(
          `DesignGap pending test ${entry.path} has invalid referencePath ${String(entry.referencePath)}: ${resolvedRef.error}`,
        );
      }
    }
  }

  for (const pendingFile of expectedPendingFiles) {
    if (!seenPaths.has(pendingFile)) {
      report(`undispositioned pending test file: ${pendingFile}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    pendingDispositionFiles: pendingDisposition.entries.length,
  };
}

export function validateManifest(
  manifest = JSON.parse(readFileSync(manifestPath, "utf8")),
  options = {},
) {
  const errors = [];
  const report = (message) => errors.push(message);
  const groups = manifest.groups;
  const profiles = manifest.profiles;
  const allPaths = new Set();

  if (manifest.schemaVersion !== 1)
    report(`unsupported schemaVersion ${manifest.schemaVersion}`);
  for (const [groupName, paths] of Object.entries(groups ?? {})) {
    if (!Array.isArray(paths) || paths.length === 0) {
      report(`group ${groupName} must contain at least one exact path`);
      continue;
    }
    const seen = new Set();
    for (const path of paths) {
      if (
        typeof path !== "string" ||
        path.includes("*") ||
        path.includes("?")
      ) {
        report(
          `group ${groupName} contains a non-exact or unsafe path: ${path}`,
        );
        continue;
      }
      const resolvedPath = resolveRepoFile(path);
      if (resolvedPath.error) {
        report(
          `group ${groupName} contains an invalid path ${path}: ${resolvedPath.error}`,
        );
        continue;
      }
      if (seen.has(path))
        report(`group ${groupName} contains duplicate path ${path}`);
      seen.add(path);
      allPaths.add(path);
    }
  }

  const functional = manifest.configuredSuites?.functionalVitest;
  const coreConfigPath = resolve(root, "vitest.config.ts");
  let coreActiveFiles = [];
  let coreConfigText = null;
  try {
    coreConfigText = readFileSync(coreConfigPath, "utf8");
  } catch {
    report("core Vitest config is missing");
  }
  if (coreConfigText !== null) {
    const coreIncludes = readConfigStrings(coreConfigText, "include");
    const coreExcludes = readConfigStrings(coreConfigText, "exclude");
    const exclusionMatchers = coreExcludes.map(globToRegExp);
    coreActiveFiles = coreIncludes.flatMap((pattern) => {
      const expression = globToRegExp(pattern);
      return repositoryFiles.filter(
        (path) =>
          expression.test(path) &&
          !exclusionMatchers.some((excluded) => excluded.test(path)),
      );
    });
    const overlap = findCoreFunctionalOverlap({
      repositoryFiles,
      coreIncludes,
      coreExcludes,
      functionalFiles: groups.functionalVitest ?? [],
    });
    if (overlap.length > 0)
      report(
        `core and functional Vitest suites overlap: ${overlap.join(", ")}`,
      );
  }

  const functionalConfig = readRepoTextFile(functional?.config);
  if (!functional?.config || functionalConfig.error) {
    report("functional Vitest config is missing");
  } else {
    const actualPatterns = readConfigStrings(functionalConfig.text, "include");
    if (!sameSet(sorted(actualPatterns), sorted(functional.include ?? []))) {
      report(
        "manifest functional include patterns differ from tests/configs/vitest.functional.config.ts",
      );
    }
    const actualFiles = sorted(
      actualPatterns.flatMap((pattern) => {
        const expression = globToRegExp(pattern);
        return repositoryFiles.filter((path) => expression.test(path));
      }),
    );
    const manifestFiles = sorted(groups.functionalVitest ?? []);
    if (!sameSet(actualFiles, manifestFiles)) {
      const missing = actualFiles.filter(
        (path) => !manifestFiles.includes(path),
      );
      const extra = manifestFiles.filter((path) => !actualFiles.includes(path));
      report(
        `functional Vitest inventory mismatch (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
      );
    }
    if (new Set(actualFiles).size !== actualFiles.length)
      report("functional Vitest include patterns overlap");
  }

  const ui = manifest.configuredSuites?.functionalUi;
  const uiConfig = readRepoTextFile(ui?.config);
  const uiDirectory = resolveRepoDirectory(ui?.testDir);
  if (!ui?.config || !ui?.testDir || uiConfig.error || uiDirectory.error) {
    report("functional Playwright config is missing");
  } else {
    const configText = uiConfig.text;
    const actualTestDir = configText
      .match(/testDir:\s*["']([^"']+)["']/)?.[1]
      ?.replaceAll("\\", "/");
    // The Playwright config lives under tests/configs/; its testDir is
    // config-relative, so compare after resolving against the config file.
    const resolvedTestDir =
      actualTestDir === undefined
        ? undefined
        : relative(root, resolve(dirname(uiConfig.absolutePath), actualTestDir))
            .split(sep)
            .join("/");
    if (resolvedTestDir !== ui.testDir) {
      report(
        "manifest Playwright testDir differs from tests/configs/playwright.functional.config.ts",
      );
    }
    if (!/retries:\s*0\b/.test(configText))
      report("functional Playwright config must retain retries: 0");
    const actualFiles = sorted(
      repositoryFiles.filter(
        (path) =>
          path.startsWith(`${ui.testDir}/`) && path.endsWith(ui.extension),
      ),
    );
    const manifestFiles = sorted(groups.functionalUi ?? []);
    if (!sameSet(actualFiles, manifestFiles)) {
      const missing = actualFiles.filter(
        (path) => !manifestFiles.includes(path),
      );
      const extra = manifestFiles.filter((path) => !actualFiles.includes(path));
      report(
        `functional UI inventory mismatch (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
      );
    }
  }

  for (const required of [
    "quick",
    "smoke",
    "prCrashSentinels",
    "crashSentinels",
    "package",
    "functionalVitest",
    "functionalUi",
  ]) {
    if (!Array.isArray(groups[required]) || groups[required].length === 0)
      report(`required group is absent: ${required}`);
  }
  const crashSentinelSet = new Set(groups.crashSentinels ?? []);
  const invalidPrSentinels = (groups.prCrashSentinels ?? []).filter(
    (path) => !crashSentinelSet.has(path),
  );
  if (invalidPrSentinels.length > 0)
    report(
      `prCrashSentinels must be a subset of crashSentinels: ${invalidPrSentinels.join(", ")}`,
    );
  const functionalUiOverlap = (groups.functionalVitest ?? []).filter((path) =>
    (groups.functionalUi ?? []).includes(path),
  );
  if (functionalUiOverlap.length > 0)
    report(
      `functional Vitest/UI groups overlap: ${functionalUiOverlap.join(", ")}`,
    );

  for (const [profileName, profile] of Object.entries(profiles ?? {})) {
    if (!Array.isArray(profile.groups) || profile.groups.length === 0) {
      report(`profile ${profileName} must name at least one group`);
      continue;
    }
    const resolved = profile.groups.flatMap(
      (groupName) => groups[groupName] ?? [],
    );
    if (resolved.length === 0)
      report(`profile ${profileName} resolves to no files`);
    if (new Set(resolved).size !== resolved.length)
      report(`profile ${profileName} selects the same file more than once`);
    if (profile.retries !== undefined && profile.retries !== 0)
      report(`profile ${profileName} must not retry tests`);
    if (profileName === "release" || profileName === "all") {
      const requiredGroups = ["functionalVitest", "functionalUi"];
      if (!sameSet(sorted(profile.groups), sorted(requiredGroups)))
        report(
          `profile ${profileName} must require complete functional Vitest and UI groups`,
        );
      if (
        profile.cache !== "never" ||
        profile.retries !== 0 ||
        profile.completeCoverage !== true
      ) {
        report(
          `profile ${profileName} must disable cache, set zero retries, and declare complete coverage`,
        );
      }
    } else if (profile.completeCoverage !== false) {
      report(`profile ${profileName} cannot claim complete release coverage`);
    }
  }

  const activeSuiteFiles = new Set([
    ...coreActiveFiles,
    ...(groups?.functionalVitest ?? []),
    ...(groups?.functionalUi ?? []),
    ...repositoryFiles.filter(
      (path) =>
        path.startsWith("tests/architecture/") && path.endsWith(".test.ts"),
    ),
  ]);
  const pendingResult = validatePendingDispositions({
    ...(options.pendingDisposition !== undefined
      ? { pendingDisposition: options.pendingDisposition }
      : {}),
    ...(options.repositoryFiles !== undefined
      ? { files: options.repositoryFiles }
      : {}),
    ...(options.knownProblemIds !== undefined
      ? { knownProblemIds: options.knownProblemIds }
      : {}),
    activeSuiteFiles,
  });
  for (const error of pendingResult.errors) report(error);
  const scriptResult = validateScriptTests({
    ...(options.scriptTestFiles !== undefined
      ? { scriptTestFiles: options.scriptTestFiles }
      : options.repositoryFiles !== undefined
        ? {
            scriptTestFiles: options.repositoryFiles.filter(
              (path) =>
                path.startsWith("scripts/") && path.endsWith(".test.mjs"),
            ),
          }
        : {}),
    ...(options.ciWorkflowText !== undefined
      ? { ciWorkflowText: options.ciWorkflowText }
      : {}),
  });
  for (const error of scriptResult.errors) report(error);

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    functionalVitestFiles: groups.functionalVitest.length,
    functionalUiFiles: groups.functionalUi.length,
    pendingDispositionFiles: pendingResult.pendingDispositionFiles,
    scriptTestFiles: scriptResult.scriptTestFiles,
    scriptTestDirectoryGlobs: scriptResult.scriptTestDirectoryGlobs,
    manifestPaths: allPaths.size,
    profiles: Object.keys(profiles),
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const result = validateManifest();
    if (!result.ok) {
      console.error(result.errors.map((error) => `- ${error}`).join("\n"));
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

// Core unit-test impact selection and deterministic unit sharding.
//
// Resolves impacted core Vitest files from:
//   1. Directly changed core unit test files.
//   2. Own `test/` suites of changed packages, adapters, or apps.
//   3. Direct workspace reverse dependents (from workspace `package.json`
//      `dependencies`), excluding composition-root/testkit sinks and ubiquitous
//      value-object foundations whose downstream consumers are already verified
//      by `tsc -b` + `tsc -p tsconfig.test.json` + functional smoke.
//   4. Repo-wide `tests/**` suites aligned with `tests/impact-map.json`.
//
// CodeQL safety: never calls existsSync/statSync before reading; uses
// readdirSync({ withFileTypes: true }) and direct readFileSync in try/catch.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { globToRegExp } from "../testing/check-manifest.mjs";

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const UNIT_SHARD_TOTAL = 4;
export const UNIT_SELECTED_FALLBACK_RATIO = 0.4;
export const UNIT_SINGLE_SHARD_MAX_FILES = 50;
export const UNIT_TWO_SHARD_MAX_FILES = 160;

// Packages that act as composition-root / test-harness sinks (they depend on
// virtually every internal package, so treating them as a reverse dependent of
// every leaf package would defeat targeted selection).
const COMPOSITION_ROOT_SINKS = new Set([
  "apps/single-workspace",
  "packages/testkit",
]);

// Foundation packages imported for value-object/type definitions across almost
// all packages; downstream compilation is verified by `tsc -b` and
// `tsc -p tsconfig.test.json`, while runtime integration is verified by smoke.
const NON_EXPANDING_FOUNDATIONS = new Set(["packages/domain"]);

// Shared `tests/**` areas linked to changed packages/adapters/scripts.
const AREA_TEST_PREFIXES = [
  {
    sourcePrefixes: ["packages/domain/"],
    testPrefixes: ["tests/unit/domain/"],
  },
  {
    sourcePrefixes: ["packages/application/"],
    testPrefixes: ["tests/unit/application/", "tests/application/"],
  },
  {
    sourcePrefixes: ["packages/agent-runtime/"],
    testPrefixes: [
      "tests/unit/runtime/",
      "tests/unit/recovery/",
      "tests/critical-steer/",
      "tests/workflow-interruption/",
    ],
  },
  {
    sourcePrefixes: ["packages/execution-runtime/"],
    testPrefixes: [
      "tests/unit/runtime/",
      "tests/unit/recovery/",
      "tests/workflow-interruption/",
    ],
  },
  {
    sourcePrefixes: ["packages/tool-runtime/"],
    testPrefixes: ["tests/unit/tools/"],
  },
  {
    sourcePrefixes: ["packages/model-context/"],
    testPrefixes: ["tests/unit/providers/"],
  },
  {
    sourcePrefixes: [
      "packages/provider-runtime/",
      "adapters/provider-",
      "apps/single-workspace/src/settings/model-setup.ts",
      "apps/single-workspace/src/settings/provider-config.ts",
      "apps/single-workspace/src/settings/provider-registry.table.ts",
      "tests/fixtures/provider-qualification/",
    ],
    testPrefixes: [
      "tests/unit/providers/",
      "tests/provider-runtime/",
      "tests/provider-conformance/",
      "tests/provider-disconnect/",
      "tests/provider-qualification/",
    ],
  },
  {
    sourcePrefixes: ["adapters/persistence-"],
    testPrefixes: ["tests/unit/persistence/"],
  },
  {
    sourcePrefixes: ["adapters/sandbox-"],
    testPrefixes: ["tests/unit/sandbox/", "tests/sandbox-authorization/"],
  },
  {
    sourcePrefixes: ["adapters/worker-"],
    testPrefixes: ["tests/worker-crash/"],
  },
  {
    sourcePrefixes: ["scripts/testing/"],
    testPrefixes: ["tests/testing/"],
  },
];

const CORE_EXCLUDE_PATTERNS = [
  "apps/web/**",
  "tests/capability/real-provider/**",
  "tests/architecture/**",
  "tests/capability/black-box/s1-s4-public-api.test.ts",
  "tests/functional/**",
];

const CORE_EXCLUDE_REGEXES = CORE_EXCLUDE_PATTERNS.map(globToRegExp);
const IGNORED_WALK_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".test-results",
]);

const cmpAscii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function readDirSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      cmpAscii(a.name, b.name),
    );
  } catch {
    return [];
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function walkTestFiles(dir, relPrefix) {
  const out = [];
  for (const entry of readDirSafe(dir)) {
    if (IGNORED_WALK_DIRS.has(entry.name)) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkTestFiles(join(dir, entry.name), rel));
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      out.push(rel);
    }
  }
  return out;
}

export function isCoreUnitTestPath(repoRelativePath) {
  const rel = String(repoRelativePath)
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
  if (!rel.endsWith(".test.ts")) return false;
  if (CORE_EXCLUDE_REGEXES.some((re) => re.test(rel))) return false;
  return (
    /^(?:packages|adapters|apps)\/[^/]+\/test\/.+\.test\.ts$/.test(rel) ||
    /^tests\/.+\.test\.ts$/.test(rel)
  );
}

export function collectCoreUnitFiles(repoRoot = defaultRoot) {
  const files = [];
  for (const group of ["packages", "adapters", "apps"]) {
    for (const entry of readDirSafe(join(repoRoot, group))) {
      if (!entry.isDirectory()) continue;
      if (group === "apps" && entry.name === "web") continue;
      const testDir = join(repoRoot, group, entry.name, "test");
      const relPrefix = `${group}/${entry.name}/test`;
      files.push(...walkTestFiles(testDir, relPrefix));
    }
  }
  files.push(...walkTestFiles(join(repoRoot, "tests"), "tests"));
  return [...new Set(files.filter(isCoreUnitTestPath))].sort(cmpAscii);
}

export function discoverWorkspaceGraph(repoRoot = defaultRoot) {
  const packagesByRelDir = new Map();
  const packagesByName = new Map();

  for (const group of ["packages", "adapters", "apps"]) {
    for (const entry of readDirSafe(join(repoRoot, group))) {
      if (!entry.isDirectory()) continue;
      if (group === "apps" && entry.name === "web") continue;
      const relDir = `${group}/${entry.name}`;
      const pkgJson = readJsonSafe(join(repoRoot, relDir, "package.json"));
      if (typeof pkgJson?.name !== "string" || !pkgJson.name) continue;
      const deps = Object.keys(pkgJson.dependencies ?? {})
        .filter((dep) => dep.startsWith("@arbor/"))
        .sort(cmpAscii);
      const record = { name: pkgJson.name, relDir, deps };
      packagesByRelDir.set(relDir, record);
      packagesByName.set(pkgJson.name, record);
    }
  }

  const reverseDeps = new Map(
    [...packagesByRelDir.keys()].map((relDir) => [relDir, []]),
  );
  for (const pkg of packagesByRelDir.values()) {
    if (COMPOSITION_ROOT_SINKS.has(pkg.relDir)) continue;
    for (const depName of pkg.deps) {
      const target = packagesByName.get(depName);
      if (!target || target.relDir === pkg.relDir) continue;
      reverseDeps.get(target.relDir)?.push(pkg.relDir);
    }
  }
  for (const list of reverseDeps.values()) list.sort(cmpAscii);

  return { packagesByRelDir, packagesByName, reverseDeps };
}

function packageDirForPath(relPath) {
  const match = /^((?:packages|adapters|apps)\/[^/]+)\//.exec(relPath);
  return match ? match[1] : null;
}

export function resolveSelectedCoreUnitTests(
  changedPaths,
  {
    repoRoot = defaultRoot,
    inventory = collectCoreUnitFiles(repoRoot),
    graph = discoverWorkspaceGraph(repoRoot),
    fallbackRatio = UNIT_SELECTED_FALLBACK_RATIO,
  } = {},
) {
  const totalUnitFiles = inventory.length;
  const inventorySet = new Set(inventory);
  const selected = new Set();

  const addByPrefix = (prefix) => {
    for (const file of inventory) {
      if (file.startsWith(prefix)) selected.add(file);
    }
  };

  for (const rawPath of changedPaths) {
    const path = String(rawPath).replaceAll("\\", "/").replace(/^\.\//, "");

    // Directly edited core unit test file: select it without forcing the whole
    // package test directory unless non-test files also changed.
    if (inventorySet.has(path)) {
      selected.add(path);
      continue;
    }

    const pkgDir = packageDirForPath(path);
    if (pkgDir && graph.packagesByRelDir.has(pkgDir)) {
      addByPrefix(`${pkgDir}/test/`);
      if (!NON_EXPANDING_FOUNDATIONS.has(pkgDir)) {
        for (const depRelDir of graph.reverseDeps.get(pkgDir) ?? []) {
          addByPrefix(`${depRelDir}/test/`);
        }
      }
    }

    // Match repo-level `tests/**` areas aligned with `tests/impact-map.json`.
    for (const mapping of AREA_TEST_PREFIXES) {
      if (
        mapping.sourcePrefixes.some(
          (prefix) => path === prefix || path.startsWith(prefix),
        )
      ) {
        for (const testPrefix of mapping.testPrefixes) {
          addByPrefix(testPrefix);
        }
      }
    }

    // Direct edits to test helpers/fixtures under a `tests/<subdir>/` directory
    // select all core unit tests under that same directory.
    const testsSubdir = /^(tests\/(?:unit\/[^/]+|[^/]+))\//.exec(path);
    if (testsSubdir) {
      addByPrefix(`${testsSubdir[1]}/`);
    }
  }

  const files = [...selected].sort(cmpAscii);
  const maxSelected = Math.floor(totalUnitFiles * fallbackRatio);
  if (files.length === 0) {
    return {
      scope: "full",
      files: [],
      totalUnitFiles,
      fallbackReason: "empty-selection",
    };
  }
  if (totalUnitFiles > 0 && files.length > maxSelected) {
    return {
      scope: "full",
      files: [],
      totalUnitFiles,
      fallbackReason: `exceeded-threshold:${files.length}/${totalUnitFiles}`,
    };
  }
  return {
    scope: "selected",
    files,
    totalUnitFiles,
    fallbackReason: null,
  };
}

export function computeUnitShardTotal(scope, selectedFileCount = 0) {
  if (scope === "none") return 0;
  if (scope !== "selected") return UNIT_SHARD_TOTAL;
  if (selectedFileCount <= 0) return UNIT_SHARD_TOTAL;
  if (selectedFileCount <= UNIT_SINGLE_SHARD_MAX_FILES) return 1;
  if (selectedFileCount <= UNIT_TWO_SHARD_MAX_FILES) return 2;
  return Math.min(UNIT_SHARD_TOTAL - 1, Math.max(2, 3));
}

export function shardCoreFiles(files, index, total) {
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    index < 1 ||
    total < 1 ||
    index > total
  ) {
    throw new Error(`shard index must be 1..${total}; got ${index}`);
  }
  const sorted = [...new Set(files)].sort(cmpAscii);
  return sorted.filter((_, idx) => idx % total === index - 1);
}

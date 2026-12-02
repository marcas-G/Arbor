import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_EXCLUDED_PACKAGES,
  DEFAULT_PRODUCTION_ENTRYPOINTS,
} from "./analyze-reachability-lib.mjs";

export {
  buildResponsibilityOverlaps,
  extractBusinessCallChains,
  validateAuditConsistency,
} from "./audit/chains-and-overlaps.mjs";
export {
  extractPortInventory,
  extractServiceLayerGraph,
} from "./audit/ports-and-layers.mjs";
export {
  extractStateDefinitionFromSource,
  extractStateMachines,
  STATE_MACHINE_SPECS,
} from "./audit/state-machines.mjs";

function safeCmd(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "Unknown";
  }
}

/**
 * Collect unified metadata embedded into all 5 JSON reports and README.md.
 */
export function collectAuditMetadata({ rootDir, reachability }) {
  const rootPkg = JSON.parse(
    readFileSync(join(rootDir, "package.json"), "utf8"),
  );
  const commit = safeCmd("git", ["rev-parse", "HEAD"], rootDir);
  const shortCommit = commit === "Unknown" ? "Unknown" : commit.slice(0, 8);
  const branch = safeCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], rootDir);
  const astGrepVersion = safeCmd(
    "pnpm",
    ["dlx", "--package=@ast-grep/cli", "ast-grep", "--version"],
    rootDir,
  ).split("\n")[0];
  const revDepVersion = safeCmd(
    "pnpm",
    ["exec", "rev-dep", "--version"],
    rootDir,
  ).split("\n")[0];

  return {
    commit,
    shortCommit,
    branch,
    generatedAt: new Date().toISOString(),
    reproduceCommand: "pnpm audit:architecture",
    scope: {
      includedProductionGlobs: [
        "packages/*/src/**/*.{ts,tsx,mjs}",
        "adapters/*/src/**/*.{ts,tsx,mjs}",
        "apps/*/src/**/*.{ts,tsx,mjs}",
      ],
      includedTestAndToolingGlobs: [
        "tests/**/*.{ts,tsx,mjs}",
        "packages/*/test/**/*.ts",
        "adapters/*/test/**/*.ts",
        "apps/*/test/**/*.{ts,tsx}",
        "scripts/**/*.{mjs,js,ts}",
      ],
      excludedGlobs: [
        "**/dist/**",
        "**/coverage/**",
        "apps/web/public/**",
        "tests/fixtures/**",
      ],
      excludedTestOnlyPackages: [...DEFAULT_EXCLUDED_PACKAGES],
      declaredProductionEntrypoints: [...DEFAULT_PRODUCTION_ENTRYPOINTS],
    },
    toolVersions: {
      node: process.version,
      typescript: rootPkg.devDependencies?.typescript ?? "Unknown",
      babelParser: rootPkg.devDependencies?.["@babel/parser"] ?? "Unknown",
      biome: rootPkg.devDependencies?.["@biomejs/biome"] ?? "Unknown",
      jscpd: rootPkg.devDependencies?.jscpd ?? "Unknown",
      knip: rootPkg.devDependencies?.knip ?? "Unknown",
      revDep:
        revDepVersion || (rootPkg.devDependencies?.["rev-dep"] ?? "Unknown"),
      astGrep: astGrepVersion || "Unknown",
    },
    coverage: reachability.coverage,
    diagnostics: {
      parseErrorCount: reachability.diagnostics.parseErrorCount,
      parseErrors: reachability.diagnostics.parseErrors.slice(0, 50),
      unresolvedRelativeImportCount:
        reachability.diagnostics.unresolvedRelativeImportCount,
      unresolvedRelativeImports:
        reachability.diagnostics.unresolvedRelativeImports.slice(0, 50),
      dynamicNonLiteralImportCount:
        reachability.diagnostics.dynamicNonLiteralImportCount,
    },
  };
}

// ============================================================================
// 1. STATE MACHINE EXTRACTOR (3-valued reachability: Reachable | Unreachable | Unknown)
// ============================================================================

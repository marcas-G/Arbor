import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEvalProviderConfig } from "./provider-config.mjs";
import { runCooperSliceSuite } from "./run-cooper-slice.mjs";
import { runPolyglotSuite } from "./run-polyglot.mjs";
import { runSweSliceSuite } from "./run-swe-slice.mjs";
import { runVerifierBenchSuite } from "./run-verifier-bench.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const reportsDir = join(repoRoot, ".test-results", "eval-reports");

const parseArg = (prefix) => {
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
};

const main = async () => {
  const providerConfig = resolveEvalProviderConfig();
  const suitesRaw = parseArg("--suites=") ?? "polyglot,verifier,swe,cooper";
  const selected = new Set(
    suitesRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const limitRaw = parseArg("--limit=");
  const limit = limitRaw ? Number(limitRaw) : undefined;

  console.log(
    `Starting Arbor Agent Capability Evaluation with ${providerConfig.publicSummary.wireModelName} (${providerConfig.publicSummary.protocolFamily} @ ${providerConfig.publicSummary.endpoint})`,
  );

  const startedAt = Date.now();
  const combined = {
    provider: providerConfig.publicSummary,
    startedAt: new Date(startedAt).toISOString(),
    suites: {},
  };

  if (selected.has("polyglot")) {
    combined.suites.polyglot = await runPolyglotSuite({ limit });
  }
  if (selected.has("verifier")) {
    combined.suites.verifier = await runVerifierBenchSuite({ limit });
  }
  if (selected.has("swe")) {
    combined.suites.swe = await runSweSliceSuite({ limit });
  }
  if (selected.has("cooper")) {
    combined.suites.cooper = await runCooperSliceSuite({ limit });
  }

  combined.elapsedMs = Date.now() - startedAt;
  combined.finishedAt = new Date().toISOString();

  mkdirSync(reportsDir, { recursive: true });
  const outPath = join(reportsDir, "eval-combined-summary.json");
  writeFileSync(outPath, JSON.stringify(combined, null, 2));
  console.log(
    `\nAll selected suites finished in ${(combined.elapsedMs / 1000).toFixed(1)}s -> ${outPath}`,
  );
};

await main();

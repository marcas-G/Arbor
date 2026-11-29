#!/usr/bin/env node
// Gate C — capability qualification runner (L1/L2/L3).
//
//   node scripts/testing/run-provider-qualification.mjs --layer L1|L2|L3 \
//        [--adapter <adapter-id>] [--deployment-id <id>]
//
// L1 = codec/contract fixtures (offline)      -> actually executed
// L2 = controlled transport + ProviderRuntime -> actually executed
// L3 = real endpoint three-run                -> credential & evidence check ONLY;
//      without online API credentials or frozen L3 evidence the layer stays
//      NOT_RUN and is NEVER marked PASS.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const KNOWN_ADAPTERS = [
  "provider-openai",
  "provider-openai-responses",
  "provider-anthropic",
  "provider-gemini",
  "provider-fake",
  "provider-testecho",
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const QUALIFICATION_RUNNER_VERSION = "qrun-1.0.0";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const hasFlag = (name) => process.argv.includes(name);

const layer = arg("--layer");
if (!["L1", "L2", "L3"].includes(layer ?? "")) {
  console.error(
    "usage: run-provider-qualification.mjs --layer L1|L2|L3 [--adapter id] [--deployment-id id]",
  );
  process.exit(1);
}

let adapter;
if (hasFlag("--adapter")) {
  adapter = arg("--adapter");
  if (adapter === undefined || adapter.startsWith("-")) {
    console.error(
      `--adapter requires an adapter id (${KNOWN_ADAPTERS.join(", ")})`,
    );
    process.exit(1);
  }
  if (!KNOWN_ADAPTERS.includes(adapter)) {
    console.error(
      `unknown adapter "${adapter}". Known adapters: ${KNOWN_ADAPTERS.join(", ")}`,
    );
    process.exit(1);
  }
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const runId = `q-${layer}-${new Date().toISOString()}-${randomUUID().slice(0, 8)}`;

if (layer === "L1" || layer === "L2") {
  const suite =
    layer === "L1"
      ? "tests/provider-qualification/gate-c-l1-contracts.test.ts"
      : "tests/provider-qualification/gate-c-l2.test.ts";
  const filterArgs =
    adapter !== undefined
      ? ["-t", `(?:^|[^a-zA-Z0-9-])${escapeRegExp(adapter)}(?:$|[^a-zA-Z0-9-])`]
      : [];
  const vitest = spawnSync("npx", ["vitest", "run", suite, ...filterArgs], {
    cwd: root,
    stdio: "inherit",
  });
  const verdict = vitest.status === 0 ? "PASS" : "FAIL";
  console.log(`\nqualificationRun=${runId}`);
  console.log(
    `layer=${layer} adapter=${adapter ?? "all"} suite=${suite} verdict=${verdict}`,
  );
  console.log(`runnerVersion=${QUALIFICATION_RUNNER_VERSION}`);
  process.exit(vitest.status === 0 ? 0 : 1);
}

// L3: live-credential & evidence-presence check only — never fabricates a PASS.
const deploymentId = arg("--deployment-id");
const envCredentialKeys = Object.entries(process.env)
  .filter(
    ([key, value]) =>
      /^(?:ARBOR_CAPABILITY_|ARBOR_MODEL_)/.test(key) &&
      typeof value === "string" &&
      value.trim().length > 0,
  )
  .map(([key]) => key);

const configPaths = [
  join(root, "capability.config.json"),
  join(root, "apps/single-workspace/capability.config.json"),
];
const foundConfig = configPaths.find((candidate) => existsSync(candidate));

const evidenceDir = join(
  root,
  "planning/testing/core-capability/evidence/real-provider",
);
let evidenceCount = 0;
try {
  evidenceCount = readdirSync(evidenceDir).filter((name) =>
    /-L3-REAL-.*\.json$/.test(name),
  ).length;
} catch {
  evidenceCount = 0;
}

const hasCredentials =
  envCredentialKeys.length > 0 || foundConfig !== undefined;
console.log(`qualificationRun=${runId}`);
if (!hasCredentials) {
  console.log(
    `layer=L3${deploymentId ? ` deployment=${deploymentId}` : ""}${adapter ? ` adapter=${adapter}` : ""} status=NOT_RUN (missing online API credentials locally)`,
  );
  console.log(
    `checked=ARBOR_CAPABILITY_*,ARBOR_MODEL_*,capability.config.json evidenceFiles=${evidenceCount}`,
  );
  console.log(`runnerVersion=${QUALIFICATION_RUNNER_VERSION}`);
  process.exit(0);
}

if (deploymentId === undefined) {
  console.log(
    `layer=L3 status=NOT_RUN (no --deployment-id given; real-endpoint three-run is a governance-triggered activity)`,
  );
  console.log(`runnerVersion=${QUALIFICATION_RUNNER_VERSION}`);
  process.exit(0);
}

if (evidenceCount < 3) {
  console.log(
    `layer=L3 deployment=${deploymentId} status=NOT_RUN (evidence files: ${evidenceCount} < 3)`,
  );
  console.log(`runnerVersion=${QUALIFICATION_RUNNER_VERSION}`);
  process.exit(0);
}

console.log(
  `layer=L3 deployment=${deploymentId} evidenceFiles=${evidenceCount} status=EVIDENCE_PRESENT (per-capability PROVEN still requires the frozen L3 oracles)`,
);
console.log(`runnerVersion=${QUALIFICATION_RUNNER_VERSION}`);

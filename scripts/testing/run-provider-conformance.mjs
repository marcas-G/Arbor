#!/usr/bin/env node

// Provider Conformance Suite runner (A1..A10 across all native & in-process adapters).
//
// Usage:
//   node scripts/testing/run-provider-conformance.mjs [--adapter <adapter-id>]
// Exit code: 0 iff every selected adapter target passed.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const KNOWN_ADAPTERS = [
  "provider-openai",
  "provider-openai-responses",
  "provider-anthropic",
  "provider-gemini",
  "provider-fake",
  "provider-testecho",
  "provider-openai@dep-openai-compat-echo",
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const adapterIndex = args.indexOf("--adapter");
let adapter;
if (adapterIndex >= 0) {
  adapter = args[adapterIndex + 1];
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
const testFilter =
  adapter !== undefined
    ? [`(?:^|[^a-zA-Z0-9-])${escapeRegExp(adapter)}(?:$|[^a-zA-Z0-9-])`]
    : [];

const runId = `conf-${new Date().toISOString()}-${randomUUID().slice(0, 8)}`;

const vitest = spawnSync(
  "npx",
  [
    "vitest",
    "run",
    "tests/provider-conformance/provider-conformance.test.ts",
    ...(testFilter.length > 0 ? ["-t", ...testFilter] : []),
  ],
  { cwd: root, stdio: "inherit" },
);

const verdict = vitest.status === 0 ? "PASS" : "FAIL";
console.log(`\nconformanceRun=${runId}`);
console.log(`adapter=${adapter ?? "all"} verdict=${verdict}`);
process.exit(vitest.status === 0 ? 0 : 1);

#!/usr/bin/env node
import { resolve } from "node:path";
import { compareSummaryFiles } from "./lib/compare.mjs";

const parseArgs = (argv) => {
  const opts = {
    positional: [],
    baselineAgent: undefined,
    candidateAgent: undefined,
    outJson: undefined,
    outMd: undefined,
    failOnRegression: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--baseline-agent") opts.baselineAgent = next();
    else if (arg === "--candidate-agent") opts.candidateAgent = next();
    else if (arg === "--out-json") opts.outJson = next();
    else if (arg === "--out-md") opts.outMd = next();
    else if (arg === "--fail-on-regression") opts.failOnRegression = true;
    else if (!arg.startsWith("-")) opts.positional.push(arg);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
};

const printHelp = () => {
  console.log(`Arbor Benchmark A/B Comparison CLI

Usage:
  node benchmarks/compare.mjs <baseline-summary.json> <candidate-summary.json> [options]
  node benchmarks/compare.mjs <same-summary.json> --baseline-agent codex --candidate-agent arbor

Options:
  --baseline-agent <name>   Agent to select from baseline summary (default: first agent)
  --candidate-agent <name>  Agent to select from candidate summary (default: first agent)
  --out-json <path>         Write machine-readable comparison JSON
  --out-md <path>           Write Markdown scorecard
  --fail-on-regression      Exit 2 if any previously passing task regressed`);
};

const main = () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || opts.positional.length === 0) {
    printHelp();
    process.exitCode = opts.help ? 0 : 1;
    return;
  }
  const baselinePath = resolve(opts.positional[0]);
  const candidatePath = resolve(opts.positional[1] ?? opts.positional[0]);
  const { comparison, markdown } = compareSummaryFiles({
    baselinePath,
    candidatePath,
    baselineAgent: opts.baselineAgent,
    candidateAgent: opts.candidateAgent,
    outJsonPath: opts.outJson ? resolve(opts.outJson) : undefined,
    outMdPath: opts.outMd ? resolve(opts.outMd) : undefined,
  });
  process.stdout.write(markdown);
  if (opts.failOnRegression && comparison.transitions.regressed.length > 0) {
    process.exitCode = 2;
  }
};

main();

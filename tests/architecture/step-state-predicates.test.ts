import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectStringLiteralComparisons,
  parseSourceFile,
  walkSourceFiles,
} from "./ast-utils.js";

const repoRoot = join(import.meta.dirname, "..", "..");

const STEP_STATES = new Set([
  "Prepared",
  "ProviderResultAvailable",
  "OutputRejected",
  "OutputAccepted",
  "ActionsInProgress",
  "StepEffectsCommitted",
  "NextStepReady",
  "SettlementProposed",
]);

/**
 * Calibrated AST allowances per production root (ratcheted downward from the
 * former global regex allowance of 13; non-agent-runtime roots are locked at 0).
 */
const FROZEN_CHAIN_ALLOWANCES: Readonly<Record<string, number>> = {
  "packages/agent-runtime/src": 10,
  "packages/execution-runtime/src": 0,
  "packages/tool-runtime/src": 0,
  "packages/application/src": 0,
  "packages/projection-runtime/src": 0,
  "apps/single-workspace/src": 0,
  "adapters/persistence-sqlite/src": 0,
};

interface StepStateChainOffender {
  readonly file: string;
  readonly line: number;
  readonly literals: ReadonlyArray<string>;
}

const findMultiStateChains = (
  filePath: string,
  sourceText: string,
): ReadonlyArray<StepStateChainOffender> => {
  const parsed = parseSourceFile(filePath, sourceText);
  const byChain = new Map<number, { line: number; literals: Array<string> }>();
  for (const site of collectStringLiteralComparisons(parsed, STEP_STATES)) {
    const existing = byChain.get(site.chainId);
    if (existing !== undefined) {
      existing.literals.push(`${site.operator} "${site.literal}"`);
    } else {
      byChain.set(site.chainId, {
        line: site.line,
        literals: [`${site.operator} "${site.literal}"`],
      });
    }
  }
  const offenders: StepStateChainOffender[] = [];
  for (const group of byChain.values()) {
    if (group.literals.length >= 2) {
      offenders.push({
        file: filePath,
        line: group.line,
        literals: group.literals,
      });
    }
  }
  return offenders;
};

/**
 * Code-organization Rule 3 (docs/engineering/code-organization.md):
 * state-set decisions go through the predicates owned by the state's
 * defining package, never through a hand-written multi-state comparison
 * chain at a use site. This test fails on any new chain that compares a
 * `.state` (or state-typed binding) against two or more AgentLoopStep
 * state literals via logical expressions or switch fallthroughs.
 * Existing chains in agent-runtime shrink as seams migrate; growth is a
 * regression.
 */
describe("owned state predicates (code-organization Rule 3)", () => {
  for (const [root, frozenAllowance] of Object.entries(
    FROZEN_CHAIN_ALLOWANCES,
  )) {
    it(`keeps ${root} within frozen hand-written step-state chain allowance (${frozenAllowance})`, () => {
      const offenders: StepStateChainOffender[] = [];
      for (const file of walkSourceFiles(join(repoRoot, root), [".ts"])) {
        const rel = relative(repoRoot, file).replaceAll("\\", "/");
        offenders.push(
          ...findMultiStateChains(rel, readFileSync(file, "utf8")),
        );
      }
      expect(
        offenders.length,
        `hand-written step-state chains in ${root} (allowed ${frozenAllowance}):\n${offenders
          .map((o) => `${o.file}:${o.line} [${o.literals.join(", ")}]`)
          .join("\n")}`,
      ).toBeLessThanOrEqual(frozenAllowance);
    });
  }

  it("detects multiline, single-quoted, inequality, and switch-fallthrough chains while ignoring comments, logs, and independent single checks", () => {
    const flagged = findMultiStateChains(
      "synthetic.ts",
      [
        '// step.state === "Prepared" || step.state === "OutputAccepted"',
        'const desc = `step.state === "Prepared" || step.state === "OutputAccepted"`;',
        'if (a.state === "Prepared") {}',
        'if (b.state === "OutputAccepted") {}',
        "const badInequality =",
        "  step.state !== 'NextStepReady' &&",
        "  // comment inside chain",
        '  step.state !== "ActionsInProgress";',
        "switch (step.state) {",
        '  case "Prepared":',
        '  case "OutputRejected":',
        "    break;",
        '  case "SettlementProposed":',
        "    break;",
        "}",
      ].join("\n"),
    );

    expect(flagged).toEqual([
      {
        file: "synthetic.ts",
        line: 6,
        literals: ['!== "NextStepReady"', '!== "ActionsInProgress"'],
      },
      {
        file: "synthetic.ts",
        line: 10,
        literals: ['case "Prepared"', 'case "OutputRejected"'],
      },
    ]);
  });
});

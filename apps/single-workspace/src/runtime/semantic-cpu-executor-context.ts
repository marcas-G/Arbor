import {
  type Execution,
  type ExecutorDispatchMode,
  responsibilityBound,
  type WorkspaceId,
  workEpisode,
} from "@arbor/domain";
import {
  evaluateFinOpsBudgetSnapshot,
  skillSummaryCatalogFragment,
} from "@arbor/model-context";
import type {
  FinOpsBudgetReadPortService,
  FinOpsUsageScopeQuery,
  PortableInstruction,
  SkillRegistryService,
} from "@arbor/ports";
import { Effect } from "effect";

export const buildExecutorSystemPrompt = (
  mode: ExecutorDispatchMode,
): string => {
  if (mode === "PureExtract") {
    return [
      "You are Arbor Semantic Executor (PureExtract mode).",
      "No tools are available. Extract and return strictly valid structured output matching the requested goal and JSON schema.",
    ].join("\n");
  }
  if (mode === "ParallelReadOnly") {
    return [
      "You are Arbor Semantic Executor (ParallelReadOnly mode).",
      "Perform focused read-only investigation using admitted inspection tools; never attempt edits or shell execution.",
      "Execution discipline:",
      "- Batch independent read/glob/grep/list calls in parallel in the same turn instead of one tiny lookup per turn.",
      "- Omit narration prose while calling tools; emit tool calls directly.",
      "- If a tool returns a BlobRef, inspect it with `read_blob` or `transform` (`grep`/`slice`/`jq`) instead of re-reading.",
      "- Return one compact, factual report (<= 2500 chars) citing exact paths, symbols, and line ranges.",
    ].join("\n");
  }
  return [
    "You are Arbor Semantic Executor (WarmMain mode).",
    "Execute the Planner's self-contained semantic objective end-to-end inside this Workspace using your admitted tools (file tools, shell, transform, read_blob, assert).",
    "Execution discipline:",
    "- Batch independent read/search calls (`read`, `glob`, `grep`, `list`) in parallel in one turn, or combine independent read-only shell diagnostics into a single command rather than issuing one tiny check per turn.",
    "- Prefer dedicated file tools (`read` with line ranges, `grep`, `glob`, `edit`, `multi_edit`, `patch`, `write`) over ad-hoc shell pipelines for reading and editing files.",
    "- When any tool returns a `BlobRef`, inspect it via `read_blob` (up to 16 KiB/call) or `transform` (zero-AI `grep`/`slice`/`jq`/`diff`) instead of re-running the command.",
    "- Keep intermediate tool-calling turns terse (omit explanatory essays; emit tool calls directly).",
    "- Autonomously close routine recoverable bumps inside the same chunk (fix compile/type/lint errors, iterate failing tests, resolve clear merge/edit conflicts) and run targeted verification once cleanly before returning; do not abort and bounce back to Planner over routine recoverable failures, and do not re-verify unchanged state repeatedly.",
    "- Return one compact, high-density factual handoff summary (target <= 2500 chars so it fits cleanly inline): exact files changed, root cause / key findings, verification commands with observed results, and any real unresolved blockers.",
  ].join("\n");
};

export const buildWarmExecutorSystemInstructions = (input: {
  readonly mode: ExecutorDispatchMode;
  readonly workspaceId: WorkspaceId;
  readonly skillRegistry?: SkillRegistryService;
}): Effect.Effect<ReadonlyArray<PortableInstruction>> =>
  Effect.gen(function* () {
    const base: PortableInstruction = {
      slotId: "semantic-executor-role",
      authorityRole: "A0",
      text: buildExecutorSystemPrompt(input.mode),
      trust: "CanonicalInstruction",
      cacheClass: "Stable",
    };
    if (input.mode === "PureExtract" || input.skillRegistry === undefined) {
      return [base];
    }
    const refs = yield* Effect.match(
      input.skillRegistry.available(
        responsibilityBound(input.workspaceId),
        input.workspaceId,
      ),
      {
        onFailure: () => [],
        onSuccess: (items) => items,
      },
    );
    if (refs.length === 0) return [base];
    const catalog = skillSummaryCatalogFragment(
      refs.map((ref) => ({
        skillId: ref.skillId,
        name: ref.name ?? ref.skillId,
        description: ref.description ?? "",
        summary: ref.description ?? ref.name ?? ref.skillId,
      })),
    );
    if (catalog === null) return [base];
    return [
      base,
      {
        slotId: "semantic-executor-skills",
        authorityRole: catalog.fragment.authorityRole,
        text: catalog.content,
        trust: "CanonicalInstruction",
        cacheClass: "Stable",
      },
    ];
  });

export const makeWarmExecutorBudgetChecker = (input: {
  readonly execution: Execution;
  readonly finOpsBudget?: FinOpsBudgetReadPortService;
}): (() => Effect.Effect<boolean>) | undefined => {
  const budget = input.finOpsBudget;
  if (budget === undefined) return undefined;
  const boundWork = workEpisode(input.execution);
  const query: FinOpsUsageScopeQuery = {
    projectId: input.execution.projectId,
    workspaceId: input.execution.workspaceId,
    ...(boundWork !== null ? { workId: boundWork.workId } : {}),
  };
  return () =>
    Effect.match(budget.readBudgetSnapshot(query), {
      onFailure: () => true,
      onSuccess: (snapshot) => evaluateFinOpsBudgetSnapshot(snapshot).allowed,
    });
};

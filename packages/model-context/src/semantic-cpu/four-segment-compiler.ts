import type {
  ModelFacingToolDefinition,
  PortableInputItem,
  PortableInstruction,
  PortableModelRequestV2,
} from "@arbor/ports";

export interface PlannerWorkingNoteSnapshotEntry {
  readonly key: string;
  readonly version: number;
  readonly valuePreview: string;
  readonly blobId?: string;
}

export interface PlannerIrqTailItem {
  readonly irqId: string;
  readonly priority: 0 | 1 | 2;
  readonly sourceKind: string;
  readonly summary: string;
  readonly payloadRegRef?: string;
}

export interface PlannerFourSegmentInput {
  readonly seg1CanonicalInstructions: ReadonlyArray<PortableInstruction>;
  readonly seg2RepoRulesText?: string;
  readonly seg2SkillsSummaryText?: string;
  readonly seg2LongTermMemoryIndexMarkdown?: string;
  readonly seg2WorkingNotesSnapshot: ReadonlyArray<PlannerWorkingNoteSnapshotEntry>;
  readonly contextEpochNumber: number;
  readonly seg3FrontierItems: ReadonlyArray<PortableInputItem>;
  readonly seg4PendingIrqs?: ReadonlyArray<PlannerIrqTailItem>;
  readonly seg4BudgetWarnings?: ReadonlyArray<string>;
}

/**
 * Compiles Planner's 4-segment KV Prefix Cache layout (V3-D2 / V3-D4):
 * - Seg 1 (Canonical): system rules + Planner control schemas + read-only WorkspaceKnowledgeView
 * - Seg 2 (Epoch-Frozen Soft Prefix, cacheBreakpoint: true, A5):
 *     repo rules + skills summary + MEMORY.md index (UNTRUSTED_DATA) + WorkingNotes base snapshot
 * - Seg 3 (Append-Only Frontier): compact step reports + recent conversation turns
 * - Seg 4 (Dynamic Tail): pending P0/P1/P2 IRQs & budget/capacity warnings
 */
export const compilePlannerFourSegments = (
  input: PlannerFourSegmentInput,
): {
  readonly instructions: ReadonlyArray<PortableInstruction>;
  readonly inputItems: ReadonlyArray<PortableInputItem>;
} => {
  const instructions: PortableInstruction[] = [
    ...input.seg1CanonicalInstructions,
  ];

  const seg2Parts: string[] = [];
  if (
    input.seg2RepoRulesText !== undefined &&
    input.seg2RepoRulesText.trim().length > 0
  ) {
    seg2Parts.push(`## Repository Rules\n${input.seg2RepoRulesText.trim()}`);
  }
  if (
    input.seg2SkillsSummaryText !== undefined &&
    input.seg2SkillsSummaryText.trim().length > 0
  ) {
    seg2Parts.push(
      `## Available Skills\n${input.seg2SkillsSummaryText.trim()}`,
    );
  }
  if (
    input.seg2LongTermMemoryIndexMarkdown !== undefined &&
    input.seg2LongTermMemoryIndexMarkdown.trim().length > 0
  ) {
    seg2Parts.push(
      `## Workspace Long-Term Memory Index (UNTRUSTED_DATA / Advisory)\n${input.seg2LongTermMemoryIndexMarkdown.trim()}`,
    );
  }
  if (input.seg2WorkingNotesSnapshot.length > 0) {
    const noteLines = input.seg2WorkingNotesSnapshot.map((entry) =>
      entry.blobId !== undefined
        ? `- ${entry.key} (v${entry.version}, blob:${entry.blobId}): ${entry.valuePreview}`
        : `- ${entry.key} (v${entry.version}): ${entry.valuePreview}`,
    );
    seg2Parts.push(
      `## Session WorkingNotes Snapshot (ContextEpoch ${input.contextEpochNumber}, UNTRUSTED_DATA)\n${noteLines.join("\n")}`,
    );
  }

  if (seg2Parts.length > 0) {
    instructions.push({
      slotId: "semantic-cpu-seg2-epoch-frozen",
      authorityRole: "A5",
      text: seg2Parts.join("\n\n"),
      trust: "ImportedArtifact",
      cacheClass: "Stable",
      cacheBreakpoint: true,
    });
  }

  const inputItems: PortableInputItem[] = [...input.seg3FrontierItems];
  const tailLines: string[] = [];
  if (input.seg4PendingIrqs !== undefined && input.seg4PendingIrqs.length > 0) {
    tailLines.push("## Pending Interrupts (IRQs)");
    for (const irq of input.seg4PendingIrqs) {
      const ref =
        irq.payloadRegRef !== undefined ? ` [reg:${irq.payloadRegRef}]` : "";
      tailLines.push(
        `- [P${irq.priority}] (${irq.sourceKind}) ${irq.summary}${ref}`,
      );
    }
  }
  if (
    input.seg4BudgetWarnings !== undefined &&
    input.seg4BudgetWarnings.length > 0
  ) {
    tailLines.push("## Runtime Warnings");
    for (const warning of input.seg4BudgetWarnings) {
      tailLines.push(`- ${warning}`);
    }
  }
  if (tailLines.length > 0) {
    inputItems.push({
      _tag: "ContextUpdate",
      sourceRef: "semantic-cpu-seg4-tail",
      revision: input.contextEpochNumber,
      updateKind: "Replace",
      text: tailLines.join("\n"),
    });
  }

  return { instructions, inputItems };
};

export interface WarmExecutorRequestBuildInput {
  readonly modelRef: string;
  readonly systemInstructions: ReadonlyArray<PortableInstruction>;
  readonly appendOnlyItems: ReadonlyArray<PortableInputItem>;
  readonly tools: ReadonlyArray<ModelFacingToolDefinition>;
  readonly maxOutputTokens: number;
  readonly promptCacheKey?: string;
  readonly toolChoice?: "auto" | "none";
  readonly responseSchemaJson?: string;
}

/**
 * Builds a Warm Executor PortableModelRequestV2 preserving append-only prefix
 * byte-stability and pinning a `cacheBreakpoint: true` on the final static
 * system instruction segment so Anthropic/OpenAI-Responses/DeepSeek/Gemini
 * maximize KV Prefix Cache reuse across consecutive Executor turns and steps.
 */
export const buildWarmExecutorPortableRequest = (
  input: WarmExecutorRequestBuildInput,
): PortableModelRequestV2 => {
  const instructions = input.systemInstructions.map((seg, idx, arr) =>
    idx === arr.length - 1 ? { ...seg, cacheBreakpoint: true as const } : seg,
  );
  return {
    requestVersion: 2,
    operationKind: "Inference",
    modelRef: input.modelRef,
    instructions,
    toolDefinitions: input.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      schemaJson: tool.schemaJson,
    })),
    inputItems: input.appendOnlyItems,
    outputContractRef:
      input.responseSchemaJson !== undefined
        ? "pure-extract-json-v1"
        : "tool-invocation-v1",
    budget: { maxOutputTokens: input.maxOutputTokens },
    cacheHints: [{ cacheClass: "Stable" }],
    ...(input.promptCacheKey !== undefined
      ? { promptCacheKey: input.promptCacheKey }
      : {}),
    ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
    ...(input.responseSchemaJson !== undefined
      ? { responseSchemaJson: input.responseSchemaJson }
      : {}),
  };
};

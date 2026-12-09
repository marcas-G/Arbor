export interface StructuredCompactionPromptOptions {
  readonly scope: "execution" | "conversation";
  readonly focusHint?: string;
}

const EXECUTION_SECTIONS = [
  "## Objective & Constraints",
  "## Key Decisions & Workspace State",
  "## Files Read / Modified & Key Symbols",
  "## Verification & Command Results",
  "## Failed Approaches & Blockers (preserve falsified hypotheses and why each dead end failed so they are not retried)",
  "## Next Concrete Actions & References",
].join("\n");

const CONVERSATION_SECTIONS = [
  "## Objective & Constraints",
  "## Key Decisions & Work / Workspace State",
  "## Progress & Blockers",
  "## Next Concrete Actions & References",
].join("\n");

/** Build a structured continuation compaction instruction while preserving the
 * canonical opening phrase expected by runtime contracts and replay tests. */
export const buildStructuredCompactionInstruction = (
  options: StructuredCompactionPromptOptions,
): string => {
  const lead =
    options.scope === "execution"
      ? "Produce a compact continuation summary preserving objective, constraints, decisions, falsified hypotheses/failed trial approaches and why they failed (so rejected dead ends are not retried), progress, blockers, next actions, and relevant references."
      : "Produce a compact continuation summary preserving the human conversation objective, constraints, decisions, progress, blockers, next actions, and relevant references.";
  const sections =
    options.scope === "execution" ? EXECUTION_SECTIONS : CONVERSATION_SECTIONS;
  const focus =
    options.focusHint !== undefined && options.focusHint.trim().length > 0
      ? `\n\nPrioritize and preserve details related to: ${options.focusHint.trim()}`
      : "";
  return `${lead}\n\nOrganize the summary cleanly using these concise sections (omit empty sections only if genuinely N/A):\n${sections}${focus}`;
};

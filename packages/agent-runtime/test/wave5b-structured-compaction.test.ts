import { describe, expect, it } from "vitest";
import { boundCompactionInputItems } from "../src/compaction-input-bounds.js";
import { buildStructuredCompactionInstruction } from "../src/compaction-prompt.js";

describe("Wave 5B — structured continuation compaction & head+tail bounds", () => {
  it("builds structured markdown compaction instructions starting with the canonical lead", () => {
    const execPrompt = buildStructuredCompactionInstruction({
      scope: "execution",
      focusHint: "keep sqlite migrations and verification failures",
    });
    expect(
      execPrompt.startsWith("Produce a compact continuation summary"),
    ).toBe(true);
    expect(execPrompt).toContain("## Objective & Constraints");
    expect(execPrompt).toContain("## Verification & Command Results");
    expect(execPrompt).toContain("## Failed Approaches & Blockers");
    expect(execPrompt).toContain(
      "Prioritize and preserve details related to: keep sqlite migrations and verification failures",
    );

    const convPrompt = buildStructuredCompactionInstruction({
      scope: "conversation",
    });
    expect(
      convPrompt.startsWith("Produce a compact continuation summary"),
    ).toBe(true);
    expect(convPrompt).toContain("## Key Decisions & Work / Workspace State");
  });

  it("retains both head and tail when trimming oversized ToolResult outputs for compaction", () => {
    const oversized = `HEAD_CONTEXT_LINE\n${"x".repeat(6_000)}\nFINAL_ASSERTION_FAILURE: expected 404 to be 200`;
    const bounded = boundCompactionInputItems(
      [
        {
          _tag: "ToolResult",
          callRef: "call_big",
          toolName: "shell",
          status: "Succeeded",
          observationRef: "obs_big",
          outputText: oversized,
          truncated: false,
          artifactRefs: [],
        },
      ],
      1024,
    );
    const first = bounded[0];
    expect(first?._tag).toBe("ToolResult");
    if (first?._tag !== "ToolResult") return;
    expect(first.truncated).toBe(true);
    expect(first.outputText).toContain("HEAD_CONTEXT_LINE");
    expect(first.outputText).toContain(
      "FINAL_ASSERTION_FAILURE: expected 404 to be 200",
    );
    expect(first.outputText).toContain("...[truncated for compaction]");
  });
});

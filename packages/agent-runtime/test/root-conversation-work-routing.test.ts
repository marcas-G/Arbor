import { describe, expect, it } from "vitest";
import { controlToolDefinitions } from "../src/control-catalog.js";
import {
  GENERIC_INSTRUCTION_ASSETS,
  workExecutionLoopFragmentsFor,
} from "../src/prompt-assets.js";

describe("RootConversation bounded Work routing guidance", () => {
  it("routes goals needing hidden executable tools through current Workspace Work", () => {
    const guidance = GENERIC_INSTRUCTION_ASSETS.rootConversationAction;
    expect(guidance.revision).toBe(8);
    expect(guidance.text).toContain(
      "RootConversation directly exposes read-only inspection tools",
    );
    expect(guidance.text).toContain(
      "Call assign_work without targetWorkspaceRef for current",
    );
    expect(guidance.text).toContain(
      "File writes, shell commands, and verification execute inside the WorkEpisode",
    );
    expect(guidance.text).toContain(
      "do not create Work just to read files or answer a question",
    );
    expect(guidance.text).toContain(
      "never claim a capability not exposed in this turn",
    );
    expect(guidance.text).toContain(
      "keep criteria independently verifiable and avoid unobservable process-only criteria",
    );
  });

  it("explains that assign_work routes RootConversation goals to WorkEpisode", () => {
    const assignWork = controlToolDefinitions().find(
      (definition) => definition.name === "assign_work",
    );
    expect(assignWork?.description).toContain(
      "Use this in RootConversation when the goal needs executable tools that RootConversation does not expose",
    );
    expect(assignWork?.description).toContain(
      "the WorkEpisode is the Workspace execution route",
    );
  });

  it("keeps formation calls concise and syntactically bounded", () => {
    const proposeWorkspace = controlToolDefinitions().find(
      (definition) => definition.name === "propose_workspace",
    );
    expect(proposeWorkspace?.description).toContain(
      "omit optional draft arrays when empty",
    );
    expect(proposeWorkspace?.description).toContain(
      "exactly one valid JSON object with no trailing content",
    );
  });

  it("uses the existing BaseLoop slot to identify the active WorkEpisode executor", () => {
    const workLoop = GENERIC_INSTRUCTION_ASSETS.baseLoop;
    expect(workLoop.contentRef).toBe("prompt:base-agent-protocol:base-loop:v3");
    expect(workLoop.text).toContain("disposition Blocked");
    expect(workLoop.revision).toBe(3);
    expect(workLoop.text).toContain(
      "you are the executing agent responsible for advancing that Work",
    );
    expect(workLoop.text).toContain(
      "Wait only on a real external condition that can change independently",
    );
    expect(workLoop.text).toContain(
      "do not wait on this Work's future VerificationChanged",
    );
    expect(workLoop.text).toContain(
      "Assign additional Work only for a distinct bounded outcome",
    );
  });

  it("does not inject WorkEpisode role guidance into other execution profiles", () => {
    expect(workExecutionLoopFragmentsFor("WorkspaceWork")).toHaveLength(1);
    for (const purpose of [
      "RootConversation",
      "WorkspaceInput",
      "WorkspaceDecision",
      "Verifier",
      "ExecutionBoundSpecialist",
      "LegacyAmbiguous",
    ]) {
      expect(workExecutionLoopFragmentsFor(purpose)).toEqual([]);
    }
  });
});

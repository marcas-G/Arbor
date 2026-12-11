import { describe, expect, it } from "vitest";
import { controlToolDefinitions } from "../src/control-catalog.js";
import {
  GENERIC_INSTRUCTION_ASSETS,
  workCodingCraftFragmentsFor,
  workExecutionLoopFragmentsFor,
} from "../src/prompt-assets.js";

describe("RootConversation unified execution and child delegation guidance", () => {
  it("instructs direct execution in conversation and scopes assign_work to child workspaces", () => {
    const guidance = GENERIC_INSTRUCTION_ASSETS.rootConversationAction;
    expect(guidance.revision).toBe(10);
    expect(guidance.contentRef).toBe(
      "prompt:root-conversation:goal-placement:v10",
    );
    expect(guidance.text).toContain(
      "Execute exploration, file edits, shell commands, and verification directly in this conversation turn",
    );
    expect(guidance.text).toContain(
      "Do not self-assign a separate Work just to read files, edit files, run commands, or answer a question",
    );
    expect(guidance.text).toContain(
      "Use assign_work only when delegating an independent bounded outcome to a direct child Workspace",
    );
    expect(guidance.text).toContain(
      "Never claim a capability not exposed in this turn",
    );
    expect(guidance.text).toContain(
      "keeping criteria independently verifiable",
    );
    expect(guidance.text).toContain(
      "do NOT dump a large repository into 1–2 giant catch-all child Workspaces",
    );
    expect(guidance.text).toContain("merge_child");
  });

  it("explains that assign_work is for direct child Workspace delegation", () => {
    const assignWork = controlToolDefinitions().find(
      (definition) => definition.name === "assign_work",
    );
    expect(assignWork?.description).toContain(
      "Assign a new bounded Work outcome to a direct child Workspace",
    );
    expect(assignWork?.description).toContain(
      "execute directly in the current conversation turn without self-assigning a Work",
    );
  });

  it("enables codingCraft for both WorkspaceWork and RootConversation", () => {
    expect(workCodingCraftFragmentsFor("WorkspaceWork")).toHaveLength(1);
    expect(workCodingCraftFragmentsFor("RootConversation")).toHaveLength(1);
    expect(workCodingCraftFragmentsFor("Verifier")).toEqual([]);
    expect(workCodingCraftFragmentsFor("ExecutionBoundSpecialist")).toEqual([]);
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

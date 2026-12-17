import { describe, expect, it } from "vitest";
import { controlToolDefinitions } from "../src/control-catalog.js";
import {
  GENERIC_INSTRUCTION_ASSETS,
  workCodingCraftFragmentsFor,
  workExecutionLoopFragmentsFor,
} from "../src/prompt-assets.js";

describe("RootConversation unified execution and child delegation guidance", () => {
  it("instructs direct execution via dispatch_executor, aligns v3.1 Ask/Bypass/L0->L1 governance, and scopes assign_work to child workspaces", () => {
    const guidance = GENERIC_INSTRUCTION_ASSETS.rootConversationAction;
    expect(guidance.revision).toBe(11);
    expect(guidance.contentRef).toBe(
      "prompt:root-conversation:goal-placement:v11",
    );
    expect(guidance.text).toContain("L0 Root Architect");
    expect(guidance.text).toContain(
      "Execute exploration, quick edits, single-module tasks, shell commands, and local checks directly in this conversation turn via dispatch_executor",
    );
    expect(guidance.text).toContain(
      "L0->L1 propose_workspace ALWAYS requires human approval in all modes",
    );
    expect(guidance.text).toContain("you have no verify tool");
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
    expect(guidance.text).toContain("3–5 domain L1 workspace hierarchy");
    expect(guidance.text).toContain("L1 + planned L2 tree blueprint");
    expect(guidance.text).toContain('formationDepthHint: "Recursive"');
    expect(guidance.text).toContain("plannedSubdivisions");
    expect(guidance.text).toContain("requireVerification defaults to false");
    expect(guidance.text).toContain(
      "merge_child (with childWorkspaceRef wref_...)",
    );
  });

  it("provides dedicated childConversationAction for isolated child Workspaces with ADaPT L2+ autonomy and escalation", () => {
    const childGuidance = GENERIC_INSTRUCTION_ASSETS.childConversationAction;
    expect(childGuidance.revision).toBe(2);
    expect(childGuidance.scope).toBe("child-conversation-action");
    expect(childGuidance.authorityRole).toBe("A3");
    expect(childGuidance.text).toContain("IsolatedGitWorktree");
    expect(childGuidance.text).toContain("ResponsibilityScope");
    expect(childGuidance.text).toContain("via dispatch_executor");
    expect(childGuidance.text).toContain("Progressive Elaboration (ADaPT)");
    expect(childGuidance.text).toContain(
      "autonomously create 2–4 focused child Workspaces",
    );
    expect(childGuidance.text).toContain("call escalate to your direct Parent");
    expect(childGuidance.text).toContain(
      "merge_child (with childWorkspaceRef wref_...)",
    );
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

  it("keeps formation calls concise, syntactically bounded, and dual-path governance aware", () => {
    const proposeWorkspace = controlToolDefinitions().find(
      (definition) => definition.name === "propose_workspace",
    );
    expect(proposeWorkspace?.description).toContain("First layer (L0 Root)");
    expect(proposeWorkspace?.description).toContain(
      "Below first layer (L1+): autonomously creates a bounded L2+ child workspace",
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
    expect(workLoop.contentRef).toBe("prompt:base-agent-protocol:base-loop:v4");
    expect(workLoop.text).toContain("disposition Blocked");
    expect(workLoop.revision).toBe(4);
    expect(workLoop.text).toContain(
      "you are the executing agent responsible for advancing that Work",
    );
    expect(workLoop.text).toContain("dispatch_executor");
    expect(workLoop.text).toContain("you have no verify tool");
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

  it("enforces V3.1-D6 prompt-vs-runtime hygiene: no ghost tools or Planner verify tool advertised", () => {
    const ghostTools = [
      "declare_dependency",
      "produce_deliverable",
      "resolve_work_blocker",
      "send_message",
      "accept_result",
      "spawn_specialist",
      "inspect_peer_workspace",
    ];
    for (const [key, item] of Object.entries(GENERIC_INSTRUCTION_ASSETS)) {
      for (const ghost of ghostTools) {
        expect(item.text, `${key} should not mention ${ghost}`).not.toContain(
          ghost,
        );
      }
      expect(
        item.text,
        `${key} must never instruct calling a Planner verify tool`,
      ).not.toMatch(/\bcall\s+verify\b|\bdispatch_executor\s*\(\s*verify/i);
    }
    expect(GENERIC_INSTRUCTION_ASSETS.codingCraft.text).toContain(
      "you have NO `verify` tool",
    );
    expect(controlToolDefinitions().some((def) => def.name === "verify")).toBe(
      false,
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

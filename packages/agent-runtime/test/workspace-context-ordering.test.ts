import type { PortableInputItem } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import { mergeWorkspaceContextInputItems } from "../src/decision/context/merge-workspace-context.js";

const userMsg = (text: string): PortableInputItem => ({
  _tag: "Message",
  role: "user",
  text,
});

const assistantMsg = (text: string): PortableInputItem => ({
  _tag: "Message",
  role: "assistant",
  text,
});

const toolCall = (callRef: string, toolName: string): PortableInputItem => ({
  _tag: "ToolCall",
  callRef,
  toolName,
  argumentsJson: "{}",
});

const toolResult = (callRef: string, toolName: string): PortableInputItem => ({
  _tag: "ToolResult",
  callRef,
  toolName,
  status: "Succeeded",
  outputText: "ok",
  observationRef: `obs_${callRef}`,
  artifactRefs: [],
  truncated: false,
});

const placementUpdate = (rev = 0): PortableInputItem => ({
  _tag: "ContextUpdate",
  sourceRef: "workspace-placement:ws_root",
  revision: rev,
  updateKind: "Full",
  text: '{"scope":"workspace-placement","directChildren":[]}',
});

describe("mergeWorkspaceContextInputItems", () => {
  it("places workspace context before the active human turn on turn 0 and shifts compressible indexes cleanly", () => {
    const inputItems: PortableInputItem[] = [
      userMsg("older question"),
      assistantMsg("older answer"),
      userMsg("run node --test"),
    ];
    const merged = mergeWorkspaceContextInputItems({
      inputItems,
      workspaceContextItems: [placementUpdate()],
      compressibleInputItemIndexes: [0, 1],
    });

    expect(merged.inputItems.map((i) => i._tag)).toEqual([
      "Message",
      "Message",
      "ContextUpdate",
      "Message",
    ]);
    expect(merged.inputItems.at(-1)).toEqual(userMsg("run node --test"));
    expect(merged.compressibleInputItemIndexes).toEqual([0, 1]);
  });

  it("never appends workspace-placement after a ToolResult on turn 1+, keeping prefix identical to turn 0", () => {
    const turn0 = mergeWorkspaceContextInputItems({
      inputItems: [
        userMsg("older question"),
        assistantMsg("older answer"),
        userMsg("run node --test"),
      ],
      workspaceContextItems: [placementUpdate()],
      compressibleInputItemIndexes: [0, 1],
    });

    const turn1 = mergeWorkspaceContextInputItems({
      inputItems: [
        userMsg("older question"),
        assistantMsg("older answer"),
        userMsg("run node --test"),
        assistantMsg(""),
        toolCall("call_1", "shell"),
        toolResult("call_1", "shell"),
      ],
      workspaceContextItems: [placementUpdate()],
      compressibleInputItemIndexes: [0, 1, 3],
    });

    // Prefix up through the user message is byte-for-byte identical for KV cache reuse
    expect(turn1.inputItems.slice(0, 4)).toEqual(turn0.inputItems);
    // Final item is the ToolResult, not a trailing ContextUpdate
    expect(turn1.inputItems.at(-1)?._tag).toBe("ToolResult");
    // Compressible index 3 (assistantMsg("")) shifted to 4 after inserting 1 ContextUpdate at index 2
    expect(turn1.compressibleInputItemIndexes).toEqual([0, 1, 4]);
  });

  it("handles multi-turn tool loops with reasoning attachments and keeps the latest ToolResult at the tail", () => {
    const reasoning: PortableInputItem = {
      _tag: "ReasoningAttachment",
      providerTurnId: "ptn_1" as never,
      modelRef: "model-1",
      protocolFamily: "openai-responses",
      bindingFingerprint: "fp_1",
      opaquePayload: "{}",
    };
    const merged = mergeWorkspaceContextInputItems({
      inputItems: [
        userMsg("edit and test"),
        reasoning,
        assistantMsg(""),
        toolCall("c1", "read"),
        toolResult("c1", "read"),
        assistantMsg(""),
        toolCall("c2", "edit"),
        toolResult("c2", "edit"),
      ],
      workspaceContextItems: [placementUpdate()],
      compressibleInputItemIndexes: [],
    });

    expect(merged.inputItems[0]?._tag).toBe("ContextUpdate");
    expect(merged.inputItems[1]).toEqual(userMsg("edit and test"));
    expect(merged.inputItems.at(-1)?._tag).toBe("ToolResult");
  });

  it("places workspace context before an active WorkEpisode tool tail when there is no trailing user message", () => {
    const merged = mergeWorkspaceContextInputItems({
      inputItems: [
        assistantMsg(""),
        toolCall("c1", "shell"),
        toolResult("c1", "shell"),
      ],
      workspaceContextItems: [placementUpdate()],
      compressibleInputItemIndexes: [],
    });

    expect(merged.inputItems[0]?._tag).toBe("ContextUpdate");
    expect(merged.inputItems.at(-1)?._tag).toBe("ToolResult");
  });

  it("keeps verification feedback after a completed prior assistant message when no active tool tail exists", () => {
    const feedback: PortableInputItem = {
      _tag: "ContextUpdate",
      sourceRef: "verification-failure-feedback:wrk_1",
      revision: 1,
      updateKind: "Full",
      text: '{"verdict":"Fail"}',
    };
    const merged = mergeWorkspaceContextInputItems({
      inputItems: [assistantMsg("previous finished attempt")],
      workspaceContextItems: [feedback],
      compressibleInputItemIndexes: [0],
    });

    expect(merged.inputItems).toEqual([
      assistantMsg("previous finished attempt"),
      feedback,
    ]);
    expect(merged.compressibleInputItemIndexes).toEqual([0]);
  });
});

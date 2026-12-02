import {
  ContextEpochNumber,
  ExecutionId,
  parse,
  SessionId,
} from "@arbor/domain";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_SLASH_COMMANDS,
  buildCompactionRequest,
  parseSlashCommandInput,
} from "../src/index.js";

describe("Batch 1 (#210): slash commands & manual /compact", () => {
  it("parses built-in /compact (with optional focusHint), /clear, /plan, /ask, /status, /context, /init, /review", () => {
    expect(BUILTIN_SLASH_COMMANDS.map((c) => c.name)).toContain("compact");
    expect(parseSlashCommandInput("/compact")).toEqual({ _tag: "Compact" });
    expect(
      parseSlashCommandInput("/compact keep failing test details"),
    ).toEqual({
      _tag: "Compact",
      focusHint: "keep failing test details",
    });
    expect(parseSlashCommandInput("/clear")).toEqual({ _tag: "Clear" });
    expect(parseSlashCommandInput("/plan")).toEqual({
      _tag: "SwitchPermissionMode",
      mode: "Plan",
    });
    expect(parseSlashCommandInput("/ask")).toEqual({
      _tag: "SwitchPermissionMode",
      mode: "Ask",
    });
    expect(parseSlashCommandInput("/context")).toEqual({
      _tag: "InspectStatus",
      topic: "context",
    });
    const initCmd = parseSlashCommandInput("/init focus on CI");
    expect(initCmd._tag).toBe("ExpandedPrompt");
    if (initCmd._tag === "ExpandedPrompt") {
      expect(initCmd.promptText).toContain("AGENTS.md");
      expect(initCmd.promptText).toContain("focus on CI");
    }
    const reviewCmd = parseSlashCommandInput("/review packages/domain");
    expect(reviewCmd._tag).toBe("ExpandedPrompt");
    if (reviewCmd._tag === "ExpandedPrompt") {
      expect(reviewCmd.promptText).toContain("packages/domain");
    }
  });

  it("chains multiple /<skill> invocations and expands custom .arbor/commands/*.md templates", () => {
    const chained = parseSlashCommandInput(
      "/grill-me /tdd design the upload API",
      {
        skillIds: ["grill-me", "tdd"],
      },
    );
    expect(chained._tag).toBe("ExpandedPrompt");
    if (chained._tag === "ExpandedPrompt") {
      expect(chained.pinnedSkillIds).toEqual(["grill-me", "tdd"]);
      expect(chained.promptText).toContain("`grill-me`");
      expect(chained.promptText).toContain("`tdd`");
      expect(chained.promptText).toContain("design the upload API");
    }

    const custom = parseSlashCommandInput("/audit-pr #219", {
      customCommands: [
        {
          name: "audit-pr",
          template: "Inspect PR $ARGUMENTS for architecture regressions.",
        },
      ],
    });
    expect(custom._tag).toBe("ExpandedPrompt");
    if (custom._tag === "ExpandedPrompt") {
      expect(custom.promptText).toBe(
        "Inspect PR #219 for architecture regressions.",
      );
    }
  });

  it("builds UserRequested compaction requests with focusHint", () => {
    const req = buildCompactionRequest({
      executionId: parse(ExecutionId)(
        "exe_01936c25-e1e6-7000-8000-000000000010",
      ),
      sessionId: parse(SessionId)("ses_01936c25-e1e6-7000-8000-000000000010"),
      currentEpoch: parse(ContextEpochNumber)(2),
      reason: "UserRequested",
      focusHint: "retain API schema diff",
    });
    expect(req.reason).toBe("UserRequested");
    expect(req.focusHint).toBe("retain API schema diff");
  });
});

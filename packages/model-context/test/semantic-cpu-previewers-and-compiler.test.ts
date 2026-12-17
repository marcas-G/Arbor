import { describe, expect, it } from "vitest";
import {
  buildWarmExecutorPortableRequest,
  compilePlannerFourSegments,
  previewPayloadBytes,
  SEMANTIC_CPU_EXECUTOR_KERNEL_TOOLS,
  SEMANTIC_CPU_PLANNER_CONTROL_TOOLS,
} from "../src/semantic-cpu/index.js";

const toBytes = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, "utf8"));

describe("Semantic-CPU Previewers, Planner Tools & 4-Segment KV Cache Compiler", () => {
  it("runs all 5 deterministic previewers and strictly clamps output <= 400 chars", () => {
    const bigShell = Array.from(
      { length: 200 },
      (_, i) => `line ${i + 1}: output payload content`,
    ).join("\n");
    const shellPreview = previewPayloadBytes({
      kind: "shell_output",
      bytes: toBytes(bigShell),
    });
    expect(shellPreview).toContain("[shell ");
    expect(shellPreview.length).toBeLessThanOrEqual(400);

    const jsonPreview = previewPayloadBytes({
      kind: "json",
      bytes: toBytes(
        JSON.stringify({ alpha: 1, beta: 2, items: [1, 2, 3, 4] }),
      ),
    });
    expect(jsonPreview).toContain("json object keys=3");
    expect(jsonPreview.length).toBeLessThanOrEqual(400);

    const diffPreview = previewPayloadBytes({
      kind: "diff",
      bytes: toBytes("--- a/foo.ts\n+++ b/foo.ts\n-old\n+new\n+extra\n"),
    });
    expect(diffPreview).toContain("files=1, +2/-1");
    expect(diffPreview).toContain("foo.ts");

    const codePreview = previewPayloadBytes({
      kind: "code_text",
      bytes: toBytes("export const x = 1;\n".repeat(100)),
    });
    expect(codePreview).toContain("[text ");
    expect(codePreview.length).toBeLessThanOrEqual(400);

    const binPreview = previewPayloadBytes({
      kind: "binary_media",
      bytes: new Uint8Array(8192),
    });
    expect(binPreview).toContain("8192B");
    expect(binPreview).toContain(".blobs");
  });

  it("unwraps structured shell & read JSON envelopes in previews so exitCode, stderr, tail errors, and file paths survive within 400 chars", () => {
    const shellJson = JSON.stringify({
      exitCode: 1,
      stdout: `${"collecting items...\n".repeat(400)}FAILED tests/test_math.py::test_sum - AssertionError: 2 != 3\n`,
      stderr: "Traceback (most recent call last):\n  ValueError: boom\n",
      stdoutRef: "",
      stderrRef: "",
      truncated: false,
    });
    const shellPreview = previewPayloadBytes({
      kind: "shell_output",
      bytes: toBytes(shellJson),
    });
    expect(shellPreview.length).toBeLessThanOrEqual(400);
    expect(shellPreview).toContain("exit=1");
    expect(shellPreview).toContain("ValueError: boom");
    expect(shellPreview).toContain("AssertionError: 2 != 3");

    const readJson = JSON.stringify({
      path: "src/engine/solver.ts",
      numberedText: Array.from(
        { length: 200 },
        (_, i) => `${i + 1}: export const v${i + 1} = ${i + 1};`,
      ).join("\n"),
    });
    const codePreview = previewPayloadBytes({
      kind: "code_text",
      bytes: toBytes(readJson),
    });
    expect(codePreview.length).toBeLessThanOrEqual(400);
    expect(codePreview).toContain("[text src/engine/solver.ts ");
    expect(codePreview).toContain("1: export const v1 = 1;");
    expect(codePreview).not.toContain('{"path":');
  });

  it("compiles Planner 4-segment KV Prefix Cache with cacheBreakpoint on Seg 2 and IRQs in Seg 4", () => {
    const compiled = compilePlannerFourSegments({
      seg1CanonicalInstructions: [
        {
          slotId: "system",
          authorityRole: "A0",
          text: "System canonical rules",
          trust: "CanonicalInstruction",
          cacheClass: "Stable",
        },
      ],
      seg2RepoRulesText: "Follow AGENTS.md",
      seg2SkillsSummaryText: "skill: testing",
      seg2LongTermMemoryIndexMarkdown: "- auth: OAuth uses PKCE",
      seg2WorkingNotesSnapshot: [
        { key: "local_plan", version: 2, valuePreview: "Step 1 done" },
      ],
      contextEpochNumber: 3,
      seg3FrontierItems: [
        { _tag: "Message", role: "user", text: "Fix login bug" },
      ],
      seg4PendingIrqs: [
        {
          irqId: "irq_1",
          priority: 1,
          sourceKind: "VERIFIER_FAIL",
          summary: "Unit test login.spec.ts failed",
          payloadRegRef: "t2_irq1.payload",
        },
      ],
      seg4BudgetWarnings: ["WorkingNotes at 85% capacity"],
    });

    expect(compiled.instructions).toHaveLength(2);
    expect(compiled.instructions[1]).toMatchObject({
      slotId: "semantic-cpu-seg2-epoch-frozen",
      authorityRole: "A5",
      trust: "ImportedArtifact",
      cacheBreakpoint: true,
    });
    expect(compiled.instructions[1]?.text).toContain("Follow AGENTS.md");
    expect(compiled.instructions[1]?.text).toContain("OAuth uses PKCE");
    expect(compiled.instructions[1]?.text).toContain("local_plan (v2)");

    expect(compiled.inputItems).toHaveLength(2);
    expect(compiled.inputItems[1]).toMatchObject({
      _tag: "ContextUpdate",
      sourceRef: "semantic-cpu-seg4-tail",
    });
  });

  it("builds Warm Executor PortableModelRequestV2 with pinned cacheBreakpoint and optional PureExtract schema", () => {
    const req = buildWarmExecutorPortableRequest({
      modelRef: "deepseek-v4-flash",
      systemInstructions: [
        {
          slotId: "executor-sys",
          authorityRole: "A0",
          text: "You are WarmMainExecutor.",
        },
      ],
      appendOnlyItems: [
        { _tag: "Message", role: "user", text: "Extract error codes" },
      ],
      tools: [],
      toolChoice: "none",
      responseSchemaJson: '{"type":"object"}',
      maxOutputTokens: 1024,
      promptCacheKey: "ws:1:warm:0",
    });

    expect(req.requestVersion).toBe(2);
    expect(req.instructions[0]?.cacheBreakpoint).toBe(true);
    expect(req.toolChoice).toBe("none");
    expect(req.responseSchemaJson).toBe('{"type":"object"}');
    expect(req.promptCacheKey).toBe("ws:1:warm:0");
    expect(SEMANTIC_CPU_PLANNER_CONTROL_TOOLS.map((t) => t.name)).toEqual([
      "dispatch_executor",
      "mem",
      "workspace_memory_read",
      "wait_external",
    ]);
    expect(SEMANTIC_CPU_EXECUTOR_KERNEL_TOOLS.map((t) => t.name)).toEqual([
      "transform",
      "read_blob",
      "assert",
    ]);
  });
});

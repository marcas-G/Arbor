import { INLINE_MAX_BYTES } from "@arbor/domain";
import type { PortableModelRequestV2 } from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  createFreshWarmExecutorState,
  runSemanticExecutorStep,
  type WarmExecutorTurnOutput,
} from "../src/semantic-cpu/index.js";
import {
  makeInMemoryKernelEnv,
  NOW,
  sampleTools,
  WS,
} from "./support/semantic-cpu-test-harness.js";

describe("Semantic-CPU Warm Executor V3-D11 Guardrails", () => {
  it("enforces Append-Only D-Cache invalidation, Clean Commit vs Dirty-Step Flush, 75% Watermark Yield, In-Place Approval Resume & 4 KiB Report Gate", async () => {
    const env = makeInMemoryKernelEnv();
    const capturedRequests: PortableModelRequestV2[] = [];

    // 1. Clean Commit + Append-Only D-Cache invalidation (zero historical prefix mutation!)
    let turnIdx = 0;
    const step1Turns: WarmExecutorTurnOutput[] = [
      {
        text: "Reading foo.ts",
        toolCalls: [
          {
            callRef: "c_read",
            toolName: "read",
            argumentsJson: JSON.stringify({ path: "foo.ts" }),
          },
        ],
      },
      {
        text: "Editing foo.ts",
        toolCalls: [
          {
            callRef: "c_edit",
            toolName: "edit",
            argumentsJson: JSON.stringify({ path: "foo.ts", newText: "v2" }),
          },
        ],
      },
      {
        text: "Updated foo.ts cleanly.",
        toolCalls: [],
      },
    ];

    const step1 = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Read and fix foo.ts" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 2048,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: (req) =>
              Effect.sync(() => {
                capturedRequests.push(req);
                const next = step1Turns[turnIdx++];
                if (next === undefined) throw new Error("unexpected turn");
                return next;
              }),
            invokeTool: ({ toolName }) =>
              Effect.succeed(
                toolName === "read"
                  ? {
                      status: "Succeeded" as const,
                      output: "export const a = 1;",
                      readFile: { path: "foo.ts", contentHash: "11111111aaaa" },
                    }
                  : {
                      status: "Succeeded" as const,
                      output: "ok",
                      mutatedFile: {
                        path: "foo.ts",
                        contentHash: "22222222bbbb",
                        action: "modified" as const,
                      },
                    },
              ),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );

    expect(step1.report.status).toBe("OK");
    expect(step1.report.flushedDirtyTrace).toBe(false);
    // Prefix byte-stability: earlier read ToolResult MUST NOT be mutated; edit ToolResult appends D-CACHE marker
    const readResItem = step1.nextWarmState.messages.find(
      (m) => m._tag === "ToolResult" && m.callRef === "c_read",
    );
    const editResItem = step1.nextWarmState.messages.find(
      (m) => m._tag === "ToolResult" && m.callRef === "c_edit",
    );
    expect(
      readResItem?._tag === "ToolResult" &&
        readResItem.outputText.includes("export const a = 1;"),
    ).toBe(true);
    expect(
      editResItem?._tag === "ToolResult" &&
        editResItem.outputText.includes("[D-CACHE INVALIDATED: foo.ts"),
    ).toBe(true);
    const checkpointK = step1.nextWarmState.messages.length;

    // 2. Dirty-Step Pipeline Flush (>= 6 tool calls & >= 2 failed retries) rolls back to checkpointK and appends 3-part summary
    let dirtyTurn = 0;
    const step2 = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Fix tricky test" },
          warmState: step1.nextWarmState,
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 2048,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.sync(() => {
                dirtyTurn += 1;
                if (dirtyTurn <= 6) {
                  return {
                    text: "",
                    toolCalls: [
                      {
                        callRef: `dirty_${dirtyTurn}`,
                        toolName: "shell",
                        argumentsJson: JSON.stringify({
                          command: `attempt ${dirtyTurn}`,
                        }),
                      },
                    ],
                  };
                }
                return { text: "Finally fixed after retries.", toolCalls: [] };
              }),
            invokeTool: ({ callRef }) =>
              Effect.succeed(
                callRef === "dirty_1" || callRef === "dirty_2"
                  ? { status: "Failed" as const, error: "bad approach X" }
                  : {
                      status: "Succeeded" as const,
                      output: "pass",
                      verifiedFact: { summary: "unit tests passed" },
                    },
              ),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(step2.report.flushedDirtyTrace).toBe(true);
    // Exact pre-step checkpoint K preserved byte-for-byte + 1 compact 3-part Commit summary!
    expect(step2.nextWarmState.messages.length).toBe(checkpointK + 1);
    expect(step2.nextWarmState.messages.slice(0, checkpointK)).toEqual(
      step1.nextWarmState.messages,
    );
    const commitMsg = step2.nextWarmState.messages[checkpointK];
    expect(
      commitMsg?._tag === "ContextUpdate" &&
        commitMsg.text.includes("Avoid repeating:") &&
        commitMsg.text.includes("bad approach X"),
    ).toBe(true);

    // 3. No artificial 12-turn cap + 75% mid-step natural watermark graceful handoff
    let smoothTurn = 0;
    const step3 = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Large refactor across 15 files" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 10_000,
            maxOutputTokens: 1024,
            permissionMode: "Bypass",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.sync(() => {
                smoothTurn += 1;
                return {
                  text: "",
                  observedInputTokens: smoothTurn * 550,
                  observedOutputTokens: 50,
                  toolCalls: [
                    {
                      callRef: `big_${smoothTurn}`,
                      toolName: "edit",
                      argumentsJson: JSON.stringify({
                        path: `f${smoothTurn}.ts`,
                      }),
                    },
                  ],
                };
              }),
            invokeTool: () =>
              Effect.succeed({ status: "Succeeded" as const, output: "ok" }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    // Ran > 12 turns (proving zero 12-turn artificial hard cap!) then gracefully yielded at >= 75% (7500/10000)
    expect(smoothTurn).toBeGreaterThanOrEqual(13);
    expect(step3.report.status).toBe("YIELDED_WATERMARK");
    expect(step3.report.resetAfterStep).toBe(true);
    expect(step3.nextWarmState.messages).toHaveLength(0);
    expect(step3.nextWarmState.warmEpoch).toBe(1);

    // 4. In-place Ask approval pause & resume preserves warm cache
    let pausedCalls = 0;
    const pausedStep = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Push branch" },
          warmState: step1.nextWarmState,
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 1024,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.succeed({
                text: "Running git push",
                toolCalls: [
                  {
                    callRef: "c_push",
                    toolName: "shell",
                    argumentsJson: JSON.stringify({ command: "git push" }),
                  },
                ],
              }),
            invokeTool: () => {
              pausedCalls += 1;
              return Effect.succeed({
                status: "ApprovalRequired" as const,
                approvalId: "apr_1",
                summary: "git push",
              });
            },
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(pausedCalls).toBe(1);
    expect(pausedStep.suspendedApprovalId).toBe("apr_1");
    expect(pausedStep.nextWarmState.pausedApproval?.approvalId).toBe("apr_1");
    expect(pausedStep.nextWarmState.messages.length).toBeGreaterThan(
      checkpointK,
    );

    const resumedStep = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: {
            mode: "WarmMain",
            goal: "Push branch",
            resumeApprovedCall: { approvalId: "apr_1", decision: "Approved" },
          },
          warmState: pausedStep.nextWarmState,
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 1024,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.succeed({ text: "Push succeeded!", toolCalls: [] }),
            invokeTool: () =>
              Effect.succeed({
                status: "Succeeded" as const,
                output: "pushed",
              }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(resumedStep.report.status).toBe("OK");
    expect(resumedStep.nextWarmState.pausedApproval).toBeUndefined();

    // 5. Deterministic 4 KiB Report Gate offloads oversized summary to .blobs
    const hugeStep = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "PureExtract", goal: "Summarize" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 1024,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "Extract" },
            ],
            availableTools: sampleTools,
            invokeModel: (req) => {
              expect(req.toolChoice).toBe("none");
              expect(req.toolDefinitions).toHaveLength(0);
              return Effect.succeed({
                text: "X".repeat(8000),
                toolCalls: [],
              });
            },
            invokeTool: () =>
              Effect.succeed({ status: "Succeeded" as const, output: "n/a" }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(
      Buffer.byteLength(hugeStep.serializedReportJson, "utf8"),
    ).toBeLessThanOrEqual(INLINE_MAX_BYTES);
    expect(hugeStep.offloadedReportBlobId).toBeDefined();
    expect(
      hugeStep.report.blobRefs.some((b) => b.label === "full_executor_report"),
    ).toBe(true);
  });

  it("retries once on empty MaxOutputTokens and fails honestly without faking OK when truncated", async () => {
    const env = makeInMemoryKernelEnv();

    // Case A: Turn 1 hits MaxOutputTokens with empty text -> retries once -> recovers cleanly.
    let recoverTurn = 0;
    const recovered = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: {
            mode: "WarmMain",
            goal: "Create src/a.ts",
            scope: ["src/a.ts"],
          },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 32768,
            permissionMode: "Bypass",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: (req) =>
              Effect.sync(() => {
                recoverTurn += 1;
                if (recoverTurn === 1) {
                  return {
                    text: "",
                    toolCalls: [],
                    finishReason: "MaxOutputTokens",
                  };
                }
                if (recoverTurn === 2) {
                  const lastItem = req.inputItems.at(-1);
                  expect(
                    lastItem?._tag === "Message" &&
                      lastItem.text.includes("hit maxOutputTokens"),
                  ).toBe(true);
                  return {
                    text: "",
                    toolCalls: [
                      {
                        callRef: "c_w1",
                        toolName: "write",
                        argumentsJson: JSON.stringify({
                          path: "src/a.ts",
                          content: "export const a = 1;",
                        }),
                      },
                    ],
                    finishReason: "ToolCall",
                  };
                }
                return {
                  text: "Wrote src/a.ts cleanly.",
                  toolCalls: [],
                  finishReason: "Stop",
                };
              }),
            invokeTool: () =>
              Effect.succeed({
                status: "Succeeded" as const,
                output: "ok",
                mutatedFile: {
                  path: "src/a.ts",
                  contentHash: "aaaa1111bbbb",
                  action: "created" as const,
                },
              }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(recovered.report.status).toBe("OK");
    expect(recovered.report.effectiveChanges).toHaveLength(1);
    expect(recovered.report.metrics.executorTurns).toBe(3);

    // Case B: Repeated MaxOutputTokens after partial write -> FAILED (never OK!), flushes dirty trace, keeps effectiveChanges & checklist.
    let failTurn = 0;
    const truncated = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: {
            mode: "WarmMain",
            goal: "Write 5 files",
            scope: ["src/b.ts", "src/c.ts"],
          },
          warmState: recovered.nextWarmState,
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 32768,
            permissionMode: "Bypass",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.sync(() => {
                failTurn += 1;
                if (failTurn === 1) {
                  return {
                    text: "",
                    toolCalls: [
                      {
                        callRef: "c_w2",
                        toolName: "write",
                        argumentsJson: JSON.stringify({
                          path: "src/b.ts",
                          content: "export const b = 2;",
                        }),
                      },
                    ],
                    finishReason: "ToolCall",
                  };
                }
                return {
                  text: "",
                  toolCalls: [],
                  finishReason: "MaxOutputTokens",
                };
              }),
            invokeTool: () =>
              Effect.succeed({
                status: "Succeeded" as const,
                output: "ok",
                mutatedFile: {
                  path: "src/b.ts",
                  contentHash: "bbbb2222cccc",
                  action: "created" as const,
                },
              }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(truncated.report.status).toBe("FAILED");
    expect(truncated.report.flushedDirtyTrace).toBe(true);
    expect(truncated.report.effectiveChanges).toHaveLength(1);
    expect(truncated.report.effectiveChanges[0]?.path).toBe("src/b.ts");
    expect(truncated.report.avoidanceMemo).toContain("MaxOutputTokens");
    expect(truncated.report.remainingChecklist?.[0]).toContain(
      "smaller batches",
    );

    // Case C: PureExtract hitting MaxOutputTokens -> FAILED (never OK).
    const truncatedExtract = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "PureExtract", goal: "Extract schema" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 32768,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "Extract" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.succeed({
                text: '{"partial": true',
                toolCalls: [],
                finishReason: "MaxOutputTokens",
              }),
            invokeTool: () =>
              Effect.succeed({ status: "Succeeded" as const, output: "n/a" }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(truncatedExtract.report.status).toBe("FAILED");
    expect(truncatedExtract.report.summary).toContain(
      "[Truncated at MaxOutputTokens]",
    );
  });

  it("packs oversized Executor handoff summaries smoothly inside 4 KiB (no 600-char cliff), unwraps JSON tool results, and preserves warm context on normal non-zero shell exits", async () => {
    const env = makeInMemoryKernelEnv();

    // 1. Oversized 6 KiB summary: offloads full report to .blobs, strictly <= 4096B,
    //    AND retains >= 2000 chars with both head and tail preserved (no 600-char cliff!).
    const longSummary = [
      "HEAD_DIAGNOSIS: located root cause in parser.ts:42.",
      "middle detail line ".repeat(260),
      "TAIL_OUTCOME: all 18 unit tests pass cleanly.",
    ].join("\n");
    const packedStep = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "PureExtract", goal: "Report findings" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 4096,
            permissionMode: "Ask",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "Extract" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.succeed({ text: longSummary, toolCalls: [] }),
            invokeTool: () =>
              Effect.succeed({ status: "Succeeded" as const, output: "n/a" }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(
      Buffer.byteLength(packedStep.serializedReportJson, "utf8"),
    ).toBeLessThanOrEqual(INLINE_MAX_BYTES);
    expect(packedStep.offloadedReportBlobId).toBeDefined();
    expect(packedStep.report.summary.length).toBeGreaterThanOrEqual(2_000);
    expect(packedStep.report.summary).toContain("HEAD_DIAGNOSIS");
    expect(packedStep.report.summary).toContain("TAIL_OUTCOME");

    // 2. Normal non-zero shell exit (TDD failing test) + clean JSON inline unwrapping + BlobRef hint:
    //    6 shell calls where 3 exit non-zero MUST NOT trigger Dirty-Step Flush, while
    //    assert(shell_command) exiting non-zero MUST still fail the assertion.
    let tddTurn = 0;
    const tddStep = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Run TDD loop" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 2048,
            permissionMode: "Bypass",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.sync(() => {
                tddTurn += 1;
                if (tddTurn <= 6) {
                  return {
                    text: "",
                    toolCalls: [
                      {
                        callRef: `tdd_${tddTurn}`,
                        toolName: "shell",
                        argumentsJson: JSON.stringify({
                          command: `pytest -k case_${tddTurn}`,
                        }),
                      },
                    ],
                  };
                }
                return { text: "All tests fixed and green.", toolCalls: [] };
              }),
            invokeTool: ({ callRef }) =>
              Effect.succeed(
                callRef === "tdd_1"
                  ? {
                      status: "Succeeded" as const,
                      commandExitNonZero: true,
                      kind: "shell_output",
                      output: JSON.stringify({
                        exitCode: 1,
                        stdout: "1 failed",
                        stderr: "",
                      }),
                    }
                  : callRef === "tdd_2" || callRef === "tdd_3"
                    ? {
                        status: "Succeeded" as const,
                        commandExitNonZero: true,
                        kind: "shell_output",
                        output: JSON.stringify({
                          exitCode: 1,
                          stdout: "x".repeat(5000),
                          stderr: "AssertionError: bad value",
                        }),
                      }
                    : {
                        status: "Succeeded" as const,
                        kind: "shell_output",
                        output: JSON.stringify({
                          exitCode: 0,
                          stdout: "passed",
                          stderr: "",
                        }),
                      },
              ),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(tddStep.report.status).toBe("OK");
    expect(tddStep.report.flushedDirtyTrace).toBe(false);
    expect(tddStep.report.metrics.failedRetries).toBe(0);
    // Inline JSON observation is NOT double-escaped
    const inlineShellRes = tddStep.nextWarmState.messages.find(
      (m) => m._tag === "ToolResult" && m.callRef === "tdd_1",
    );
    expect(
      inlineShellRes?._tag === "ToolResult" &&
        inlineShellRes.outputText ===
          '{"exitCode":1,"stdout":"1 failed","stderr":""}',
    ).toBe(true);
    // Oversized shell observation offloads to .blobs with read_blob/transform hint & tail error preview
    const blobShellRes = tddStep.nextWarmState.messages.find(
      (m) => m._tag === "ToolResult" && m.callRef === "tdd_2",
    );
    expect(
      blobShellRes?._tag === "ToolResult" &&
        blobShellRes.truncated === true &&
        blobShellRes.outputText.includes("read_blob") &&
        blobShellRes.outputText.includes("AssertionError: bad value"),
    ).toBe(true);

    // 3. assert(shell_command) with commandExitNonZero MUST still fail strictly
    let assertTurn = 0;
    const assertStep = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Assert test passes" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 100_000,
            maxOutputTokens: 2048,
            permissionMode: "Bypass",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: [
              ...sampleTools,
              {
                name: "assert",
                version: "1",
                hash: "assert-v1",
                description: "assert",
                schemaJson: "{}",
                sideEffectSemantics: "NonIdempotent" as const,
                capabilityMetadata: ["shell:exec"],
              },
            ],
            invokeModel: () =>
              Effect.sync(() => {
                assertTurn += 1;
                if (assertTurn === 1) {
                  return {
                    text: "",
                    toolCalls: [
                      {
                        callRef: "c_assert_fail",
                        toolName: "assert",
                        argumentsJson: JSON.stringify({
                          checker: "shell_command",
                          command: "false",
                        }),
                      },
                    ],
                  };
                }
                return { text: "Assertion failed.", toolCalls: [] };
              }),
            invokeTool: () =>
              Effect.succeed({
                status: "Succeeded" as const,
                commandExitNonZero: true,
                kind: "shell_output",
                output: JSON.stringify({
                  exitCode: 1,
                  stdout: "",
                  stderr: "fail",
                }),
              }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(assertStep.report.verifiedFacts).toHaveLength(0);
    expect(assertStep.report.metrics.failedRetries).toBe(1);
    const assertMsg = assertStep.nextWarmState.messages.find(
      (m) => m._tag === "ToolResult" && m.callRef === "c_assert_fail",
    );
    expect(assertMsg?._tag === "ToolResult" && assertMsg.status).toBe("Failed");
  });
});

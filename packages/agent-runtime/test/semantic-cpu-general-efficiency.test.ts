import { INLINE_MAX_BYTES } from "@arbor/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  createFreshWarmExecutorState,
  runSemanticExecutorStep,
} from "../src/semantic-cpu/index.js";
import {
  makeInMemoryKernelEnv,
  NOW,
  sampleTools,
  WS,
} from "./support/semantic-cpu-test-harness.js";

describe("Semantic-CPU General Execution Efficiency & Budget Packing", () => {
  it("packs oversized Executor handoff summaries smoothly inside 4 KiB (no 600-char cliff), unwraps JSON tool results, and preserves warm context on normal non-zero shell exits", async () => {
    const env = makeInMemoryKernelEnv();

    // 1. Oversized 6 KiB summary: offloads full report to .blobs, strictly <= 4096B,
    //    AND retains >= 2000 chars with both head and tail preserved (no 600-char cliff).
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
    //    6 shell calls where 3 exit non-zero MUST NOT trigger Dirty-Step Flush.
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
    const inlineShellRes = tddStep.nextWarmState.messages.find(
      (m) => m._tag === "ToolResult" && m.callRef === "tdd_1",
    );
    expect(
      inlineShellRes?._tag === "ToolResult" &&
        inlineShellRes.outputText ===
          '{"exitCode":1,"stdout":"1 failed","stderr":""}',
    ).toBe(true);
    const blobShellRes = tddStep.nextWarmState.messages.find(
      (m) => m._tag === "ToolResult" && m.callRef === "tdd_2",
    );
    expect(
      blobShellRes?._tag === "ToolResult" &&
        blobShellRes.truncated === true &&
        blobShellRes.outputText.includes("read_blob") &&
        blobShellRes.outputText.includes("AssertionError: bad value"),
    ).toBe(true);

    // 3. assert(shell_command) with commandExitNonZero MUST still fail strictly.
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

  it("calibrates netTokenDelta against provider observedInputTokens baseline so static system/tool tokens never trigger false Dirty-Step Flush on fresh or post-flush chunks", async () => {
    const env = makeInMemoryKernelEnv();

    // Step 1 (fresh WarmMain): static system+tool prompt is ~4,150 tokens.
    // 1 minor tool error occurs, and true step growth is ~8,750 tokens
    // (total observed reaches 12,900, which exceeded 12,000 ONLY because of static overhead).
    // Must Clean Commit (flushedDirtyTrace === false).
    let turnA = 0;
    const stepA = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: {
            mode: "WarmMain",
            goal: "Inspect workspace and summarize",
          },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            permissionMode: "Bypass",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.sync(() => {
                turnA += 1;
                if (turnA === 1) {
                  return {
                    text: "",
                    observedInputTokens: 4_250,
                    observedOutputTokens: 200,
                    toolCalls: [
                      {
                        callRef: "a_1",
                        toolName: "read",
                        argumentsJson: JSON.stringify({ path: "missing.ts" }),
                      },
                    ],
                  };
                }
                if (turnA === 2) {
                  return {
                    text: "",
                    observedInputTokens: 9_000,
                    observedOutputTokens: 300,
                    toolCalls: [
                      {
                        callRef: "a_2",
                        toolName: "read",
                        argumentsJson: JSON.stringify({ path: "real.ts" }),
                      },
                    ],
                  };
                }
                return {
                  text: "Inspection complete.",
                  observedInputTokens: 12_400,
                  observedOutputTokens: 500,
                  toolCalls: [],
                };
              }),
            invokeTool: ({ callRef }) =>
              Effect.succeed(
                callRef === "a_1"
                  ? { status: "Failed" as const, error: "ENOENT: missing.ts" }
                  : {
                      status: "Succeeded" as const,
                      output: "export const ok = true;",
                    },
              ),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(stepA.report.status).toBe("OK");
    expect(stepA.report.metrics.failedRetries).toBe(1);
    expect(stepA.report.flushedDirtyTrace).toBe(false);
    expect(stepA.nextWarmState.messages.length).toBeGreaterThan(2);

    // Step 2: genuine >= 12,000 step-local token delta WITH error churn MUST still flush.
    let turnB = 0;
    const stepB = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Heavy noisy investigation" },
          warmState: createFreshWarmExecutorState({
            workspaceId: WS,
            frontierEpoch: 0,
          }),
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            permissionMode: "Bypass",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.sync(() => {
                turnB += 1;
                if (turnB === 1) {
                  return {
                    text: "",
                    observedInputTokens: 4_250,
                    observedOutputTokens: 200,
                    toolCalls: [
                      {
                        callRef: "b_1",
                        toolName: "read",
                        argumentsJson: JSON.stringify({ path: "bad.ts" }),
                      },
                    ],
                  };
                }
                return {
                  text: "Done after heavy churn.",
                  observedInputTokens: 17_200,
                  observedOutputTokens: 500,
                  toolCalls: [],
                };
              }),
            invokeTool: () =>
              Effect.succeed({
                status: "Failed" as const,
                error: "tool error",
              }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(stepB.report.flushedDirtyTrace).toBe(true);

    // Step 3 (immediately after Dirty-Step Flush): static overhead (~4,150) must still be
    // excluded from step-local netTokenDelta so ~8,000 real growth does not false-flush again.
    let turnC = 0;
    const stepC = await Effect.runPromise(
      env.tx.transact(
        runSemanticExecutorStep({
          request: { mode: "WarmMain", goal: "Follow-up clean edit" },
          warmState: stepB.nextWarmState,
          deps: {
            workspaceId: WS,
            frontierEpoch: 0,
            modelRef: "deepseek-v4-flash",
            contextWindowTokens: 128_000,
            maxOutputTokens: 4096,
            permissionMode: "Bypass",
            networkEnabled: false,
            systemInstructions: [
              { slotId: "sys", authorityRole: "A0", text: "WarmExecutor" },
            ],
            availableTools: sampleTools,
            invokeModel: () =>
              Effect.sync(() => {
                turnC += 1;
                if (turnC === 1) {
                  return {
                    text: "",
                    observedInputTokens: 4_500,
                    observedOutputTokens: 150,
                    toolCalls: [
                      {
                        callRef: "c_1",
                        toolName: "read",
                        argumentsJson: JSON.stringify({ path: "miss2.ts" }),
                      },
                    ],
                  };
                }
                return {
                  text: "Follow-up done.",
                  observedInputTokens: 12_100,
                  observedOutputTokens: 400,
                  toolCalls: [],
                };
              }),
            invokeTool: () =>
              Effect.succeed({ status: "Failed" as const, error: "ENOENT" }),
            blobs: env.blobs,
            blobPins: env.blobPins,
            now: () => NOW,
          },
        }),
      ),
    );
    expect(stepC.report.status).toBe("OK");
    expect(stepC.report.flushedDirtyTrace).toBe(false);
  });
});

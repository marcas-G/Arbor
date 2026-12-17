import { parse, WorkspaceId } from "@arbor/domain";
import {
  computeRetryBackoffMs,
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  decideProviderRetry,
  MAX_RETRY_BACKOFF_MS,
} from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { isParallelReadOnlyDispatchInvocation } from "../src/agent-loop-actions/action-helpers.js";
import {
  createFreshWarmExecutorState,
  MAX_PARALLEL_READONLY_TURNS,
  runSemanticExecutorStep,
} from "../src/semantic-cpu/warm-executor.js";
import { makeInMemoryKernelEnv } from "./support/semantic-cpu-test-harness.js";

const WS_ID = parse(WorkspaceId)("ws_01960000-0000-7000-8000-000000000311");
const NOW = "2026-12-17T14:00:00.000Z";

const READ_BLOB_AND_KERNEL_TOOLS = [
  {
    name: "read_blob",
    version: "1",
    hash: "h-read-blob",
    description: "Read bounded blob slice",
    schemaJson: "{}",
    sideEffectSemantics: "ReadOnly" as const,
    capabilityMetadata: ["fs:read"],
  },
  {
    name: "transform",
    version: "1",
    hash: "h-transform",
    description: "Deterministic transform",
    schemaJson: "{}",
    sideEffectSemantics: "ReadOnly" as const,
    capabilityMetadata: ["fs:read"],
  },
  {
    name: "assert",
    version: "1",
    hash: "h-assert",
    description: "Layer-1 assert",
    schemaJson: "{}",
    sideEffectSemantics: "NonIdempotent" as const,
    capabilityMetadata: ["shell:exec"],
  },
  {
    name: "shell",
    version: "3",
    hash: "h-shell",
    description: "Shell",
    schemaJson: "{}",
    sideEffectSemantics: "NonIdempotent" as const,
    capabilityMetadata: ["shell:exec"],
  },
];

describe("Arbor v3.1 Stage 1: Resilience, Timeout Backoff & Data Plane", () => {
  it("caps exponential backoff at 30s and retries pre-effect Connect/FirstEvent timeouts safely", () => {
    expect(DEFAULT_PROVIDER_EXECUTION_POLICY.maxAttempts).toBe(4);
    expect(DEFAULT_PROVIDER_EXECUTION_POLICY.retryBackoffMs).toBe(1_000);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 1_000 }, 10, undefined, {
        jitterRatio: 0,
      }),
    ).toBe(MAX_RETRY_BACKOFF_MS);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 1_000 }, 0, 45_000, {
        jitterRatio: 0,
      }),
    ).toBe(45_000);

    const connectRetry = decideProviderRetry({
      cause: { _tag: "Timeout", phase: "ConnectTimeout" },
      observation: {
        responseStarted: false,
        canonicalEventEmitted: false,
        consumerVisibleOutput: false,
        toolCallProposed: false,
        continuationAvailable: false,
        externalEffectPossible: null,
      },
      attemptNo: 0,
      maxAttempts: 4,
      cancelled: false,
      deadlineExpired: false,
    });
    expect(connectRetry).toMatchObject({
      safety: "SafeReplay",
      decision: "Retry",
      strategy: "Replay",
    });

    const firstEventRetry = decideProviderRetry({
      cause: { _tag: "Timeout", phase: "FirstEventTimeout" },
      observation: {
        responseStarted: true,
        canonicalEventEmitted: false,
        consumerVisibleOutput: false,
        toolCallProposed: false,
        continuationAvailable: false,
        externalEffectPossible: true,
      },
      attemptNo: 0,
      maxAttempts: 4,
      cancelled: false,
      deadlineExpired: false,
    });
    expect(firstEventRetry).toMatchObject({
      safety: "SafeReplay",
      decision: "Retry",
      strategy: "Replay",
    });

    const postOutputIdleStop = decideProviderRetry({
      cause: { _tag: "Timeout", phase: "StreamIdleTimeout" },
      observation: {
        responseStarted: true,
        canonicalEventEmitted: true,
        consumerVisibleOutput: true,
        toolCallProposed: false,
        continuationAvailable: false,
        externalEffectPossible: true,
      },
      attemptNo: 0,
      maxAttempts: 4,
      cancelled: false,
      deadlineExpired: false,
    });
    expect(postOutputIdleStop.decision).toBe("Stop");
  });

  it("catches ContextLimitExceeded inside WarmMain -> graceful YIELDED_WATERMARK reset", async () => {
    const harness = makeInMemoryKernelEnv();
    const warm = createFreshWarmExecutorState({
      workspaceId: WS_ID,
      frontierEpoch: 0,
      warmEpoch: 0,
    });
    const outcome = await Effect.runPromise(
      runSemanticExecutorStep({
        request: { mode: "WarmMain", goal: "Refactor module" },
        warmState: warm,
        deps: {
          workspaceId: WS_ID,
          frontierEpoch: 0,
          modelRef: "deepseek-v4-flash",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          permissionMode: "Ask",
          networkEnabled: false,
          systemInstructions: [],
          availableTools: READ_BLOB_AND_KERNEL_TOOLS,
          promptCacheKey: `arbor:warm:${WS_ID}:f0:w0`,
          invokeModel: () =>
            Effect.fail({
              _tag: "ProviderFailure" as const,
              kind: "ContextLimitExceeded" as const,
              message: "input too long",
            }),
          invokeTool: () => Effect.succeed({ status: "Succeeded", output: "" }),
          blobs: harness.blobs,
          blobPins: harness.blobPins,
          tx: harness.tx,
          now: () => NOW,
        },
      }),
    );
    expect(outcome.report.status).toBe("YIELDED_WATERMARK");
    expect(outcome.report.resetAfterStep).toBe(true);
    expect(outcome.nextWarmState.warmEpoch).toBe(1);
    expect(outcome.nextWarmState.messages).toEqual([]);
  });

  it("catches transient RateLimited in WarmMain as retryable FAILED report while propagating fatal Auth failure", async () => {
    const harness = makeInMemoryKernelEnv();
    const warm = createFreshWarmExecutorState({
      workspaceId: WS_ID,
      frontierEpoch: 0,
    });
    const transientOutcome = await Effect.runPromise(
      runSemanticExecutorStep({
        request: { mode: "WarmMain", goal: "Run tests" },
        warmState: warm,
        deps: {
          workspaceId: WS_ID,
          frontierEpoch: 0,
          modelRef: "deepseek-v4-flash",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          permissionMode: "Ask",
          networkEnabled: false,
          systemInstructions: [],
          availableTools: READ_BLOB_AND_KERNEL_TOOLS,
          invokeModel: () =>
            Effect.fail({
              _tag: "ProviderFailure" as const,
              kind: "RateLimited" as const,
              message: "429",
            }),
          invokeTool: () => Effect.succeed({ status: "Succeeded", output: "" }),
          blobs: harness.blobs,
          blobPins: harness.blobPins,
          tx: harness.tx,
          now: () => NOW,
        },
      }),
    );
    expect(transientOutcome.report.status).toBe("FAILED");
    expect(transientOutcome.report.summary).toContain(
      "Retryable provider failure",
    );

    const fatalExit = await Effect.runPromiseExit(
      runSemanticExecutorStep({
        request: { mode: "WarmMain", goal: "Run tests" },
        warmState: warm,
        deps: {
          workspaceId: WS_ID,
          frontierEpoch: 0,
          modelRef: "deepseek-v4-flash",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          permissionMode: "Ask",
          networkEnabled: false,
          systemInstructions: [],
          availableTools: READ_BLOB_AND_KERNEL_TOOLS,
          invokeModel: () =>
            Effect.fail({
              _tag: "ProviderFailure" as const,
              kind: "AuthenticationFailed" as const,
              message: "401 invalid key",
            }),
          invokeTool: () => Effect.succeed({ status: "Succeeded", output: "" }),
          blobs: harness.blobs,
          blobPins: harness.blobPins,
          tx: harness.tx,
          now: () => NOW,
        },
      }),
    );
    expect(fatalExit._tag).toBe("Failure");
  });

  it("refuses malformed tool-call JSON on MaxOutputTokens, updates promptCacheKey after pre-reset, and caps ParallelReadOnly turns", async () => {
    const harness = makeInMemoryKernelEnv();
    let executedTools = 0;
    const seenCacheKeys: Array<string | undefined> = [];
    const preResetWarm = createFreshWarmExecutorState({
      workspaceId: WS_ID,
      frontierEpoch: 0,
      warmEpoch: 2,
    });
    const maxOutResult = await Effect.runPromise(
      runSemanticExecutorStep({
        request: {
          mode: "WarmMain",
          goal: "Write huge file",
          resetExecutor: true,
        },
        warmState: preResetWarm,
        deps: {
          workspaceId: WS_ID,
          frontierEpoch: 0,
          modelRef: "deepseek-v4-flash",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          permissionMode: "Ask",
          networkEnabled: false,
          systemInstructions: [],
          availableTools: READ_BLOB_AND_KERNEL_TOOLS,
          promptCacheKey: `arbor:warm:${WS_ID}:f0:w2`,
          invokeModel: (req) => {
            seenCacheKeys.push(req.promptCacheKey);
            return Effect.succeed({
              text: "",
              finishReason: "MaxOutputTokens",
              toolCalls: [
                {
                  callRef: "c_trunc",
                  toolName: "shell",
                  argumentsJson: '{"command":"echo hi',
                },
              ],
            });
          },
          invokeTool: () => {
            executedTools += 1;
            return Effect.succeed({ status: "Succeeded", output: "" });
          },
          blobs: harness.blobs,
          blobPins: harness.blobPins,
          tx: harness.tx,
          now: () => NOW,
        },
      }),
    );
    expect(executedTools).toBe(0);
    expect(maxOutResult.report.status).toBe("FAILED");
    expect(seenCacheKeys[0]).toBe(`arbor:warm:${WS_ID}:f0:w3`);

    let parallelTurns = 0;
    const parallelOutcome = await Effect.runPromise(
      runSemanticExecutorStep({
        request: { mode: "ParallelReadOnly", goal: "Inspect repo endlessly" },
        warmState: createFreshWarmExecutorState({
          workspaceId: WS_ID,
          frontierEpoch: 0,
        }),
        deps: {
          workspaceId: WS_ID,
          frontierEpoch: 0,
          modelRef: "deepseek-v4-flash",
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 4096,
          permissionMode: "Ask",
          networkEnabled: false,
          systemInstructions: [],
          availableTools: READ_BLOB_AND_KERNEL_TOOLS,
          invokeModel: () => {
            parallelTurns += 1;
            return Effect.succeed({
              text: "",
              toolCalls: [
                {
                  callRef: `c_${parallelTurns}`,
                  toolName: "transform",
                  argumentsJson: JSON.stringify({
                    operator: "stats",
                    input: `turn-${parallelTurns}`,
                  }),
                },
              ],
            });
          },
          invokeTool: () => Effect.succeed({ status: "Succeeded", output: "" }),
          blobs: harness.blobs,
          blobPins: harness.blobPins,
          tx: harness.tx,
          now: () => NOW,
        },
      }),
    );
    expect(parallelTurns).toBe(MAX_PARALLEL_READONLY_TURNS);
    expect(parallelOutcome.report.status).toBe("YIELDED_WATERMARK");
  });

  it("supports read_blob slicing, transform blob hydration, assert(shell_command) default cwd, and ParallelReadOnly batch detection", async () => {
    const harness = makeInMemoryKernelEnv();
    const rawLog = "line1: ok\nline2: ERROR failed build\nline3: ok\n";
    const blobId = await Effect.runPromise(
      harness.blobs.put(new TextEncoder().encode(rawLog)),
    );
    const seenToolResults: string[] = [];
    const seenShellArgs: Array<Record<string, unknown>> = [];
    let turn = 0;

    const res = await Effect.runPromise(
      runSemanticExecutorStep({
        request: { mode: "WarmMain", goal: "Inspect blob and run assert" },
        warmState: createFreshWarmExecutorState({
          workspaceId: WS_ID,
          frontierEpoch: 0,
        }),
        deps: {
          workspaceId: WS_ID,
          frontierEpoch: 0,
          modelRef: "deepseek-v4-flash",
          contextWindowTokens: 128_000,
          maxOutputTokens: 4096,
          permissionMode: "Ask",
          networkEnabled: false,
          systemInstructions: [],
          availableTools: READ_BLOB_AND_KERNEL_TOOLS,
          invokeModel: (req) => {
            turn += 1;
            for (const item of req.inputItems) {
              if (item._tag === "ToolResult") {
                seenToolResults.push(item.outputText);
              }
            }
            if (turn === 1) {
              return Effect.succeed({
                text: "",
                toolCalls: [
                  {
                    callRef: "c_read_blob",
                    toolName: "read_blob",
                    argumentsJson: JSON.stringify({
                      blob_id: `blob:${blobId}`,
                      offset_bytes: 0,
                      max_bytes: 16,
                    }),
                  },
                  {
                    callRef: "c_xform",
                    toolName: "transform",
                    argumentsJson: JSON.stringify({
                      operator: "grep",
                      input: `blob:${blobId}`,
                      pattern: "ERROR",
                    }),
                  },
                  {
                    callRef: "c_assert",
                    toolName: "assert",
                    argumentsJson: JSON.stringify({
                      checker: "shell_command",
                      command: "echo ok",
                    }),
                  },
                ],
              });
            }
            return Effect.succeed({ text: "done", toolCalls: [] });
          },
          invokeTool: (toolCall) => {
            if (toolCall.toolName === "shell") {
              seenShellArgs.push(JSON.parse(toolCall.argumentsJson));
            }
            return Effect.succeed({ status: "Succeeded", output: "ok" });
          },
          blobs: harness.blobs,
          blobPins: harness.blobPins,
          tx: harness.tx,
          now: () => NOW,
        },
      }),
    );

    expect(res.report.status).toBe("OK");
    expect(seenToolResults.some((t) => t.includes('"hasMore":true'))).toBe(
      true,
    );
    expect(seenToolResults.some((t) => t.includes("ERROR failed build"))).toBe(
      true,
    );
    expect(seenShellArgs).toEqual([
      { command: "echo ok", cwd: { mount: "workspace", path: "." } },
    ]);

    expect(
      isParallelReadOnlyDispatchInvocation(
        "dispatch_executor",
        JSON.stringify({ mode: "ParallelReadOnly", goal: "read a" }),
      ),
    ).toBe(true);
    expect(
      isParallelReadOnlyDispatchInvocation(
        "dispatch_executor",
        JSON.stringify({
          mode: "ParallelReadOnly",
          goal: "read b",
          after: ["a"],
        }),
      ),
    ).toBe(false);
    expect(
      isParallelReadOnlyDispatchInvocation(
        "dispatch_executor",
        JSON.stringify({ mode: "WarmMain", goal: "edit" }),
      ),
    ).toBe(false);
  });
});

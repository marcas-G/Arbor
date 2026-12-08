import {
  ContextEpochNumber,
  type ProviderTurnId,
  parse,
  providerTurnInferenceId,
  providerTurnOverflowReplacementId,
  providerTurnSummaryCompactionId,
} from "@arbor/domain";
import {
  type AgentLoopStepProviderTurnLink,
  type AgentLoopStepRecord,
  type AgentLoopStepStoreService,
  type ConversationCheckpointStoreService,
  type PortableInputItem,
  type ProviderTurnStoreService,
  type SettledProviderTurnResult,
  sha256Hex,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { recoverAgentLoopFrontier } from "../src/agent-loop-driver/recovery.js";
import { fnv1aHash } from "../src/agent-loop-step-recovery.js";
import {
  boundCompactionInputItems,
  runSummaryCompaction,
} from "../src/compaction-coordinator.js";
import { recoverWorkOverflow } from "../src/decision/recovery/work-overflow.js";
import {
  CAPABILITY,
  EXECUTION_ID,
  FENCE,
  makeAgentExecutionState,
  makeInMemoryLoopSteps,
  makeSession,
  makeWorkExecution,
  NOW,
  SESSION_ID,
  TX,
  WORK_ID,
} from "./m2c-remediation.support.js";

describe("M2C Agent Runtime Remediation — Compaction and Overflow", () => {
  it("R5.5: boundCompactionInputItems preserves checkpoints, keeps valid JSON in ToolCalls, and fits budget", () => {
    const oversizedItems: PortableInputItem[] = [
      {
        _tag: "CompactionCheckpoint",
        implementation: "Summary",
        fromEpoch: parse(ContextEpochNumber)(1),
        toEpoch: parse(ContextEpochNumber)(2),
        retainedFrontierRef: "frontier-1",
        summaryText: "prior summary",
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        _tag: "Message" as const,
        role: "user" as const,
        text: `item-${idx} ${"x".repeat(800)}`,
      })),
      {
        _tag: "ToolCall",
        callRef: "call_big",
        toolName: "read_file",
        argumentsJson: JSON.stringify({
          path: "/tmp/file",
          payload: "y".repeat(4000),
        }),
      },
    ];

    const bounded = boundCompactionInputItems(oversizedItems, 1200);
    expect(bounded[0]).toEqual({
      _tag: "CompactionCheckpoint",
      implementation: "Summary",
      fromEpoch: parse(ContextEpochNumber)(1),
      toEpoch: parse(ContextEpochNumber)(2),
      retainedFrontierRef: "frontier-1",
      summaryText: "prior summary",
    });
    const toolCall = bounded.find((item) => item._tag === "ToolCall");
    if (toolCall !== undefined && toolCall._tag === "ToolCall") {
      expect(() => JSON.parse(toolCall.argumentsJson)).not.toThrow();
    }
    const totalChars = bounded.reduce(
      (acc, item) => acc + JSON.stringify(item).length,
      0,
    );
    expect(totalChars).toBeLessThanOrEqual(1200 * 4 + 256);
  });

  it("boundCompactionInputItems keeps ToolCall and ToolResult atomic when slicing from the tail", () => {
    const items: PortableInputItem[] = [
      { _tag: "Message", role: "user", text: `early ${"a".repeat(3000)}` },
      {
        _tag: "ToolCall",
        callRef: "call_1",
        toolName: "read",
        argumentsJson: `{"p":"${"b".repeat(1200)}"}`,
      },
      {
        _tag: "ToolResult",
        callRef: "call_1",
        toolName: "read",
        status: "Succeeded",
        observationRef: "obs_1",
        artifactRefs: [],
        outputText: `res ${"c".repeat(1200)}`,
        truncated: false,
      },
      { _tag: "Message", role: "user", text: "recent user prompt" },
      {
        _tag: "ToolCall",
        callRef: "call_2",
        toolName: "read",
        argumentsJson: '{"p":"x.ts"}',
      },
      {
        _tag: "ToolResult",
        callRef: "call_2",
        toolName: "read",
        status: "Succeeded",
        observationRef: "obs_2",
        artifactRefs: [],
        outputText: "ok",
        truncated: false,
      },
    ];
    const bounded = boundCompactionInputItems(items, 1024);
    const callRefs = new Set(
      bounded
        .filter(
          (i): i is Extract<PortableInputItem, { _tag: "ToolCall" }> =>
            i._tag === "ToolCall",
        )
        .map((i) => i.callRef),
    );
    for (const item of bounded) {
      if (item._tag === "ToolResult") {
        expect(callRefs.has(item.callRef)).toBe(true);
      }
    }
  });

  it("R5.5: runSummaryCompaction propagates cancellationSignal and returns SafetyStop on SettledFailure", async () => {
    let seenSignal: unknown;
    const signal = { isCancelled: false, cancel: () => undefined } as never;
    const summaryTurnId = providerTurnSummaryCompactionId(
      EXECUTION_ID,
      1,
      parse(ContextEpochNumber)(1),
    );

    const providerTurns: ProviderTurnStoreService = {
      findSettledResult: () =>
        Effect.succeed({
          _tag: "SettledFailure" as const,
          turn: {
            providerTurnId: summaryTurnId,
            executionId: EXECUTION_ID,
            sessionId: SESSION_ID,
            contextEpoch: parse(ContextEpochNumber)(1),
            attemptNo: 1,
            modelRef: "gpt-5.4",
            outputContractRef: "compaction-result-v1",
            compiledRequestHash: "h",
            bindingFingerprint: "fp",
          },
          failureKind: "ProviderUnavailable" as const,
        } as unknown as SettledProviderTurnResult),
    } as never;

    const result = await Effect.runPromise(
      runSummaryCompaction(
        {
          execution: makeWorkExecution(),
          logicalStepNo: 1,
          currentEpoch: parse(ContextEpochNumber)(1),
          modelRef: "gpt-5.4",
          bindingFingerprint: "fp",
          inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
          cancellationSignal: signal,
          fence: FENCE,
        },
        {
          providerRuntime: {
            runTurn: (turnInput) =>
              Effect.sync(() => {
                seenSignal = turnInput.cancellationSignal;
                return {
                  attemptNo: 1,
                  events: [],
                  retryDecisions: [],
                };
              }),
          },
          providerTurns,
          sessions: {} as never,
          tx: TX,
        },
      ),
    );

    expect(result._tag).toBe("SafetyStop");
    expect(seenSignal).toBeUndefined(); // settled failure short-circuits before runTurn

    // Also verify live runTurn path forwards cancellationSignal
    let liveSignal: unknown;
    await Effect.runPromise(
      Effect.flip(
        runSummaryCompaction(
          {
            execution: makeWorkExecution(),
            logicalStepNo: 2,
            currentEpoch: parse(ContextEpochNumber)(1),
            modelRef: "gpt-5.4",
            bindingFingerprint: "fp",
            inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
            cancellationSignal: signal,
            fence: FENCE,
          },
          {
            providerRuntime: {
              runTurn: (turnInput) =>
                Effect.suspend(() => {
                  liveSignal = turnInput.cancellationSignal;
                  return Effect.fail({
                    _tag: "ProviderExecutionCancelled",
                  } as never);
                }),
            },
            sessions: {} as never,
            tx: TX,
          },
        ),
      ),
    );
    expect(liveSignal).toBe(signal);
  });

  it("R5.5: recoverWorkOverflow handles SettledFailure compaction receipt cleanly", async () => {
    const { store: loopSteps, steps } = makeInMemoryLoopSteps();
    const epoch = parse(ContextEpochNumber)(1);
    const inferenceTurnId = providerTurnInferenceId(EXECUTION_ID, 1);
    const compactionTurnId = providerTurnSummaryCompactionId(
      EXECUTION_ID,
      1,
      epoch,
    );

    const step: AgentLoopStepRecord = {
      identity: {
        executionId: EXECUTION_ID,
        logicalStepNo: 1,
        repairAttempt: 0,
      },
      providerTurnId: inferenceTurnId,
      state: "Prepared",
      nextActionIndex: 0,
      revision: 1,
      updatedAt: NOW,
    };
    steps.set(`${EXECUTION_ID}:1:0`, step);

    const providerTurns: ProviderTurnStoreService = {
      findSettledResult: (turnId: ProviderTurnId) =>
        Effect.succeed(
          turnId === inferenceTurnId
            ? ({
                _tag: "SettledFailure",
                turn: {
                  providerTurnId: inferenceTurnId,
                  executionId: EXECUTION_ID,
                  sessionId: SESSION_ID,
                  contextEpoch: epoch,
                  attemptNo: 1,
                  modelRef: "gpt-5.4",
                  outputContractRef: "agent-step-decision-v1",
                  compiledRequestHash: "h1",
                  bindingFingerprint: "fp",
                },
                failureKind: "ContextLimitExceeded",
              } as unknown as SettledProviderTurnResult)
            : ({
                _tag: "SettledFailure",
                turn: {
                  providerTurnId: compactionTurnId,
                  executionId: EXECUTION_ID,
                  sessionId: SESSION_ID,
                  contextEpoch: epoch,
                  attemptNo: 1,
                  modelRef: "gpt-5.4",
                  outputContractRef: "compaction-result-v1",
                  compiledRequestHash: "h2",
                  bindingFingerprint: "fp",
                },
                failureKind: "ProviderUnavailable",
              } as unknown as SettledProviderTurnResult),
        ),
      findManifestByTurn: () => Effect.succeed(null),
    } as never;

    const outcome = await Effect.runPromise(
      recoverWorkOverflow(
        {
          input: {
            execution: makeWorkExecution(),
            agentExecutionState: makeAgentExecutionState(),
          },
          capability: CAPABILITY,
          tx: TX,
          loopSteps,
          loopStepFence: FENCE,
          providerTurns,
          sessions: {} as never,
          options: {},
          now: () => Effect.succeed(NOW),
        },
        {
          turn: 1,
          loopStepIdentity: step.identity,
          loopStep: step,
          originalInference: {
            _tag: "SettledFailure",
            turn: {
              providerTurnId: inferenceTurnId,
              executionId: EXECUTION_ID,
              sessionId: SESSION_ID,
              contextEpoch: epoch,
              attemptNo: 1,
              modelRef: "gpt-5.4",
              outputContractRef: "agent-step-decision-v1",
              compiledRequestHash: "h1",
              bindingFingerprint: "fp",
            },
            failureKind: "ContextLimitExceeded",
          } as unknown as Extract<
            SettledProviderTurnResult,
            { _tag: "SettledFailure" }
          >,
          providerTurnLinks: [
            {
              identity: step.identity,
              overflowOrdinal: 0,
              role: "Inference",
              providerTurnId: inferenceTurnId,
              contextEpoch: epoch,
              state: "SettledFailure",
              createdAt: NOW,
            },
            {
              identity: step.identity,
              overflowOrdinal: 0,
              role: "OverflowCompaction",
              providerTurnId: compactionTurnId,
              predecessorProviderTurnId: inferenceTurnId,
              contextEpoch: epoch,
              state: "Prepared",
              createdAt: NOW,
            },
          ],
          inferenceLinks: [
            {
              identity: step.identity,
              overflowOrdinal: 0,
              role: "Inference",
              providerTurnId: inferenceTurnId,
              contextEpoch: epoch,
              state: "SettledFailure",
              createdAt: NOW,
            },
          ],
          compactionLinks: [
            {
              identity: step.identity,
              overflowOrdinal: 0,
              role: "OverflowCompaction",
              providerTurnId: compactionTurnId,
              predecessorProviderTurnId: inferenceTurnId,
              contextEpoch: epoch,
              state: "Prepared",
              createdAt: NOW,
            },
          ],
          replacementLinks: [],
          overflow: {
            overflowRecoveryAttempt: 0,
            replayPersistedContextLimit: false,
            resumeOverflowCompactionProviderTurnId: undefined,
            resumeOverflowNativeCompaction: false,
            resumeOverflowNativeCompactionInput: undefined,
            overflowReplacementProviderTurnId: undefined,
          },
          currentBindingFingerprint: "fp",
          providerNativeSupported: false,
          compactionDependencies: {
            providerRuntime: { runTurn: () => Effect.die("unused") },
            sessions: {} as never,
            tx: TX,
          },
          readExecutionTimeline: () => Effect.succeed([]),
          loadWorkCompactionPinning: () =>
            Effect.succeed({
              pinnedInstructions: [],
              pinnedInstructionFragments: [],
            }),
        },
      ),
    );

    expect(outcome._tag).toBe("Complete");
    if (outcome._tag === "Complete") {
      expect(outcome.outcome._tag).toBe("Settle");
    }
    expect(steps.get(`${EXECUTION_ID}:1:0`)?.state).toBe("SettlementProposed");
  });

  it("R5.5: recoverAgentLoopFrontier supports CompactionSummary (compaction-result-v1) overflow chains", async () => {
    const epoch = parse(ContextEpochNumber)(1);
    const compactionEpoch = parse(ContextEpochNumber)(2);
    const inferenceTurnId = providerTurnInferenceId(EXECUTION_ID, 0);
    const compactionTurnId = providerTurnSummaryCompactionId(
      EXECUTION_ID,
      0,
      epoch,
    );
    const replacementTurnId = providerTurnOverflowReplacementId(
      EXECUTION_ID,
      0,
    );
    const summaryText = "concise summary";
    const summaryRef = `summary:${sha256Hex(summaryText)}`;

    const step: AgentLoopStepRecord = {
      identity: {
        executionId: EXECUTION_ID,
        logicalStepNo: 0,
        repairAttempt: 0,
      },
      providerTurnId: inferenceTurnId,
      manifestId: "man_ovf_1",
      state: "ProviderResultAvailable",
      nextActionIndex: 0,
      revision: 2,
      updatedAt: NOW,
    };

    const compactionPortableRequestJson = JSON.stringify({
      requestVersion: 2,
      operationKind: "CompactionSummary",
      modelRef: "gpt-5.4",
      outputContractRef: "compaction-result-v1",
      instructions: [],
      inputItems: [],
      toolDefinitions: [],
      budget: { maxOutputTokens: 512 },
      cacheHints: [],
    });
    const compactionManifestJson = JSON.stringify({
      providerTurnId: compactionTurnId,
      executionId: EXECUTION_ID,
      sessionId: SESSION_ID,
      logicalStepNo: 0,
      contextEpoch: epoch,
      operationKind: "CompactionSummary",
      modelRef: "gpt-5.4",
      outputContractRef: "compaction-result-v1",
      resolvedModelBindingFingerprint: "fp",
      compiledRequestHash: sha256Hex(compactionPortableRequestJson),
      sourceAgentLoopStep: {
        executionId: EXECUTION_ID,
        logicalStepNo: 0,
        repairAttempt: 0,
        providerTurnId: inferenceTurnId,
      },
    });
    const compactionManifest = {
      manifestId: "man_cmp_1",
      providerTurnId: compactionTurnId,
      manifestJson: compactionManifestJson,
      portableRequestJson: compactionPortableRequestJson,
    };

    const replacementPortableRequest = {
      requestVersion: 2,
      operationKind: "Inference",
      modelRef: "gpt-5.4",
      outputContractRef: "agent-step-decision-v1",
      instructions: [],
      inputItems: [],
      toolDefinitions: [],
      budget: { maxOutputTokens: 512 },
      cacheHints: [],
    };
    const replacementPortableRequestJson = JSON.stringify(
      replacementPortableRequest,
    );
    const replacementManifestJson = JSON.stringify({
      providerTurnId: replacementTurnId,
      executionId: EXECUTION_ID,
      sessionId: SESSION_ID,
      logicalStepNo: 0,
      repairAttempt: 0,
      contextEpoch: compactionEpoch,
      operationKind: "Inference",
      modelRef: "gpt-5.4",
      outputContractRef: "agent-step-decision-v1",
      resolvedModelBindingFingerprint: "fp",
      toolRoutes: [],
      compiledRequestHash: fnv1aHash(
        JSON.stringify({
          request: replacementPortableRequest,
          toolRoutes: [],
        }),
      ),
      sourceAgentLoopStep: {
        executionId: EXECUTION_ID,
        logicalStepNo: 0,
        repairAttempt: 0,
        providerTurnId: inferenceTurnId,
      },
    });
    const replacementManifest = {
      manifestId: "man_ovf_1",
      providerTurnId: replacementTurnId,
      manifestJson: replacementManifestJson,
      portableRequestJson: replacementPortableRequestJson,
    };

    const loopSteps: AgentLoopStepStoreService = {
      isAvailable: () => Effect.succeed(true),
      findCurrent: () => Effect.succeed(Option.none()),
      findProviderTurnLinkByProviderTurnId: () => Effect.succeed(Option.none()),
      createPrepared: () => Effect.die("unused"),
      find: () => Effect.succeed(Option.some(step)),
      listByExecution: () => Effect.succeed([step]),
      transition: () => Effect.die("unused"),
      createAction: () => Effect.die("unused"),
      transitionAction: () => Effect.die("unused"),
      listActions: () => Effect.succeed([]),
      ensureSuccessor: () => Effect.die("unused"),
      ensureProviderTurnLink: (record: AgentLoopStepProviderTurnLink) =>
        Effect.succeed(record),
      listProviderTurnLinks: () =>
        Effect.succeed([
          {
            identity: step.identity,
            overflowOrdinal: 0,
            role: "Inference",
            providerTurnId: inferenceTurnId,
            contextEpoch: epoch,
            state: "SettledFailure",
            createdAt: NOW,
          },
          {
            identity: step.identity,
            overflowOrdinal: 0,
            role: "OverflowCompaction",
            providerTurnId: compactionTurnId,
            predecessorProviderTurnId: inferenceTurnId,
            contextEpoch: epoch,
            state: "SettledSuccess",
            createdAt: NOW,
          },
          {
            identity: step.identity,
            overflowOrdinal: 0,
            role: "OverflowReplacement",
            providerTurnId: replacementTurnId,
            predecessorProviderTurnId: compactionTurnId,
            contextEpoch: compactionEpoch,
            state: "SettledSuccess",
            createdAt: NOW,
          },
        ]),
    };

    const providerTurns: ProviderTurnStoreService = {
      findSettledResult: (turnId: ProviderTurnId) => {
        if (turnId === inferenceTurnId) {
          return Effect.succeed({
            _tag: "SettledFailure",
            turn: {
              providerTurnId: inferenceTurnId,
              executionId: EXECUTION_ID,
              sessionId: SESSION_ID,
              contextEpoch: epoch,
              attemptNo: 1,
              modelRef: "gpt-5.4",
              outputContractRef: "agent-step-decision-v1",
              compiledRequestHash: "hi",
              bindingFingerprint: "fp",
            },
            failureKind: "ContextLimitExceeded",
          } as unknown as SettledProviderTurnResult);
        }
        if (turnId === compactionTurnId) {
          return Effect.succeed({
            _tag: "SettledSuccess",
            evidenceVersion: "provider-success-v1",
            finishReason: "Stop",
            manifestId: "man_cmp_1",
            manifestJson: compactionManifestJson,
            turn: {
              providerTurnId: compactionTurnId,
              executionId: EXECUTION_ID,
              sessionId: SESSION_ID,
              contextEpoch: epoch,
              attemptNo: 1,
              modelRef: "gpt-5.4",
              outputContractRef: "compaction-result-v1",
              compiledRequestHash: sha256Hex(compactionPortableRequestJson),
              bindingFingerprint: "fp",
              manifestId: "man_cmp_1",
            },
            canonicalEvents: [{ _tag: "TextDelta", text: summaryText }],
          } as unknown as SettledProviderTurnResult);
        }
        return Effect.succeed({
          _tag: "SettledSuccess",
          evidenceVersion: "provider-success-v1",
          finishReason: "Stop",
          manifestId: "man_ovf_1",
          manifestJson: replacementManifestJson,
          turn: {
            providerTurnId: replacementTurnId,
            executionId: EXECUTION_ID,
            sessionId: SESSION_ID,
            contextEpoch: compactionEpoch,
            attemptNo: 1,
            modelRef: "gpt-5.4",
            outputContractRef: "agent-step-decision-v1",
            compiledRequestHash: sha256Hex(replacementPortableRequestJson),
            bindingFingerprint: "fp",
            manifestId: "man_ovf_1",
          },
          canonicalEvents: [
            {
              _tag: "TextDelta",
              text: '{"assistantText":"ok","toolInvocations":[]}',
            },
          ],
        } as unknown as SettledProviderTurnResult);
      },
      findManifestByTurn: (turnId: ProviderTurnId) =>
        Effect.succeed(
          turnId === compactionTurnId
            ? compactionManifest
            : turnId === replacementTurnId
              ? replacementManifest
              : null,
        ),
    } as never;

    const frontier = await Effect.runPromise(
      recoverAgentLoopFrontier(
        { execution: makeWorkExecution() },
        loopSteps,
        providerTurns,
        { findUnsettled: () => Effect.succeed([]) } as never,
        { findBinding: () => Effect.succeed(Option.none()) } as never,
        {
          findCurrentByOwner: () => Effect.succeed(Option.none()),
        } as unknown as ConversationCheckpointStoreService,
        {
          findByExecutionAndTurn: () => Effect.succeed(Option.none()),
        } as never,
        {
          findById: () =>
            Effect.succeed(
              Option.some({
                ...makeSession(),
                contextEpoch: compactionEpoch,
              }),
            ),
          listRecentEntries: () =>
            Effect.succeed([
              {
                entryId: "e1",
                sessionId: SESSION_ID,
                sequence: 1,
                contextEpoch: compactionEpoch,
                entryKind: "CompactionCheckpoint",
                payload: {
                  _tag: "CompactionCheckpoint",
                  implementation: "Summary",
                  fromEpoch: epoch,
                  toEpoch: compactionEpoch,
                  summaryRef,
                  summaryText,
                },
                causalBinding: { workId: WORK_ID, executionId: EXECUTION_ID },
                source: {
                  kind: "CompactionTurn",
                  ref: String(compactionTurnId),
                },
                createdAt: NOW,
              },
            ]),
        } as never,
        TX,
        (cause) => cause as never,
        {},
      ),
    );

    expect(frontier.firstLogicalStepNo).toBe(0);
    expect(frontier.firstRepairAttempt).toBe(0);
  });
});

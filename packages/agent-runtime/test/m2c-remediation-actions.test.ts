import {
  type CommandSubmissionContext,
  ContextEpochNumber,
  parse,
  providerTurnInferenceId,
  type WorkRevision,
} from "@arbor/domain";
import {
  type AgentLoopStepActionRecord,
  type AgentLoopStepRecord,
  type ProviderRunResult,
  type SessionEntryRecord,
  type SessionRepositoryService,
  sha256Hex,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { executeAgentLoopActions } from "../src/agent-loop-actions.js";
import {
  belongsToConversationExecution,
  belongsToDecisionExecution,
} from "../src/checkpoint/conversation/evidence.js";
import { makeControlToolRegistry } from "../src/control.js";
import { processSuccessfulProviderResult } from "../src/decision/provider/result.js";
import {
  CONTROL_BASIS,
  EXECUTION_ID,
  FENCE,
  makeAgentExecutionState,
  makeInMemoryLoopSteps,
  makeModelContextManifest,
  makePortableRequest,
  makeSession,
  makeWorkExecution,
  NOW,
  SESSION_ID,
  TX,
  USER_ID,
} from "./m2c-remediation.support.js";

describe("M2C Agent Runtime Remediation — Actions and Settlement", () => {
  it("R5.5: evidence timeline allows SessionFrontierRepair for matching execution only", () => {
    const matchingEntry = {
      entryId: "ent_1",
      sessionId: SESSION_ID,
      sequence: 1,
      contextEpoch: parse(ContextEpochNumber)(1),
      entryKind: "ControlResult",
      payload: {},
      source: {
        kind: "SessionFrontierRepair",
        ref: `session-frontier-repair:v1:${EXECUTION_ID}:call_1`,
      },
      createdAt: NOW,
    } as unknown as SessionEntryRecord;

    const foreignEntry = {
      ...matchingEntry,
      source: {
        kind: "SessionFrontierRepair",
        ref: "session-frontier-repair:v1:exe_other:call_1",
      },
    } as unknown as SessionEntryRecord;

    expect(belongsToConversationExecution(matchingEntry, EXECUTION_ID)).toBe(
      true,
    );
    expect(belongsToDecisionExecution(matchingEntry, EXECUTION_ID)).toBe(true);
    expect(belongsToConversationExecution(foreignEntry, EXECUTION_ID)).toBe(
      false,
    );
    expect(belongsToDecisionExecution(foreignEntry, EXECUTION_ID)).toBe(false);
  });

  it("preserves exact-execution ProviderTurnReasoning in belongsToConversationExecution for interleaved thinking round-trips", () => {
    const turnId = providerTurnInferenceId(EXECUTION_ID, 0);
    const matchingReasoning = {
      entryId: "ent_reason_1",
      sessionId: SESSION_ID,
      sequence: 2,
      contextEpoch: parse(ContextEpochNumber)(1),
      entryKind: "ModelOutput",
      payload: {},
      source: {
        kind: "ProviderTurnReasoning",
        ref: `${turnId}:reasoning`,
      },
      createdAt: NOW,
    } as unknown as SessionEntryRecord;

    const foreignReasoning = {
      ...matchingReasoning,
      source: {
        kind: "ProviderTurnReasoning",
        ref: "ptn_exe_00000000-0000-7000-8000-000000009999_0:reasoning",
      },
    } as unknown as SessionEntryRecord;

    const badSuffixReasoning = {
      ...matchingReasoning,
      source: {
        kind: "ProviderTurnReasoning",
        ref: `${turnId}:other`,
      },
    } as unknown as SessionEntryRecord;

    expect(
      belongsToConversationExecution(matchingReasoning, EXECUTION_ID),
    ).toBe(true);
    expect(belongsToConversationExecution(foreignReasoning, EXECUTION_ID)).toBe(
      false,
    );
    expect(
      belongsToConversationExecution(badSuffixReasoning, EXECUTION_ID),
    ).toBe(false);
  });

  it("R5.5 & R6.5: executeAgentLoopActions honors maxTurns on DecisionStale, records ControlResult for skipped UnknownTool, and blocks claim_completion after persisted executable failure", async () => {
    const { store: loopSteps, steps, actions } = makeInMemoryLoopSteps();
    const appendedItems: Array<Record<string, unknown>> = [];
    const controlRegistry = makeControlToolRegistry([
      {
        action: "ClaimCompletion",
        handle: () =>
          Effect.succeed({
            _tag: "Settle" as const,
            settlement: {
              _tag: "Completed" as const,
              result: {
                _tag: "CompletionClaimed" as const,
                workRevision: 1 as WorkRevision,
                claimRef: "done",
              },
            },
          }),
      },
    ]);
    const claimDef = controlRegistry
      .definitions()
      .find((def) => def.name === "claim_completion");
    if (claimDef === undefined) {
      throw new Error("claim_completion definition missing");
    }

    const sessions: SessionRepositoryService = {
      findById: () => Effect.succeed(Option.some(makeSession())),
      supportsTypedTimeline: () => Effect.succeed(true),
      appendItemIdempotent: (_sessionId: unknown, input: unknown) =>
        Effect.sync(() => {
          appendedItems.push(input as Record<string, unknown>);
          return { inserted: true } as never;
        }),
      appendEntryIdempotent: (
        _sessionId: unknown,
        source: unknown,
        entry: unknown,
      ) =>
        Effect.sync(() => {
          appendedItems.push({ source, entry } as Record<string, unknown>);
          return { inserted: true } as never;
        }),
    } as never;

    const makePreparedStep = (
      logicalStepNo: number,
      state: AgentLoopStepRecord["state"] = "ActionsInProgress",
      nextActionIndex = 0,
    ): AgentLoopStepRecord => ({
      identity: { executionId: EXECUTION_ID, logicalStepNo, repairAttempt: 0 },
      providerTurnId: providerTurnInferenceId(EXECUTION_ID, logicalStepNo),
      state,
      nextActionIndex,
      revision: 1,
      updatedAt: NOW,
    });

    // Part A: Persisted earlier Executable action failed -> resume + claim_completion must block (R6.5)
    const resumeStep = makePreparedStep(1, "ActionsInProgress", 1);
    steps.set(`${EXECUTION_ID}:1:0`, resumeStep);
    actions.set(`${EXECUTION_ID}:1:0:0`, {
      identity: {
        executionId: EXECUTION_ID,
        logicalStepNo: 1,
        repairAttempt: 0,
      },
      actionIndex: 0,
      logicalActionId: "act_0",
      callRef: "call_failed",
      routeKind: "Executable",
      actionKind: "shell",
      inputHash: sha256Hex("{}"),
      state: "Applied",
      disposition: { status: "Failed", disposition: "ToolReturnedFailure" },
      revision: 2,
      updatedAt: NOW,
    } as AgentLoopStepActionRecord);

    const claimOutcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: makeWorkExecution(),
          context: {
            _tag: "External",
            principal: USER_ID,
          } satisfies CommandSubmissionContext,
        },
        preparedTurn: {
          request: makePortableRequest(),
          toolRoutes: [
            {
              name: "shell",
              route: "Executable",
              version: "1",
              hash: "s1",
            },
            {
              name: "claim_completion",
              route: "Control",
              stableId: claimDef.stableId,
              version: claimDef.version,
              hash: claimDef.hash,
            },
          ],
          manifest: makeModelContextManifest(resumeStep.providerTurnId, {
            compiledRequestHash: "h",
            resolvedModelBindingFingerprint: "fp",
          }),
        },
        decodedOutput: {
          text: "claiming",
          finishReason: "Stop",
          toolInvocations: [
            {
              providerTurnId: resumeStep.providerTurnId,
              outputPosition: 0,
              callRef: "call_failed",
              toolName: "shell",
              argumentsJson: "{}",
            },
            {
              providerTurnId: resumeStep.providerTurnId,
              outputPosition: 1,
              callRef: "call_claim",
              toolName: "claim_completion",
              argumentsJson: JSON.stringify({ claim: "done" }),
            },
          ],
        },
        turn: 1,
        maxTurns: 4,
        loopSteps,
        currentLoopStep: resumeStep,
        loopStepFence: FENCE,
        tx: TX,
        sessions,
        controlRegistry,
        currentControlBasis: () => Effect.succeed(CONTROL_BASIS),
        admit: () => Effect.succeed("Continue" as const),
        failure: (cause) => cause as never,
        now: () => Effect.succeed(NOW),
      }),
    );

    expect(claimOutcome._tag).toBe("Completed");
    expect(
      appendedItems.some((entry) =>
        JSON.stringify(entry).includes("prior_action_failed_in_turn"),
      ),
    ).toBe(true);

    // Part B1: DecisionStale at turn + 1 < maxTurns marks successor and records terminal ControlResult for skipped UnknownTool
    appendedItems.length = 0;
    const staleWithUnknownStep = makePreparedStep(2, "ActionsInProgress", 0);
    steps.set(`${EXECUTION_ID}:2:0`, staleWithUnknownStep);
    let basisCalls = 0;
    const staleWithUnknownOutcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: makeWorkExecution(),
          context: {
            _tag: "External",
            principal: USER_ID,
          } satisfies CommandSubmissionContext,
        },
        preparedTurn: {
          request: makePortableRequest(),
          toolRoutes: [
            {
              name: "claim_completion",
              route: "Control",
              stableId: claimDef.stableId,
              version: claimDef.version,
              hash: claimDef.hash,
            },
          ],
          manifest: makeModelContextManifest(
            staleWithUnknownStep.providerTurnId,
            {
              compiledRequestHash: "h",
              resolvedModelBindingFingerprint: "fp",
            },
          ),
        },
        decodedOutput: {
          text: "stale with unknown",
          finishReason: "Stop",
          toolInvocations: [
            {
              providerTurnId: staleWithUnknownStep.providerTurnId,
              outputPosition: 0,
              callRef: "call_claim_stale_b1",
              toolName: "claim_completion",
              argumentsJson: JSON.stringify({ claim: "done" }),
            },
            {
              providerTurnId: staleWithUnknownStep.providerTurnId,
              outputPosition: 1,
              callRef: "call_unknown_after_stale",
              toolName: "no_such_tool",
              argumentsJson: "{}",
            },
          ],
        },
        turn: 2,
        maxTurns: 4,
        loopSteps,
        currentLoopStep: staleWithUnknownStep,
        loopStepFence: FENCE,
        tx: TX,
        sessions,
        controlRegistry,
        currentControlBasis: () =>
          Effect.sync(() => {
            basisCalls += 1;
            return {
              ...CONTROL_BASIS,
              workRevision: basisCalls + 1,
            };
          }),
        admit: () => Effect.succeed("Continue" as const),
        failure: (cause) => cause as never,
        now: () => Effect.succeed(NOW),
      }),
    );

    expect(staleWithUnknownOutcome._tag).toBe("DecisionStale");
    // Successor step 3 prepared when turn + 1 < maxTurns
    expect(steps.has(`${EXECUTION_ID}:3:0`)).toBe(true);
    // Skipped UnknownTool recorded terminal ControlResult in session entries
    expect(
      appendedItems.some((entry) => {
        const serialized = JSON.stringify(entry);
        return (
          serialized.includes("ControlResult") &&
          serialized.includes("call_unknown_after_stale")
        );
      }),
    ).toBe(true);

    // Part B2: DecisionStale at turn + 1 >= maxTurns honors maxTurns and does NOT prepare successor step 4
    const staleCapStep = makePreparedStep(3, "ActionsInProgress", 0);
    steps.set(`${EXECUTION_ID}:3:0`, staleCapStep);
    const staleCapOutcome = await Effect.runPromise(
      executeAgentLoopActions({
        input: {
          execution: makeWorkExecution(),
          context: {
            _tag: "External",
            principal: USER_ID,
          } satisfies CommandSubmissionContext,
        },
        preparedTurn: {
          request: makePortableRequest(),
          toolRoutes: [
            {
              name: "claim_completion",
              route: "Control",
              stableId: claimDef.stableId,
              version: claimDef.version,
              hash: claimDef.hash,
            },
          ],
          manifest: makeModelContextManifest(staleCapStep.providerTurnId, {
            compiledRequestHash: "h",
            resolvedModelBindingFingerprint: "fp",
          }),
        },
        decodedOutput: {
          text: "stale at maxTurns",
          finishReason: "Stop",
          toolInvocations: [
            {
              providerTurnId: staleCapStep.providerTurnId,
              outputPosition: 0,
              callRef: "call_claim_stale_b2",
              toolName: "claim_completion",
              argumentsJson: JSON.stringify({ claim: "done" }),
            },
          ],
        },
        turn: 3,
        maxTurns: 4,
        loopSteps,
        currentLoopStep: staleCapStep,
        loopStepFence: FENCE,
        tx: TX,
        sessions,
        controlRegistry,
        currentControlBasis: () =>
          Effect.sync(() => {
            basisCalls += 1;
            return {
              ...CONTROL_BASIS,
              workRevision: basisCalls + 1,
            };
          }),
        admit: () => Effect.succeed("Continue" as const),
        failure: (cause) => cause as never,
        now: () => Effect.succeed(NOW),
      }),
    );

    expect(staleCapOutcome._tag).toBe("DecisionStale");
    // No successor step (logicalStepNo 4) created when turn + 1 >= maxTurns
    expect(steps.has(`${EXECUTION_ID}:4:0`)).toBe(false);
  });

  it("R6.5: processSuccessfulProviderResult transitions loopStep to SettlementProposed when completeProviderTurn returns Stop", async () => {
    const { store: loopSteps, steps } = makeInMemoryLoopSteps();
    const turnId = providerTurnInferenceId(EXECUTION_ID, 0);
    const step: AgentLoopStepRecord = {
      identity: {
        executionId: EXECUTION_ID,
        logicalStepNo: 0,
        repairAttempt: 0,
      },
      providerTurnId: turnId,
      state: "Prepared",
      nextActionIndex: 0,
      revision: 1,
      updatedAt: NOW,
    };
    steps.set(`${EXECUTION_ID}:0:0`, step);

    const outcome = await Effect.runPromise(
      processSuccessfulProviderResult(
        {
          input: {
            execution: makeWorkExecution(),
            agentExecutionState: makeAgentExecutionState(),
          },
          tx: TX,
          loopSteps,
          loopStepFence: FENCE,
          options: {},
          completeProviderTurn: () => Effect.succeed("Stop" as const),
          now: () => Effect.succeed(NOW),
        },
        {
          turn: 0,
          repairAttempt: 0,
          providerTurnId: turnId,
          loopStep: step,
          preparation: {
            _tag: "Ready",
            turn: {
              request: makePortableRequest(),
              toolRoutes: [],
              manifest: makeModelContextManifest(turnId, {
                compiledRequestHash: "h",
                resolvedModelBindingFingerprint: "fp",
              }),
            },
          },
          providerRun: {
            attemptNo: 1,
            events: [
              {
                _tag: "TextDelta",
                text: '{"assistantText":"ok","toolInvocations":[]}',
              },
            ],
            retryDecisions: [],
          } satisfies ProviderRunResult,
          providerAdmission: { activity: {} as never },
          conversationExecution: false,
          overflow: {
            overflowRecoveryAttempt: 0,
            replayPersistedContextLimit: false,
            resumeOverflowNativeCompaction: false,
            resumeOverflowCompactionProviderTurnId: undefined,
            resumeOverflowNativeCompactionInput: undefined,
            overflowReplacementProviderTurnId: undefined,
          },
        },
      ),
    );

    expect(outcome._tag).toBe("Settle");
    if (outcome._tag === "Settle") {
      expect(outcome.settlement).toEqual({
        _tag: "Interrupted",
        result: {
          _tag: "ControlledInterruption",
          reason: "RuntimeSafetyStop",
        },
      });
    }
    expect(steps.get(`${EXECUTION_ID}:0:0`)?.state).toBe("SettlementProposed");
  });
});

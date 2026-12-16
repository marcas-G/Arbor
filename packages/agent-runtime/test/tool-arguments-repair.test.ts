import { ExecutionId, parse, providerTurnInferenceId } from "@arbor/domain";
import type { TurnPreparation } from "@arbor/model-context";
import type { ProviderRunResult } from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { MAX_REPAIRS } from "../src/agent-loop-policy.js";
import { resolveRepairReasoningEffort } from "../src/decision/preparation/turn.js";
import { processSuccessfulProviderResult } from "../src/decision/provider/result.js";
import { repairFragment } from "../src/repair.js";

const EXEC_ID = parse(ExecutionId)("exe_00000000-0000-7000-8000-000000000777");
const TURN_ID = providerTurnInferenceId(EXEC_ID, 4);

const preparation = {
  _tag: "Ready",
  turn: {
    manifest: {
      outputContractRef: "agent-directive-v1",
      compiledRequestHash: "h_test",
    },
  },
} as unknown as Extract<TurnPreparation, { readonly _tag: "Ready" }>;

const overflow = {
  overflowRecoveryAttempt: 0,
  replayPersistedContextLimit: false,
  resumeOverflowCompactionProviderTurnId: undefined,
  resumeOverflowNativeCompaction: false,
  resumeOverflowNativeCompactionInput: undefined,
  overflowReplacementProviderTurnId: undefined,
} as const;

const deps = {
  input: { execution: { executionId: EXEC_ID } },
  tx: { transact: <A, E>(eff: Effect.Effect<A, E>) => eff },
  loopSteps: undefined,
  loopStepFence: undefined,
  providerTurns: undefined,
  options: {},
  completeProviderTurn: () => Effect.succeed("Continue" as const),
  now: () => Effect.succeed("2026-12-14T10:00:00.000Z"),
} as unknown as Parameters<typeof processSuccessfulProviderResult>[0];

describe("bounded repair for malformed or truncated tool-call arguments", () => {
  it("routes malformed/truncated tool JSON into bounded OutputContractRepair instead of failing immediately", async () => {
    const providerRun: ProviderRunResult = {
      attemptNo: 0,
      retryDecisions: [],
      events: [
        {
          _tag: "TurnStarted",
          providerTurnId: TURN_ID,
          attemptNo: 0,
          modelRef: "deepseek-v4-flash",
        },
        {
          _tag: "ToolCallProposed",
          callRef: "call_trunc_1",
          toolName: "edit",
          argumentsJson: '{"target":{"path":"SECRET_PATH"},"newText":"...',
        },
        {
          _tag: "TurnCompleted",
          finishReason: "MaxOutputTokens",
        },
      ],
    };

    const result = await Effect.runPromise(
      processSuccessfulProviderResult(deps, {
        turn: 4,
        repairAttempt: 0,
        providerTurnId: TURN_ID,
        loopStep: undefined,
        preparation,
        providerRun,
        providerAdmission: undefined,
        conversationExecution: true,
        overflow,
      }),
    );

    expect(result._tag).toBe("Restart");
    if (result._tag === "Restart") {
      expect(result.repairAttempt).toBe(1);
      expect(result.repairFragments).toHaveLength(1);
      const fragment = result.repairFragments[0];
      expect(fragment?.semanticKind).toBe("OutputContractRepair");
      expect(fragment?.contentRef).toContain("edit");
      expect(fragment?.contentRef).toContain("max_output_tokens");
      expect(fragment?.contentRef).not.toContain("SECRET_PATH");
    }
  });

  it("fails closed once MAX_REPAIRS is exhausted on repeated malformed tool JSON", async () => {
    const providerRun: ProviderRunResult = {
      attemptNo: 0,
      retryDecisions: [],
      events: [
        {
          _tag: "TurnStarted",
          providerTurnId: TURN_ID,
          attemptNo: 0,
          modelRef: "deepseek-v4-flash",
        },
        {
          _tag: "ToolCallProposed",
          callRef: "call_bad_2",
          toolName: "read",
          argumentsJson: '{"target":',
        },
        {
          _tag: "TurnCompleted",
          finishReason: "ToolCall",
        },
      ],
    };

    const result = await Effect.runPromise(
      processSuccessfulProviderResult(deps, {
        turn: 4,
        repairAttempt: MAX_REPAIRS,
        providerTurnId: TURN_ID,
        loopStep: undefined,
        preparation,
        providerRun,
        providerAdmission: undefined,
        conversationExecution: true,
        overflow,
      }),
    );

    expect(result._tag).toBe("Settle");
    if (result._tag === "Settle") {
      expect(result.settlement._tag).toBe("Failed");
      if (result.settlement._tag === "Failed") {
        expect(result.settlement.failure.reason).toContain("read");
        expect(result.settlement.failure.reason).toContain("not valid JSON");
      }
    }
  });
});

describe("resolveRepairReasoningEffort", () => {
  const maxOutputRepairFragment = repairFragment(
    "agent-directive-v1",
    "turn exhausted max_output_tokens during reasoning without emitting a tool call or response",
  );
  const ordinaryRepairFragment = repairFragment(
    "agent-directive-v1",
    "malformed JSON",
  );

  it("steps down medium/high/xhigh/undefined to low on max_output_tokens repair attempts", () => {
    expect(
      resolveRepairReasoningEffort(undefined, 1, [maxOutputRepairFragment]),
    ).toBe("low");
    expect(
      resolveRepairReasoningEffort("medium", 1, [maxOutputRepairFragment]),
    ).toBe("low");
    expect(
      resolveRepairReasoningEffort("high", 1, [maxOutputRepairFragment]),
    ).toBe("low");
    expect(
      resolveRepairReasoningEffort("xhigh", 2, [maxOutputRepairFragment]),
    ).toBe("low");
  });

  it("preserves none, low, non-repair turns, and non-max_output_tokens repairs", () => {
    expect(
      resolveRepairReasoningEffort("none", 1, [maxOutputRepairFragment]),
    ).toBe("none");
    expect(
      resolveRepairReasoningEffort("low", 1, [maxOutputRepairFragment]),
    ).toBe("low");
    expect(
      resolveRepairReasoningEffort("high", 0, [maxOutputRepairFragment]),
    ).toBe("high");
    expect(
      resolveRepairReasoningEffort("high", 1, [ordinaryRepairFragment]),
    ).toBe("high");
    expect(resolveRepairReasoningEffort("medium", 1, [])).toBe("medium");
  });
});

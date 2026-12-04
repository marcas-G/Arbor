import type {
  CommandSubmissionContext,
  Execution,
  ExecutionEpisodeBinding,
  ExecutionId,
  Principal,
  ProjectId,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  isTurnBudgetHandoffSettlement,
  TURN_BUDGET_HANDOFF_REASON,
  turnBudgetHandoffSettlement,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import type { ModelOutput } from "@arbor/model-context";
import type {
  AgentLoopStepFence,
  AgentLoopStepRecord,
  AgentLoopStepStoreService,
  SessionEntryRecord,
  SessionRepositoryService,
  TransactionPortService,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { completeAgentLoopStep } from "../src/agent-loop-step-completion.js";

const projectId = "prj_00000000-0000-7000-8000-000000000002" as ProjectId;
const workspaceId = "wsp_00000000-0000-7000-8000-000000000002" as WorkspaceId;
const executionId = "exe_00000000-0000-7000-8000-000000000002" as ExecutionId;
const sessionId = "ses_00000000-0000-7000-8000-000000000002" as SessionId;
const workId = "wrk_00000000-0000-7000-8000-000000000002" as WorkId;

const principal = "system:test-handoff" as Principal;

const context: CommandSubmissionContext = {
  _tag: "System",
  principal,
  causationRef: "test-handoff",
};

const makeExecution = (episode: ExecutionEpisodeBinding): Execution => ({
  executionId,
  projectId,
  workspaceId,
  binding: workspaceEpisodeExecution(workspaceId, episode),
  sessionId,
  admittedAt: "2026-12-04T00:00:00.000Z",
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
});

const toolOutput: ModelOutput = {
  text: "Working on the next step.",
  finishReason: "ToolCall",
  toolInvocations: [
    {
      providerTurnId:
        "ptn_00000000-0000-7000-8000-000000000002" as AgentLoopStepRecord["providerTurnId"],
      outputPosition: 0,
      callRef: "call_1",
      toolName: "read_file",
      argumentsJson: JSON.stringify({ path: "src/index.ts" }),
    },
  ],
};

describe("Turn-budget handoff settlement", () => {
  it("distinguishes turn_budget_handoff from safety stops and user stops", () => {
    const handoff = turnBudgetHandoffSettlement();
    expect(isTurnBudgetHandoffSettlement(handoff)).toBe(true);
    expect(
      isTurnBudgetHandoffSettlement({
        _tag: "Interrupted",
        result: {
          _tag: "ControlledInterruption",
          reason: "RuntimeSafetyStop",
        },
      }),
    ).toBe(false);
    expect(
      isTurnBudgetHandoffSettlement({
        _tag: "Interrupted",
        result: { _tag: "StopRequested" },
      }),
    ).toBe(false);
    expect(
      isTurnBudgetHandoffSettlement({
        _tag: "Failed",
        failure: { _tag: "ExecutionFailure", reason: "max turns reached" },
      }),
    ).toBe(false);
  });

  it.effect(
    "settles healthy WorkEpisode MAX_TURNS exhaustion as ControlledInterruption(turn_budget_handoff) and transitions loop step to SettlementProposed",
    () =>
      Effect.gen(function* () {
        const transitions: Array<AgentLoopStepRecord> = [];
        const tx: TransactionPortService = {
          transact: (effect) => effect as never,
        };
        const sessions = {
          appendEntry: () =>
            Effect.succeed({
              sessionId,
              sequence: 1,
              entryKind: "Observation",
              payload: {},
              createdAt: "2026-12-04T00:00:00.000Z",
            } as SessionEntryRecord),
        } as unknown as SessionRepositoryService;
        const loopSteps = {
          transition: (input: { readonly next: AgentLoopStepRecord }) =>
            Effect.sync(() => {
              transitions.push(input.next);
              return input.next;
            }),
        } as unknown as AgentLoopStepStoreService;

        const currentLoopStep = {
          identity: {
            executionId,
            logicalStepNo: 2,
            repairAttempt: 0,
          },
          providerTurnId:
            "ptn_00000000-0000-7000-8000-000000000002" as AgentLoopStepRecord["providerTurnId"],
          state: "StepEffectsCommitted",
          nextActionIndex: 1,
          revision: 3,
          updatedAt: "2026-12-04T00:00:00.000Z",
        } as AgentLoopStepRecord;

        const loopStepFence: AgentLoopStepFence = {
          executionId,
          workerId: "wkr_1",
          workerIncarnationId: "inc_1",
          fencingGeneration: 1 as AgentLoopStepFence["fencingGeneration"],
        };

        const result = yield* completeAgentLoopStep({
          input: {
            execution: makeExecution({
              _tag: "WorkEpisode",
              workId,
              targetWorkRevision: 1 as WorkRevision,
            }),
            context,
          },
          decodedOutput: toolOutput,
          observations: [],
          conversation: false,
          turn: 2,
          maxTurns: 3,
          currentLoopStep,
          loopSteps,
          loopStepFence,
          tx,
          sessions,
          now: () => Effect.succeed("2026-12-04T00:00:01.000Z"),
        });

        expect(result).toEqual({
          _tag: "Settle",
          settlement: {
            _tag: "Interrupted",
            result: {
              _tag: "ControlledInterruption",
              reason: TURN_BUDGET_HANDOFF_REASON,
            },
          },
        });
        expect(transitions).toHaveLength(1);
        expect(transitions[0]?.state).toBe("SettlementProposed");
        expect(transitions[0]?.settlement).toEqual(
          turnBudgetHandoffSettlement(),
        );
      }),
  );
});

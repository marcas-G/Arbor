import {
  type Execution,
  ExecutionId,
  MessageId,
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import type {
  SessionRepositoryService,
  TransactionPortService,
} from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  completeAgentLoopStep,
  WORK_CONTINUATION_NUDGE_KIND,
} from "../src/agent-loop-step-completion.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789e1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789e1",
);
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789e1");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789e1",
);
const messageId = parse(MessageId)("msg_018f2b3c-4d5e-7abc-8def-0123456789e1");
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789e1");

const makeConversationExecution = (): Execution =>
  ({
    executionId,
    projectId,
    workspaceId,
    sessionId,
    binding: {
      _tag: "WorkspaceExecution",
      workspaceId,
      episode: { _tag: "ConversationResponseEpisode", messageId },
    },
    state: { _tag: "Active" },
    stopRequestedAt: null,
  }) as unknown as Execution;

const makeWorkExecution = (): Execution =>
  ({
    executionId,
    projectId,
    workspaceId,
    sessionId,
    binding: {
      _tag: "WorkspaceExecution",
      workspaceId,
      episode: {
        _tag: "WorkEpisode",
        workId,
        targetWorkRevision: parse(WorkRevision)(1),
      },
    },
    state: { _tag: "Active" },
    stopRequestedAt: null,
  }) as unknown as Execution;

const systemPrincipal = parse(Principal)("system:test");

const makeSessionHarness = () => {
  const appended: Array<{
    readonly entryKind: string;
    readonly payload: unknown;
  }> = [];
  const tx = {
    transact: <A, E>(eff: Effect.Effect<A, E>) => eff,
  } as unknown as TransactionPortService;
  const sessions = {
    appendEntry: (
      _sessionId: SessionId,
      entry: { readonly entryKind: string; readonly payload: unknown },
    ) => {
      appended.push(entry);
      return Effect.succeed({} as never);
    },
  } as unknown as SessionRepositoryService;
  return { appended, tx, sessions };
};

describe("WorkspaceRunMode & Conversational -> GoalDirected mid-run promotion", () => {
  it("settles Conversational execution on first text-only response when no Work was initiated", async () => {
    const { appended, tx, sessions } = makeSessionHarness();
    const result = await Effect.runPromise(
      completeAgentLoopStep({
        input: {
          execution: makeConversationExecution(),
          context: {
            _tag: "System",
            principal: systemPrincipal,
            causationRef: "test",
          },
        },
        decodedOutput: {
          text: "Here is the answer.",
          toolInvocations: [],
          finishReason: "Stop",
        },
        observations: [],
        conversation: true,
        turn: 0,
        maxTurns: 4,
        tx,
        sessions,
        now: () => Effect.succeed("2026-12-04T00:00:00.000Z"),
      }),
    );

    expect(result).toEqual({
      _tag: "Settle",
      settlement: {
        _tag: "Completed",
        result: {
          _tag: "ConversationResponseProduced",
          messageId,
        },
      },
    });
    expect(appended).toHaveLength(0);
  });

  it("promotes Conversational turn to GoalDirected when an Open Work is initiated mid-run instead of settling prematurely", async () => {
    const { appended, tx, sessions } = makeSessionHarness();
    const result = await Effect.runPromise(
      completeAgentLoopStep({
        input: {
          execution: makeConversationExecution(),
          context: {
            _tag: "System",
            principal: systemPrincipal,
            causationRef: "test",
          },
        },
        decodedOutput: {
          text: "I created the Work and will now describe my plan.",
          toolInvocations: [],
          finishReason: "Stop",
        },
        observations: [],
        conversation: true,
        initiatedOpenWorkId: workId,
        turn: 1,
        maxTurns: 4,
        tx,
        sessions,
        now: () => Effect.succeed("2026-12-04T00:00:00.000Z"),
      }),
    );

    expect(result).toEqual({ _tag: "Continue" });
    expect(appended).toHaveLength(1);
    expect(appended[0]?.payload).toMatchObject({
      source: "Runtime",
      kind: WORK_CONTINUATION_NUDGE_KIND,
    });
  });

  it("hands off via TurnBudgetHandoff at maxTurns for both WorkEpisode and promoted Conversational runs", async () => {
    const { tx, sessions } = makeSessionHarness();
    const promotedHandoff = await Effect.runPromise(
      completeAgentLoopStep({
        input: {
          execution: makeConversationExecution(),
          context: {
            _tag: "System",
            principal: systemPrincipal,
            causationRef: "test",
          },
        },
        decodedOutput: {
          text: "Still working on the initiated Work.",
          toolInvocations: [],
          finishReason: "Stop",
        },
        observations: [],
        conversation: true,
        hasActiveOpenWork: true,
        turn: 3,
        maxTurns: 4,
        tx,
        sessions,
        now: () => Effect.succeed("2026-12-04T00:00:00.000Z"),
      }),
    );
    expect(promotedHandoff).toEqual({
      _tag: "Settle",
      settlement: {
        _tag: "Interrupted",
        result: {
          _tag: "ControlledInterruption",
          reason: "turn_budget_handoff",
        },
      },
    });

    const workHandoff = await Effect.runPromise(
      completeAgentLoopStep({
        input: {
          execution: makeWorkExecution(),
          context: {
            _tag: "System",
            principal: systemPrincipal,
            causationRef: "test",
          },
        },
        decodedOutput: {
          text: "Still working.",
          toolInvocations: [],
          finishReason: "Stop",
        },
        observations: [],
        conversation: false,
        turn: 3,
        maxTurns: 4,
        tx,
        sessions,
        now: () => Effect.succeed("2026-12-04T00:00:00.000Z"),
      }),
    );
    expect(workHandoff).toEqual(promotedHandoff);
  });
});

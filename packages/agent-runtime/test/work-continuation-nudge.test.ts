import type {
  CommandSubmissionContext,
  Execution,
  ExecutionEpisodeBinding,
  ExecutionId,
  MessageId,
  Principal,
  ProjectId,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { workspaceEpisodeExecution } from "@arbor/domain";
import type { ModelOutput } from "@arbor/model-context";
import type {
  SessionEntryRecord,
  SessionRepositoryService,
  TransactionPortService,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import {
  completeAgentLoopStep,
  DELIVER_INBOX_NUDGE_KIND,
  WORK_CONTINUATION_NUDGE_KIND,
  WORK_CONTINUATION_NUDGE_OBSERVATION,
} from "../src/agent-loop-step-completion.js";

const projectId = "prj_00000000-0000-7000-8000-000000000001" as ProjectId;
const workspaceId = "wsp_00000000-0000-7000-8000-000000000001" as WorkspaceId;
const executionId = "exe_00000000-0000-7000-8000-000000000001" as ExecutionId;
const sessionId = "ses_00000000-0000-7000-8000-000000000001" as SessionId;
const workId = "wrk_00000000-0000-7000-8000-000000000001" as WorkId;
const messageId = "msg_00000000-0000-7000-8000-000000000001" as MessageId;

const principal = "system:test-nudge" as Principal;

const context: CommandSubmissionContext = {
  _tag: "System",
  principal,
  causationRef: "test-nudge",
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

const makeHarness = () => {
  const appended: Array<{
    readonly entryKind: string;
    readonly payload: unknown;
  }> = [];

  const tx: TransactionPortService = {
    transact: (effect) => effect as never,
  };

  const sessions = {
    appendEntry: (
      _sessionId: SessionId,
      entry: { readonly entryKind: string; readonly payload: unknown },
    ) =>
      Effect.sync(() => {
        appended.push({
          entryKind: entry.entryKind,
          payload: entry.payload,
        });
        return {
          sessionId,
          sequence: appended.length,
          entryKind: entry.entryKind,
          payload: entry.payload,
          createdAt: "2026-12-04T00:00:00.000Z",
        } as SessionEntryRecord;
      }),
  } as unknown as SessionRepositoryService;

  const now = () => Effect.succeed("2026-12-04T00:00:00.000Z");

  return { appended, tx, sessions, now };
};

const textOnlyOutput: ModelOutput = {
  text: "I have thought about the problem and will continue next.",
  finishReason: "Stop",
  toolInvocations: [],
};

const toolOutput: ModelOutput = {
  text: "Running a check.",
  finishReason: "ToolCall",
  toolInvocations: [
    {
      providerTurnId:
        "ptn_00000000-0000-7000-8000-000000000001" as import("@arbor/domain").ProviderTurnId,
      outputPosition: 0,
      callRef: "call_1",
      toolName: "read_file",
      argumentsJson: JSON.stringify({ path: "README.md" }),
    },
  ],
};

describe("Work-mode anti-stall nudge in completeAgentLoopStep", () => {
  it.effect(
    "appends a bounded Runtime nudge Observation on text-only WorkEpisode turns",
    () =>
      Effect.gen(function* () {
        const { appended, tx, sessions, now } = makeHarness();
        const result = yield* completeAgentLoopStep({
          input: {
            execution: makeExecution({
              _tag: "WorkEpisode",
              workId,
              targetWorkRevision: 1 as WorkRevision,
            }),
            context,
          },
          decodedOutput: textOnlyOutput,
          observations: [],
          conversation: false,
          turn: 0,
          tx,
          sessions,
          now,
        });

        expect(result).toEqual({ _tag: "Continue" });
        expect(appended).toHaveLength(1);
        expect(appended[0]).toEqual({
          entryKind: "Observation",
          payload: {
            source: "Runtime",
            kind: WORK_CONTINUATION_NUDGE_KIND,
            observation: WORK_CONTINUATION_NUDGE_OBSERVATION,
          },
        });
      }),
  );

  it.effect(
    "does NOT append a nudge when the WorkEpisode turn already invoked tools",
    () =>
      Effect.gen(function* () {
        const { appended, tx, sessions, now } = makeHarness();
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
          turn: 0,
          tx,
          sessions,
          now,
        });

        expect(result).toEqual({ _tag: "Continue" });
        expect(appended).toHaveLength(0);
      }),
  );

  it.effect(
    "does NOT append a nudge on ConversationResponseEpisode text-only turns",
    () =>
      Effect.gen(function* () {
        const { appended, tx, sessions, now } = makeHarness();
        const result = yield* completeAgentLoopStep({
          input: {
            execution: makeExecution({
              _tag: "ConversationResponseEpisode",
              messageId,
              responseJobRevision: 1,
            }),
            context,
          },
          decodedOutput: textOnlyOutput,
          observations: [],
          conversation: true,
          turn: 0,
          tx,
          sessions,
          now,
        });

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
      }),
  );

  it.effect("does NOT append a nudge on InboxEpisode text-only turns", () =>
    Effect.gen(function* () {
      const { appended, tx, sessions, now } = makeHarness();
      const result = yield* completeAgentLoopStep({
        input: {
          execution: makeExecution({
            _tag: "InboxEpisode",
            entryKey: "msg:1",
            inputKind: "Message",
          }),
          context,
        },
        decodedOutput: textOnlyOutput,
        observations: [],
        conversation: false,
        turn: 0,
        tx,
        sessions,
        now,
      });

      expect(result).toEqual({
        _tag: "Settle",
        settlement: {
          _tag: "Completed",
          result: {
            _tag: "InboxInputHandled",
            entryKey: "msg:1",
          },
        },
      });
      expect(appended).toHaveLength(0);
    }),
  );

  it.effect(
    "appends deliver_inbox_nudge and continues on turn 0 when InboxEpisode has unhandled child Deliver (V3.1-D4)",
    () =>
      Effect.gen(function* () {
        const { appended, tx, sessions, now } = makeHarness();
        const turn0 = yield* completeAgentLoopStep({
          input: {
            execution: makeExecution({
              _tag: "InboxEpisode",
              entryKey: "msg:deliver-1",
              inputKind: "Message",
            }),
            context,
          },
          decodedOutput: textOnlyOutput,
          observations: [],
          conversation: false,
          deliverInboxPending: true,
          turn: 0,
          tx,
          sessions,
          now,
        });

        expect(turn0).toEqual({ _tag: "Continue" });
        expect(appended).toHaveLength(1);
        expect(appended[0]?.payload).toMatchObject({
          source: "Runtime",
          kind: DELIVER_INBOX_NUDGE_KIND,
        });

        const turn1 = yield* completeAgentLoopStep({
          input: {
            execution: makeExecution({
              _tag: "InboxEpisode",
              entryKey: "msg:deliver-1",
              inputKind: "Message",
            }),
            context,
          },
          decodedOutput: textOnlyOutput,
          observations: [],
          conversation: false,
          deliverInboxPending: true,
          turn: 1,
          tx,
          sessions,
          now,
        });
        expect(turn1).toEqual({
          _tag: "Settle",
          settlement: {
            _tag: "Completed",
            result: {
              _tag: "InboxInputHandled",
              entryKey: "msg:deliver-1",
            },
          },
        });
      }),
  );
});

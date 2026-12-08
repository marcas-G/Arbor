import {
  ContextEpochNumber,
  ExecutionId,
  MessageId,
  ProjectId,
  parse,
  SessionId,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import {
  ConversationAttemptStore,
  ConversationResponseJobStore,
  ExecutionRepository,
  HumanMessageStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { loadConversationDecisionContext } from "../src/decision/conversation-context.js";

const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789b1",
);
const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789b2");
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789b3");
const msg1 = parse(MessageId)("msg_018f2b3c-4d5e-7abc-8def-012345678901");
const msg2 = parse(MessageId)("msg_018f2b3c-4d5e-7abc-8def-012345678902");
const msg3 = parse(MessageId)("msg_018f2b3c-4d5e-7abc-8def-012345678903");
const exe1 = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-012345678911");
const exe2 = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-012345678912");
const exe3 = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-012345678913");

const makeExecution = (
  id: ExecutionId,
  messageId: MessageId,
  settled = false,
) =>
  ({
    executionId: id,
    projectId,
    workspaceId,
    binding: workspaceEpisodeExecution(workspaceId, {
      _tag: "ConversationResponseEpisode",
      messageId,
      responseJobRevision: 0 as never,
    }),
    sessionId,
    admittedAt: "2026-12-08T00:00:00.000Z",
    stopRequestedAt: null,
    state: settled
      ? {
          status: "Settled",
          settlement: {
            _tag: "Completed",
            result: {
              _tag: "ConversationResponseProduced",
              messageId,
            },
          },
        }
      : { status: "Active", settlement: null },
  }) as const;

const runContextLoad = (
  actionDirective:
    | {
        readonly epoch: number;
        readonly action: "clear" | "compact";
        readonly checkpointRef: string;
        readonly focusHint?: string;
        readonly cutoffMessageId?: string;
        readonly cutoffCreatedAt?: string;
      }
    | undefined,
) => {
  const currentExecution = makeExecution(exe3, msg3);
  const serviceLayer = Layer.mergeAll(
    Layer.succeed(HumanMessageStore, {
      listForWorkspace: () =>
        Effect.succeed([
          {
            messageId: msg1,
            projectId,
            rootWorkspaceId: workspaceId,
            bodyRef: "First turn user prompt",
            createdAt: "2026-12-08T00:01:00.000Z",
            deliveryStatus: "Accepted",
          },
          {
            messageId: msg2,
            projectId,
            rootWorkspaceId: workspaceId,
            bodyRef: "Second turn after cutoff",
            createdAt: "2026-12-08T00:02:00.000Z",
            deliveryStatus: "Accepted",
          },
          {
            messageId: msg3,
            projectId,
            rootWorkspaceId: workspaceId,
            bodyRef: "Current active prompt",
            createdAt: "2026-12-08T00:03:00.000Z",
            deliveryStatus: "Accepted",
          },
        ]),
    } as never),
    Layer.succeed(ConversationResponseJobStore, {
      listForWorkspace: () =>
        Effect.succeed([
          {
            messageId: msg1,
            projectId,
            rootWorkspaceId: workspaceId,
            revision: 2,
            state: {
              _tag: "Answered",
              executionId: exe1,
              responseBody: "First turn assistant reply",
            },
            nextAttemptNo: 2,
          },
          {
            messageId: msg2,
            projectId,
            rootWorkspaceId: workspaceId,
            revision: 2,
            state: {
              _tag: "Answered",
              executionId: exe2,
              responseBody: "Second turn assistant reply",
            },
            nextAttemptNo: 2,
          },
          {
            messageId: msg3,
            projectId,
            rootWorkspaceId: workspaceId,
            revision: 1,
            state: {
              _tag: "Running",
              executionId: exe3,
              attemptNo: 1,
            },
            nextAttemptNo: 2,
          },
        ]),
    } as never),
    Layer.succeed(ConversationAttemptStore, {
      list: (messageId: MessageId) => {
        if (messageId === msg1) {
          return Effect.succeed([
            {
              messageId: msg1,
              attemptNo: 1,
              executionId: exe1,
              settledAt: "2026-12-08T00:01:30.000Z",
              settlementKind: "Completed",
              retryDecision: { _tag: "Answer" },
            },
          ]);
        }
        if (messageId === msg2) {
          return Effect.succeed([
            {
              messageId: msg2,
              attemptNo: 1,
              executionId: exe2,
              settledAt: "2026-12-08T00:02:30.000Z",
              settlementKind: "Completed",
              retryDecision: { _tag: "Answer" },
            },
          ]);
        }
        return Effect.succeed([
          {
            messageId: msg3,
            attemptNo: 1,
            executionId: exe3,
            settledAt: null,
            settlementKind: null,
          },
        ]);
      },
    } as never),
    Layer.succeed(ExecutionRepository, {
      findById: (id: ExecutionId) => {
        if (id === exe1)
          return Effect.succeed(Option.some(makeExecution(exe1, msg1, true)));
        if (id === exe2)
          return Effect.succeed(Option.some(makeExecution(exe2, msg2, true)));
        return Effect.succeed(Option.none());
      },
    } as never),
  );

  return Effect.runPromise(
    Effect.provide(
      loadConversationDecisionContext(
        {
          input: {
            execution: currentExecution as never,
            agentExecutionState: {} as never,
          },
          capability: { modelRef: "model-test" } as never,
          tx: {
            transact: <A, E, R>(eff: Effect.Effect<A, E, R>) => eff,
          } as never,
          loopStepFence: {} as never,
          conversationCheckpoints: {
            findOwner: () =>
              Effect.succeed(
                Option.some({
                  rootWorkspaceId: workspaceId,
                  contextEpoch: parse(ContextEpochNumber)(0),
                  coveredThrough: null,
                  checkpointKind: null,
                  checkpointRef: null,
                  bindingFingerprint: null,
                  sourceManifestJson: null,
                  producerExecutionId: null,
                  producerProviderTurnId: null,
                }),
              ),
            initializeIfAbsent: () => Effect.die("unused"),
            commit: () => Effect.die("unused"),
          } as never,
          options: {
            loadWorkspaceSessionAction: () => actionDirective,
          },
          failure: {} as never,
          now: () => Effect.succeed("2026-12-08T00:05:00.000Z"),
        },
        {
          turn: 1,
          loopStep: undefined,
          currentBindingFingerprint: "p16fp_test",
          providerNativeSupported: false,
          compactionDependencies: {} as never,
          readExecutionTimeline: () => Effect.succeed([]),
          proposeSettlement: () => Effect.die("unused"),
        },
      ),
      serviceLayer,
    ),
  );
};

describe("Slice B — /clear and /compact session action runtime context", () => {
  it("drops pre-cutoff messages and emits epoch clear update when action is clear", async () => {
    const res = await runContextLoad({
      epoch: 1,
      action: "clear",
      checkpointRef: "chk_clear_1",
      cutoffMessageId: String(msg1),
      cutoffCreatedAt: "2026-12-08T00:01:00.000Z",
    });

    expect(res._tag).toBe("Ready");
    if (res._tag !== "Ready") return;
    expect(res.conversationMessages).toEqual([
      { role: "user", text: "Second turn after cutoff" },
      { role: "assistant", text: "Second turn assistant reply" },
      { role: "user", text: "Current active prompt" },
    ]);
    expect(res.conversationCheckpointItems).toHaveLength(1);
    expect(res.conversationCheckpointItems[0]?._tag).toBe("ContextUpdate");
    expect(
      (res.conversationCheckpointItems[0] as { text?: string } | undefined)
        ?.text,
    ).toContain("Conversation cleared at epoch #1");
  });

  it("summarizes pre-cutoff turns with focusHint while preserving post-cutoff turns verbatim when action is compact", async () => {
    const res = await runContextLoad({
      epoch: 2,
      action: "compact",
      checkpointRef: "chk_compact_2",
      focusHint: "keep auth API decisions",
      cutoffMessageId: String(msg1),
      cutoffCreatedAt: "2026-12-08T00:01:00.000Z",
    });

    expect(res._tag).toBe("Ready");
    if (res._tag !== "Ready") return;
    expect(res.conversationMessages).toEqual([
      { role: "user", text: "Second turn after cutoff" },
      { role: "assistant", text: "Second turn assistant reply" },
      { role: "user", text: "Current active prompt" },
    ]);
    const digest = (
      res.conversationCheckpointItems[0] as { text?: string } | undefined
    )?.text;
    expect(digest).toContain("Conversation compacted at epoch #2");
    expect(digest).toContain("Focus: keep auth API decisions");
    expect(digest).toContain("First turn user prompt");
    expect(digest).toContain("First turn assistant reply");
  });
});

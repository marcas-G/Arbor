import {
  ContextEpochNumber,
  DecisionId,
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import type { SessionEntryRecord, TransactionPortService } from "@arbor/ports";
import { sha256Hex, TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { loadDecisionSessionContext } from "../src/decision/context/session.js";

const PROJECT = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-012345678901");
const WORKSPACE = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-012345678901");
const SESSION = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-012345678901");
const PRIOR_EXEC = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789aa",
);
const DECISION_EXEC = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789bb",
);
const DECISION_ID = parse(DecisionId)(
  "dec_018f2b3c-4d5e-7abc-8def-0123456789cc",
);
const PRIOR_TURN = parse(ProviderTurnId)(`ptn_${PRIOR_EXEC}_0`);
const OWN_TURN = parse(ProviderTurnId)(`ptn_${DECISION_EXEC}_0`);
const NEXT_TURN = parse(ProviderTurnId)(`ptn_${DECISION_EXEC}_1`);

const tx = {
  transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
    Effect.provideService(body, TransactionScope, { session: { id: "test" } }),
} as unknown as TransactionPortService;

const makeDecisionExecution = () =>
  ({
    executionId: DECISION_EXEC,
    projectId: PROJECT,
    workspaceId: WORKSPACE,
    binding: workspaceEpisodeExecution(WORKSPACE, {
      _tag: "DecisionEpisode",
      decisionId: DECISION_ID,
      decisionKind: "SelectCurrentWork",
      requestRevision: 0,
    }),
    sessionId: SESSION,
    admittedAt: "2026-12-04T00:00:00.000Z",
    stopRequestedAt: null,
    state: { status: "Active", settlement: null },
  }) as const;

describe("DecisionEpisode Session isolation", () => {
  it("excludes prior Work/Inbox episode turns from DecisionEpisode while keeping its own execution entries", async () => {
    const priorAssistantText = "Completed prior inbox review.";
    const ownText = "Selecting next candidate work.";
    const entries: SessionEntryRecord[] = [
      {
        sessionId: SESSION,
        sequence: 1,
        entryKind: "ModelOutput",
        createdAt: "2026-12-04T00:00:00.000Z",
        source: {
          kind: "ProviderTurn",
          ref: `${PRIOR_TURN}:assistant`,
          contentHash: sha256Hex(
            JSON.stringify({ text: priorAssistantText, finishReason: "Stop" }),
          ),
        },
        payload: {
          _tag: "AssistantMessage",
          providerTurnId: PRIOR_TURN,
          contentRef: `provider:${PRIOR_TURN}:assistant`,
          text: priorAssistantText,
          finishReason: "Stop",
        },
      },
      {
        sessionId: SESSION,
        sequence: 2,
        entryKind: "ModelOutput",
        createdAt: "2026-12-04T00:00:00.000Z",
        source: {
          kind: "ProviderTurnCall",
          ref: `${PRIOR_TURN}:call_prior`,
          contentHash: sha256Hex("prior-call"),
        },
        payload: {
          _tag: "ToolCall",
          providerTurnId: PRIOR_TURN,
          callRef: "call_prior",
          toolRef: "review_delivery",
          argumentsRef: "inline:prior",
          argumentsJson: "{}",
        },
      },
      {
        sessionId: SESSION,
        sequence: 3,
        entryKind: "Observation",
        createdAt: "2026-12-04T00:00:00.000Z",
        source: {
          kind: "AgentLoopAction",
          ref: `observation_${PRIOR_EXEC}_hash`,
          contentHash: sha256Hex("prior-result"),
        },
        payload: {
          _tag: "ControlResult",
          callRef: "call_prior",
          actionKind: "review_delivery",
          status: "Succeeded",
          outputText: "accepted",
          observationRef: `observation_${PRIOR_EXEC}_hash`,
          canonicalRefs: [],
        },
      },
      {
        sessionId: SESSION,
        sequence: 4,
        entryKind: "ModelOutput",
        createdAt: "2026-12-04T00:00:00.000Z",
        source: {
          kind: "ProviderTurn",
          ref: `${OWN_TURN}:assistant`,
          contentHash: sha256Hex(
            JSON.stringify({ text: ownText, finishReason: "Stop" }),
          ),
        },
        payload: {
          _tag: "AssistantMessage",
          providerTurnId: OWN_TURN,
          contentRef: `provider:${OWN_TURN}:assistant`,
          text: ownText,
          finishReason: "Stop",
        },
      },
    ];

    const result = await Effect.runPromise(
      loadDecisionSessionContext(
        {
          input: { execution: makeDecisionExecution() } as never,
          tx,
          sessions: {
            supportsTypedTimeline: () => Effect.succeed(true),
            findById: () =>
              Effect.succeed(
                Option.some({
                  sessionId: SESSION,
                  binding: {
                    _tag: "WorkspacePrimary" as const,
                    workspaceId: WORKSPACE,
                  },
                  contextEpoch: parse(ContextEpochNumber)(0),
                  createdAt: "2026-12-04T00:00:00.000Z",
                }),
              ),
          } as never,
          now: () => Effect.succeed("2026-12-04T00:00:01.000Z"),
        },
        {
          turn: 1,
          repairAttempt: 0,
          providerTurnId: NEXT_TURN,
          loopStep: undefined,
          controlBasis: {
            projectPolicyRevision: 0,
            workspacePolicyRevision: 0,
            resourceBoundaryRevision: 0,
            responsibilityRevision: 0,
            permissionMode: "Bypass",
          } as never,
          currentBindingFingerprint: `p16fp_${"a".repeat(64)}`,
          providerNativeSupported: false,
          reasoningProjectionBinding: undefined,
          loadReasoningAttachmentBlobs: () => Effect.succeed(new Map()),
          readExecutionTimeline: () => Effect.succeed(entries),
          conversationExecution: false,
          conversationOwner: undefined,
          conversationMessages: [],
          conversationCheckpointItems: [],
          conversationContextRefs: [],
        },
      ),
    );

    expect(result._tag).toBe("Ready");
    if (result._tag !== "Ready") return;
    expect(result.inputItems).toEqual([
      {
        _tag: "Message",
        role: "assistant",
        text: ownText,
      },
    ]);
  });
});

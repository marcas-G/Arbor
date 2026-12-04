import {
  ContextEpochNumber,
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  WorkId,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import type { SessionEntryRecord, TransactionPortService } from "@arbor/ports";
import {
  sessionCausalBindingForWork,
  sha256Hex,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { loadDecisionSessionContext } from "../src/decision/context/session.js";

const PROJECT = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-012345678901");
const WORKSPACE = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-012345678901");
const SESSION = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-012345678901");
const WORK_ID = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-012345678901");
const PRIOR_WORK_EXEC = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789aa",
);
const PRIOR_INBOX_EXEC = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789ab",
);
const INBOX_EXEC = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789bb",
);
const PRIOR_WORK_TURN = parse(ProviderTurnId)(`ptn_${PRIOR_WORK_EXEC}_0`);
const PRIOR_INBOX_TURN = parse(ProviderTurnId)(`ptn_${PRIOR_INBOX_EXEC}_0`);
const OWN_TURN = parse(ProviderTurnId)(`ptn_${INBOX_EXEC}_0`);
const NEXT_TURN = parse(ProviderTurnId)(`ptn_${INBOX_EXEC}_1`);
const ENTRY_KEY = "deliver:del_018f2b3c-4d5e-7abc-8def-012345678901";

const tx = {
  transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
    Effect.provideService(body, TransactionScope, { session: { id: "test" } }),
} as unknown as TransactionPortService;

const makeInboxExecution = () =>
  ({
    executionId: INBOX_EXEC,
    projectId: PROJECT,
    workspaceId: WORKSPACE,
    binding: workspaceEpisodeExecution(WORKSPACE, {
      _tag: "InboxEpisode",
      entryKey: ENTRY_KEY,
      inputKind: "Message",
    }),
    sessionId: SESSION,
    admittedAt: "2026-12-04T00:00:00.000Z",
    stopRequestedAt: null,
    state: { status: "Active", settlement: null },
  }) as const;

describe("InboxEpisode Session isolation", () => {
  it("excludes prior WorkEpisode tool calls/dangling calls and prior InboxEpisode turns while keeping new InboxEntry items and own turns", async () => {
    const workAssistant = "Implementing module via shell and claim_completion.";
    const priorInboxAssistant = "Reviewed previous child delivery.";
    const ownAssistant = "Inspecting current child delivery result.";
    const targetInboxText = "Child workspace delivered verified result.";
    const concurrentInboxText = "Second child delivery arrived concurrently.";

    const entries: SessionEntryRecord[] = [
      // Prior WorkEpisode inbox entry + tool call (shell) + dangling call
      {
        sessionId: SESSION,
        sequence: 1,
        entryKind: "Input",
        createdAt: "2026-12-04T00:00:00.000Z",
        source: {
          kind: "InboxEntry",
          ref: "prior-work-entry",
          contentHash: sha256Hex("prior-work-entry"),
        },
        causalBinding: sessionCausalBindingForWork({
          projectId: PROJECT,
          workspaceId: WORKSPACE,
          workId: WORK_ID,
          executionId: PRIOR_WORK_EXEC,
          causedByRef: "inbox:prior-work-entry",
        }),
        payload: {
          _tag: "UserMessage",
          source: {
            _tag: "InboxEntry",
            workspaceId: WORKSPACE,
            entryKey: "prior-work-entry",
            kind: "Message",
          },
          contentRef: "inbox:prior-work-entry",
          text: "Old work-bound inbox entry",
          trust: "DataOnly",
          delivery: "Queue",
        },
      },
      {
        sessionId: SESSION,
        sequence: 2,
        entryKind: "ModelOutput",
        createdAt: "2026-12-04T00:00:01.000Z",
        source: {
          kind: "ProviderTurn",
          ref: `${PRIOR_WORK_TURN}:assistant`,
          contentHash: sha256Hex(
            JSON.stringify({ text: workAssistant, finishReason: "Stop" }),
          ),
        },
        payload: {
          _tag: "AssistantMessage",
          providerTurnId: PRIOR_WORK_TURN,
          contentRef: `provider:${PRIOR_WORK_TURN}:assistant`,
          text: workAssistant,
          finishReason: "Stop",
        },
      },
      {
        sessionId: SESSION,
        sequence: 3,
        entryKind: "ModelOutput",
        createdAt: "2026-12-04T00:00:02.000Z",
        source: {
          kind: "ProviderTurnCall",
          ref: `${PRIOR_WORK_TURN}:call_shell_dangling`,
          contentHash: sha256Hex("call-shell-dangling"),
        },
        payload: {
          _tag: "ToolCall",
          providerTurnId: PRIOR_WORK_TURN,
          callRef: "call_shell_dangling",
          toolRef: "shell",
          argumentsRef: "inline:shell",
          argumentsJson: '{"command":"pytest"}',
        },
      },
      // Prior InboxEpisode entries (already promoted before this execution)
      {
        sessionId: SESSION,
        sequence: 4,
        entryKind: "Input",
        createdAt: "2026-12-04T00:00:03.000Z",
        source: {
          kind: "InboxEntry",
          ref: "old-inbox-entry",
          contentHash: sha256Hex("old-inbox-entry"),
        },
        payload: {
          _tag: "UserMessage",
          source: {
            _tag: "InboxEntry",
            workspaceId: WORKSPACE,
            entryKey: "old-inbox-entry",
            kind: "Message",
          },
          contentRef: "inbox:old-inbox-entry",
          text: "Old already-handled inbox entry",
          trust: "DataOnly",
          delivery: "Queue",
        },
      },
      {
        sessionId: SESSION,
        sequence: 5,
        entryKind: "ModelOutput",
        createdAt: "2026-12-04T00:00:04.000Z",
        source: {
          kind: "ProviderTurn",
          ref: `${PRIOR_INBOX_TURN}:assistant`,
          contentHash: sha256Hex(
            JSON.stringify({ text: priorInboxAssistant, finishReason: "Stop" }),
          ),
        },
        payload: {
          _tag: "AssistantMessage",
          providerTurnId: PRIOR_INBOX_TURN,
          contentRef: `provider:${PRIOR_INBOX_TURN}:assistant`,
          text: priorInboxAssistant,
          finishReason: "Stop",
        },
      },
      // Newly promoted InboxEntry items after lastPriorExecutionSequence (5)
      {
        sessionId: SESSION,
        sequence: 6,
        entryKind: "Input",
        createdAt: "2026-12-04T00:00:05.000Z",
        source: {
          kind: "InboxEntry",
          ref: ENTRY_KEY,
          contentHash: sha256Hex("target-inbox"),
        },
        payload: {
          _tag: "UserMessage",
          source: {
            _tag: "InboxEntry",
            workspaceId: WORKSPACE,
            entryKey: ENTRY_KEY,
            kind: "Message",
          },
          contentRef: `inbox:${ENTRY_KEY}`,
          text: targetInboxText,
          trust: "DataOnly",
          delivery: "Queue",
        },
      },
      {
        sessionId: SESSION,
        sequence: 7,
        entryKind: "Input",
        createdAt: "2026-12-04T00:00:06.000Z",
        source: {
          kind: "InboxEntry",
          ref: "concurrent-inbox-entry",
          contentHash: sha256Hex("concurrent-inbox"),
        },
        payload: {
          _tag: "UserMessage",
          source: {
            _tag: "InboxEntry",
            workspaceId: WORKSPACE,
            entryKey: "concurrent-inbox-entry",
            kind: "Message",
          },
          contentRef: "inbox:concurrent-inbox-entry",
          text: concurrentInboxText,
          trust: "DataOnly",
          delivery: "Queue",
        },
      },
      // Own multi-turn tool call + observation + assistant message
      {
        sessionId: SESSION,
        sequence: 8,
        entryKind: "ModelOutput",
        createdAt: "2026-12-04T00:00:07.000Z",
        source: {
          kind: "ProviderTurnCall",
          ref: `${OWN_TURN}:call_read_ws`,
          contentHash: sha256Hex("own-call"),
        },
        payload: {
          _tag: "ToolCall",
          providerTurnId: OWN_TURN,
          callRef: "call_read_ws",
          toolRef: "list_workspaces",
          argumentsRef: "inline:own-call",
          argumentsJson: "{}",
        },
      },
      {
        sessionId: SESSION,
        sequence: 9,
        entryKind: "Observation",
        createdAt: "2026-12-04T00:00:08.000Z",
        source: {
          kind: "AgentLoopAction",
          ref: `observation_${INBOX_EXEC}_hash`,
          contentHash: sha256Hex("own-obs"),
        },
        payload: {
          _tag: "ControlResult",
          callRef: "call_read_ws",
          actionKind: "list_workspaces",
          status: "Succeeded",
          outputText: "[]",
          observationRef: `observation_${INBOX_EXEC}_hash`,
          canonicalRefs: [],
        },
      },
      {
        sessionId: SESSION,
        sequence: 10,
        entryKind: "ModelOutput",
        createdAt: "2026-12-04T00:00:09.000Z",
        source: {
          kind: "ProviderTurn",
          ref: `${OWN_TURN}:assistant`,
          contentHash: sha256Hex(
            JSON.stringify({ text: ownAssistant, finishReason: "Stop" }),
          ),
        },
        payload: {
          _tag: "AssistantMessage",
          providerTurnId: OWN_TURN,
          contentRef: `provider:${OWN_TURN}:assistant`,
          text: ownAssistant,
          finishReason: "Stop",
        },
      },
    ];

    const result = await Effect.runPromise(
      loadDecisionSessionContext(
        {
          input: { execution: makeInboxExecution() } as never,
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
          now: () => Effect.succeed("2026-12-04T00:00:10.000Z"),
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
    const serialized = JSON.stringify(result.inputItems);
    expect(serialized).not.toContain("Old work-bound inbox entry");
    expect(serialized).not.toContain(workAssistant);
    expect(serialized).not.toContain("call_shell_dangling");
    expect(serialized).not.toContain("Old already-handled inbox entry");
    expect(serialized).not.toContain(priorInboxAssistant);
    expect(serialized).toContain(targetInboxText);
    expect(serialized).toContain(concurrentInboxText);
    expect(serialized).toContain("call_read_ws");
    expect(serialized).toContain(ownAssistant);
  });

  it("excludes resolved prior WorkEpisode shell/claim_completion tool pairs so InboxEpisode never sees Work-only tool history", async () => {
    const entries: SessionEntryRecord[] = [
      {
        sessionId: SESSION,
        sequence: 1,
        entryKind: "ModelOutput",
        createdAt: "2026-12-04T00:00:00.000Z",
        source: {
          kind: "ProviderTurnCall",
          ref: `${PRIOR_WORK_TURN}:call_shell_ok`,
          contentHash: sha256Hex("call-shell-ok"),
        },
        payload: {
          _tag: "ToolCall",
          providerTurnId: PRIOR_WORK_TURN,
          callRef: "call_shell_ok",
          toolRef: "shell",
          argumentsRef: "inline:shell-ok",
          argumentsJson: '{"command":"echo hi"}',
        },
      },
      {
        sessionId: SESSION,
        sequence: 2,
        entryKind: "Observation",
        createdAt: "2026-12-04T00:00:01.000Z",
        source: {
          kind: "AgentLoopAction",
          ref: `observation_${PRIOR_WORK_EXEC}_ok`,
          contentHash: sha256Hex("obs-shell-ok"),
        },
        payload: {
          _tag: "ToolResult",
          callRef: "call_shell_ok",
          toolName: "shell",
          status: "Succeeded",
          observationRef: `observation_${PRIOR_WORK_EXEC}_ok`,
          modelOutputRef: "result_shell_ok",
          outputText: "hi",
          truncated: false,
          artifactRefs: [],
        },
      },
      {
        sessionId: SESSION,
        sequence: 3,
        entryKind: "Input",
        createdAt: "2026-12-04T00:00:02.000Z",
        source: {
          kind: "InboxEntry",
          ref: ENTRY_KEY,
          contentHash: sha256Hex("target-inbox-only"),
        },
        payload: {
          _tag: "UserMessage",
          source: {
            _tag: "InboxEntry",
            workspaceId: WORKSPACE,
            entryKey: ENTRY_KEY,
            kind: "Message",
          },
          contentRef: `inbox:${ENTRY_KEY}`,
          text: "Handle child inquiry.",
          trust: "DataOnly",
          delivery: "Queue",
        },
      },
    ];

    const result = await Effect.runPromise(
      loadDecisionSessionContext(
        {
          input: { execution: makeInboxExecution() } as never,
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
          now: () => Effect.succeed("2026-12-04T00:00:03.000Z"),
        },
        {
          turn: 0,
          repairAttempt: 0,
          providerTurnId: OWN_TURN,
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
    const serialized = JSON.stringify(result.inputItems);
    expect(serialized).not.toContain("call_shell_ok");
    expect(serialized).toContain("Handle child inquiry.");
  });
});

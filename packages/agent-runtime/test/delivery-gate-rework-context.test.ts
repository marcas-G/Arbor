import {
  ContextEpochNumber,
  ExecutionId,
  MessageId,
  ProjectId,
  parse,
  SessionId,
  startVerification,
  type Verification,
  VerificationId,
  WorkRevision,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import {
  BlobStorePort,
  ConversationAttemptStore,
  ConversationResponseJobStore,
  ExecutionRepository,
  HumanMessageStore,
  type ProviderTurnId,
  type SessionEntryRecord,
  VerificationRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { belongsToConversationExecution } from "../src/checkpoint/conversation/evidence.js";
import { mergeWorkspaceContextInputItems } from "../src/decision/context/merge-workspace-context.js";
import { loadDecisionSessionContext } from "../src/decision/context/session.js";
import { loadConversationDecisionContext } from "../src/decision/conversation-context.js";

const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456799b1",
);
const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456799b2");
const sessionId = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456799b3");
const msg1 = parse(MessageId)("msg_018f2b3c-4d5e-7abc-8def-012345679901");
const msg2 = parse(MessageId)("msg_018f2b3c-4d5e-7abc-8def-012345679902");
const msg3 = parse(MessageId)("msg_018f2b3c-4d5e-7abc-8def-012345679903");
const exe1 = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-012345679911");
const exe2Attempt1 = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-012345679912",
);
const exe2Attempt2 = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-012345679913",
);
const exe3 = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-012345679915");
const verExecId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-012345679914",
);
const verId = parse(VerificationId)("ver_018f2b3c-4d5e-7abc-8def-012345679921");
const turnId = "ptn_018f2b3c-4d5e-7abc-8def-012345679931" as ProviderTurnId;
const summaryBlobRef = `blob:sha256:${"a".repeat(64)}`;

const makeExecution = (
  id: ExecutionId,
  messageId: MessageId,
  settled = false,
  responseJobRevision = 0,
) =>
  ({
    executionId: id,
    projectId,
    workspaceId,
    binding: workspaceEpisodeExecution(workspaceId, {
      _tag: "ConversationResponseEpisode",
      messageId,
      responseJobRevision: responseJobRevision as never,
    }),
    sessionId,
    admittedAt: "2026-12-19T00:00:00.000Z",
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

const makeFailedVerification = (): Verification => ({
  ...startVerification({
    verificationId: verId,
    workId: null,
    ownerWorkspaceId: workspaceId,
    targetWorkRevision: parse(WorkRevision)(0),
    missionSnapshot: {
      goal: "Verify feature X",
      criteria: [
        {
          criterionId: "build-and-tests",
          requirement: "All unit tests pass",
          required: true,
        },
        {
          criterionId: "user-request",
          requirement: "Adds export multiply()",
          required: true,
        },
      ],
      riskRequirements: [],
    },
    verificationExecutionIds: [verExecId],
    triggerKind: "DeliveryGate",
    verificationTier: "Standard",
    changesetDigest: "sha256:digest-failed-attempt-1",
  }),
  state: { status: "Concluded", verdict: "Fail" },
  summaryRef: summaryBlobRef,
  criteriaResults: [
    {
      criterionId: "build-and-tests",
      requirement: "All unit tests pass",
      required: true,
      verdict: "Fail",
      evidenceRefs: [],
    },
    {
      criterionId: "user-request",
      requirement: "Adds export multiply()",
      required: true,
      verdict: "Pass",
      evidenceRefs: [],
    },
  ],
});

describe("DeliveryGateRework context projection & isolation", () => {
  it("injects structured failedCriteria & summaryText on Attempt >= 1 while keeping belongsToConversationExecution strict", async () => {
    const currentExecution = makeExecution(exe2Attempt2, msg2, false, 2);
    const failedVer = makeFailedVerification();
    const summaryText =
      "$ pnpm test -> exitCode=1\nAssertionError: expected multiply(2, 3) to equal 6, received 5";
    const blobs = {
      get: (ref: string) =>
        ref === summaryBlobRef
          ? Effect.succeed(new TextEncoder().encode(summaryText))
          : Effect.fail({
              _tag: "BlobStoreError",
              operation: "get",
              message: "missing",
            } as never),
    };

    const serviceLayer = Layer.mergeAll(
      Layer.succeed(HumanMessageStore, {
        listForWorkspace: () =>
          Effect.succeed([
            {
              messageId: msg1,
              projectId,
              rootWorkspaceId: workspaceId,
              bodyRef: "Earlier answered prompt",
              createdAt: "2026-12-19T00:01:00.000Z",
              deliveryStatus: "Accepted",
            },
            {
              messageId: msg2,
              projectId,
              rootWorkspaceId: workspaceId,
              bodyRef: "Implement multiply() and ensure tests pass",
              createdAt: "2026-12-19T00:02:00.000Z",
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
                responseBody: "Earlier answered reply",
              },
              nextAttemptNo: 2,
            },
            {
              messageId: msg2,
              projectId,
              rootWorkspaceId: workspaceId,
              revision: 3,
              state: {
                _tag: "Running",
                executionId: exe2Attempt2,
                attemptNo: 2,
              },
              nextAttemptNo: 3,
              verificationReworkCount: 1,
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
                settledAt: "2026-12-19T00:01:30.000Z",
                settlementKind: "Completed",
                failureClass: null,
                failureFingerprint: null,
                retryDecision: { _tag: "Answer" },
              },
            ]);
          }
          return Effect.succeed([
            {
              messageId: msg2,
              attemptNo: 1,
              executionId: exe2Attempt1,
              settledAt: "2026-12-19T00:03:00.000Z",
              settlementKind: "DeliveryGateRework",
              failureClass: null,
              failureFingerprint: `delivery-gate-fail:${verId}`,
              retryDecision: {
                _tag: "RetryAt",
                nextEligibleAt: "2026-12-19T00:03:00.000Z",
              },
            },
            {
              messageId: msg2,
              attemptNo: 2,
              executionId: exe2Attempt2,
              settledAt: null,
              settlementKind: null,
              failureClass: null,
              failureFingerprint: null,
              retryDecision: null,
            },
          ]);
        },
      } as never),
      Layer.succeed(ExecutionRepository, {
        findById: (id: ExecutionId) => {
          if (id === exe1)
            return Effect.succeed(Option.some(makeExecution(exe1, msg1, true)));
          if (id === exe2Attempt1)
            return Effect.succeed(
              Option.some(makeExecution(exe2Attempt1, msg2, true)),
            );
          return Effect.succeed(Option.none());
        },
      } as never),
      Layer.succeed(VerificationRepository, {
        findById: (id: VerificationId) =>
          Effect.succeed(id === verId ? Option.some(failedVer) : Option.none()),
      } as never),
      Layer.succeed(BlobStorePort, blobs as never),
    );

    const tx = {
      transact: <A, E, R>(eff: Effect.Effect<A, E, R>) => eff,
    } as never;

    const convRes = await Effect.runPromise(
      Effect.provide(
        loadConversationDecisionContext(
          {
            input: {
              execution: currentExecution as never,
              agentExecutionState: {} as never,
            },
            capability: { modelRef: "model-test" } as never,
            tx,
            blobs: blobs as never,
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
            options: {},
            failure: {} as never,
            now: () => Effect.succeed("2026-12-19T00:05:00.000Z"),
          },
          {
            turn: 1,
            loopStep: undefined,
            currentBindingFingerprint: "fp-test",
            providerNativeSupported: false,
            compactionDependencies: {} as never,
            readExecutionTimeline: () => Effect.succeed([]),
            proposeSettlement: () => Effect.die("unused"),
          },
        ),
        serviceLayer,
      ),
    );

    expect(convRes._tag).toBe("Ready");
    if (convRes._tag !== "Ready") return;

    // Canonical DeliveryGateRework items must be projected cleanly.
    const reworkItems = convRes.deliveryGateReworkItems ?? [];
    expect(reworkItems).toHaveLength(1);
    const reworkItem = reworkItems[0];
    expect(reworkItem?._tag).toBe("ContextUpdate");
    if (reworkItem?._tag !== "ContextUpdate") return;
    expect(reworkItem.sourceRef).toBe(`delivery-gate-rework:${msg2}`);
    expect(reworkItem.text).toContain(String(verId));
    expect(reworkItem.text).toContain("build-and-tests");
    expect(reworkItem.text).toContain(
      "AssertionError: expected multiply(2, 3) to equal 6, received 5",
    );
    expect(reworkItem.text).toContain("sha256:digest-failed-attempt-1");

    // Verify loadDecisionSessionContext includes rework feedback AND keeps
    // unattributed LegacyObservation & foreign Execution entries strictly isolated!
    const foreignUnattributedEntry: SessionEntryRecord = {
      sessionId,
      sequence: 1,
      entryKind: "Observation",
      createdAt: "2026-12-19T00:00:10.000Z",
      payload: {
        kind: "legacy_work_noise",
        observation: { text: "SECRET_FOREIGN_WORK_OBSERVATION" },
      },
    };
    const priorAttemptEntry: SessionEntryRecord = {
      sessionId,
      sequence: 2,
      entryKind: "Observation",
      createdAt: "2026-12-19T00:02:30.000Z",
      source: {
        kind: "AgentLoopAction",
        ref: `observation_${exe2Attempt1}_1`,
        contentHash: "a".repeat(64),
      },
      payload: {
        _tag: "ToolResult",
        callRef: "call_old",
        toolName: "read",
        status: "Succeeded",
        outputText: "PRIOR_ATTEMPT_INTERNAL_TOOL_RESULT",
      },
    };
    expect(
      belongsToConversationExecution(foreignUnattributedEntry, exe2Attempt2),
    ).toBe(false);
    expect(
      belongsToConversationExecution(priorAttemptEntry, exe2Attempt2),
    ).toBe(false);

    const sessionRes = await Effect.runPromise(
      loadDecisionSessionContext(
        {
          input: {
            execution: currentExecution as never,
            agentExecutionState: {} as never,
          },
          tx,
          sessions: {
            supportsTypedTimeline: () => Effect.succeed(true),
            findById: () =>
              Effect.succeed(
                Option.some({
                  sessionId,
                  workspaceId,
                  contextEpoch: parse(ContextEpochNumber)(0),
                }),
              ),
          } as never,
          now: () => Effect.succeed("2026-12-19T00:05:00.000Z"),
        },
        {
          ...convRes,
          turn: 1,
          repairAttempt: 0,
          providerTurnId: turnId,
          loopStep: undefined,
          controlBasis: {
            workspaceId,
            policyRevision: 0,
            sandboxProfile: "WorkspaceWrite",
            networkMode: "Disabled",
          } as never,
          currentBindingFingerprint: "fp-test",
          providerNativeSupported: false,
          reasoningProjectionBinding: undefined as never,
          loadReasoningAttachmentBlobs: () => Effect.succeed(new Map()),
          readExecutionTimeline: () =>
            Effect.succeed([foreignUnattributedEntry, priorAttemptEntry]),
        },
      ),
    );

    expect(sessionRes._tag).toBe("Ready");
    if (sessionRes._tag !== "Ready") return;

    const serialized = JSON.stringify(sessionRes.inputItems);
    expect(serialized).toContain("build-and-tests");
    expect(serialized).toContain("expected multiply(2, 3) to equal 6");
    expect(serialized).not.toContain("SECRET_FOREIGN_WORK_OBSERVATION");
    expect(serialized).not.toContain("PRIOR_ATTEMPT_INTERNAL_TOOL_RESULT");

    // Rework item must be placed right after claimed user message and pinned (not compressible).
    const reworkIdx = sessionRes.inputItems.findIndex(
      (item) =>
        item._tag === "ContextUpdate" &&
        item.sourceRef === `delivery-gate-rework:${msg2}`,
    );
    expect(reworkIdx).toBe(sessionRes.inputItems.length - 1);
    expect(
      sessionRes.historyContext.compressibleInputItemIndexes,
    ).not.toContain(reworkIdx);

    // Prefix stability check across Turn 0 and Turn 1 with workspaceContextItems!
    const wsItem = {
      _tag: "ContextUpdate" as const,
      sourceRef: `workspace-placement:${workspaceId}`,
      revision: 1,
      updateKind: "Full" as const,
      text: "ws-placement",
    };
    const mergedTurn0 = mergeWorkspaceContextInputItems({
      inputItems: sessionRes.inputItems,
      workspaceContextItems: [wsItem],
      compressibleInputItemIndexes:
        sessionRes.historyContext.compressibleInputItemIndexes,
    });
    const mergedTurn1 = mergeWorkspaceContextInputItems({
      inputItems: [
        ...sessionRes.inputItems,
        {
          _tag: "ToolCall" as const,
          callRef: "call_1",
          toolName: "read",
          argumentsJson: "{}",
        },
        {
          _tag: "ToolResult" as const,
          callRef: "call_1",
          toolName: "read",
          status: "Succeeded" as const,
          observationRef: "obs_1",
          artifactRefs: [],
          outputText: "ok",
          truncated: false,
        },
      ],
      workspaceContextItems: [wsItem],
      compressibleInputItemIndexes:
        sessionRes.historyContext.compressibleInputItemIndexes,
    });
    expect(
      mergedTurn1.inputItems.slice(0, mergedTurn0.inputItems.length),
    ).toEqual(mergedTurn0.inputItems);
  });

  it("does not leak prior Answered job DeliveryGateRework feedback into a subsequent HumanMessage", async () => {
    const currentExecution = makeExecution(exe3, msg3, false, 0);
    const failedVer = makeFailedVerification();
    const serviceLayer = Layer.mergeAll(
      Layer.succeed(HumanMessageStore, {
        listForWorkspace: () =>
          Effect.succeed([
            {
              messageId: msg2,
              projectId,
              rootWorkspaceId: workspaceId,
              bodyRef: "Implement multiply()",
              createdAt: "2026-12-19T00:02:00.000Z",
              deliveryStatus: "Accepted",
            },
            {
              messageId: msg3,
              projectId,
              rootWorkspaceId: workspaceId,
              bodyRef: "Now add divide()",
              createdAt: "2026-12-19T00:10:00.000Z",
              deliveryStatus: "Accepted",
            },
          ]),
      } as never),
      Layer.succeed(ConversationResponseJobStore, {
        listForWorkspace: () =>
          Effect.succeed([
            {
              messageId: msg2,
              projectId,
              rootWorkspaceId: workspaceId,
              revision: 4,
              state: {
                _tag: "Answered",
                executionId: exe2Attempt2,
                responseBody: "Implemented multiply() and all tests pass.",
              },
              nextAttemptNo: 3,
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
          if (messageId === msg2) {
            return Effect.succeed([
              {
                messageId: msg2,
                attemptNo: 1,
                executionId: exe2Attempt1,
                settledAt: "2026-12-19T00:03:00.000Z",
                settlementKind: "DeliveryGateRework",
                failureClass: null,
                failureFingerprint: `delivery-gate-fail:${verId}`,
                retryDecision: {
                  _tag: "RetryAt",
                  nextEligibleAt: "2026-12-19T00:03:00.000Z",
                },
              },
              {
                messageId: msg2,
                attemptNo: 2,
                executionId: exe2Attempt2,
                settledAt: "2026-12-19T00:05:00.000Z",
                settlementKind: "Completed",
                failureClass: null,
                failureFingerprint: null,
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
              failureClass: null,
              failureFingerprint: null,
              retryDecision: null,
            },
          ]);
        },
      } as never),
      Layer.succeed(ExecutionRepository, {
        findById: (id: ExecutionId) =>
          id === exe2Attempt2
            ? Effect.succeed(
                Option.some(makeExecution(exe2Attempt2, msg2, true, 2)),
              )
            : Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(VerificationRepository, {
        findById: () => Effect.succeed(Option.some(failedVer)),
      } as never),
    );

    const convRes = await Effect.runPromise(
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
            options: {},
            failure: {} as never,
            now: () => Effect.succeed("2026-12-19T00:11:00.000Z"),
          },
          {
            turn: 1,
            loopStep: undefined,
            currentBindingFingerprint: "fp-test",
            providerNativeSupported: false,
            compactionDependencies: {} as never,
            readExecutionTimeline: () => Effect.succeed([]),
            proposeSettlement: () => Effect.die("unused"),
          },
        ),
        serviceLayer,
      ),
    );

    expect(convRes._tag).toBe("Ready");
    if (convRes._tag !== "Ready") return;
    expect(convRes.deliveryGateReworkItems).toEqual([]);
  });
});

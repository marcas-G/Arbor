import { makeControlToolRegistry } from "@arbor/agent-runtime";
import {
  CommandId,
  type Execution,
  ExecutionId,
  MessageId,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  providerTurnInferenceId,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  ToolInvocationId,
  VerificationId,
  W2W_ESCALATION_CATEGORIES,
  type Work,
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
  workspaceEpisodeExecution,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { assignWorkHandler } from "../src/runtime/control-actions/assign-work.js";
import {
  cancelChildWorkHandler,
  guideChildHandler,
  reviewDeliveryHandler,
} from "../src/runtime/control-actions/w2w.js";
import { escalateHandler } from "../src/runtime/control-actions/w2w-escalate.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789c1");
const parentId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789c1");
const childId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789c2");
const parentWorkId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789c1");
const childWorkId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789c2");
const verificationId = parse(VerificationId)(
  "ver_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789c1",
);
const approvalId = "cap_018f2b3c-4d5e-7abc-8def-0123456789c1";
interface CapturedGatewayCommand {
  readonly commandType: string;
  readonly commandId: string;
  readonly payload: Record<string, unknown>;
}
const now = "2026-12-03T12:00:00.000Z";

const dummyHandler = (action: string) => ({
  action: action as never,
  handle: () =>
    Effect.succeed({
      _tag: "Observation" as const,
      source: "Runtime" as const,
      observation: { text: "ok", truncated: false },
    }),
});

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
  currentWorkId: WorkId | null = null,
): Workspace => ({
  workspaceId,
  projectId,
  parentWorkspaceId,
  name: workspaceId === childId ? "child-ws" : "parent-ws",
  responsibilityDefinition: {
    purpose: "scoped work",
    ownedResponsibilities: ["module"],
    obligations: [],
    includes: [],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(ResponsibilityRevision)(0),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
    addresses: [{ _tag: "FileTree", path: "/repo" }],
  },
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(workspaceId),
  primarySessionId: parse(SessionId)(
    "ses_018f2b3c-4d5e-7abc-8def-0123456789c1",
  ),
  currentWorkId,
  lifecycle: "Active",
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
});

const makeChildWork = (revision = 2): Work => ({
  workId: childWorkId,
  projectId,
  workspaceId: childId,
  objective: "build auth module",
  why: "user login flow",
  constraints: ["stay in src/auth"],
  completionExpectation: "tests pass",
  verificationMission: {
    goal: "verify auth",
    criteria: [
      { criterionId: "c1", requirement: "auth tests pass", required: true },
    ],
    riskRequirements: [],
  },
  provenance: { predecessorWorkId: parentWorkId, reason: "delegated" },
  lifecycle: "Open",
  revision: parse(WorkRevision)(revision),
});

const makeInvocation = (toolName: string, input: Record<string, unknown>) => ({
  toolInvocationId: parse(ToolInvocationId)(
    "tin_018f2b3c-4d5e-7abc-8def-0123456789c1",
  ),
  providerTurnId: providerTurnInferenceId(executionId, 0),
  outputPosition: 1,
  callRef: "call_1",
  toolName,
  argumentsJson: JSON.stringify(input),
});

const makeParentExecution = (
  episode:
    | {
        readonly _tag: "InboxEpisode";
        readonly entryKey: string;
        readonly inputKind: "Message";
      }
    | {
        readonly _tag: "ConversationResponseEpisode";
        readonly responseId: string;
        readonly messageId: MessageId;
      }
    | {
        readonly _tag: "WorkEpisode";
        readonly workId: WorkId;
        readonly targetWorkRevision: WorkRevision;
      } = {
    _tag: "InboxEpisode",
    entryKey: "msg:1",
    inputKind: "Message",
  },
  workspaceId: WorkspaceId = parentId,
): Execution => ({
  projectId,
  workspaceId,
  executionId,
  sessionId: parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789c1"),
  admittedAt: now,
  binding: workspaceEpisodeExecution(workspaceId, episode as never),
  stopRequestedAt: null,
  state: { status: "Active", settlement: null },
});

const parentContext = {
  _tag: "External" as const,
  principal: parse(Principal)(`workspace:${parentId}`),
};

const childContext = {
  _tag: "External" as const,
  principal: parse(Principal)(`workspace:${childId}`),
};

const tx = {
  transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
    eff.pipe(Effect.provideService(TransactionScope, { session: {} as never })),
};

const clock = {
  now: () => Effect.succeed(now),
  timestamp: () => Effect.succeed(Date.parse(now)),
};

describe("W2W control tool catalog and decoder", () => {
  it("decodes W2W tools (guide_child, review_delivery, cancel_child_work, escalate) and preserves legacy decoders read-only", async () => {
    const registry = makeControlToolRegistry([
      dummyHandler("GuideChild"),
      dummyHandler("ReviewDelivery"),
      dummyHandler("CancelChildWork"),
      dummyHandler("Escalate"),
      dummyHandler("SendMessage"),
      dummyHandler("AcceptResult"),
      dummyHandler("ResolveWorkBlocker"),
      dummyHandler("DeclareDependency"),
      dummyHandler("ProduceDeliverable"),
      dummyHandler("Deliver"),
    ]);

    const guide = await Effect.runPromise(
      registry.decode(
        makeInvocation("guide_child", {
          targetWorkspaceRef: childId,
          mode: "ReplyOrGuidance",
          guidance: "Use strict TS",
        }),
      ),
    );
    expect(guide.action).toMatchObject({
      _tag: "GuideChild",
      mode: "ReplyOrGuidance",
      guidance: "Use strict TS",
    });

    const rework = await Effect.runPromise(
      registry.decode(
        makeInvocation("review_delivery", {
          resultRef: "rref_018f2b3c-4d5e-7abc-8def-0123456789c1",
          decision: "Rework",
          feedback: "Handle 401 expiry",
        }),
      ),
    );
    expect(rework.action).toEqual({
      _tag: "ReviewDelivery",
      resultRef: "rref_018f2b3c-4d5e-7abc-8def-0123456789c1",
      decision: "Rework",
      feedback: "Handle 401 expiry",
    });

    const cancel = await Effect.runPromise(
      registry.decode(
        makeInvocation("cancel_child_work", {
          targetWorkspaceRef: childId,
          reason: "No longer needed",
          retireWorkspace: true,
        }),
      ),
    );
    expect(cancel.action).toMatchObject({
      _tag: "CancelChildWork",
      reason: "No longer needed",
      retireWorkspace: true,
    });

    for (const category of W2W_ESCALATION_CATEGORIES) {
      const esc = await Effect.runPromise(
        registry.decode(
          makeInvocation("escalate", {
            category,
            summary: `Blocked on ${category}`,
            triedSummary: "Tried local fix twice",
          }),
        ),
      );
      expect(esc.action).toMatchObject({
        _tag: "Escalate",
        category,
      });
    }

    const legacySend = await Effect.runPromise(
      registry.decode(
        makeInvocation("send_message", {
          recipientWorkspaceId: parentId,
          kind: "DecisionRequest",
          body: "legacy",
        }),
      ),
    );
    expect(legacySend.action._tag).toBe("SendMessage");

    const legacyResolve = await Effect.runPromise(
      registry.decode(
        makeInvocation("resolve_work_blocker", {
          resolutions: [
            {
              blockerId: "a".repeat(64),
              successfulActionRefs: ["act_1"],
            },
          ],
        }),
      ),
    );
    expect(legacyResolve.action._tag).toBe("ResolveWorkBlocker");
  });
});

describe("W2W control action handlers", () => {
  it("guideChildHandler steers direct child and returns structured W2W error on non-child", async () => {
    const executed: Array<{ commandType: string; payload: unknown }> = [];
    const childWs = makeWorkspace(childId, parentId, childWorkId);
    const childWork = makeChildWork(2);

    const handler = guideChildHandler({
      gateway: {
        execute: (cmd: CapturedGatewayCommand) =>
          Effect.sync(() => {
            executed.push({
              commandType: cmd.commandType,
              payload: cmd.payload,
            });
            return {
              resolution: {
                _tag: "Committed" as const,
                result: {
                  workId: childWorkId,
                  workspaceId: childId,
                  lifecycle: "Open" as const,
                  fromRevision: parse(WorkRevision)(2),
                  toRevision: parse(WorkRevision)(2),
                  severity: "Normal" as const,
                },
              },
            };
          }),
      } as never,
      placement: {
        resolveChildRef: (_parent: WorkspaceId, ref: string) =>
          Effect.succeed(
            ref === childId
              ? Option.some({
                  targetWorkspaceId: childId,
                  targetName: "child-ws",
                  matchKind: "id" as const,
                })
              : Option.none(),
          ),
      } as never,
      works: {
        findById: () => Effect.succeed(Option.some(childWork)),
        listByWorkspace: () => Effect.succeed([childWork]),
      },
      workspaces: {
        findById: () => Effect.succeed(Option.some(childWs)),
        retireIfRevision: () => Effect.succeed(true),
        hasOpenWork: () => Effect.succeed(false),
        countActiveChildren: () => Effect.succeed(0),
      },
      blobs: { put: () => Effect.succeed("blob:sha256:0" as never) },
      clock,
      tx: tx as never,
    });

    const okOutcome = await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "GuideChild",
          targetWorkspaceRef: childId,
          mode: "ReplyOrGuidance",
          guidance: "Use bcrypt",
        },
        invocation: makeInvocation("guide_child", {}),
        execution: makeParentExecution(),
        context: parentContext,
      } as never),
    );
    expect(okOutcome._tag).toBe("Observation");
    expect(executed).toHaveLength(1);
    expect(executed[0]?.commandType).toBe("SteerWork");

    const errOutcome = await Effect.runPromise(
      Effect.result(
        handler.handle({
          action: {
            _tag: "GuideChild",
            targetWorkspaceRef: "foreign-ws",
            mode: "ReplyOrGuidance",
            guidance: "Use bcrypt",
          },
          invocation: makeInvocation("guide_child", {}),
          execution: makeParentExecution(),
          context: parentContext,
        } as never),
      ),
    );
    expect(errOutcome._tag).toBe("Failure");
    if (errOutcome._tag === "Failure") {
      expect(JSON.stringify(errOutcome.failure)).toContain(
        "[W2W:NotDirectParentChildEdge]",
      );
    }
  });

  it("reviewDeliveryHandler handles Accept via AcceptWorkOutcome and Rework via ContractAmendment advancing WorkRevision", async () => {
    const executed: Array<{
      commandType: string;
      payload: Record<string, unknown>;
    }> = [];
    let waitedCleared = 0;
    let schedulerWoken = 0;
    const childWork = makeChildWork(2);

    const handler = reviewDeliveryHandler({
      gateway: {
        execute: (cmd: CapturedGatewayCommand) =>
          Effect.sync(() => {
            executed.push({
              commandType: cmd.commandType,
              payload: cmd.payload,
            });
            return {
              resolution: {
                _tag: "Committed" as const,
                result:
                  cmd.commandType === "SteerWork"
                    ? {
                        workId: childWorkId,
                        workspaceId: childId,
                        lifecycle: "Open",
                        fromRevision: parse(WorkRevision)(2),
                        toRevision: parse(WorkRevision)(3),
                        severity: "Normal",
                      }
                    : {},
              },
            };
          }),
      } as never,
      placement: {
        resolveResultRef: () =>
          Effect.succeed(
            Option.some({
              childWorkspaceId: childId,
              workId: childWorkId,
              workRevision: parse(WorkRevision)(2),
              verificationId,
              outOfScopePaths: [],
            }),
          ),
      } as never,
      works: {
        findById: () => Effect.succeed(Option.some(childWork)),
        listByWorkspace: () => Effect.succeed([childWork]),
      },
      workspaces: {
        findById: () =>
          Effect.succeed(Option.some(makeWorkspace(childId, parentId, null))),
        retireIfRevision: () => Effect.succeed(true),
        hasOpenWork: () => Effect.succeed(false),
        countActiveChildren: () => Effect.succeed(0),
      },
      blobs: { put: () => Effect.succeed("blob:sha256:0" as never) },
      waits: {
        findByWork: () => Effect.succeed(Option.none()),
        clear: () =>
          Effect.sync(() => {
            waitedCleared += 1;
          }),
      },
      inbox: {
        listUnconsumed: () => Effect.succeed([]),
        currentSequence: () => Effect.succeed(5),
      },
      scheduler: {
        reevaluate: () =>
          Effect.sync(() => {
            schedulerWoken += 1;
          }).pipe(Effect.as({ _tag: "Idle" as const })),
      },
      clock,
      tx: tx as never,
    });

    const acceptOutcome = await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "ReviewDelivery",
          resultRef: `res:${verificationId}:2`,
          decision: "Accept",
        },
        invocation: makeInvocation("review_delivery", {}),
        execution: makeParentExecution(),
        context: parentContext,
      } as never),
    );
    expect(acceptOutcome._tag).toBe("Observation");
    expect(executed[0]?.commandType).toBe("AcceptWorkOutcome");

    const reworkOutcome = await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "ReviewDelivery",
          resultRef: `res:${verificationId}:2`,
          decision: "Rework",
          feedback: "Handle token expiry cleanly",
        },
        invocation: makeInvocation("review_delivery", {}),
        execution: makeParentExecution(),
        context: parentContext,
      } as never),
    );
    expect(reworkOutcome._tag).toBe("Observation");
    expect(executed[1]?.commandType).toBe("SteerWork");
    const reworkSteer = executed[1]?.payload?.steer as
      | {
          readonly operation?: {
            readonly kind?: string;
            readonly amendment?: {
              readonly constraints?: ReadonlyArray<string>;
            };
          };
        }
      | undefined;
    expect(reworkSteer?.operation?.kind).toBe("ContractAmendment");
    expect(reworkSteer?.operation?.amendment?.constraints).toContain(
      "[Parent Rework Feedback] Handle token expiry cleanly",
    );
    expect(waitedCleared).toBeGreaterThanOrEqual(1);
    expect(schedulerWoken).toBeGreaterThanOrEqual(1);
  });

  it("cancelChildWorkHandler cancels child Work and optionally retires empty child Workspace", async () => {
    const childWs = makeWorkspace(childId, parentId, null);
    const childWork = makeChildWork(2);
    let retiredCalled = false;
    const executed: Array<{ commandType: string }> = [];

    const handler = cancelChildWorkHandler({
      gateway: {
        execute: (cmd: CapturedGatewayCommand) =>
          Effect.sync(() => {
            executed.push({ commandType: cmd.commandType });
            return {
              resolution: {
                _tag: "Committed" as const,
                result: {
                  workId: childWorkId,
                  workspaceId: childId,
                  lifecycle: "Cancelled",
                  revision: parse(WorkRevision)(2),
                  clearedCurrentWork: true,
                },
              },
            };
          }),
      } as never,
      placement: {
        resolveChildRef: () =>
          Effect.succeed(
            Option.some({
              targetWorkspaceId: childId,
              targetName: "child-ws",
              matchKind: "id" as const,
            }),
          ),
      } as never,
      works: {
        findById: () => Effect.succeed(Option.some(childWork)),
        listByWorkspace: () => Effect.succeed([childWork]),
      },
      workspaces: {
        findById: () => Effect.succeed(Option.some(childWs)),
        retireIfRevision: () =>
          Effect.sync(() => {
            retiredCalled = true;
            return true;
          }),
        hasOpenWork: () => Effect.succeed(false),
        countActiveChildren: () => Effect.succeed(0),
      },
      blobs: { put: () => Effect.succeed("blob:sha256:0" as never) },
      clock,
      tx: tx as never,
    });

    const outcome = await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "CancelChildWork",
          targetWorkspaceRef: childId,
          reason: "Superseded",
          retireWorkspace: true,
        },
        invocation: makeInvocation("cancel_child_work", {}),
        execution: makeParentExecution(),
        context: parentContext,
      } as never),
    );
    expect(executed[0]?.commandType).toBe("CancelWork");
    expect(retiredCalled).toBe(true);
    expect(outcome).toMatchObject({
      _tag: "Observation",
      observation: {
        text: expect.stringContaining("retired=true"),
      },
    });
  });

  it("escalateHandler returns BlockedWorkEpisodeRequest in WorkEpisode and sends upward DecisionRequest in InboxEpisode", async () => {
    const sent: Array<{
      commandType: string;
      payload: Record<string, unknown>;
    }> = [];
    const childWs = makeWorkspace(childId, parentId, childWorkId);

    const handler = escalateHandler({
      gateway: {
        execute: (cmd: CapturedGatewayCommand) =>
          Effect.sync(() => {
            sent.push({ commandType: cmd.commandType, payload: cmd.payload });
            return {
              resolution: { _tag: "Committed" as const, result: {} },
            };
          }),
      } as never,
      workspaces: {
        findById: () => Effect.succeed(Option.some(childWs)),
      },
      blobs: { put: () => Effect.succeed("blob:sha256:esc" as never) },
      clock,
      tx: tx as never,
    });

    const workOutcome = await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "Escalate",
          category: "TrialExhausted",
          summary: "2 distinct implementations failed integration test",
          triedSummary: "Tried HMAC and RSA verifiers",
          evidenceRefs: ["tests/auth.test.ts"],
        },
        invocation: makeInvocation("escalate", {}),
        execution: makeParentExecution(
          {
            _tag: "WorkEpisode",
            workId: childWorkId,
            targetWorkRevision: parse(WorkRevision)(2),
          },
          childId,
        ),
        context: childContext,
      } as never),
    );
    expect(workOutcome).toMatchObject({
      _tag: "BlockedWorkEpisodeRequest",
      blockerCategory: "TrialExhausted",
      triedSummary: "Tried HMAC and RSA verifiers",
    });

    const inboxOutcome = await Effect.runPromise(
      handler.handle({
        action: {
          _tag: "Escalate",
          category: "NeedAuthority",
          summary: "Need Root permission expansion",
          triedSummary: "Checked child ceiling",
        },
        invocation: makeInvocation("escalate", {}),
        execution: makeParentExecution(
          {
            _tag: "InboxEpisode",
            entryKey: "child-esc:1",
            inputKind: "Message",
          },
          childId,
        ),
        context: childContext,
      } as never),
    );
    expect(inboxOutcome._tag).toBe("Observation");
    expect(sent[0]?.commandType).toBe("SendMessage");
    expect(sent[0]?.payload).toMatchObject({
      message: {
        kind: "DecisionRequest",
        recipientWorkspaceId: parentId,
      },
    });
  });

  it("assignWorkHandler accepts direct-child assign_work from both InboxEpisode and ConversationResponseEpisode", async () => {
    const childWs = makeWorkspace(childId, parentId, null);
    const parentWs = makeWorkspace(parentId, null, null);
    const capturedEvidence: Array<unknown> = [];

    const handler = assignWorkHandler({
      gateway: {
        execute: (cmd: CapturedGatewayCommand) =>
          Effect.sync(() => {
            capturedEvidence.push(cmd);
            return {
              commandId: cmd.commandId,
              resolution: {
                _tag: "Committed" as const,
                result: {
                  workId: childWorkId,
                  workspaceId: cmd.payload.workspaceId,
                  revision: parse(WorkRevision)(0),
                },
              },
            };
          }),
      } as never,
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === childId
              ? Option.some(childWs)
              : id === parentId
                ? Option.some(parentWs)
                : Option.none(),
          ),
      } as never,
      placement: {
        resolveChildRef: () =>
          Effect.succeed(
            Option.some({
              targetWorkspaceId: childId,
              targetName: "child-ws",
              matchKind: "id" as const,
            }),
          ),
      } as never,
      clock,
      tx: tx as never,
    });

    const episodes = [
      {
        _tag: "InboxEpisode" as const,
        entryKey: "msg:parent:1",
        inputKind: "Message" as const,
      },
      {
        _tag: "ConversationResponseEpisode" as const,
        responseId: "res_018f2b3c-4d5e-7abc-8def-0123456789c1",
        messageId: parse(MessageId)("msg_018f2b3c-4d5e-7abc-8def-0123456789c1"),
      },
    ];

    for (const episode of episodes) {
      const outcome = await Effect.runPromise(
        handler.handle({
          action: {
            _tag: "AssignWork",
            targetWorkspaceRef: childId,
            objective: "Implement feature X",
            why: "User requested X",
            constraints: ["Keep API backward-compatible"],
            completionExpectation: "Unit tests green",
            verificationMission: {
              goal: "Verify X",
              criteria: [
                {
                  criterionId: "c1",
                  requirement: "pnpm test passes",
                  required: true,
                },
              ],
              riskRequirements: [],
            },
            reason: "initial delegation",
          },
          invocation: makeInvocation("assign_work", {}),
          execution: makeParentExecution(episode),
          context: parentContext,
          logicalActionId: "act_1",
          assignWorkEvidence: {
            approvalId,
            commandId: parse(CommandId)(
              "cmd_018f2b3c-4d5e-7abc-8def-0123456789c9",
            ),
          } as never,
        } as never),
      );
      expect(outcome._tag).toBe("Observation");
    }

    expect(capturedEvidence).toHaveLength(2);
    expect(capturedEvidence[0]).toMatchObject({
      commandType: "AssignWork",
      assignWorkInboxChildEvidence: {
        inboxEntryKey: "msg:parent:1",
      },
    });
    expect(capturedEvidence[1]).toMatchObject({
      commandType: "AssignWork",
      assignWorkInboxChildEvidence: {
        inboxEntryKey: "conv:msg_018f2b3c-4d5e-7abc-8def-0123456789c1",
      },
    });
  });
});

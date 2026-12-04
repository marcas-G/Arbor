import {
  Actor,
  CommandId,
  ExecutionId,
  formatW2WProtocolError,
  type InboxEntry,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  resolveInboxEnvelopeKind,
  responsibilityBound,
  SessionId,
  VerificationId,
  validateW2WTreeEdge,
  type Work,
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { TransactionScope, type WorkWait } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { verifyBlockedActionRefs } from "../src/blocked-action-evidence.js";
import { makeCancelWorkHandler } from "../src/commands/cancel-work.js";
import { makeSteerWorkHandler } from "../src/commands/steer-work.js";
import { makeAuthorizeWorkspaceSandboxHandler } from "../src/commands/workspace-sandbox-authorization.js";
import { runWorkflowSignalConsumer } from "../src/workflow-signal-consumer.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1");
const rootId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a0");
const parentId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a1");
const childId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a2");
const siblingId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a3");
const grandchildId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789a4",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789a1");
const verificationId = parse(VerificationId)(
  "ver_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const commandId = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-0123456789a1");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const humanActor = parse(Actor)("user:operator");
const humanPrincipal = parse(Principal)("user:operator");
const parentActor = parse(Actor)(`workspace:${parentId}`);
const parentPrincipal = parse(Principal)(`workspace:${parentId}`);
const siblingPrincipal = parse(Principal)(`workspace:${siblingId}`);

const makeWork = (revision = 2): Work => ({
  workId,
  projectId,
  workspaceId: childId,
  objective: "implement feature",
  why: "needed for v2",
  constraints: ["no regressions"],
  completionExpectation: "tests pass",
  verificationMission: {
    goal: "verify",
    criteria: [
      { criterionId: "c1", requirement: "unit tests pass", required: true },
    ],
    riskRequirements: [],
  },
  provenance: { predecessorWorkId: null, reason: "initial" },
  lifecycle: "Open",
  revision: parse(WorkRevision)(revision),
});

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
  currentWorkId: WorkId | null = null,
): Workspace => ({
  workspaceId,
  projectId,
  parentWorkspaceId,
  name: workspaceId,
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
    addresses: [{ _tag: "FileTree", path: "/repo/child" }],
  },
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(workspaceId),
  primarySessionId: parse(SessionId)(
    "ses_018f2b3c-4d5e-7abc-8def-0123456789a2",
  ),
  currentWorkId,
  lifecycle: "Active",
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
});

const runInTx = <A, E>(effect: Effect.Effect<A, E, TransactionScope>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(TransactionScope, { session: {} as never }),
    ),
  );

describe("W2W v1 strict-tree domain helpers", () => {
  it("allows direct Parent <-> Child edges and rejects sibling/non-adjacent/self edges", () => {
    expect(
      validateW2WTreeEdge({
        senderWorkspaceId: parentId,
        recipientWorkspaceId: childId,
        senderParentWorkspaceId: rootId,
        recipientParentWorkspaceId: parentId,
      }),
    ).toEqual({ ok: true, direction: "Downward" });

    expect(
      validateW2WTreeEdge({
        senderWorkspaceId: childId,
        recipientWorkspaceId: parentId,
        senderParentWorkspaceId: parentId,
        recipientParentWorkspaceId: rootId,
      }),
    ).toEqual({ ok: true, direction: "Upward" });

    const sibling = validateW2WTreeEdge({
      senderWorkspaceId: childId,
      recipientWorkspaceId: siblingId,
      senderParentWorkspaceId: parentId,
      recipientParentWorkspaceId: parentId,
    });
    expect(sibling).toMatchObject({
      ok: false,
      error: { code: "SiblingCommunicationForbidden" },
    });

    const nonAdjacent = validateW2WTreeEdge({
      senderWorkspaceId: parentId,
      recipientWorkspaceId: grandchildId,
      senderParentWorkspaceId: rootId,
      recipientParentWorkspaceId: childId,
    });
    expect(nonAdjacent).toMatchObject({
      ok: false,
      error: { code: "NotDirectParentChildEdge" },
    });

    const self = validateW2WTreeEdge({
      senderWorkspaceId: childId,
      recipientWorkspaceId: childId,
      senderParentWorkspaceId: parentId,
      recipientParentWorkspaceId: parentId,
    });
    expect(self).toMatchObject({
      ok: false,
      error: { code: "SelfTargetForbidden" },
    });
  });

  it("formats structured W2W errors and resolves typed + legacy inbox envelope kinds", () => {
    const formatted = formatW2WProtocolError({
      code: "SiblingCommunicationForbidden",
      reason: "no direct sibling comms",
      allowedNextActions: ["escalate"],
      doNotMutate: ["allocate_workspace_sandbox"],
    });
    expect(formatted).toContain("[W2W:SiblingCommunicationForbidden]");
    expect(formatted).toContain("Allowed next actions: escalate");
    expect(formatted).toContain("Do NOT mutate: allocate_workspace_sandbox");

    expect(
      resolveInboxEnvelopeKind({
        kind: "Message",
        entryKey: "custom",
        envelopeKind: "Review",
      }),
    ).toBe("Review");
    expect(
      resolveInboxEnvelopeKind({
        kind: "Message",
        entryKey: `child-result:${verificationId}:1`,
      }),
    ).toBe("Deliver");
    expect(
      resolveInboxEnvelopeKind({
        kind: "WorkBlocked",
        entryKey: `w2w-alert:ver-unknown:${verificationId}`,
      }),
    ).toBe("Alert");
    expect(
      resolveInboxEnvelopeKind({
        kind: "WorkBlocked",
        entryKey: "blocker:1",
      }),
    ).toBe("Escalate");
  });
});

describe("W2W CancelWork command handler", () => {
  it("cancels child work for ParentWorkspace/Human and clears currentWorkId, waits, and blockers", async () => {
    const childWs = makeWorkspace(childId, parentId, workId);
    let cancelled = false;
    let clearedCurrentWork = false;
    let clearedWaits = 0;
    let supersededBlockers = 0;

    const handler = makeCancelWorkHandler({
      works: {
        findById: () => Effect.succeed(Option.some(makeWork(2))),
        cancelIfRevision: () =>
          Effect.sync(() => {
            cancelled = true;
            return true;
          }),
      },
      workspaces: {
        findById: () => Effect.succeed(Option.some(childWs)),
        clearCurrentWorkIfRevision: () =>
          Effect.sync(() => {
            clearedCurrentWork = true;
            return true;
          }),
      },
      waits: {
        clear: () =>
          Effect.sync(() => {
            clearedWaits += 1;
          }),
      },
      blockers: {
        supersede: () =>
          Effect.sync(() => {
            supersededBlockers += 1;
          }),
      },
    });

    const outcome = await runInTx(
      handler.execute(
        {
          commandType: "CancelWork",
          commandId,
          projectId,
          actor: parentActor,
          issuedAt: "2026-12-03T10:00:00.000Z",
          payload: {
            workId,
            workspaceId: childId,
            expectedWorkRevision: parse(WorkRevision)(2),
            reason: "Parent superseded child goal",
            provenance: {
              source: "ParentWorkspace",
              parentWorkspaceId: parentId,
            },
          },
          resolvedAuthority: {
            _tag: "CancelWorkAuthority",
            principal: parentPrincipal,
            commandId,
            semanticRequestFingerprint: "f".repeat(64) as never,
            projectId,
            targetWorkspaceId: childId,
            workId,
          },
        },
        { _tag: "External", principal: parentPrincipal },
      ),
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.result).toMatchObject({
        workId,
        workspaceId: childId,
        lifecycle: "Cancelled",
        clearedCurrentWork: true,
      });
      expect(outcome.value.events.map((e) => e.eventType)).toContain(
        "WorkCancelled",
      );
    }
    expect(cancelled).toBe(true);
    expect(clearedCurrentWork).toBe(true);
    expect(clearedWaits).toBe(1);
    expect(supersededBlockers).toBe(1);
  });

  it("rejects non-parent / sibling principals attempting CancelWork", async () => {
    const childWs = makeWorkspace(childId, parentId, workId);
    const handler = makeCancelWorkHandler({
      works: {
        findById: () => Effect.succeed(Option.some(makeWork(2))),
        cancelIfRevision: () => Effect.die(new Error("must not cancel")),
      },
      workspaces: {
        findById: () => Effect.succeed(Option.some(childWs)),
        clearCurrentWorkIfRevision: () => Effect.succeed(false),
      },
    });

    const outcome = await runInTx(
      handler.execute(
        {
          commandType: "CancelWork",
          commandId,
          projectId,
          actor: parse(Actor)(`workspace:${siblingId}`),
          issuedAt: "2026-12-03T10:00:00.000Z",
          payload: {
            workId,
            workspaceId: childId,
            expectedWorkRevision: parse(WorkRevision)(2),
            reason: "Sibling interference",
            provenance: {
              source: "ParentWorkspace",
              parentWorkspaceId: siblingId,
            },
          },
          resolvedAuthority: {
            _tag: "CancelWorkAuthority",
            principal: siblingPrincipal,
            commandId,
            semanticRequestFingerprint: "f".repeat(64) as never,
            projectId,
            targetWorkspaceId: childId,
            workId,
          },
        },
        { _tag: "External", principal: siblingPrincipal },
      ),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error._tag).toBe("AuthorityDenied");
    }
  });
});

describe("W2W SteerWork parent guidance, rework amendment, and sequenced inbox", () => {
  it("syncs child baseline and supersedes open blockers on ParentWorkspace DirectionGuidance while preserving BE-P1-04 for HumanInput", async () => {
    const parentWs = makeWorkspace(parentId, rootId, null);
    const childWs = makeWorkspace(childId, parentId, workId);
    const work = makeWork(2);

    let baselineSyncedCount = 0;
    let supersededCalls = 0;
    const sequencedEntries: Array<InboxEntry> = [];

    const makeDeps = (openBlocker: boolean) => ({
      works: {
        findById: () => Effect.succeed(Option.some(work)),
        refineIfRevision: () => Effect.succeed(false),
        replaceContractIfRevision: () => Effect.succeed(false),
      },
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === childId
              ? Option.some(childWs)
              : id === parentId
                ? Option.some(parentWs)
                : Option.none(),
          ),
      },
      revisions: { append: () => Effect.void },
      blockers: {
        listByWorkRevision: () =>
          Effect.succeed(
            openBlocker
              ? [
                  {
                    blockerId: "blk_1" as never,
                    workId,
                    workRevision: work.revision,
                    category: "NeedDecision" as const,
                    summary: "needs parent decision",
                    state: "Open" as const,
                    createdAt: "2026-12-03T09:00:00.000Z",
                    updatedAt: "2026-12-03T09:00:00.000Z",
                    resolvedAt: null,
                  } as never,
                ]
              : [],
          ),
        supersede: () =>
          Effect.sync(() => {
            supersededCalls += 1;
          }),
      },
      isolationSynchronizer: {
        syncFromParent: () =>
          Effect.sync(() => {
            baselineSyncedCount += 1;
          }),
      } as never,
      inbox: {
        admitUpsert: () =>
          Effect.die(new Error("expected admitUpsertSequenced")),
        admitUpsertSequenced: (entry: InboxEntry) =>
          Effect.sync(() => {
            sequencedEntries.push(entry);
            return 1;
          }),
      },
    });

    const parentHandler = makeSteerWorkHandler(makeDeps(true));
    const parentOutcome = await runInTx(
      parentHandler.execute(
        {
          commandType: "SteerWork",
          commandId,
          projectId,
          actor: parentActor,
          issuedAt: "2026-12-03T10:00:00.000Z",
          payload: {
            workId,
            workspaceId: childId,
            expectedWorkRevision: work.revision,
            provenance: {
              source: "ParentWorkspace",
              parentWorkspaceId: parentId,
            },
            steer: {
              severity: "Normal",
              operation: {
                kind: "DirectionGuidance",
                guidance: "Proceed with option A",
              },
            },
          },
          resolvedAuthority: {
            _tag: "SteerWorkAuthority",
            principal: parentPrincipal,
            commandId,
            semanticRequestFingerprint: "f".repeat(64) as never,
            projectId,
            targetWorkspaceId: childId,
            workId,
          },
        },
        { _tag: "External", principal: parentPrincipal },
      ),
    );

    expect(parentOutcome.ok).toBe(true);
    if (parentOutcome.ok) {
      expect(parentOutcome.value.result.fromRevision).toBe(2);
      expect(parentOutcome.value.result.toRevision).toBe(2);
      expect(parentOutcome.value.events.map((e) => e.eventType)).toContain(
        "WorkBlockerSuperseded",
      );
    }
    expect(baselineSyncedCount).toBe(1);
    expect(supersededCalls).toBe(1);
    expect(sequencedEntries[0]?.envelopeKind).toBe("Guide");

    // Human DirectionGuidance preserves BE-P1-04 (does NOT supersede open blockers)
    const humanHandler = makeSteerWorkHandler(makeDeps(true));
    const humanOutcome = await runInTx(
      humanHandler.execute(
        {
          commandType: "SteerWork",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-12-03T10:01:00.000Z",
          payload: {
            workId,
            workspaceId: childId,
            expectedWorkRevision: work.revision,
            provenance: { source: "HumanInput" },
            steer: {
              severity: "Normal",
              operation: {
                kind: "DirectionGuidance",
                guidance: "human note",
              },
            },
          },
          resolvedAuthority: {
            _tag: "SteerWorkAuthority",
            principal: humanPrincipal,
            commandId,
            semanticRequestFingerprint: "f".repeat(64) as never,
            projectId,
            targetWorkspaceId: childId,
            workId,
          },
        },
        { _tag: "External", principal: humanPrincipal },
      ),
    );
    expect(humanOutcome.ok).toBe(true);
    expect(supersededCalls).toBe(1);
  });

  it("advances WorkRevision and emits envelopeKind Review on Parent ContractAmendment even without blockers dependency", async () => {
    const work = makeWork(2);
    const sequencedEntries: Array<InboxEntry> = [];
    let appendedRevision = 0;

    const handler = makeSteerWorkHandler({
      works: {
        findById: () => Effect.succeed(Option.some(work)),
        refineIfRevision: () => Effect.succeed(false),
        replaceContractIfRevision: () => Effect.succeed(true),
      },
      workspaces: {
        findById: () =>
          Effect.succeed(Option.some(makeWorkspace(childId, parentId, workId))),
      },
      revisions: {
        append: (entry) =>
          Effect.sync(() => {
            appendedRevision = entry.workRevision;
          }),
      },
      inbox: {
        admitUpsert: () =>
          Effect.die(new Error("expected admitUpsertSequenced")),
        admitUpsertSequenced: (entry) =>
          Effect.sync(() => {
            sequencedEntries.push(entry);
            return 3;
          }),
      },
    });

    const outcome = await runInTx(
      handler.execute(
        {
          commandType: "SteerWork",
          commandId,
          projectId,
          actor: parentActor,
          issuedAt: "2026-12-03T10:02:00.000Z",
          payload: {
            workId,
            workspaceId: childId,
            expectedWorkRevision: work.revision,
            provenance: {
              source: "ParentWorkspace",
              parentWorkspaceId: parentId,
            },
            steer: {
              severity: "Normal",
              operation: {
                kind: "ContractAmendment",
                amendment: {
                  objective: work.objective,
                  why: work.why,
                  constraints: [
                    ...work.constraints,
                    "[Parent Rework Feedback] Fix edge case in billing.ts",
                  ],
                  completionExpectation: work.completionExpectation,
                  verificationMission: work.verificationMission,
                },
              },
            },
          },
          resolvedAuthority: {
            _tag: "SteerWorkAuthority",
            principal: parentPrincipal,
            commandId,
            semanticRequestFingerprint: "f".repeat(64) as never,
            projectId,
            targetWorkspaceId: childId,
            workId,
          },
        },
        { _tag: "External", principal: parentPrincipal },
      ),
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.result.fromRevision).toBe(2);
      expect(outcome.value.result.toRevision).toBe(3);
      expect(outcome.value.events.map((e) => e.eventType)).toContain(
        "WorkAmended",
      );
    }
    expect(appendedRevision).toBe(3);
    expect(sequencedEntries).toHaveLength(1);
    expect(sequencedEntries[0]?.envelopeKind).toBe("Review");
    expect(sequencedEntries[0]?.summary).toContain("[Parent Rework Feedback]");
  });
});

describe("W2W workflow signal consumer Deliver & Alert + InboxAdvanced wake", () => {
  it("routes VerificationConcluded(Pass) -> Deliver and VerificationConcluded(Unknown) -> Alert with sequenced wake", async () => {
    const childWork = makeWork(2);
    const parentWs = makeWorkspace(parentId, rootId, null);
    const childWs = makeWorkspace(childId, parentId, workId);
    const admitted: Array<{
      readonly recipientWorkspaceId: WorkspaceId;
      readonly entryKey: string;
      readonly kind: string;
      readonly envelopeKind?: string;
      readonly summary: string;
    }> = [];
    let seq = 10;
    const clearedWaits: WorkId[] = [];
    const reevaluated: WorkspaceId[] = [];
    const parentWait: WorkWait = {
      workId: parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789aa"),
      waitSpec: {
        mode: "Any",
        conditions: [
          {
            _tag: "InboxAdvanced",
            workspaceId: parentId,
            observedSequence: 10,
          },
        ],
      },
      registeredAt: "t0",
      updatedAt: "t0",
    };

    const deps = {
      tx: {
        transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
          eff.pipe(
            Effect.provideService(TransactionScope, { session: {} as never }),
          ),
      },
      waits: {
        findByWork: (id: WorkId) =>
          Effect.succeed(
            id === parentWait.workId ? Option.some(parentWait) : Option.none(),
          ),
        listActive: () => Effect.succeed([]),
        clear: (id: WorkId) =>
          Effect.sync(() => {
            clearedWaits.push(id);
          }),
      },
      works: {
        findById: (id: WorkId) =>
          Effect.succeed(
            id === workId ? Option.some(childWork) : Option.none(),
          ),
        listByWorkspace: (ws: WorkspaceId) =>
          Effect.succeed(
            ws === parentId
              ? [{ workId: parentWait.workId, revision: 0 } as never]
              : [],
          ),
      },
      workspaces: {
        findById: (ws: WorkspaceId) =>
          Effect.succeed(
            ws === childId
              ? Option.some(childWs)
              : ws === parentId
                ? Option.some(parentWs)
                : Option.none(),
          ),
      },
      scheduler: {
        reevaluate: (ws: WorkspaceId) =>
          Effect.sync(() => {
            reevaluated.push(ws);
          }).pipe(Effect.as({ _tag: "Idle" as const })),
      },
      dependencies: {} as never,
      messages: {} as never,
      executions: { findById: () => Effect.succeed(Option.none()) } as never,
      inbox: {
        admitUpsert: () =>
          Effect.die(new Error("expected admitUpsertSequenced")),
        admitUpsertSequenced: (entry: (typeof admitted)[number]) =>
          Effect.sync(() => {
            admitted.push(entry);
            seq += 1;
            return seq;
          }),
        currentSequence: () => Effect.succeed(seq),
        listUnconsumed: () => Effect.succeed([]),
      },
    };

    const outcomes = await Effect.runPromise(
      runWorkflowSignalConsumer(
        [
          {
            eventId: "evt_pass" as never,
            eventType: "VerificationConcluded",
            occurredAt: "2026-12-03T10:05:00.000Z",
            payload: {
              verificationId,
              workId,
              targetWorkRevision: 2,
              verdict: "Pass",
            },
          },
          {
            eventId: "evt_unknown" as never,
            eventType: "VerificationConcluded",
            occurredAt: "2026-12-03T10:06:00.000Z",
            payload: {
              verificationId: parse(VerificationId)(
                "ver_018f2b3c-4d5e-7abc-8def-0123456789a9",
              ),
              workId,
              targetWorkRevision: 2,
              verdict: "Unknown",
            },
          },
        ],
        deps as never,
      ),
    );

    expect(outcomes).toHaveLength(2);
    expect(admitted[0]).toMatchObject({
      recipientWorkspaceId: parentId,
      envelopeKind: "Deliver",
      kind: "Message",
    });
    expect(admitted[1]).toMatchObject({
      recipientWorkspaceId: parentId,
      envelopeKind: "Alert",
      kind: "WorkBlocked",
    });
    expect(admitted[1]?.entryKey).toContain("w2w-alert:ver-unknown:");
    expect(clearedWaits).toContain(parentWait.workId);
    expect(reevaluated).toContain(parentId);
  });
});

describe("W2W AuthorizeWorkspaceSandbox expiresAt guard", () => {
  it("rejects past or invalid expiresAt timestamps", async () => {
    const childWs = makeWorkspace(childId, parentId, workId);
    const handler = makeAuthorizeWorkspaceSandboxHandler({
      workspaces: {
        findById: () => Effect.succeed(Option.some(childWs)),
      },
      executions: {
        findById: () =>
          Effect.succeed(
            Option.some({
              executionId,
              projectId,
              workspaceId: parentId,
              binding: {
                _tag: "WorkspaceExecution",
                workspaceId: parentId,
                episode: {
                  _tag: "ConversationResponseEpisode",
                  responseId: "res_1" as never,
                },
              },
              state: { status: "Active" },
            } as never),
          ),
      },
      authorizations: {
        findCurrent: () => Effect.succeed(Option.none()),
        append: () => Effect.die(new Error("must not append expired auth")),
      } as never,
      clock: {
        now: () => Effect.succeed("2026-12-03T12:00:00.000Z"),
      },
    });

    const outcome = await runInTx(
      handler.execute(
        {
          commandType: "AuthorizeWorkspaceSandbox",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-12-03T12:00:00.000Z",
          payload: {
            workspaceId: childId,
            expectedAuthorizationRevision: 0,
            expectedResourceBoundaryRevision: 0,
            expectedWorkspacePolicyRevision: 0,
            profile: "WorkspaceWrite",
            providerId: "linux-bwrap",
            networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
            expiresAt: "2026-12-03T11:59:00.000Z",
            source: { kind: "Human" },
          },
          resolvedAuthority: {
            _tag: "WorkspaceSandboxAuthorizationAuthority",
            principal: humanPrincipal,
            commandId,
            semanticRequestFingerprint: "f".repeat(64) as never,
            projectId,
            commandKind: "AuthorizeWorkspaceSandbox",
            workspaceId: childId,
            source: { kind: "Human" },
          },
        },
        { _tag: "External", principal: humanPrincipal },
      ),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toMatchObject({
        _tag: "AuthorityDenied",
      });
    }
  });
});

describe("W2W Exp3 regression guards: escalate blocked evidence & ExecutionOrigin parent steer/cancel", () => {
  it("verifyBlockedActionRefs accepts CognitiveEscalation on Control actionKind escalate", async () => {
    const turnId = "ptn_exe_018f2b3c-4d5e-7abc-8def-0123456789a1_0" as never;
    const verified = await runInTx(
      verifyBlockedActionRefs(
        {
          executionId,
          refs: [
            {
              executionId,
              providerTurnId: turnId,
              logicalStepNo: 1,
              repairAttempt: 0,
              actionIndex: 0,
              logicalActionId: "act_escalate_1",
              callRef: "call_escalate_1",
              resultRef: "cognitive:call_escalate_1",
              settlementRef: `settlement:${executionId}:call_escalate_1`,
              observationSourceRef: "obs:call_escalate_1",
              terminalDenial: {
                _tag: "CognitiveEscalation",
                category: "ContractConflict",
                triedSummary: "inspected core module",
              },
            },
          ],
        },
        {
          loopSteps: {
            find: () =>
              Effect.succeed(
                Option.some({
                  identity: { executionId, logicalStepNo: 1, repairAttempt: 0 },
                  providerTurnId: turnId,
                  manifestId: "man_1" as never,
                } as never),
              ),
            listActions: () =>
              Effect.succeed([
                {
                  identity: { executionId, logicalStepNo: 1, repairAttempt: 0 },
                  actionIndex: 0,
                  logicalActionId: "act_escalate_1",
                  callRef: "call_escalate_1",
                  routeKind: "Control",
                  actionKind: "escalate",
                  inputHash: "h".repeat(64),
                } as never,
              ]),
          },
          providerTurns: {
            findManifestByTurn: () =>
              Effect.succeed({
                manifestId: "man_1",
                manifestJson: JSON.stringify({
                  executionId,
                  providerTurnId: turnId,
                  logicalStepNo: 1,
                  repairAttempt: 0,
                  toolRoutes: [
                    {
                      name: "escalate",
                      route: "Control",
                      stableId: "core.control.escalate",
                      version: "1",
                      hash: "eh".repeat(32),
                    },
                  ],
                }),
              } as never),
          },
        },
      ),
    );
    expect(verified).toHaveLength(1);
    expect(verified[0]).toMatchObject({
      actionKind: "escalate",
      resultStatus: "CognitiveEscalation",
    });
  });

  it("SteerWork and CancelWork authorize fenced ExecutionOrigin when execution.workspaceId === parentId and reject mismatches", async () => {
    const work = makeWork(2);
    const childWs = makeWorkspace(childId, parentId, workId);
    const systemPrincipal = parse(Principal)("runtime:system");
    const execCtx = {
      _tag: "ExecutionOrigin",
      principal: systemPrincipal,
      executionId,
      fencingGeneration: 1 as never,
      workerId: "wrk_worker" as never,
      workerIncarnationId: "wi_1" as never,
    } as const;
    const makeExecLookup = (ws: WorkspaceId) => ({
      findById: () =>
        Effect.succeed(
          Option.some({
            executionId,
            projectId,
            workspaceId: ws,
            state: { status: "Active" as const, settlement: null },
          } as never),
        ),
    });

    const steerOk = await runInTx(
      makeSteerWorkHandler({
        works: {
          findById: () => Effect.succeed(Option.some(work)),
          refineIfRevision: () => Effect.succeed(false),
          replaceContractIfRevision: () => Effect.succeed(false),
        },
        workspaces: { findById: () => Effect.succeed(Option.some(childWs)) },
        executions: makeExecLookup(parentId),
        revisions: { append: () => Effect.void },
        inbox: {
          admitUpsert: () => Effect.void,
          admitUpsertSequenced: () => Effect.succeed(1),
        },
      }).execute(
        {
          commandType: "SteerWork",
          commandId,
          projectId,
          actor: parse(Actor)("runtime:system"),
          issuedAt: "2026-12-03T12:00:00.000Z",
          payload: {
            workId,
            workspaceId: childId,
            expectedWorkRevision: work.revision,
            provenance: {
              source: "ParentWorkspace",
              parentWorkspaceId: parentId,
            },
            steer: {
              severity: "Normal",
              operation: { kind: "DirectionGuidance", guidance: "proceed" },
            },
          },
          resolvedAuthority: {
            _tag: "SteerWorkAuthority",
            principal: systemPrincipal,
            commandId,
            semanticRequestFingerprint: "f".repeat(64) as never,
            projectId,
            targetWorkspaceId: childId,
            workId,
          },
        },
        execCtx,
      ),
    );
    expect(steerOk.ok).toBe(true);

    const cancelMismatch = await runInTx(
      makeCancelWorkHandler({
        works: {
          findById: () => Effect.succeed(Option.some(work)),
          cancelIfRevision: () => Effect.succeed(true),
        },
        workspaces: {
          findById: () => Effect.succeed(Option.some(childWs)),
          clearCurrentWorkIfRevision: () => Effect.succeed(true),
        },
        executions: makeExecLookup(siblingId),
      }).execute(
        {
          commandType: "CancelWork",
          commandId,
          projectId,
          actor: parse(Actor)("runtime:system"),
          issuedAt: "2026-12-03T12:00:00.000Z",
          payload: {
            workId,
            workspaceId: childId,
            expectedWorkRevision: work.revision,
            reason: "bad origin",
            provenance: {
              source: "ParentWorkspace",
              parentWorkspaceId: parentId,
            },
          },
          resolvedAuthority: {
            _tag: "CancelWorkAuthority",
            principal: systemPrincipal,
            commandId,
            semanticRequestFingerprint: "f".repeat(64) as never,
            projectId,
            targetWorkspaceId: childId,
            workId,
          },
        },
        execCtx,
      ),
    );
    expect(cancelMismatch.ok).toBe(false);
    if (!cancelMismatch.ok) {
      expect(cancelMismatch.error._tag).toBe("AuthorityDenied");
    }
  });
});

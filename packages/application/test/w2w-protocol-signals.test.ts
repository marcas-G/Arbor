import {
  Actor,
  CommandId,
  ExecutionId,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  VerificationId,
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
import { makeAcceptWorkOutcomeHandler } from "../src/commands/accept-complete.js";
import { makeCancelWorkHandler } from "../src/commands/cancel-work.js";
import { makeSteerWorkHandler } from "../src/commands/steer-work.js";
import { makeAuthorizeWorkspaceSandboxHandler } from "../src/commands/workspace-sandbox-authorization.js";
import { runWorkflowSignalConsumer } from "../src/workflow-signal-consumer.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789a1");
const rootId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a0");
const parentId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a1");
const childId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a2");
const siblingId = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789a3");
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

  it("does NOT emit Parent W2W Alert, clear work_waits, or wake producer Workspace when VerificationConcluded(Unknown) has conclusionReason Orphaned", async () => {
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
    const clearedWaits: WorkId[] = [];
    const reevaluated: WorkspaceId[] = [];
    let seq = 10;

    const deps = {
      tx: {
        transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
          eff.pipe(
            Effect.provideService(TransactionScope, { session: {} as never }),
          ),
      },
      waits: {
        findByWork: () => Effect.succeed(Option.none()),
        listActive: () =>
          Effect.succeed([
            {
              workId,
              waitSpec: {
                mode: "Any" as const,
                conditions: [
                  {
                    _tag: "VerificationChanged" as const,
                    workId,
                    targetWorkRevision: 2,
                  },
                ],
              },
              registeredAt: "2026-12-04T10:00:00.000Z",
              updatedAt: "2026-12-04T10:00:00.000Z",
            },
          ]),
        clear: (id: WorkId) =>
          Effect.sync(() => {
            clearedWaits.push(id);
          }),
      },
      works: {
        findById: () => Effect.succeed(Option.some(childWork)),
        listByWorkspace: () => Effect.succeed([childWork]),
      },
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === childId ? Option.some(childWs) : Option.some(parentWs),
          ),
      },
      scheduler: {
        reevaluate: (wsId: WorkspaceId) =>
          Effect.sync(() => {
            reevaluated.push(wsId);
            return { _tag: "Idle" as const };
          }),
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
            eventId: "evt_unknown_orphaned" as never,
            eventType: "VerificationConcluded",
            occurredAt: "2026-12-04T10:06:00.000Z",
            payload: {
              verificationId: parse(VerificationId)(
                "ver_018f2b3c-4d5e-7abc-8def-0123456789aa",
              ),
              workId,
              targetWorkRevision: 2,
              verdict: "Unknown",
              conclusionReason: "Orphaned",
            },
          },
        ],
        deps as never,
      ),
    );

    expect(outcomes).toHaveLength(1);
    expect(admitted).toEqual([]);
    expect(clearedWaits).toEqual([]);
    expect(reevaluated).toEqual([]);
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

  it("wakes recipient Workspace on Reply, Query, and Report messages with inboxSequence", async () => {
    const woke: Array<{ ws: WorkspaceId; seq: unknown }> = [];
    let currentSeq = 40;
    const kinds = ["Reply", "Query", "Report"] as const;
    for (const [idx, kind] of kinds.entries()) {
      const msgId = `msg_018f2b3c-4d5e-7abc-8def-0123456789b${idx}`;
      const res = await Effect.runPromise(
        runWorkflowSignalConsumer(
          [
            {
              eventId: `evt_msg_${idx}` as never,
              eventType: "MessageSent",
              occurredAt: "2026-12-03T12:00:00.000Z",
              payload: { messageId: msgId },
            },
          ],
          {
            tx: {
              transact: <A, E>(eff: Effect.Effect<A, E, TransactionScope>) =>
                eff.pipe(
                  Effect.provideService(TransactionScope, {
                    session: {} as never,
                  }),
                ),
            },
            messages: {
              findById: () =>
                Effect.succeed(
                  Option.some({
                    message: {
                      messageId: msgId,
                      kind,
                      recipientWorkspaceId: parentId,
                      senderWorkspaceId: childId,
                    },
                  } as never),
                ),
            },
            inbox: {
              currentSequence: () => Effect.succeed(++currentSeq),
              listUnconsumed: () => Effect.succeed([]),
            },
            waits: {
              findByWork: () => Effect.succeed(Option.none()),
              listActive: () => Effect.succeed([]),
              clear: () => Effect.void,
            },
            works: { listByWorkspace: () => Effect.succeed([]) },
            scheduler: {
              reevaluate: (ws: WorkspaceId) =>
                Effect.sync(() => {
                  woke.push({ ws, seq: currentSeq });
                }).pipe(Effect.as({ _tag: "Idle" as const })),
            },
            dependencies: {} as never,
            workspaces: {} as never,
            executions: {} as never,
          } as never,
        ),
      );
      expect(res[0]).toMatchObject({
        _tag: "Delivered",
        kind: "MessageArrived",
        workspaceId: parentId,
      });
    }
    expect(woke).toHaveLength(3);
  });

  it("invokes buildChildChangeset fallback during AcceptWorkOutcome when payload.changeset is omitted", async () => {
    const childWork = makeWork(2);
    const childWs = makeWorkspace(childId, parentId, workId);
    const mergedInputs: unknown[] = [];
    const fallbackChangeset = {
      baseSnapshotRef: "sha256:base",
      headSnapshotRef: "sha256:head",
      changedPaths: ["src/index.ts"],
      diffBlobRef: "sha256:diff",
      withinResponsibilityScope: true,
      outOfScopePaths: [],
    };
    const handler = makeAcceptWorkOutcomeHandler({
      works: {
        findById: () => Effect.succeed(Option.some(childWork)),
        completeIfRevision: () => Effect.succeed(true),
      },
      workspaces: {
        findById: () => Effect.succeed(Option.some(childWs)),
        clearCurrentWorkIfRevision: () => Effect.succeed(true),
      },
      verifications: {
        findById: () =>
          Effect.succeed(
            Option.some({
              verificationId,
              workId,
              targetWorkRevision: childWork.revision,
              state: { status: "Concluded", verdict: "Pass" },
            } as never),
          ),
      },
      acceptances: {
        findByWorkRevision: () => Effect.succeed(Option.none()),
        insert: () => Effect.void,
      },
      changesetMerge: {
        applyChangeset: (input) =>
          Effect.sync(() => {
            mergedInputs.push(input);
            return { _tag: "Merged" as const };
          }),
      },
      buildChildChangeset: () => Effect.succeed(fallbackChangeset),
    });

    const outcome = await runInTx(
      handler.execute(
        {
          commandType: "AcceptWorkOutcome",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-12-03T12:00:00.000Z",
          payload: {
            acceptanceId: "acc_018f2b3c-4d5e-7abc-8def-0123456789a1" as never,
            workId,
            targetWorkRevision: childWork.revision,
            verificationId,
          },
          resolvedAuthority: {
            _tag: "AcceptanceAuthority",
            principal: humanPrincipal,
            commandId,
            semanticRequestFingerprint: "f".repeat(64) as never,
            projectId,
            targetWorkspaceId: childId,
            workId,
            verificationId,
          },
        },
        { _tag: "External", principal: humanPrincipal },
      ),
    );
    expect(outcome.ok).toBe(true);
    expect(mergedInputs).toHaveLength(1);
    expect(mergedInputs[0]).toMatchObject({
      childWorkspaceId: childId,
      parentWorkspaceId: parentId,
      changeset: fallbackChangeset,
    });
  });
});

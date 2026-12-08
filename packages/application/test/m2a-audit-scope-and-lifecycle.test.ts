import {
  type ContextEpochNumber,
  createWorkspace,
  makeWorkspacePolicy,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkRevision,
  type Workspace,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  decodeCommandPayload,
  decodeExternalCommand,
  makeAcceptWorkOutcomeHandler,
  makeCreateChildWorkspaceHandler,
  makeResolveOutcomeUnknownActionHandler,
  makeRetireChildWorkspaceHandler,
  makeSteerWorkHandler,
  makeSubmitHumanMessageHandler,
} from "../src/index.js";
import {
  childWsId,
  commandId,
  executionId,
  grandchildWsId,
  humanActor,
  humanPrincipal,
  messageId,
  projectId,
  rootWsId,
  sessionId,
  verificationId,
  workId,
} from "./m2a-audit.support.js";

describe("M2A Audit Remediation — reasoningEffort, scope & lifecycle", () => {
  describe("R3.4: reasoningEffort codec and event persistence", () => {
    it("accepts valid reasoningEffort on SubmitHumanMessage and SteerWork and rejects invalid levels", () => {
      for (const effort of [
        "none",
        "low",
        "medium",
        "high",
        "xhigh",
      ] as const) {
        const msgDecoded = decodeExternalCommand({
          commandType: "SubmitHumanMessage",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-12-06T00:00:00.000Z",
          payload: {
            messageId,
            targetWorkspaceId: rootWsId,
            bodyRef: "hello",
            reasoningEffort: effort,
          },
        });
        expect(msgDecoded.ok).toBe(true);

        const steerDecoded = decodeCommandPayload("SteerWork", {
          workId,
          workspaceId: childWsId,
          expectedWorkRevision: 1,
          provenance: { source: "HumanInput" },
          steer: {
            severity: "Normal",
            operation: { kind: "DirectionGuidance", guidance: "use tests" },
          },
          reasoningEffort: effort,
        });
        expect(steerDecoded.ok).toBe(true);
      }

      expect(
        decodeCommandPayload("SubmitHumanMessage", {
          messageId,
          targetWorkspaceId: rootWsId,
          bodyRef: "hello",
          reasoningEffort: "turbo",
        }).ok,
      ).toBe(false);

      expect(
        decodeCommandPayload("SteerWork", {
          workId,
          workspaceId: childWsId,
          expectedWorkRevision: 1,
          provenance: { source: "HumanInput" },
          steer: {
            severity: "Normal",
            operation: { kind: "DirectionGuidance", guidance: "use tests" },
          },
          reasoningEffort: "max",
        }).ok,
      ).toBe(false);
    });

    it("persists reasoningEffort in HumanMessageSubmitted and WorkSteered/WorkAmended events", async () => {
      const submitHandler = makeSubmitHumanMessageHandler({
        messages: {
          insertPending: () => Effect.void,
          findById: () => Effect.succeed(Option.none()),
        },
        responseJobs: { insert: () => Effect.void },
        inbox: { admitUpsert: () => Effect.void },
        rootWorkspaceOf: () => Effect.succeed(rootWsId),
      });
      const steerHandler = makeSteerWorkHandler({
        works: {
          findById: () =>
            Effect.succeed(
              Option.some({
                workId,
                projectId,
                workspaceId: childWsId,
                objective: "obj",
                why: "why",
                constraints: [],
                completionExpectation: "done",
                verificationMission: {
                  goal: "verify",
                  criteria: [
                    { criterionId: "c1", requirement: "pass", required: true },
                  ],
                  riskRequirements: [],
                },
                provenance: { predecessorWorkId: null, reason: "init" },
                lifecycle: "Open",
                revision: parse(WorkRevision)(1),
              }),
            ),
          refineIfRevision: () => Effect.void,
          replaceContractIfRevision: () => Effect.void,
        },
        revisions: { append: () => Effect.void },
        inbox: { admitUpsert: () => Effect.void },
      });

      const msgWithEffort = await Effect.runPromise(
        submitHandler
          .execute(
            {
              commandType: "SubmitHumanMessage",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                messageId,
                targetWorkspaceId: rootWsId,
                bodyRef: "analyze",
                reasoningEffort: "high",
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(msgWithEffort.ok).toBe(true);
      if (msgWithEffort.ok) {
        expect(msgWithEffort.value.events[0]?.payload).toEqual({
          messageId,
          rootWorkspaceId: rootWsId,
          humanPrincipal,
          bodyRef: "analyze",
          reasoningEffort: "high",
        });
      }

      const steerWithEffort = await Effect.runPromise(
        steerHandler
          .execute(
            {
              commandType: "SteerWork",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                workId,
                workspaceId: childWsId,
                expectedWorkRevision: parse(WorkRevision)(1),
                provenance: { source: "HumanInput" },
                steer: {
                  severity: "Normal",
                  operation: { kind: "DirectionGuidance", guidance: "deeper" },
                },
                reasoningEffort: "xhigh",
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(steerWithEffort.ok).toBe(true);
      if (steerWithEffort.ok) {
        expect(steerWithEffort.value.events[0]?.eventType).toBe("WorkSteered");
        expect(steerWithEffort.value.events[0]?.payload).toMatchObject({
          workId,
          reasoningEffort: "xhigh",
        });
      }
    });
  });

  describe("R6.5: Domain state machine and authority ceiling fixes", () => {
    it("enforces parent responsibilityScope ceiling in CreateChildWorkspace and queries real dependencies/claims in RetireChildWorkspace", async () => {
      const restrictedParent = createWorkspace({
        workspaceId: rootWsId,
        projectId,
        parentWorkspaceId: null,
        name: "restricted-parent",
        responsibilityDefinition: {
          purpose: "auth",
          ownedResponsibilities: [],
          obligations: [],
          includes: ["src/auth"],
          excludes: [],
          interfaces: [],
        },
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceBoundary: {
          basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
          addresses: [{ _tag: "FileTree", path: "/repo" }],
        },
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: responsibilityBound(rootWsId),
        primarySessionId: sessionId,
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
        responsibilityScope: { allowedWriteGlobs: ["src/auth", "src/auth/**"] },
      });
      const created: Workspace[] = [];
      const createHandler = makeCreateChildWorkspaceHandler({
        workspaces: {
          findById: () => Effect.succeed(Option.some(restrictedParent)),
          create: (ws: Workspace) =>
            Effect.sync(() => {
              created.push(ws);
            }),
        } as never,
        sessions: { create: () => Effect.void } as never,
      });

      const basePayload = {
        parentWorkspaceId: rootWsId,
        workspaceId: childWsId,
        primarySession: {
          sessionId: parse(SessionId)(
            "ses_01950000-0000-7000-8000-000000000210",
          ),
          contextEpoch: 0 as ContextEpochNumber,
        },
        name: "child",
        responsibilityDefinition: {
          purpose: "child",
          ownedResponsibilities: [],
          obligations: [],
          includes: [],
          excludes: [],
          interfaces: [],
        },
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceBoundary: {
          basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
          addresses: [],
        },
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: responsibilityBound(childWsId),
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
      };

      const exceeding = await Effect.runPromise(
        createHandler
          .execute(
            {
              commandType: "CreateChildWorkspace",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                ...basePayload,
                responsibilityScope: { allowedWriteGlobs: ["src/**"] },
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(exceeding).toMatchObject({
        ok: false,
        error: { _tag: "AuthorityDenied" },
      });

      const subset = await Effect.runPromise(
        createHandler
          .execute(
            {
              commandType: "CreateChildWorkspace",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                ...basePayload,
                responsibilityScope: {
                  allowedWriteGlobs: ["src/auth/tokens/**"],
                },
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(subset.ok).toBe(true);

      const childForRetire = createWorkspace({
        workspaceId: childWsId,
        projectId,
        parentWorkspaceId: rootWsId,
        name: "child",
        responsibilityDefinition: basePayload.responsibilityDefinition,
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceBoundary: basePayload.resourceBoundary,
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: responsibilityBound(childWsId),
        primarySessionId: sessionId,
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(1),
      });

      const blockedByClaim = makeRetireChildWorkspaceHandler({
        workspaces: {
          findById: () => Effect.succeed(Option.some(childForRetire)),
          retireIfRevision: () => Effect.void,
          hasOpenWork: () => Effect.succeed(false),
          countActiveChildren: () => Effect.succeed(0),
        },
        resourceOwnership: {
          listActiveByWorkspace: () =>
            Effect.succeed([{ claimId: "claim_1" } as never]),
        },
        dependencies: { listUnsatisfiedByProject: () => Effect.succeed([]) },
      });
      const claimRes = await Effect.runPromise(
        blockedByClaim
          .execute(
            {
              commandType: "RetireChildWorkspace",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                workspaceId: childWsId,
                expectedRevision: parse(Revision)(1),
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(claimRes).toMatchObject({
        ok: false,
        error: { _tag: "RetirePreconditionFailed" },
      });

      const blockedByDep = makeRetireChildWorkspaceHandler({
        workspaces: {
          findById: () => Effect.succeed(Option.some(childForRetire)),
          retireIfRevision: () => Effect.void,
          hasOpenWork: () => Effect.succeed(false),
          countActiveChildren: () => Effect.succeed(0),
        },
        resourceOwnership: { listActiveByWorkspace: () => Effect.succeed([]) },
        dependencies: {
          listUnsatisfiedByProject: () =>
            Effect.succeed([
              {
                producerBinding: { _tag: "WorkBound", workId },
              } as never,
            ]),
        },
        works: {
          findById: () =>
            Effect.succeed(Option.some({ workspaceId: childWsId } as never)),
        },
      });
      const depRes = await Effect.runPromise(
        blockedByDep
          .execute(
            {
              commandType: "RetireChildWorkspace",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                workspaceId: childWsId,
                expectedRevision: parse(Revision)(1),
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(depRes).toMatchObject({
        ok: false,
        error: { _tag: "RetirePreconditionFailed" },
      });
    });

    it("enforces parent responsibilityScope ceiling in AcceptWorkOutcome even for human principals", async () => {
      const parentRestricted = createWorkspace({
        workspaceId: childWsId,
        projectId,
        parentWorkspaceId: rootWsId,
        name: "parent-child",
        responsibilityDefinition: {
          purpose: "p",
          ownedResponsibilities: [],
          obligations: [],
          includes: [],
          excludes: [],
          interfaces: [],
        },
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceBoundary: {
          basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
          addresses: [],
        },
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: responsibilityBound(childWsId),
        primarySessionId: sessionId,
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
        responsibilityScope: { allowedWriteGlobs: ["src/auth/**"] },
      });
      const grandchild = createWorkspace({
        workspaceId: grandchildWsId,
        projectId,
        parentWorkspaceId: childWsId,
        name: "grandchild",
        responsibilityDefinition: parentRestricted.responsibilityDefinition,
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceBoundary: parentRestricted.resourceBoundary,
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: responsibilityBound(grandchildWsId),
        primarySessionId: sessionId,
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
        responsibilityScope: { allowedWriteGlobs: ["src/auth/login/**"] },
      });
      const handler = makeAcceptWorkOutcomeHandler({
        works: {
          findById: () =>
            Effect.succeed(
              Option.some({
                workId,
                projectId,
                workspaceId: grandchildWsId,
                lifecycle: "Open",
                revision: parse(WorkRevision)(2),
                activeExecutionId: null,
                latestVerificationId: verificationId,
              } as never),
            ),
        },
        workspaces: {
          findById: (id) =>
            Effect.succeed(
              id === grandchildWsId
                ? Option.some(grandchild)
                : id === childWsId
                  ? Option.some(parentRestricted)
                  : Option.none(),
            ),
          clearCurrentWorkIfRevision: () => Effect.void,
        },
        verifications: {
          findById: () =>
            Effect.succeed(
              Option.some({
                verificationId,
                projectId,
                workId,
                targetWorkRevision: parse(WorkRevision)(2),
                state: { status: "Concluded", verdict: "Pass" },
              } as never),
            ),
        },
        acceptances: {
          insert: () => Effect.void,
          findByWorkRevision: () => Effect.succeed(Option.none()),
        },
      });
      const res = await Effect.runPromise(
        handler
          .execute(
            {
              commandType: "AcceptWorkOutcome",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                acceptanceId:
                  "acc_01950000-0000-7000-8000-000000000220" as never,
                workId,
                targetWorkRevision: parse(WorkRevision)(2),
                verificationId,
                allowOutOfScopeIntegration: true,
                changeset: {
                  baseSnapshotRef: "a".repeat(64),
                  headSnapshotRef: "b".repeat(64),
                  changedPaths: ["src/billing/invoice.ts"],
                  diffBlobRef: "blob:diff",
                  withinResponsibilityScope: false,
                  outOfScopePaths: ["src/billing/invoice.ts"],
                },
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(res).toMatchObject({
        ok: false,
        error: { _tag: "AuthorityDenied" },
      });
    });

    it("clears workspace.currentWorkId, work_waits, and work_blockers on ResolveOutcomeUnknownAction Abandon", async () => {
      const clearCurrentWorkIfRevision = vi.fn(() => Effect.void);
      const clearWaits = vi.fn(() => Effect.void);
      const supersedeBlockers = vi.fn(() => Effect.void);

      const handler = makeResolveOutcomeUnknownActionHandler({
        works: {
          findById: () =>
            Effect.succeed(
              Option.some({
                workId,
                projectId,
                workspaceId: childWsId,
                lifecycle: "Open",
                revision: parse(WorkRevision)(2),
              } as never),
            ),
          cancelIfRevision: () => Effect.void,
        },
        workspaces: {
          findById: () =>
            Effect.succeed(
              Option.some({
                workspaceId: childWsId,
                projectId,
                currentWorkId: workId,
                revision: parse(Revision)(4),
              } as never),
            ),
          clearCurrentWorkIfRevision,
        },
        waits: { clear: clearWaits },
        blockers: { supersede: supersedeBlockers },
        executions: {
          findById: () =>
            Effect.succeed(
              Option.some({
                executionId,
                projectId,
                workspaceId: childWsId,
                state: {
                  status: "Settled",
                  settlement: {
                    _tag: "OutcomeUnknown",
                    reconciliation: {
                      _tag: "ReconciliationRequired",
                      invocationRefs: ["tin_1"],
                    },
                  },
                },
              } as never),
            ),
        },
        dispositions: {
          record: (rec) => Effect.succeed(rec),
          findByExecution: () => Effect.succeed([]),
        },
        clock: { now: () => Effect.succeed("2026-12-06T00:00:00.000Z") },
      });

      const res = await Effect.runPromise(
        handler
          .execute(
            {
              commandType: "ResolveOutcomeUnknownAction",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                workId,
                executionId,
                actionId: "tin_1",
                disposition: "Abandon",
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(res.ok).toBe(true);
      expect(clearCurrentWorkIfRevision).toHaveBeenCalledWith(
        childWsId,
        parse(Revision)(4),
        parse(Revision)(5),
      );
      expect(clearWaits).toHaveBeenCalledWith(workId);
      expect(supersedeBlockers).toHaveBeenCalledWith(
        workId,
        parse(WorkRevision)(2),
      );
    });
  });
});

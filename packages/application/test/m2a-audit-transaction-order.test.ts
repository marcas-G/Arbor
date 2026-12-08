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
  type WorkspaceId,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  CommandGateway,
  type CommandHandler,
  makeAssignWorkHandler,
  makeCreateChildWorkspaceHandler,
  makeRetireChildWorkspaceHandler,
  makeRetryWorkExecutionHandler,
  semanticRequestFingerprint,
} from "../src/index.js";
import {
  childWsId,
  commandId,
  executionId,
  humanActor,
  humanPrincipal,
  makeGatewayHarness,
  parentAgentActor,
  parentAgentPrincipal,
  projectId,
  rootWsId,
  sessionId,
  workId,
} from "./m2a-audit.support.js";

describe("M2A Audit Remediation — transaction & side-effect ordering", () => {
  describe("R6.2: Transaction vs external disk/probe/wake ordering & compensation", () => {
    it("runs RetryWorkExecution verifyEnvironmentRecovered before tx and wake strictly after tx commits", async () => {
      const timeline: string[] = [];
      let harness!: ReturnType<typeof makeGatewayHarness>;

      const retryHandler = makeRetryWorkExecutionHandler({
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
        },
        workspaces: {
          findById: () =>
            Effect.succeed(
              Option.some({
                workspaceId: childWsId,
                projectId,
                lifecycle: "Active",
              } as never),
            ),
        },
        executions: {
          findActiveMainByWorkspace: () => Effect.succeed(Option.none()),
        },
        readmissionGate: {
          hasBlockingSource: () =>
            Effect.succeed(
              Option.some({
                sourceKind: "SandboxProviderUnavailableFact" as const,
                executionId,
              }),
            ),
          clearHold: () =>
            Effect.sync(() => {
              timeline.push(`clearHold:inTx=${harness.isInTransaction()}`);
            }),
        },
        verifyEnvironmentRecovered: () =>
          Effect.sync(() => {
            timeline.push(`probe:inTx=${harness.isInTransaction()}`);
            return { ok: true as const };
          }),
        wake: () =>
          Effect.sync(() => {
            timeline.push(`wake:inTx=${harness.isInTransaction()}`);
          }),
      });

      harness = makeGatewayHarness([
        retryHandler as CommandHandler<unknown, unknown>,
      ]);
      const payload = {
        workId,
        workspaceId: childWsId,
        expectedWorkRevision: parse(WorkRevision)(2),
        reason: "fixed",
      };
      const receipt = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const gw = yield* CommandGateway;
            return yield* gw.execute(
              {
                commandType: "RetryWorkExecution",
                commandId,
                projectId,
                actor: humanActor,
                issuedAt: "2026-12-06T00:00:00.000Z",
                payload,
              },
              { _tag: "External", principal: humanPrincipal },
              {
                _tag: "SteerWorkAuthority",
                principal: humanPrincipal,
                commandId,
                semanticRequestFingerprint: semanticRequestFingerprint({
                  commandType: "RetryWorkExecution",
                  projectId,
                  actor: humanActor,
                  schemaVersion: "1",
                  payload,
                }),
                projectId,
                targetWorkspaceId: childWsId,
                workId,
              },
            );
          }),
          harness.app,
        ),
      );
      expect(receipt.resolution._tag).toBe("Committed");
      expect(timeline).toEqual([
        "probe:inTx=false",
        "clearHold:inTx=true",
        "wake:inTx=false",
      ]);
    });

    it("materializes CreateChildWorkspace outside write tx and compensates on transaction rollback or rejection", async () => {
      const parentWorkspace = createWorkspace({
        workspaceId: rootWsId,
        projectId,
        parentWorkspaceId: null,
        name: "root",
        responsibilityDefinition: {
          purpose: "root",
          ownedResponsibilities: [],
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
        agentBinding: responsibilityBound(rootWsId),
        primarySessionId: sessionId,
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
        isolationRoot: {
          _tag: "ProjectRootDirect",
          hostRealPath: "/repo",
        },
      });

      const events: string[] = [];
      let harness!: ReturnType<typeof makeGatewayHarness>;
      const childHandler = makeCreateChildWorkspaceHandler({
        dataDir: "/tmp/arbor-r62-test",
        workspaces: {
          findById: (id: WorkspaceId) =>
            Effect.succeed(
              id === rootWsId ? Option.some(parentWorkspace) : Option.none(),
            ),
          create: () =>
            Effect.sync(() => {
              events.push(`createWs:inTx=${harness.isInTransaction()}`);
            }),
        } as never,
        sessions: { create: () => Effect.void } as never,
        isolationMaterializer: {
          materialize: ({ expectedTreePath }) =>
            Effect.sync(() => {
              events.push(`materialize:inTx=${harness.isInTransaction()}`);
              return {
                _tag: "IsolatedSnapshotCopy" as const,
                copyPath: expectedTreePath,
                baseSnapshotDigest: "a".repeat(64),
              };
            }),
        },
        isolationCleaner: {
          cleanup: ({ workspaceId }) =>
            Effect.sync(() => {
              events.push(
                `cleanup:${workspaceId}:inTx=${harness.isInTransaction()}`,
              );
            }),
        },
      });

      // Case 1: write tx fails (e.g. SQLITE_BUSY on main tx — advisory=1, prep=2, main=3)
      harness = makeGatewayHarness(
        [childHandler as CommandHandler<unknown, unknown>],
        { txFailOnWriteCall: 3 },
      );
      const payload = {
        parentWorkspaceId: rootWsId,
        workspaceId: childWsId,
        primarySession: {
          sessionId: parse(SessionId)(
            "ses_01950000-0000-7000-8000-000000000199",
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

      const failed = await Effect.runPromise(
        Effect.flip(
          Effect.provide(
            Effect.gen(function* () {
              const gw = yield* CommandGateway;
              return yield* gw.execute(
                {
                  commandType: "CreateChildWorkspace",
                  commandId,
                  projectId,
                  actor: humanActor,
                  issuedAt: "2026-12-06T00:00:00.000Z",
                  payload,
                },
                { _tag: "External", principal: humanPrincipal },
                {
                  _tag: "CreateChildWorkspaceAuthority",
                  principal: humanPrincipal,
                  commandId,
                  semanticRequestFingerprint: semanticRequestFingerprint({
                    commandType: "CreateChildWorkspace",
                    projectId,
                    actor: humanActor,
                    schemaVersion: "1",
                    payload,
                  }),
                  projectId,
                  parentWorkspaceId: rootWsId,
                },
              );
            }),
            harness.app,
          ),
        ),
      );
      expect(failed._tag).toBe("TransactionOperationalFailure");
      expect(events).toEqual([
        "materialize:inTx=false",
        `cleanup:${childWsId}:inTx=false`,
      ]);
    });

    it("runs AssignWork syncFromParent and RetireChildWorkspace cleanup strictly post-commit", async () => {
      const log: string[] = [];
      let harness!: ReturnType<typeof makeGatewayHarness>;

      const parentWs = createWorkspace({
        workspaceId: rootWsId,
        projectId,
        parentWorkspaceId: null,
        name: "root",
        responsibilityDefinition: {
          purpose: "root",
          ownedResponsibilities: [],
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
        agentBinding: responsibilityBound(rootWsId),
        primarySessionId: sessionId,
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
        isolationRoot: {
          _tag: "ProjectRootDirect",
          hostRealPath: "/repo",
        },
      });
      const childWs = createWorkspace({
        workspaceId: childWsId,
        projectId,
        parentWorkspaceId: rootWsId,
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
          addresses: [
            { _tag: "FileTree", path: "/data/workspaces/child/tree" },
          ],
        },
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: responsibilityBound(childWsId),
        primarySessionId: sessionId,
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
        isolationRoot: {
          _tag: "IsolatedSnapshotCopy",
          copyPath: "/data/workspaces/child/tree",
          baseSnapshotDigest: "a".repeat(64),
        },
      });

      const assignHandler = makeAssignWorkHandler({
        projects: { findById: () => Effect.succeed(Option.none()) } as never,
        workspaces: {
          findById: (id: WorkspaceId) =>
            Effect.succeed(
              id === childWsId
                ? Option.some(childWs)
                : id === rootWsId
                  ? Option.some(parentWs)
                  : Option.none(),
            ),
        } as never,
        works: {
          create: () =>
            Effect.sync(() => {
              log.push(`assignCreate:inTx=${harness.isInTransaction()}`);
            }),
        } as never,
        isolationSynchronizer: {
          syncFromParent: () =>
            Effect.sync(() => {
              log.push(`syncFromParent:inTx=${harness.isInTransaction()}`);
            }),
        },
      });

      harness = makeGatewayHarness([
        assignHandler as CommandHandler<unknown, unknown>,
      ]);
      const assignPayload = {
        workId,
        workspaceId: childWsId,
        expectedWorkspaceRevision: parse(Revision)(0),
        objective: "do work",
        why: "needed",
        constraints: [],
        completionExpectation: "done",
        verificationMission: {
          goal: "verify",
          criteria: [{ criterionId: "c1", requirement: "ok", required: true }],
          riskRequirements: [],
        },
        provenance: { predecessorWorkId: null, reason: "init" },
        revision: parse(WorkRevision)(0),
      };
      const assignReceipt = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const gw = yield* CommandGateway;
            return yield* gw.execute(
              {
                commandType: "AssignWork",
                commandId,
                projectId,
                actor: parentAgentActor,
                issuedAt: "2026-12-06T00:00:00.000Z",
                payload: assignPayload,
              },
              { _tag: "External", principal: parentAgentPrincipal },
              {
                _tag: "AssignWorkAuthority",
                principal: parentAgentPrincipal,
                commandId,
                semanticRequestFingerprint: semanticRequestFingerprint({
                  commandType: "AssignWork",
                  projectId,
                  actor: parentAgentActor,
                  schemaVersion: "1",
                  payload: assignPayload,
                }),
                projectId,
                targetWorkspaceId: childWsId,
              },
            );
          }),
          harness.app,
        ),
      );
      expect(assignReceipt.resolution._tag).toBe("Committed");
      expect(log).toEqual([
        "assignCreate:inTx=true",
        "syncFromParent:inTx=false",
      ]);

      const retireLog: string[] = [];
      let retireHarness!: ReturnType<typeof makeGatewayHarness>;
      const retireHandler = makeRetireChildWorkspaceHandler({
        dataDir: "/tmp/arbor-retire-r62",
        workspaces: {
          findById: () => Effect.succeed(Option.some(childWs)),
          retireIfRevision: () =>
            Effect.sync(() => {
              retireLog.push(
                `retireDb:inTx=${retireHarness.isInTransaction()}`,
              );
            }),
          hasOpenWork: () => Effect.succeed(false),
          countActiveChildren: () => Effect.succeed(0),
        },
        executions: {
          findActiveMainByWorkspace: () => Effect.succeed(Option.none()),
        },
        resourceOwnership: {
          listActiveByWorkspace: () => Effect.succeed([]),
        },
        dependencies: {
          listUnsatisfiedByProject: () => Effect.succeed([]),
        },
        isolationCleaner: {
          cleanup: () =>
            Effect.sync(() => {
              retireLog.push(`cleanup:inTx=${retireHarness.isInTransaction()}`);
            }),
        },
      });
      retireHarness = makeGatewayHarness([
        retireHandler as CommandHandler<unknown, unknown>,
      ]);
      const retirePayload = {
        workspaceId: childWsId,
        expectedRevision: parse(Revision)(0),
      };
      const retireReceipt = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const gw = yield* CommandGateway;
            return yield* gw.execute(
              {
                commandType: "RetireChildWorkspace",
                commandId,
                projectId,
                actor: humanActor,
                issuedAt: "2026-12-06T00:00:00.000Z",
                payload: retirePayload,
              },
              { _tag: "External", principal: humanPrincipal },
              {
                _tag: "RetireWorktreeAuthority",
                principal: humanPrincipal,
                commandId,
                semanticRequestFingerprint: semanticRequestFingerprint({
                  commandType: "RetireChildWorkspace",
                  projectId,
                  actor: humanActor,
                  schemaVersion: "1",
                  payload: retirePayload,
                }),
                projectId,
                worktreeId: childWsId,
              },
            );
          }),
          retireHarness.app,
        ),
      );
      expect(retireReceipt.resolution._tag).toBe("Committed");
      expect(retireLog).toEqual(["retireDb:inTx=true", "cleanup:inTx=false"]);
    });
  });
});

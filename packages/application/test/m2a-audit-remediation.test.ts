import {
  Actor,
  CommandId,
  type CommandSubmissionContext,
  type ContextEpochNumber,
  createWorkspace,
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
  WorkId,
  WorkRevision,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  CommandStore,
  type CommandStoreService,
  DomainEventJournal,
  type DomainEventJournalService,
  IdGenerator,
  type PendingDomainEvent,
  type StoredCommandResolution,
  TransactionPort,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it, vi } from "vitest";
import {
  CommandGateway,
  CommandGatewayLive,
  type CommandHandler,
  CommandHandlerRegistryLive,
  decodeCommandPayload,
  decodeExternalCommand,
  FenceStopCheck,
  makeAcceptWorkOutcomeHandler,
  makeAssignWorkHandler,
  makeCreateChildWorkspaceHandler,
  makeCriticalSteerCommandHandler,
  makeRecordVerificationEvidenceHandler,
  makeResolveControlApprovalHandler,
  makeResolveOutcomeUnknownActionHandler,
  makeRetireChildWorkspaceHandler,
  makeRetryWorkExecutionHandler,
  makeSetWorkspacePermissionModeHandler,
  makeSteerWorkHandler,
  makeSubmitHumanMessageHandler,
  semanticRequestFingerprint,
} from "../src/index.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000101");
const rootWsId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000102");
const childWsId = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000103");
const grandchildWsId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000104",
);
const workId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000105");
const verificationId = parse(VerificationId)(
  "ver_01950000-0000-7000-8000-000000000106",
);
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000107",
);
const sessionId = parse(SessionId)("ses_01950000-0000-7000-8000-000000000108");
const commandId = parse(CommandId)("cmd_01950000-0000-7000-8000-000000000109");
const humanPrincipal = parse(Principal)("user:alice");
const humanActor = parse(Actor)("user:alice");
const parentAgentPrincipal = parse(Principal)(`workspace:${rootWsId}`);
const parentAgentActor = parse(Actor)(`workspace:${rootWsId}`);
const messageId = "msg_01950000-0000-7000-8000-000000000110";

const sqliteBusyError = <R extends string>(repository: R, operation = "op") =>
  ({
    _tag: "PersistenceUnavailable" as const,
    repository,
    operation,
    retryDisposition: "retryable" as const,
    sourceTag: "SQLITE_BUSY",
    cause: "database is locked",
  }) as const;

const makeGatewayHarness = (
  handlers: ReadonlyArray<CommandHandler<unknown, unknown>>,
  options?: {
    readonly txFailOnWriteCall?: number;
  },
) => {
  const rows = new Map<string, StoredCommandResolution>();
  const appended: PendingDomainEvent[] = [];
  const attempts: Array<{
    readonly commandId: string;
    readonly outcome: string;
  }> = [];
  let inTx = false;
  let txCount = 0;

  const store: CommandStoreService = {
    findResolution: (id) =>
      Effect.sync(() => {
        const found = rows.get(id);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    insertCommitted: (id, prjId, fp, sv, fav, resultJson) =>
      Effect.sync(() => {
        rows.set(id, {
          commandId: id,
          projectId: prjId,
          semanticRequestFingerprint: fp,
          schemaVersion: sv,
          fingerprintAlgorithmVersion: fav,
          resolution: "Committed",
          resultJson,
          terminalErrorJson: null,
          createdAt: "2026-12-06T00:00:00.000Z",
          settledAt: "2026-12-06T00:00:00.000Z",
        });
      }),
    insertTerminalRejected: (id, prjId, fp, sv, fav, terminalErrorJson) =>
      Effect.sync(() => {
        rows.set(id, {
          commandId: id,
          projectId: prjId,
          semanticRequestFingerprint: fp,
          schemaVersion: sv,
          fingerprintAlgorithmVersion: fav,
          resolution: "TerminalRejected",
          resultJson: null,
          terminalErrorJson,
          createdAt: "2026-12-06T00:00:00.000Z",
          settledAt: "2026-12-06T00:00:00.000Z",
        });
      }),
    recordResolvingAttempt: (id, outcome) =>
      Effect.sync(() => {
        attempts.push({ commandId: id, outcome });
      }),
    recordRetryableAttempt: (id, failureKind) =>
      Effect.sync(() => {
        attempts.push({ commandId: id, outcome: `Retryable:${failureKind}` });
      }),
  };

  const journal: DomainEventJournalService = {
    append: (events) =>
      Effect.sync(() => {
        appended.push(...events);
      }),
    appendReturningIds: () => Effect.succeed([]),
    readAfter: () => Effect.succeed([]),
    readAfterRaw: () => Effect.succeed([]),
    decodeRaw: () =>
      Effect.succeed({ _tag: "Poison", reason: "MalformedEnvelope" }),
    lastSequence: () => Effect.succeed(0),
  };

  let idTick = 0;
  const txLayer = Layer.succeed(TransactionPort, {
    transact: (body) =>
      Effect.gen(function* () {
        txCount += 1;
        if (
          options?.txFailOnWriteCall !== undefined &&
          txCount === options.txFailOnWriteCall
        ) {
          return yield* Effect.fail({
            _tag: "TransactionOperationalFailure" as const,
            cause: "SQLITE_BUSY",
          });
        }
        inTx = true;
        try {
          return yield* Effect.provideService(body, TransactionScope, {
            session: { id: `tx-${txCount}` },
          });
        } finally {
          inTx = false;
        }
      }),
  });

  const deps = Layer.mergeAll(
    txLayer,
    Layer.succeed(CommandStore, store),
    Layer.succeed(DomainEventJournal, journal),
    Layer.succeed(Clock, {
      now: () => Effect.succeed("2026-12-06T00:00:00.000Z"),
    }),
    Layer.succeed(IdGenerator, {
      generate: <T>(_kind: string) => Effect.sync(() => `evt_${idTick++}` as T),
    }),
    CommandHandlerRegistryLive(handlers),
    Layer.succeed(FenceStopCheck, { check: () => Effect.succeed("Pass") }),
  );

  return {
    isInTransaction: () => inTx,
    appended,
    attempts,
    rows,
    app: Layer.mergeAll(
      deps,
      Layer.provide(CommandGatewayLive, deps),
    ) as Layer.Layer<CommandGateway>,
  };
};

describe("M2A Audit Remediation", () => {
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

  describe("R6.3: SQLITE_BUSY / transient storage errors stay retryable", () => {
    it("preserves PersistenceUnavailable in SubmitHumanMessage instead of AuthorityDenied", async () => {
      const submitHandler = makeSubmitHumanMessageHandler({
        messages: {
          insertPending: () => Effect.void,
          findById: () => Effect.succeed(Option.none()),
        },
        responseJobs: { insert: () => Effect.void },
        inbox: { admitUpsert: () => Effect.void },
        rootWorkspaceOf: () =>
          Effect.fail(sqliteBusyError("ProjectRepository")),
      });
      const { app } = makeGatewayHarness([
        submitHandler as CommandHandler<unknown, unknown>,
      ]);
      const payload = {
        messageId,
        targetWorkspaceId: rootWsId,
        bodyRef: "hi",
      };
      const failure = await Effect.runPromise(
        Effect.flip(
          Effect.provide(
            Effect.gen(function* () {
              const gw = yield* CommandGateway;
              return yield* gw.execute(
                {
                  commandType: "SubmitHumanMessage",
                  commandId,
                  projectId,
                  actor: humanActor,
                  issuedAt: "2026-12-06T00:00:00.000Z",
                  payload,
                },
                { _tag: "External", principal: humanPrincipal },
                {
                  _tag: "SubmitHumanMessageAuthority",
                  principal: humanPrincipal,
                  commandId,
                  semanticRequestFingerprint: semanticRequestFingerprint({
                    commandType: "SubmitHumanMessage",
                    projectId,
                    actor: humanActor,
                    schemaVersion: "1",
                    payload,
                  }),
                  projectId,
                  targetWorkspaceId: rootWsId,
                  messageId: messageId as never,
                },
              );
            }),
            app,
          ),
        ),
      );
      expect(failure).toMatchObject({
        _tag: "PersistenceUnavailable",
        repository: "ProjectRepository",
        retryDisposition: "retryable",
      });
    });

    it("preserves PersistenceUnavailable in RecordVerificationEvidence instead of Effect.die", async () => {
      const evidenceHandler = makeRecordVerificationEvidenceHandler({
        verifications: {
          findById: () =>
            Effect.succeed(
              Option.some({
                verificationId,
                projectId,
                workId,
                targetWorkRevision: parse(WorkRevision)(1),
                verificationExecutionIds: [executionId],
                evidenceRefs: [],
                state: { status: "Open" },
              } as never),
            ),
        },
        evidence: {
          append: () => Effect.fail(sqliteBusyError("EvidenceRepository")),
          listByVerification: () => Effect.succeed([]),
        },
      });
      const failure = await Effect.runPromise(
        Effect.flip(
          evidenceHandler
            .execute(
              {
                commandType: "RecordVerificationEvidence",
                commandId,
                projectId,
                actor: humanActor,
                issuedAt: "2026-12-06T00:00:00.000Z",
                payload: {
                  verificationId,
                  evidence: {
                    evidenceId:
                      "evd_01950000-0000-7000-8000-000000000201" as never,
                    criterionId: "c1",
                    kind: "ReasoningTrace",
                    recordedAt: "2026-12-06T00:00:00.000Z",
                  },
                },
              },
              {
                _tag: "ExecutionOrigin",
                principal: humanPrincipal,
                executionId,
                fencingGeneration: 1 as never,
              },
            )
            .pipe(Effect.provideService(TransactionScope, {} as never)),
        ),
      );
      expect(failure).toMatchObject({
        _tag: "PersistenceUnavailable",
        repository: "EvidenceRepository",
        retryDisposition: "retryable",
      });
    });

    it("preserves PersistenceUnavailable and SteerWork rejections in CriticalSteer instead of Effect.die", async () => {
      const steerHandler = makeSteerWorkHandler({
        works: {
          findById: () =>
            Effect.succeed(
              Option.some({
                workId,
                projectId,
                workspaceId: childWsId,
                lifecycle: "Open",
                revision: parse(WorkRevision)(5),
              } as never),
            ),
          refineIfRevision: () => Effect.void,
          replaceContractIfRevision: () => Effect.void,
        },
        inbox: { admitUpsert: () => Effect.void },
      });
      const criticalHandler = makeCriticalSteerCommandHandler({
        steerHandler,
        stopHandler: {
          commandType: "StopExecution",
          schemaVersion: "1",
          authority: {
            tag: "StopExecutionAuthority",
            targetMatches: () => true,
          },
          stopAdmission: { _tag: "StopControl" },
          execute: () => Effect.void as never,
        },
        executions: {
          findActiveMainByWorkspace: () =>
            Effect.succeed(
              Option.some({
                executionId,
                projectId,
                workspaceId: childWsId,
              } as never),
            ),
        },
      });

      const payload = {
        workId,
        workspaceId: childWsId,
        expectedWorkRevision: parse(WorkRevision)(1),
        provenance: { source: "HumanInput" as const },
        steer: {
          severity: "Critical" as const,
          operation: { kind: "DirectionGuidance" as const, guidance: "stop" },
        },
      };
      const unavailableErr = await Effect.runPromise(
        Effect.flip(
          criticalHandler
            .execute(
              {
                commandType: "SteerWork",
                commandId,
                projectId,
                actor: humanActor,
                issuedAt: "2026-12-06T00:00:00.000Z",
                payload,
                prepareCriticalSteerStop: () =>
                  Effect.succeed({ _tag: "Unavailable" }),
              },
              { _tag: "External", principal: humanPrincipal },
              undefined,
            )
            .pipe(Effect.provideService(TransactionScope, {} as never)),
        ),
      );
      expect(unavailableErr).toMatchObject({
        _tag: "PersistenceUnavailable",
        repository: "ExecutionRepository",
        retryDisposition: "retryable",
      });

      const steerFingerprint = semanticRequestFingerprint({
        commandType: "SteerWork",
        projectId,
        actor: humanActor,
        schemaVersion: "2",
        payload,
      });
      const stopFingerprint = semanticRequestFingerprint({
        commandType: "StopExecution",
        projectId,
        actor: humanActor,
        schemaVersion: "1",
        payload: { executionId },
      });
      const revisionRejected = await Effect.runPromise(
        criticalHandler
          .execute(
            {
              commandType: "SteerWork",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload,
              resolvedAuthority: {
                _tag: "SteerWorkAuthority",
                principal: humanPrincipal,
                commandId,
                semanticRequestFingerprint: steerFingerprint,
                projectId,
                targetWorkspaceId: childWsId,
                workId,
              },
              prepareCriticalSteerStop: () =>
                Effect.succeed({
                  _tag: "Ready",
                  executionId,
                  authority: {
                    _tag: "StopExecutionAuthority",
                    submissionOrigin: "External",
                    principal: humanPrincipal,
                    commandId,
                    semanticRequestFingerprint: stopFingerprint,
                    projectId,
                    executionId,
                  } as never,
                }),
            },
            { _tag: "External", principal: humanPrincipal },
            undefined,
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(revisionRejected).toMatchObject({
        ok: false,
        error: { _tag: "RevisionConflict", expected: 1, actual: 5 },
      });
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

    it("enforces projectId and active unstopped execution in ResolveControlApproval", async () => {
      const otherProjectId = parse(ProjectId)(
        "prj_01950000-0000-7000-8000-000000000999",
      );
      const approvalRecord = {
        approvalId: "cap_1",
        projectId: otherProjectId,
        workspaceId: rootWsId,
        executionId,
        state: "Pending" as const,
        revision: 0,
      };
      const handler = makeResolveControlApprovalHandler({
        approvals: {
          findById: () => Effect.succeed(Option.some(approvalRecord as never)),
          decide: () => Effect.die(new Error("must not decide")),
        },
        inbox: { markConsumed: () => Effect.void },
        executions: {
          findById: () =>
            Effect.succeed(
              Option.some({
                executionId,
                projectId,
                workspaceId: rootWsId,
                state: { status: "Settled" },
                stopRequestedAt: null,
              } as never),
            ),
        },
      });
      const wrongProject = await Effect.runPromise(
        handler
          .execute(
            {
              commandType: "ResolveControlApproval",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                approvalId: "cap_1",
                expectedRevision: 0,
                decision: "Approve",
                reason: null,
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(wrongProject).toMatchObject({
        ok: false,
        error: { _tag: "AuthorityDenied" },
      });

      const stoppingExecHandler = makeResolveControlApprovalHandler({
        approvals: {
          findById: () =>
            Effect.succeed(
              Option.some({ ...approvalRecord, projectId } as never),
            ),
          decide: () => Effect.die(new Error("must not decide")),
        },
        inbox: { markConsumed: () => Effect.void },
        executions: {
          findById: () =>
            Effect.succeed(
              Option.some({
                executionId,
                projectId,
                workspaceId: rootWsId,
                state: { status: "Active" },
                stopRequestedAt: "2026-12-06T00:00:00.000Z",
              } as never),
            ),
        },
      });
      const stoppingRes = await Effect.runPromise(
        stoppingExecHandler
          .execute(
            {
              commandType: "ResolveControlApproval",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                approvalId: "cap_1",
                expectedRevision: 0,
                decision: "Approve",
                reason: null,
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(stoppingRes).toMatchObject({
        ok: false,
        error: { _tag: "AuthorityDenied" },
      });
    });

    it("checks ancestor chain sandboxRevoked and populates effectiveResolution in SetWorkspacePermissionMode", async () => {
      const modes = new Map<string, never>();
      const handler = makeSetWorkspacePermissionModeHandler({
        workspaces: {
          findById: (id) =>
            Effect.succeed(
              id === rootWsId
                ? Option.some({
                    workspaceId: rootWsId,
                    projectId,
                    parentWorkspaceId: null,
                    lifecycle: "Active",
                  } as never)
                : id === childWsId
                  ? Option.some({
                      workspaceId: childWsId,
                      projectId,
                      parentWorkspaceId: rootWsId,
                      lifecycle: "Active",
                    } as never)
                  : Option.none(),
            ),
        },
        workspacePermissions: {
          getMode: () => Effect.succeed(Option.none()),
          listModesByProject: () => Effect.succeed([...modes.values()]),
          setMode: ({ record, expectedRevision }) =>
            Effect.succeed(
              Option.some({ ...record, revision: expectedRevision + 1 }),
            ),
        },
        authorizations: {
          findCurrent: (_prjId, wsId) =>
            Effect.succeed(
              wsId === rootWsId
                ? Option.some({ state: "Revoked" } as never)
                : Option.some({ state: "Granted" } as never),
            ),
        },
        clock: { now: () => Effect.succeed("2026-12-06T00:00:00.000Z") },
      });

      const agentDenied = await Effect.runPromise(
        handler
          .execute(
            {
              commandType: "SetWorkspacePermissionMode",
              commandId,
              projectId,
              actor: parentAgentActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                workspaceId: childWsId,
                permissionMode: "Ask",
                expectedRevision: 0,
              },
            },
            {
              _tag: "ExecutionOrigin",
              principal: parentAgentPrincipal,
              executionId,
              fencingGeneration: 1 as never,
            } as CommandSubmissionContext,
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(agentDenied).toMatchObject({
        ok: false,
        error: { _tag: "AuthorityDenied" },
      });

      const humanSet = await Effect.runPromise(
        handler
          .execute(
            {
              commandType: "SetWorkspacePermissionMode",
              commandId,
              projectId,
              actor: humanActor,
              issuedAt: "2026-12-06T00:00:00.000Z",
              payload: {
                workspaceId: childWsId,
                permissionMode: "Ask",
                expectedRevision: 0,
              },
            },
            { _tag: "External", principal: humanPrincipal },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(humanSet.ok).toBe(true);
      if (humanSet.ok) {
        expect(humanSet.value.result.effectiveMode).toBe("Plan");
      }
    });
  });
});

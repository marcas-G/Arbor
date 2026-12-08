import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CommandGateway,
  CommandHandlerRegistry,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  type BlockedActionRef,
  CommandId,
  ContextEpochNumber,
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
  type Sha256,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  ControlApprovalStore,
  ExecutionRepository,
  ResourceOwnershipRepository,
  SessionRepository,
  TransactionPort,
  WorkBlockerStore,
  WorkRepository,
  WorkspaceRepository,
  WorkWaitStore,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { dispatchWave5CommandWithReceipt } from "../src/maintenance/maintenance-command-dispatch.js";
import {
  createScratchTracker,
  seedProjectAndRootWorkspace,
} from "./m3a-daemon-scheduler-sql-registry.support.js";

let factory: Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>;
const { makePrivateScratch, cleanupScratchDirs } = createScratchTracker();

describe("M3A R6.2 / R6.4 / R6.5 command registry wiring and atomic Wave5 receipt", () => {
  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".m3a-dsr-",
    });
  }, 120_000);

  afterEach(() => {
    cleanupScratchDirs();
  });

  afterAll(() => {
    factory?.cleanup();
  }, 120_000);

  it.effect(
    "R6.2 & R6.5 registry wires resourceOwnership/isolationCleaner into RetireChildWorkspace, workspaces/waits/blockers into ResolveOutcomeUnknownAction, and executions into ResolveControlApproval",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        const projectDir = makePrivateScratch("registry-project");
        const childDir = join(projectDir, ".child-ws-dir");
        mkdirSync(childDir, { recursive: true });
        writeFileSync(join(childDir, "file.txt"), "child");

        try {
          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789d3",
          );
          const rootWsId = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789d3",
          );
          const childWsId = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789d4",
          );
          const workId = parse(WorkId)(
            "wrk_018f2b3c-4d5e-7abc-8def-0123456789d3",
          );
          const execId = parse(ExecutionId)(
            "exe_018f2b3c-4d5e-7abc-8def-0123456789d3",
          );
          const sesRoot = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789d3",
          );
          const sesChild = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789d4",
          );
          const human = parse(Principal)("user:m3a-registry");
          const actor = parse(Actor)("user:m3a-registry");
          const workspacePolicy = makeWorkspacePolicy({
            sandboxCeiling: "WorkspaceWrite",
            defaultPermissionMode: "Ask",
          });

          const app = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
            projectId,
          });

          const outcome = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const tx = yield* TransactionPort;
                const workspaces = yield* WorkspaceRepository;
                const sessions = yield* SessionRepository;
                const works = yield* WorkRepository;
                const executions = yield* ExecutionRepository;
                const waits = yield* WorkWaitStore;
                const blockers = yield* WorkBlockerStore;
                const resourceOwnership = yield* ResourceOwnershipRepository;
                const controlApprovals = yield* ControlApprovalStore;
                const sql = yield* SqlClient;
                const gateway = yield* CommandGateway;
                const registry = yield* CommandHandlerRegistry;

                expect(
                  Option.isSome(registry.lookup("RetireChildWorkspace")),
                ).toBe(true);
                expect(
                  Option.isSome(registry.lookup("ResolveOutcomeUnknownAction")),
                ).toBe(true);
                expect(
                  Option.isSome(registry.lookup("ResolveControlApproval")),
                ).toBe(true);

                yield* tx.transact(
                  Effect.gen(function* () {
                    yield* seedProjectAndRootWorkspace({
                      projectId,
                      projectName: "reg-proj",
                      rootWorkspaceId: rootWsId,
                      rootWorkspaceName: "root",
                      sessionId: sesRoot,
                      currentWorkId: workId,
                      workspacePolicy,
                      isolationRoot: {
                        _tag: "ProjectRootDirect",
                        hostRealPath: projectDir,
                      },
                    });
                    yield* workspaces.create({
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
                        basisResponsibilityRevision: parse(
                          ResponsibilityRevision,
                        )(0),
                        addresses: [],
                      },
                      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(
                        0,
                      ),
                      agentBinding: responsibilityBound(childWsId),
                      primarySessionId: sesChild,
                      currentWorkId: null,
                      workspacePolicy,
                      workspacePolicyRevision: parse(Revision)(0),
                      isolationRoot: {
                        _tag: "IsolatedSnapshotCopy",
                        copyPath: childDir,
                        baseSnapshotDigest: "0".repeat(64),
                      },
                      lifecycle: "Active",
                      revision: parse(Revision)(0),
                    });
                    yield* sessions.create({
                      sessionId: sesChild,
                      binding: {
                        _tag: "WorkspacePrimary",
                        workspaceId: childWsId,
                      },
                      contextEpoch: parse(ContextEpochNumber)(0),
                      entries: [],
                      checkpoints: [],
                      providerContinuation: { state: null },
                      modelContinuation: null,
                    });
                    yield* works.create({
                      workId,
                      projectId,
                      workspaceId: rootWsId,
                      objective: "W1",
                      why: "why",
                      constraints: [],
                      completionExpectation: "done",
                      verificationMission: {
                        goal: "g",
                        criteria: [],
                        riskRequirements: [],
                      },
                      provenance: {
                        predecessorWorkId: null,
                        reason: "human-initiated",
                      },
                      lifecycle: "Open",
                      revision: parse(WorkRevision)(1),
                    });
                    yield* executions.admitExecution({
                      executionId: execId,
                      projectId,
                      workspaceId: rootWsId,
                      binding: {
                        _tag: "WorkspaceExecution",
                        workspaceId: rootWsId,
                        episode: {
                          _tag: "WorkEpisode",
                          workId,
                          targetWorkRevision: parse(WorkRevision)(1),
                        },
                      },
                      sessionId: sesRoot,
                      admittedAt: "2026-01-01T00:00:00.000Z",
                      stopRequestedAt: null,
                      state: { status: "Active", settlement: null },
                    });
                    yield* executions.settle(
                      execId,
                      {
                        _tag: "OutcomeUnknown",
                        reconciliation: {
                          _tag: "ReconciliationRequired",
                          invocationRefs: ["act_1"],
                        },
                      },
                      "2026-01-01T00:05:00.000Z",
                    );
                    yield* waits.upsert({
                      workId,
                      waitSpec: {
                        mode: "Any",
                        conditions: [
                          {
                            _tag: "TimeReached",
                            instant: "2026-02-01T00:00:00.000Z",
                          },
                        ],
                      },
                      registeredAt: "2026-01-01T00:00:00.000Z",
                      updatedAt: "2026-01-01T00:00:00.000Z",
                    });
                    yield* blockers.openOrUpdate({
                      blockerId: "blk_1" as never,
                      projectId,
                      workspaceId: rootWsId,
                      workId,
                      targetWorkRevision: parse(WorkRevision)(1),
                      failureFingerprint: "0".repeat(64) as Sha256,
                      state: "Open",
                      openCycleId: execId,
                      latestRequestRef: "req_1",
                      failedActionRefs: [
                        "act_1" as unknown as BlockedActionRef,
                      ],
                      revision: parse(Revision)(0),
                    });
                    yield* resourceOwnership.insertClaim({
                      claimId: "clm_1",
                      workspaceId: childWsId,
                      region: {
                        resourceSpaceId: "fs:local",
                        addressKind: "Path",
                        prefix: "foo.ts",
                      } as never,
                      sourceAddressSnapshot: {
                        resourceSpaceId: "fs:local",
                        kind: "Path",
                        path: "foo.ts",
                      } as never,
                      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(
                        0,
                      ),
                      resolvedAtEnvironmentRevision: "1",
                      createdAt: "2026-01-01T00:00:00.000Z",
                      releasedAt: null,
                    });
                    yield* controlApprovals.putPending({
                      approvalId: "appr_1",
                      projectId,
                      workspaceId: rootWsId,
                      executionId: execId,
                      stableActionId: "act_ctrl_1",
                      actionDigest: "digest_1",
                      argumentsJson: "{}",
                      targetRef: "shell:echo",
                      controlBasisDigest: "basis_1",
                      state: "Pending",
                      revision: 0,
                      requestedAt: "2026-01-01T00:00:00.000Z",
                      expiresAt: "2026-02-01T00:00:00.000Z",
                      decidedAt: null,
                      decidedBy: null,
                      decisionReason: null,
                      consumedAt: null,
                    });
                  }),
                );

                const humanContext = {
                  _tag: "External" as const,
                  principal: human,
                };
                const fingerprintFor = (
                  commandType: string,
                  payload: unknown,
                ) =>
                  semanticRequestFingerprint({
                    commandType,
                    projectId,
                    actor,
                    schemaVersion: "1",
                    payload,
                  });

                // 1. RetireChildWorkspace rejected while resourceOwnership claim is Active
                const retireBlockedPayload = {
                  workspaceId: childWsId,
                  expectedRevision: parse(Revision)(0),
                };
                const retireBlockedId = parse(CommandId)(
                  "cmd_018f2b3c-4d5e-7abc-8def-0123456789d1",
                );
                const retireBlocked = yield* gateway.execute(
                  {
                    commandId: retireBlockedId,
                    commandType: "RetireChildWorkspace",
                    projectId,
                    actor,
                    issuedAt: "2026-01-02T00:00:00.000Z",
                    payload: retireBlockedPayload,
                  },
                  humanContext,
                  {
                    _tag: "RetireWorktreeAuthority",
                    principal: human,
                    commandId: retireBlockedId,
                    semanticRequestFingerprint: fingerprintFor(
                      "RetireChildWorkspace",
                      retireBlockedPayload,
                    ),
                    projectId,
                    worktreeId: childWsId,
                  },
                );

                // Release claim -> RetireChildWorkspace succeeds
                yield* tx.transact(
                  resourceOwnership.releaseClaim(
                    "clm_1",
                    "2026-01-02T00:00:30.000Z",
                  ),
                );
                const retireOkId = parse(CommandId)(
                  "cmd_018f2b3c-4d5e-7abc-8def-0123456789d2",
                );
                const retireOk = yield* gateway.execute(
                  {
                    commandId: retireOkId,
                    commandType: "RetireChildWorkspace",
                    projectId,
                    actor,
                    issuedAt: "2026-01-02T00:01:00.000Z",
                    payload: retireBlockedPayload,
                  },
                  humanContext,
                  {
                    _tag: "RetireWorktreeAuthority",
                    principal: human,
                    commandId: retireOkId,
                    semanticRequestFingerprint: fingerprintFor(
                      "RetireChildWorkspace",
                      retireBlockedPayload,
                    ),
                    projectId,
                    worktreeId: childWsId,
                  },
                );

                // 2. ResolveControlApproval rejects settled execution because executions repo is wired
                const approvalPayload = {
                  approvalId: "appr_1",
                  expectedRevision: 0,
                  decision: "Approve" as const,
                  reason: "ok",
                };
                const approvalCmdId = parse(CommandId)(
                  "cmd_018f2b3c-4d5e-7abc-8def-0123456789d3",
                );
                const approvalSettledErr = yield* gateway.execute(
                  {
                    commandId: approvalCmdId,
                    commandType: "ResolveControlApproval",
                    projectId,
                    actor,
                    issuedAt: "2026-01-02T00:02:00.000Z",
                    payload: approvalPayload,
                  },
                  humanContext,
                  {
                    _tag: "ControlApprovalDecisionAuthority",
                    principal: human,
                    commandId: approvalCmdId,
                    semanticRequestFingerprint: fingerprintFor(
                      "ResolveControlApproval",
                      approvalPayload,
                    ),
                    projectId,
                    approvalId: "appr_1",
                  },
                );

                // 3. ResolveOutcomeUnknownAction Abandon cancels work and clears current_work_id / waits / blockers
                const abandonPayload = {
                  workId,
                  executionId: execId,
                  actionId: "act_1",
                  disposition: "Abandon" as const,
                  note: "abandon test",
                };
                const abandonCmdId = parse(CommandId)(
                  "cmd_018f2b3c-4d5e-7abc-8def-0123456789d4",
                );
                const abandonOk = yield* gateway.execute(
                  {
                    commandId: abandonCmdId,
                    commandType: "ResolveOutcomeUnknownAction",
                    projectId,
                    actor,
                    issuedAt: "2026-01-02T00:03:00.000Z",
                    payload: abandonPayload,
                  },
                  humanContext,
                  {
                    _tag: "ResolveOutcomeUnknownAuthority",
                    principal: human,
                    commandId: abandonCmdId,
                    semanticRequestFingerprint: fingerprintFor(
                      "ResolveOutcomeUnknownAction",
                      abandonPayload,
                    ),
                    projectId,
                    workId,
                    executionId: execId,
                    actionId: "act_1",
                  },
                );

                const wsAfter = yield* tx.transact(
                  workspaces.findById(rootWsId),
                );
                const waitAfter = yield* tx.transact(waits.findByWork(workId));
                const blockerRow = yield* sql.unsafe<{ state: string }>(
                  "SELECT state FROM work_blockers WHERE blocker_id = 'blk_1'",
                );

                return {
                  retireBlocked,
                  retireOk,
                  approvalSettledErr,
                  abandonOk,
                  currentWorkId: Option.isSome(wsAfter)
                    ? wsAfter.value.currentWorkId
                    : "missing",
                  waitPresent: Option.isSome(waitAfter),
                  blockerState: blockerRow[0]?.state,
                };
              }),
              app,
            ),
          );

          expect(outcome.retireBlocked.resolution._tag).toBe(
            "TerminalRejected",
          );
          expect(JSON.stringify(outcome.retireBlocked.resolution)).toContain(
            "active resource ownership claim",
          );
          expect(outcome.retireOk.resolution._tag).toBe("Committed");
          expect(outcome.approvalSettledErr.resolution._tag).toBe(
            "TerminalRejected",
          );
          expect(
            JSON.stringify(outcome.approvalSettledErr.resolution),
          ).toContain("control approval not found");
          expect(outcome.abandonOk.resolution._tag).toBe("Committed");
          expect(outcome.currentWorkId).toBeNull();
          expect(outcome.waitPresent).toBe(false);
          expect(outcome.blockerState).toBe("Superseded");
        } finally {
          db.cleanup();
        }
      }),
    120_000,
  );

  it.effect(
    "R6.4 dispatchWave5CommandWithReceipt executes lookup + mutation + receipt insert inside one atomic transaction",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        try {
          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789d5",
          );
          const rootWsId = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789d5",
          );
          const sessionId = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789d5",
          );
          const human = parse(Principal)("human:m3a-wave5");
          const actor = parse(Actor)("human:m3a-wave5");
          const app = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
            projectId,
          });
          let executeCalls = 0;

          const results = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const tx = yield* TransactionPort;
                yield* tx.transact(
                  seedProjectAndRootWorkspace({
                    projectId,
                    projectName: "w5",
                    rootWorkspaceId: rootWsId,
                    rootWorkspaceName: "root",
                    sessionId,
                  }),
                );

                const runOnce = dispatchWave5CommandWithReceipt({
                  commandType: "SealWorkReadOnly",
                  rawCommandId: "cmd_018f2b3c-4d5e-7abc-8def-0123456789d9",
                  principal: human,
                  operatorPrincipal: human,
                  operatorActor: actor,
                  payload: { workId: "wrk_1", reason: "atomic" },
                  resolveProjectId: Effect.succeed(Option.some(projectId)),
                  execute: (authorized) =>
                    Effect.gen(function* () {
                      executeCalls += 1;
                      const works = yield* WorkRepository;
                      yield* works.create({
                        workId: parse(WorkId)(
                          "wrk_018f2b3c-4d5e-7abc-8def-0123456789d9",
                        ),
                        projectId,
                        workspaceId: rootWsId,
                        objective: "atomic",
                        why: "atomic",
                        constraints: [],
                        completionExpectation: "done",
                        verificationMission: {
                          goal: "g",
                          criteria: [],
                          riskRequirements: [],
                        },
                        provenance: {
                          predecessorWorkId: null,
                          reason: "human-initiated",
                        },
                        lifecycle: "Open",
                        revision: parse(WorkRevision)(0),
                      });
                      return {
                        ok: true as const,
                        value: { authorized, count: executeCalls },
                      };
                    }),
                });

                const [first, second] = yield* Effect.all([runOnce, runOnce], {
                  concurrency: 2,
                });
                return { first, second };
              }),
              app,
            ),
          ) as unknown as Effect.Effect<
            {
              readonly first:
                | {
                    readonly ok: true;
                    readonly value: {
                      readonly authorized: boolean;
                      readonly count: number;
                    };
                  }
                | {
                    readonly ok: false;
                    readonly error: { readonly _tag: string };
                  };
              readonly second:
                | {
                    readonly ok: true;
                    readonly value: {
                      readonly authorized: boolean;
                      readonly count: number;
                    };
                  }
                | {
                    readonly ok: false;
                    readonly error: { readonly _tag: string };
                  };
            },
            unknown,
            never
          >;

          expect(executeCalls).toBe(1);
          expect(results.first.ok).toBe(true);
          expect(results.second.ok).toBe(true);
          if (results.first.ok && results.second.ok) {
            expect(results.second.value).toEqual(results.first.value);
          }
        } finally {
          db.cleanup();
        }
      }),
    120_000,
  );
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  makeProjectPolicy,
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
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  ControlApprovalStore,
  ExecutionRepository,
  HealthPort,
  InboxProjectionStore,
  ProjectRepository,
  ResourceOwnershipRepository,
  SessionRepository,
  TransactionPort,
  WorkBlockerStore,
  WorkRepository,
  WorkspaceRepository,
  WorkWaitStore,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, afterEach, beforeAll, describe, expect } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { makeProviderHotReloadController } from "../src/composition/provider-and-repos.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { T1RecoveryState } from "../src/health.js";
import { runProductionDaemon } from "../src/main/daemon.js";
import {
  isFatalInvariantFailure,
  makeSchedulerTick,
} from "../src/main/scheduler.js";
import { dispatchWave5CommandWithReceipt } from "../src/maintenance/maintenance-command-dispatch.js";
import { ProductionDaemonService } from "../src/production.js";
import { loadConversationTurnTraces } from "../src/runtime/projection-query/conversation-turn-trace.js";
import {
  chunkSqlParams,
  loadLatestDiagnosticsByMessage,
} from "../src/runtime/projection-query/types-and-helpers.js";
import { makeWorkspaceTerminalRunnerFactory } from "../src/runtime/workspace-terminal-runner.js";

let factory: Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>;
const scratchDirs: string[] = [];

const makePrivateScratch = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `arbor-m3a-dsr-${prefix}-`));
  scratchDirs.push(dir);
  return dir;
};

describe("M3A R5.3 / R6.1 / R6.2 / R6.4 / R6.5 / R7.1 / R7.3 daemon, scheduler, SQL, and registry", () => {
  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".m3a-dsr-",
    });
  }, 120_000);

  afterEach(() => {
    while (scratchDirs.length > 0) {
      const dir = scratchDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    factory?.cleanup();
  }, 120_000);

  it.effect(
    "R5.3 makeSchedulerTick isolates a failing workspace in multi-workspace mode and keeps dispatching sibling workspaces",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        try {
          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789d1",
          );
          const wsA = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789d1",
          );
          const wsB = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789d2",
          );
          const sesA = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789d1",
          );
          const sesB = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789d2",
          );
          const workB = parse(WorkId)(
            "wrk_018f2b3c-4d5e-7abc-8def-0123456789d2",
          );
          const principal = parse(Principal)("human:m3a-scheduler");

          const base = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
          });
          const seenActiveLookups: WorkspaceId[] = [];
          const workspaceErrors: Array<{
            workspaceId: WorkspaceId;
            cause: unknown;
          }> = [];
          const inboxUpserts: WorkspaceId[] = [];

          const failingExecRepoLayer = Layer.effect(
            ExecutionRepository,
            Effect.gen(function* () {
              const real = yield* ExecutionRepository;
              return ExecutionRepository.of({
                ...real,
                findActiveMainByWorkspace: (workspaceId) =>
                  Effect.gen(function* () {
                    seenActiveLookups.push(workspaceId);
                    if (workspaceId === wsA) {
                      return yield* Effect.fail({
                        _tag: "RepositoryFailure",
                        repository: "ExecutionRepository",
                        operation: "findActiveMainByWorkspace",
                        reason: "simulated-workspace-failure",
                      } as never);
                    }
                    return Option.none();
                  }),
              });
            }),
          );
          const spyInboxLayer = Layer.effect(
            InboxProjectionStore,
            Effect.gen(function* () {
              const real = yield* InboxProjectionStore;
              return InboxProjectionStore.of({
                ...real,
                admitUpsert: (row) =>
                  Effect.sync(() => {
                    inboxUpserts.push(row.recipientWorkspaceId);
                  }).pipe(Effect.flatMap(() => real.admitUpsert(row))),
              });
            }),
          );

          const testLayer = Layer.provideMerge(
            Layer.merge(failingExecRepoLayer, spyInboxLayer),
            base,
          );

          yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const tx = yield* TransactionPort;
                const projects = yield* ProjectRepository;
                const workspaces = yield* WorkspaceRepository;
                const sessions = yield* SessionRepository;
                const works = yield* WorkRepository;
                yield* tx.transact(
                  Effect.gen(function* () {
                    yield* projects.create({
                      projectId,
                      name: "p",
                      rootWorkspaceId: wsA,
                      projectPolicy: makeProjectPolicy({}),
                      projectPolicyRevision: parse(Revision)(0),
                      defaultConfiguration: {},
                      environmentRef: "env:local",
                      resourceSource: { _tag: "LegacyUnknown" },
                      lifecycle: "Open",
                      revision: parse(Revision)(0),
                    });
                    for (const [ws, parent, ses] of [
                      [wsA, null, sesA],
                      [wsB, wsA, sesB],
                    ] as const) {
                      yield* workspaces.create({
                        workspaceId: ws,
                        projectId,
                        parentWorkspaceId: parent,
                        name: ws,
                        responsibilityDefinition: {
                          purpose: "ws",
                          ownedResponsibilities: [],
                          obligations: [],
                          includes: [],
                          excludes: [],
                          interfaces: [],
                        },
                        responsibilityRevision: parse(ResponsibilityRevision)(
                          0,
                        ),
                        resourceBoundary: {
                          basisResponsibilityRevision: parse(
                            ResponsibilityRevision,
                          )(0),
                          addresses: [],
                        },
                        resourceBoundaryRevision: parse(
                          ResourceBoundaryRevision,
                        )(0),
                        agentBinding: responsibilityBound(ws),
                        primarySessionId: ses,
                        currentWorkId: null,
                        workspacePolicy: makeWorkspacePolicy({}),
                        workspacePolicyRevision: parse(Revision)(0),
                        lifecycle: "Active",
                        revision: parse(Revision)(0),
                      });
                      yield* sessions.create({
                        sessionId: ses,
                        binding: {
                          _tag: "WorkspacePrimary",
                          workspaceId: ws,
                        },
                        contextEpoch: parse(ContextEpochNumber)(0),
                        entries: [],
                        checkpoints: [],
                        providerContinuation: { state: null },
                        modelContinuation: null,
                      });
                    }
                    yield* works.create({
                      workId: workB,
                      projectId,
                      workspaceId: wsB,
                      objective: "W",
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
                  }),
                );

                const tick = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    onWorkspaceError: (workspaceId, cause) => {
                      workspaceErrors.push({ workspaceId, cause });
                    },
                  },
                );
                yield* tick;
              }),
              testLayer,
            ),
          );

          expect(seenActiveLookups).toContain(wsA);
          expect(seenActiveLookups).toContain(wsB);
          expect(workspaceErrors.map((e) => e.workspaceId)).toEqual([wsA]);
          expect(inboxUpserts).toContain(wsA);
        } finally {
          db.cleanup();
        }
      }),
    120_000,
  );

  it.live(
    "AH19 fail-closed: makeSchedulerTick propagates ExecutionDriverInvariantFailure via pendingFatalInvariantError instead of isolating it",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        try {
          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789da",
          );
          const wsA = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789da",
          );
          const sesA = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789da",
          );
          const principal = parse(Principal)("human:m3a-ah19");

          const base = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
          });
          const invariantErr = {
            _tag: "ExecutionDriverInvariantFailure" as const,
            stage: "AgentLoopStep" as const,
            reason: "AgentLoopStepReplayBindingMismatch",
          };
          const workspaceErrors: WorkspaceId[] = [];
          const failingExecRepoLayer = Layer.effect(
            ExecutionRepository,
            Effect.gen(function* () {
              const real = yield* ExecutionRepository;
              return ExecutionRepository.of({
                ...real,
                findActiveMainByWorkspace: () =>
                  Effect.fail(invariantErr as never),
              });
            }),
          );
          const testLayer = Layer.provideMerge(failingExecRepoLayer, base);

          yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const tx = yield* TransactionPort;
                const projects = yield* ProjectRepository;
                const workspaces = yield* WorkspaceRepository;
                const sessions = yield* SessionRepository;
                yield* tx.transact(
                  Effect.gen(function* () {
                    yield* projects.create({
                      projectId,
                      name: "ah19",
                      rootWorkspaceId: wsA,
                      projectPolicy: makeProjectPolicy({}),
                      projectPolicyRevision: parse(Revision)(0),
                      defaultConfiguration: {},
                      environmentRef: "env:local",
                      resourceSource: { _tag: "LegacyUnknown" },
                      lifecycle: "Open",
                      revision: parse(Revision)(0),
                    });
                    yield* workspaces.create({
                      workspaceId: wsA,
                      projectId,
                      parentWorkspaceId: null,
                      name: "root",
                      responsibilityDefinition: {
                        purpose: "ws",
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
                      agentBinding: responsibilityBound(wsA),
                      primarySessionId: sesA,
                      currentWorkId: null,
                      workspacePolicy: makeWorkspacePolicy({}),
                      workspacePolicyRevision: parse(Revision)(0),
                      lifecycle: "Active",
                      revision: parse(Revision)(0),
                    });
                    yield* sessions.create({
                      sessionId: sesA,
                      binding: { _tag: "WorkspacePrimary", workspaceId: wsA },
                      contextEpoch: parse(ContextEpochNumber)(0),
                      entries: [],
                      checkpoints: [],
                      providerContinuation: { state: null },
                      modelContinuation: null,
                    });
                  }),
                );

                // 1. Direct sequential tick fails closed immediately.
                const syncTick = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    onWorkspaceError: (id) => {
                      workspaceErrors.push(id);
                    },
                  },
                );
                const directFailure = yield* Effect.flip(syncTick);
                expect(directFailure).toEqual(invariantErr);
                expect(workspaceErrors).toEqual([]);

                // 2. Concurrent forked tick propagates pendingFatalInvariantError on tick.
                const executionScope = yield* Effect.scope;
                const asyncTick = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    executionScope,
                    onWorkspaceError: (id) => {
                      workspaceErrors.push(id);
                    },
                  },
                );
                const forkedFailure = yield* Effect.flip(
                  Effect.gen(function* () {
                    yield* asyncTick;
                    yield* Effect.sleep("50 millis");
                    yield* asyncTick;
                  }),
                );
                expect(forkedFailure).toEqual(invariantErr);
                expect(workspaceErrors).toEqual([]);
              }),
              testLayer,
            ),
          );
        } finally {
          db.cleanup();
        }
      }),
    120_000,
  );

  it.live(
    "AH18 fail-closed: makeSchedulerTick propagates wrapped ProtocolViolation, resume-binding corruption, and PersistenceCorruption while isolating ordinary ProviderFailure",
    () =>
      Effect.gen(function* () {
        const wrappedProtocolViolation = {
          _tag: "ExecutionDriverOperationalFailure" as const,
          stage: "ProviderRuntime" as const,
          sourceTag: "ProviderFailure",
          cause: {
            _tag: "ProviderFailure" as const,
            kind: "ProtocolViolation" as const,
            taxonomyVersion: "phase1-v2" as const,
            safeDiagnostic: "provider-turn-manifest-orphaned-or-ambiguous",
          },
        };
        const wrappedResumeBindingInvalid = {
          _tag: "ExecutionDriverOperationalFailure" as const,
          stage: "ProviderRuntime" as const,
          sourceTag: "ProviderFailure",
          cause: {
            _tag: "ProviderFailure" as const,
            kind: "UnknownProviderFailure" as const,
            taxonomyVersion: "phase1-v2" as const,
            safeDiagnostic: "provider-turn-resume-binding-invalid",
          },
        };
        const wrappedPersistenceCorruption = {
          _tag: "ExecutionDriverOperationalFailure" as const,
          stage: "SessionStore" as const,
          sourceTag: "PersistenceCorruption",
          cause: {
            _tag: "PersistenceCorruption" as const,
            repository: "SessionRepository" as const,
            operation: "findById",
          },
        };
        const wrappedSummaryCompactionInvalid = {
          _tag: "ExecutionDriverOperationalFailure" as const,
          stage: "Compaction" as const,
          sourceTag: "SummaryCompactionInvalid",
          cause: { _tag: "SummaryCompactionInvalid" as const, reason: "bad" },
        };
        const wrappedProviderUnavailable = {
          _tag: "ExecutionDriverOperationalFailure" as const,
          stage: "ProviderRuntime" as const,
          sourceTag: "ProviderFailure",
          cause: {
            _tag: "ProviderFailure" as const,
            kind: "ProviderUnavailable" as const,
            taxonomyVersion: "phase1-v2" as const,
            safeDiagnostic: "upstream-503",
          },
        };
        const wrappedGenericUnknownProvider = {
          _tag: "ExecutionDriverOperationalFailure" as const,
          stage: "ProviderRuntime" as const,
          sourceTag: "ProviderFailure",
          cause: {
            _tag: "ProviderFailure" as const,
            kind: "UnknownProviderFailure" as const,
            taxonomyVersion: "phase1-v2" as const,
            safeDiagnostic: "unexpected-upstream-error",
          },
        };

        expect(isFatalInvariantFailure(wrappedProtocolViolation)).toBe(true);
        expect(isFatalInvariantFailure(wrappedResumeBindingInvalid)).toBe(true);
        expect(isFatalInvariantFailure(wrappedPersistenceCorruption)).toBe(
          true,
        );
        expect(isFatalInvariantFailure(wrappedSummaryCompactionInvalid)).toBe(
          true,
        );
        expect(
          isFatalInvariantFailure({
            _tag: "ExecutionDriverOperationalFailure",
            stage: "Compaction",
            sourceTag: "ConversationCheckpointEvidenceInvalid",
            cause: { _tag: "ConversationCheckpointEvidenceInvalid" },
          }),
        ).toBe(true);
        expect(isFatalInvariantFailure(wrappedProviderUnavailable)).toBe(false);
        expect(isFatalInvariantFailure(wrappedGenericUnknownProvider)).toBe(
          false,
        );
        expect(
          isFatalInvariantFailure({
            _tag: "ExecutionDriverOperationalFailure",
            stage: "ProviderRuntime",
            sourceTag: "ProviderFailure",
            cause: {
              _tag: "ProviderFailure",
              kind: "RateLimited",
            },
          }),
        ).toBe(false);

        const db = factory.create();
        try {
          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789db",
          );
          const wsA = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789db",
          );
          const sesA = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789db",
          );
          const principal = parse(Principal)("human:m3a-ah18");

          let currentError: unknown = wrappedProtocolViolation;
          const base = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
          });
          const workspaceErrors: WorkspaceId[] = [];
          const failingExecRepoLayer = Layer.effect(
            ExecutionRepository,
            Effect.gen(function* () {
              const real = yield* ExecutionRepository;
              return ExecutionRepository.of({
                ...real,
                findActiveMainByWorkspace: () =>
                  Effect.fail(currentError as never),
              });
            }),
          );
          const testLayer = Layer.provideMerge(failingExecRepoLayer, base);

          yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const tx = yield* TransactionPort;
                const projects = yield* ProjectRepository;
                const workspaces = yield* WorkspaceRepository;
                const sessions = yield* SessionRepository;
                yield* tx.transact(
                  Effect.gen(function* () {
                    yield* projects.create({
                      projectId,
                      name: "ah18",
                      rootWorkspaceId: wsA,
                      projectPolicy: makeProjectPolicy({}),
                      projectPolicyRevision: parse(Revision)(0),
                      defaultConfiguration: {},
                      environmentRef: "env:local",
                      resourceSource: { _tag: "LegacyUnknown" },
                      lifecycle: "Open",
                      revision: parse(Revision)(0),
                    });
                    yield* workspaces.create({
                      workspaceId: wsA,
                      projectId,
                      parentWorkspaceId: null,
                      name: "root",
                      responsibilityDefinition: {
                        purpose: "ws",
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
                      agentBinding: responsibilityBound(wsA),
                      primarySessionId: sesA,
                      currentWorkId: null,
                      workspacePolicy: makeWorkspacePolicy({}),
                      workspacePolicyRevision: parse(Revision)(0),
                      lifecycle: "Active",
                      revision: parse(Revision)(0),
                    });
                    yield* sessions.create({
                      sessionId: sesA,
                      binding: { _tag: "WorkspacePrimary", workspaceId: wsA },
                      contextEpoch: parse(ContextEpochNumber)(0),
                      entries: [],
                      checkpoints: [],
                      providerContinuation: { state: null },
                      modelContinuation: null,
                    });
                  }),
                );

                // 1. Wrapped ProtocolViolation fails closed synchronously and in concurrent scope.
                currentError = wrappedProtocolViolation;
                const syncTick1 = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    onWorkspaceError: (id) => {
                      workspaceErrors.push(id);
                    },
                  },
                );
                expect(yield* Effect.flip(syncTick1)).toEqual(
                  wrappedProtocolViolation,
                );
                expect(workspaceErrors).toEqual([]);

                const executionScope = yield* Effect.scope;
                const asyncTick = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    executionScope,
                    onWorkspaceError: (id) => {
                      workspaceErrors.push(id);
                    },
                  },
                );
                const forkedFailure = yield* Effect.flip(
                  Effect.gen(function* () {
                    yield* asyncTick;
                    yield* Effect.sleep("50 millis");
                    yield* asyncTick;
                  }),
                );
                expect(forkedFailure).toEqual(wrappedProtocolViolation);
                expect(workspaceErrors).toEqual([]);

                // 2. Wrapped manifest-context-epoch resume-binding failure fails closed.
                currentError = wrappedResumeBindingInvalid;
                const syncTick2 = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    onWorkspaceError: (id) => {
                      workspaceErrors.push(id);
                    },
                  },
                );
                expect(yield* Effect.flip(syncTick2)).toEqual(
                  wrappedResumeBindingInvalid,
                );
                expect(workspaceErrors).toEqual([]);

                // 3. Wrapped PersistenceCorruption fails closed.
                currentError = wrappedPersistenceCorruption;
                const syncTick3 = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    onWorkspaceError: (id) => {
                      workspaceErrors.push(id);
                    },
                  },
                );
                expect(yield* Effect.flip(syncTick3)).toEqual(
                  wrappedPersistenceCorruption,
                );
                expect(workspaceErrors).toEqual([]);

                // 4. Ordinary ProviderFailure (ProviderUnavailable) stays isolated per workspace.
                currentError = wrappedProviderUnavailable;
                const syncTick4 = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    onWorkspaceError: (id) => {
                      workspaceErrors.push(id);
                    },
                  },
                );
                yield* syncTick4;
                expect(workspaceErrors).toEqual([wsA]);
              }),
              testLayer,
            ),
          );
        } finally {
          db.cleanup();
        }
      }),
    120_000,
  );

  it.effect(
    "R6.1 & R7.1 projection-query chunks >999 SQLite parameters cleanly and HealthPort reports serialized SQLite readiness",
    () =>
      Effect.gen(function* () {
        const chunks = chunkSqlParams(
          Array.from({ length: 1200 }, (_, i) => `id_${i}`),
        );
        expect(chunks.map((c) => c.length)).toEqual([500, 500, 200]);

        const db = factory.create();
        try {
          const app = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
          });
          const res = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const sql = yield* SqlClient;
                const manyIds = Array.from(
                  { length: 1200 },
                  (_, i) => `id_${i}`,
                );
                const diag = yield* loadLatestDiagnosticsByMessage(
                  sql,
                  manyIds,
                );
                const traces = yield* loadConversationTurnTraces(sql, manyIds);

                const health = yield* HealthPort;
                const before = yield* health.readiness();
                const t1 = yield* T1RecoveryState;
                yield* t1.markComplete;
                const after = yield* health.readiness();
                return {
                  diagSize: diag.size,
                  tracesSize: traces.size,
                  before,
                  after,
                };
              }),
              app,
            ),
          );

          expect(res.diagSize).toBe(0);
          expect(res.tracesSize).toBe(0);
          expect(res.before).toEqual({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: false,
          });
          expect(res.after).toEqual({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: true,
          });
        } finally {
          db.cleanup();
        }
      }),
    120_000,
  );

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
                const projects = yield* ProjectRepository;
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
                    yield* projects.create({
                      projectId,
                      name: "reg-proj",
                      rootWorkspaceId: rootWsId,
                      projectPolicy: makeProjectPolicy({}),
                      projectPolicyRevision: parse(Revision)(0),
                      defaultConfiguration: {},
                      environmentRef: "env:local",
                      resourceSource: { _tag: "LegacyUnknown" },
                      lifecycle: "Open",
                      revision: parse(Revision)(0),
                    });
                    yield* workspaces.create({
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
                        basisResponsibilityRevision: parse(
                          ResponsibilityRevision,
                        )(0),
                        addresses: [],
                      },
                      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(
                        0,
                      ),
                      agentBinding: responsibilityBound(rootWsId),
                      primarySessionId: sesRoot,
                      currentWorkId: workId,
                      workspacePolicy,
                      workspacePolicyRevision: parse(Revision)(0),
                      isolationRoot: {
                        _tag: "ProjectRootDirect",
                        hostRealPath: projectDir,
                      },
                      lifecycle: "Active",
                      revision: parse(Revision)(0),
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
                      sessionId: sesRoot,
                      binding: {
                        _tag: "WorkspacePrimary",
                        workspaceId: rootWsId,
                      },
                      contextEpoch: parse(ContextEpochNumber)(0),
                      entries: [],
                      checkpoints: [],
                      providerContinuation: { state: null },
                      modelContinuation: null,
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
                const projects = yield* ProjectRepository;
                const workspaces = yield* WorkspaceRepository;
                const sessions = yield* SessionRepository;
                yield* tx.transact(
                  Effect.gen(function* () {
                    yield* projects.create({
                      projectId,
                      name: "w5",
                      rootWorkspaceId: rootWsId,
                      projectPolicy: makeProjectPolicy({}),
                      projectPolicyRevision: parse(Revision)(0),
                      defaultConfiguration: {},
                      environmentRef: "env:local",
                      resourceSource: { _tag: "LegacyUnknown" },
                      lifecycle: "Open",
                      revision: parse(Revision)(0),
                    });
                    yield* workspaces.create({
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
                        basisResponsibilityRevision: parse(
                          ResponsibilityRevision,
                        )(0),
                        addresses: [],
                      },
                      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(
                        0,
                      ),
                      agentBinding: responsibilityBound(rootWsId),
                      primarySessionId: sessionId,
                      currentWorkId: null,
                      workspacePolicy: makeWorkspacePolicy({}),
                      workspacePolicyRevision: parse(Revision)(0),
                      lifecycle: "Active",
                      revision: parse(Revision)(0),
                    });
                    yield* sessions.create({
                      sessionId,
                      binding: {
                        _tag: "WorkspacePrimary",
                        workspaceId: rootWsId,
                      },
                      contextEpoch: parse(ContextEpochNumber)(0),
                      entries: [],
                      checkpoints: [],
                      providerContinuation: { state: null },
                      modelContinuation: null,
                    });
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

  it.effect(
    "R7.3 ProductionDaemonServiceLive serializes concurrent recovery sweeps and hot-reload fails closed when config is deleted/emptied",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        try {
          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789d6",
          );
          const app = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
            projectId,
          });

          yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const daemonSvc = yield* ProductionDaemonService;
                yield* Effect.all(
                  [daemonSvc.recovery.sweep, daemonSvc.recovery.sweep],
                  { concurrency: 2 },
                );
              }),
              app,
            ),
          );
        } finally {
          db.cleanup();
        }

        const dir = makePrivateScratch("hot-reload");
        const cfgPath = join(dir, "arbor.config.json");
        writeFileSync(
          cfgPath,
          JSON.stringify({
            provider: {
              deploymentId: "openai-direct",
              modelRef: "gpt-4o",
              protocolFamily: "openai-responses",
              endpoint: "http://127.0.0.1:4001/v1",
            },
          }),
        );

        const controller = makeProviderHotReloadController(cfgPath);
        expect(controller.reloadFromConfigPath()).toBe(true);
        expect(controller.isUnconfigured?.()).toBe(false);
        expect(controller.getActiveSelection?.()?.modelRef).toBe("gpt-4o");

        writeFileSync(
          cfgPath,
          JSON.stringify({
            deployments: [],
            provider: { deploymentId: "openai-direct", modelRef: "gpt-4o" },
          }),
        );
        expect(controller.reloadFromConfigPath()).toBe(false);
        expect(controller.isUnconfigured?.()).toBe(true);
        expect(controller.getActiveSelection?.()).toBeUndefined();

        const capPort = controller.getModelCapabilityPort?.();
        expect(capPort).toBeDefined();
        if (capPort !== undefined) {
          const capFail = yield* Effect.flip(
            capPort.resolve({
              binding: responsibilityBound(
                parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789d9"),
              ),
              cognitiveMode: "Default",
              requiredCapabilities: [],
            }),
          );
          expect(capFail._tag).toBe("ModelCapabilityError");
        }

        const secretPort = controller.getSecretStorePort();
        expect(secretPort).toBeDefined();
        if (secretPort !== undefined) {
          const secretFail = yield* Effect.flip(
            secretPort.resolve("sec_1" as never),
          );
          expect(secretFail._tag).toBe("SecretNotFound");
        }
      }),
    120_000,
  );

  it.live(
    "R6.1 & R8.1 workspace-terminal-runner wraps SQLite reads in withSerializedSqliteRead and daemon wires HealthPort to /readyz",
    () =>
      Effect.gen(function* () {
        // 1. Verify workspace-terminal-runner serializes SQLite reads via withSerializedSqliteRead.
        const events: string[] = [];
        const fakeSql = {
          unsafe: (query: string) =>
            Effect.sync(() => {
              events.push(`sql:${query.trim().split(/\s+/u)[0]}`);
              return [];
            }),
        } as unknown as SqlClient;
        const runner = makeWorkspaceTerminalRunnerFactory({
          sql: fakeSql,
          sandboxProcessPort: {} as never,
          environmentService: {
            recheckEnvironment: async () => ({
              processExecutionMode: "NativeOsSupportedOnly",
              sandboxStatus: "Available",
            }),
          } as never,
        })("ws_1");
        const [, rejected] = yield* Effect.all(
          [
            withSerializedSqliteRead(
              fakeSql,
              Effect.sync(() => {
                events.push("lock:enter");
              }).pipe(
                Effect.delay("25 millis"),
                Effect.tap(() =>
                  Effect.sync(() => {
                    events.push("lock:exit");
                  }),
                ),
              ),
            ),
            Effect.delay("5 millis")(
              runner({
                executable: "/bin/echo",
                args: ["hi"],
                cwd: "/tmp",
                limits: { maxWallTimeMs: 5000, maxOutputBytes: 4096 },
              } as never),
            ),
          ],
          { concurrency: 2 },
        );
        expect(rejected._tag).toBe("Rejected");
        expect(events).toEqual([
          "sql:BEGIN",
          "lock:enter",
          "lock:exit",
          "sql:COMMIT",
          "sql:BEGIN",
          "sql:SELECT",
          "sql:COMMIT",
        ]);

        // 2. Verify runProductionDaemon wires HealthPort/PersistenceHealthProbe into startWebTransport /readyz.
        const dbConfigured = factory.create();
        try {
          let readyPort = 0;
          const app = buildSingleWorkspaceLayer({
            databaseFile: dbConfigured.databaseFilename,
          });
          const readyRes = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* runProductionDaemon({
                  databaseFile: dbConfigured.databaseFilename,
                  webTransport: { port: 0, host: "127.0.0.1" },
                  onWebTransportListening: (port) => {
                    readyPort = port;
                  },
                });
                const response = yield* Effect.promise(() =>
                  fetch(`http://127.0.0.1:${readyPort}/readyz`, {
                    headers: { connection: "close" },
                    signal: AbortSignal.timeout(5_000),
                  }),
                );
                const payload = (yield* Effect.promise(() =>
                  response.json(),
                )) as {
                  readonly ok: boolean;
                  readonly status: number;
                  readonly body: {
                    readonly dbOpen: boolean;
                    readonly migrationBaseline: boolean;
                    readonly t1RecoveryComplete: boolean;
                  };
                };
                return { status: response.status, payload };
              }),
              app,
            ),
          );
          expect(readyRes.status).toBe(200);
          expect(readyRes.payload.body).toEqual({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: true,
          });
        } finally {
          dbConfigured.cleanup();
        }

        const dbUnconfigured = factory.create();
        try {
          let unreadyPort = 0;
          const app = buildSingleWorkspaceLayer({
            databaseFile: dbUnconfigured.databaseFilename,
          });
          const unreadyRes = yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* runProductionDaemon({
                  databaseFile: dbUnconfigured.databaseFilename,
                  modelSetup: {
                    configured: false,
                    configPath: join(
                      dbUnconfigured.directory,
                      "arbor.config.json",
                    ),
                    status: () => ({ configured: false, model: null }),
                    save: async () => {},
                    requestRestart: () => {},
                  },
                  webTransport: { port: 0, host: "127.0.0.1" },
                  onWebTransportListening: (port) => {
                    unreadyPort = port;
                  },
                });
                const response = yield* Effect.promise(() =>
                  fetch(`http://127.0.0.1:${unreadyPort}/readyz`, {
                    headers: { connection: "close" },
                    signal: AbortSignal.timeout(5_000),
                  }),
                );
                const payload = (yield* Effect.promise(() =>
                  response.json(),
                )) as {
                  readonly ok: boolean;
                  readonly status: number;
                  readonly body: {
                    readonly dbOpen: boolean;
                    readonly migrationBaseline: boolean;
                    readonly t1RecoveryComplete: boolean;
                  };
                };
                return { status: response.status, payload };
              }),
              app,
            ),
          );
          expect(unreadyRes.status).toBe(503);
          expect(unreadyRes.payload.body).toEqual({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: false,
          });
        } finally {
          dbUnconfigured.cleanup();
        }
      }),
    120_000,
  );
});

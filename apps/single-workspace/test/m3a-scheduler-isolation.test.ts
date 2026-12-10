import {
  ContextEpochNumber,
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
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  ExecutionRepository,
  InboxProjectionStore,
  ProjectRepository,
  SessionRepository,
  TransactionPort,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Deferred, Effect, Layer, Option } from "effect";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import {
  isFatalInvariantFailure,
  makeSchedulerTick,
} from "../src/main/scheduler.js";
import { seedProjectAndRootWorkspace } from "./m3a-daemon-scheduler-sql-registry.support.js";

let factory: Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>;

describe("M3A R5.3 / AH18 / AH19 scheduler isolation and fail-closed propagation", () => {
  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".m3a-dsr-",
    });
  }, 120_000);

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
                yield* tx.transact(
                  seedProjectAndRootWorkspace({
                    projectId,
                    projectName: "ah19",
                    rootWorkspaceId: wsA,
                    rootWorkspaceName: "root",
                    sessionId: sesA,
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
                yield* tx.transact(
                  seedProjectAndRootWorkspace({
                    projectId,
                    projectName: "ah18",
                    rootWorkspaceId: wsA,
                    rootWorkspaceName: "root",
                    sessionId: sesA,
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

  it.live(
    "fault-boundary: makeSchedulerTick catches Defects (Effect.die / sync throw) in runWorkspaceStepIsolated and records isolation error instead of silently killing forked fiber",
    () =>
      Effect.gen(function* () {
        const db = factory.create();
        try {
          const projectId = parse(ProjectId)(
            "prj_018f2b3c-4d5e-7abc-8def-0123456789dc",
          );
          const wsA = parse(WorkspaceId)(
            "ws_018f2b3c-4d5e-7abc-8def-0123456789dc",
          );
          const sesA = parse(SessionId)(
            "ses_018f2b3c-4d5e-7abc-8def-0123456789dc",
          );
          const principal = parse(Principal)("human:m3a-defect");

          const base = buildSingleWorkspaceLayer({
            databaseFile: db.databaseFilename,
          });
          const workspaceErrors: Array<{
            workspaceId: WorkspaceId;
            cause: unknown;
          }> = [];
          const inboxUpserts: WorkspaceId[] = [];
          let defectMode: "die" | "throw" = "die";

          const defectExecRepoLayer = Layer.effect(
            ExecutionRepository,
            Effect.gen(function* () {
              const real = yield* ExecutionRepository;
              return ExecutionRepository.of({
                ...real,
                findActiveMainByWorkspace: () =>
                  defectMode === "die"
                    ? Effect.die(new Error("simulated-defect-die"))
                    : Effect.sync(() => {
                        throw new Error("simulated-defect-throw");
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
            Layer.merge(defectExecRepoLayer, spyInboxLayer),
            base,
          );

          yield* Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const tx = yield* TransactionPort;
                yield* tx.transact(
                  seedProjectAndRootWorkspace({
                    projectId,
                    projectName: "defect-isolation",
                    rootWorkspaceId: wsA,
                    rootWorkspaceName: "root",
                    sessionId: sesA,
                  }),
                );

                // 1. Direct sequential tick catches Effect.die and isolates workspace.
                defectMode = "die";
                const syncTick = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    onWorkspaceError: (workspaceId, cause) => {
                      workspaceErrors.push({ workspaceId, cause });
                    },
                  },
                );
                yield* syncTick;
                expect(workspaceErrors).toHaveLength(1);
                expect(workspaceErrors[0]?.workspaceId).toBe(wsA);
                expect(String(workspaceErrors[0]?.cause)).toContain(
                  "simulated-defect-die",
                );
                expect(inboxUpserts).toContain(wsA);

                // 2. Forked executionScope tick catches sync throw Defect without killing fiber silently.
                defectMode = "throw";
                const forkedErrorRecorded = yield* Deferred.make<void>();
                const executionScope = yield* Effect.scope;
                const asyncTick = makeSchedulerTick(
                  { databaseFile: db.databaseFilename },
                  principal,
                  {
                    executionScope,
                    onWorkspaceError: (workspaceId, cause) => {
                      workspaceErrors.push({ workspaceId, cause });
                      Effect.runSync(
                        Deferred.succeed(forkedErrorRecorded, undefined),
                      );
                    },
                  },
                );
                yield* asyncTick;
                yield* Deferred.await(forkedErrorRecorded);
                expect(workspaceErrors).toHaveLength(2);
                expect(workspaceErrors[1]?.workspaceId).toBe(wsA);
                expect(String(workspaceErrors[1]?.cause)).toContain(
                  "simulated-defect-throw",
                );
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
});

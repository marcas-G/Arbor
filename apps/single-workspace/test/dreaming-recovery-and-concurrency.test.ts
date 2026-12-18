import {
  ContextEpochNumber,
  DEFAULT_DREAMING_GUARDRAIL_POLICY,
  ExecutionId,
  MessageId,
  makeAuditProvenance,
  makeProjectPolicy,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  CpuRunStoreLive,
  CpuWorkingNotesStoreLive,
  ExecutionRepositoryLive,
  ProjectRepositoryLive,
  SessionRepositoryLive,
  layer as sqliteLayer,
  TransactionPortLive,
  WorkspaceDreamRunStoreLive,
  WorkspaceRepositoryLive,
} from "@arbor/persistence-sqlite";
import {
  Clock,
  CpuWorkingNotesStore,
  ExecutionRepository,
  IdGenerator,
  ModelCapabilityPort,
  ProjectRepository,
  ProviderPort,
  SessionRepository,
  TransactionPort,
  WorkspaceDreamRunStore,
  WorkspaceLongTermMemoryPort,
  WorkspaceRepository,
} from "@arbor/ports";
import { Deferred, Effect, Fiber, Layer, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import {
  DREAMING_STALE_RUN_TIMEOUT_MS,
  makeWorkspaceDreamingServiceLayer,
  WorkspaceDreamingService,
} from "../src/runtime/workspace-dreaming-service.js";
import { makeWorkspaceLongTermMemoryLayer } from "../src/runtime/workspace-long-term-memory.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-00000000d343");
const WS_ID = parse(WorkspaceId)("ws_01960000-0000-7000-8000-00000000d343");
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-00000000d343");
const EXEC_ID = parse(ExecutionId)("exe_01960000-0000-7000-8000-00000000d343");

const buildDreamingHarness = async (options: {
  readonly getNow: () => string;
  readonly runModelTurn: () => Effect.Effect<string>;
  readonly overrideLongTermMemory?: Layer.Layer<WorkspaceLongTermMemoryPort>;
}) => {
  const factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "arbor-dream-343-",
  });
  const fixture = factory.create();
  const sqlLayer = sqliteLayer({ filename: fixture.databaseFilename });
  const clockLayer = Layer.succeed(Clock, {
    now: () => Effect.sync(() => options.getNow()),
  });
  const sqlAndClock = Layer.merge(sqlLayer, clockLayer);
  let seq = 0;

  const baseStores = Layer.mergeAll(
    sqlLayer,
    clockLayer,
    Layer.provide(TransactionPortLive, sqlLayer),
    Layer.provide(ProjectRepositoryLive, sqlAndClock),
    Layer.provide(WorkspaceRepositoryLive, sqlAndClock),
    Layer.provide(SessionRepositoryLive, sqlAndClock),
    Layer.provide(ExecutionRepositoryLive, sqlAndClock),
    Layer.provide(CpuRunStoreLive, sqlLayer),
    Layer.provide(CpuWorkingNotesStoreLive, sqlLayer),
    Layer.provide(WorkspaceDreamRunStoreLive, sqlLayer),
    options.overrideLongTermMemory ??
      makeWorkspaceLongTermMemoryLayer({
        databaseFile: fixture.databaseFilename,
      }),
    Layer.succeed(IdGenerator, {
      generate: <T>(prefix: string) =>
        Effect.sync(() => `${prefix}_${++seq}` as unknown as T),
    }),
    Layer.succeed(ModelCapabilityPort, {
      resolve: () =>
        Effect.succeed({
          modelRef: "anthropic/claude-haiku-4-5",
          family: "anthropic-messages",
          contextWindow: 128_000,
          outputCeiling: 8_192,
          toolProtocol: "native",
        }),
    }),
    Layer.succeed(
      ProviderPort,
      ProviderPort.of({
        runTurn: () =>
          Stream.fromEffect(options.runModelTurn()).pipe(
            Stream.map((text) => ({
              _tag: "Canonical" as const,
              event: {
                _tag: "TextDelta" as const,
                text,
              },
            })),
          ),
      } as never),
    ),
  );

  const fullLayer = Layer.mergeAll(
    baseStores,
    Layer.provide(
      makeWorkspaceDreamingServiceLayer({
        readPolicy: () => ({
          ...DEFAULT_DREAMING_GUARDRAIL_POLICY,
          enabled: true,
          minIdleMinutes: 5,
          maxDailyAutoRunsPerWorkspace: 2,
        }),
      }),
      baseStores,
    ),
  );

  const seedWorkspace = Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const projects = yield* ProjectRepository;
    const workspaces = yield* WorkspaceRepository;
    const sessions = yield* SessionRepository;
    const executions = yield* ExecutionRepository;
    const workingNotes = yield* CpuWorkingNotesStore;
    const seedTime = "2026-12-18T10:00:00.000Z";
    yield* tx.transact(
      Effect.gen(function* () {
        yield* projects.create({
          projectId: PROJECT_ID,
          name: "Dreaming 343 Project",
          rootWorkspaceId: WS_ID,
          projectPolicy: makeProjectPolicy({}),
          projectPolicyRevision: parse(Revision)(0),
          defaultConfiguration: {},
          environmentRef: "env:local",
          resourceSource: { _tag: "LegacyUnknown" },
          lifecycle: "Open",
          revision: parse(Revision)(0),
        });
        yield* workspaces.create({
          workspaceId: WS_ID,
          projectId: PROJECT_ID,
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
            addresses: [],
          },
          resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
          agentBinding: responsibilityBound(WS_ID),
          primarySessionId: SESSION_ID,
          currentWorkId: null,
          workspacePolicy: makeWorkspacePolicy({}),
          workspacePolicyRevision: parse(Revision)(0),
          lifecycle: "Active",
          revision: parse(Revision)(0),
        });
        yield* sessions.create({
          sessionId: SESSION_ID,
          binding: { _tag: "WorkspacePrimary", workspaceId: WS_ID },
          contextEpoch: parse(ContextEpochNumber)(0),
          entries: [],
          checkpoints: [],
          providerContinuation: { state: null },
          modelContinuation: null,
        });
        yield* executions.admitExecution({
          executionId: EXEC_ID,
          projectId: PROJECT_ID,
          workspaceId: WS_ID,
          sessionId: SESSION_ID,
          binding: {
            _tag: "WorkspaceExecution",
            workspaceId: WS_ID,
            episode: {
              _tag: "ConversationResponseEpisode",
              messageId: parse(MessageId)(
                "msg_01960000-0000-7000-8000-00000000d343",
              ),
              responseJobRevision: 0,
            },
          },
          state: { status: "Active", settlement: null },
          admittedAt: seedTime,
          stopRequestedAt: null,
        });
        yield* executions.settle(
          EXEC_ID,
          {
            _tag: "Completed",
            result: {
              _tag: "ConversationResponseProduced",
              messageId: parse(MessageId)(
                "msg_01960000-0000-7000-8000-00000000d343",
              ),
            },
          },
          seedTime,
        );
        yield* workingNotes.upsert({
          sessionId: SESSION_ID,
          workspaceId: WS_ID,
          frontierEpoch: 0,
          noteKey: "arch_note",
          version: 1,
          status: "ACTIVE",
          valueMode: "INLINE",
          inlineJson: JSON.stringify("Keep sweep recovery separate from T1"),
          blobId: null,
          previewText: "Keep sweep recovery separate from T1",
          charCount: 36,
          trust: makeAuditProvenance("TOOL_FS_CONTENT"),
          sourceRegRef: null,
          invalidateReason: null,
          materializedAtContextEpoch: 0,
          updatedAt: seedTime,
        });
      }),
    );
  });

  return {
    fullLayer,
    seedWorkspace,
    cleanup: () => {
      fixture.cleanup();
      factory.cleanup();
    },
  };
};

describe("Issue #343: Dreaming sweep safety, finish semantics, single-flight mutex & topic errors", () => {
  it("preserves in-flight RUNNING Dreaming across periodic runtime sweeps, reaps crashed runs on T1 startup, and clears error_detail on COMPLETED", async () => {
    let currentIso = "2026-12-18T10:20:00.000Z";
    const modelStarted = Deferred.makeUnsafe<void>();
    const releaseModel = Deferred.makeUnsafe<void>();

    const harness = await buildDreamingHarness({
      getNow: () => currentIso,
      runModelTurn: () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(modelStarted, undefined);
          yield* Deferred.await(releaseModel);
          return JSON.stringify({
            summary: "Consolidated after multi-tick run",
            indexMarkdown: "# Workspace Memory\n- Sweep-safe consolidation\n",
            topicUpdates: [
              {
                slug: "recovery-rules",
                action: "upsert",
                markdown: "# Recovery Rules\n- Separate T1 from T2/T3.\n",
              },
            ],
          });
        }),
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* harness.seedWorkspace;
          const tx = yield* TransactionPort;
          const dreamRuns = yield* WorkspaceDreamRunStore;
          const dreaming = yield* WorkspaceDreamingService;

          // Seed a genuinely expired zombie row from an older dead process
          yield* tx.transact(
            dreamRuns.insert({
              dreamRunId: "drm_zombie_old",
              workspaceId: WS_ID,
              triggerKind: "AUTO",
              status: "RUNNING",
              dailyBucket: "2026-12-18",
              coveredThroughSeq: 0,
              summaryText: null,
              errorDetail: null,
              startedAt: "2026-12-18T10:10:00.000Z",
              finishedAt: null,
            }),
          );

          // Launch a long-running Dreaming turn in the background
          const dreamFiber = yield* Effect.forkChild(
            dreaming.triggerManualDream(WS_ID),
          );
          yield* Deferred.await(modelStarted);

          const activeIds = dreaming.getActiveDreamRunIds?.() ?? [];
          expect(activeIds).toHaveLength(1);
          const liveRunId = activeIds[0];
          if (liveRunId === undefined) throw new Error("expected liveRunId");

          // Simulate multiple periodic recovery.sweep ticks while model is still running
          for (const sweepTime of [
            "2026-12-18T10:20:02.000Z",
            "2026-12-18T10:20:15.000Z",
            "2026-12-18T10:25:00.000Z",
          ]) {
            currentIso = sweepTime;
            const staleBefore = new Date(
              Date.parse(sweepTime) - DREAMING_STALE_RUN_TIMEOUT_MS,
            ).toISOString();
            yield* tx.transact(
              dreamRuns.reconcileStaleRunning(
                sweepTime,
                "Dreaming run timed out while RUNNING",
                {
                  startedBefore: staleBefore,
                  excludeDreamRunIds: dreaming.getActiveDreamRunIds?.() ?? [],
                },
              ),
            );
          }

          // The expired unowned zombie WAS reaped, while the active run is STILL RUNNING!
          const midRows = yield* tx.transact(dreamRuns.listRecent(WS_ID, 10));
          const midLive = midRows.find((r) => r.dreamRunId === liveRunId);
          const midZombie = midRows.find(
            (r) => r.dreamRunId === "drm_zombie_old",
          );
          expect(midLive?.status).toBe("RUNNING");
          expect(midLive?.errorDetail).toBeNull();
          expect(midZombie?.status).toBe("FAILED");
          expect(midZombie?.errorDetail).toBe(
            "Dreaming run timed out while RUNNING",
          );

          // Release model -> finishes COMPLETED with error_detail === null
          currentIso = "2026-12-18T10:25:05.000Z";
          yield* Deferred.succeed(releaseModel, undefined);
          const completed = yield* Fiber.join(dreamFiber);
          expect(completed.executed).toBe(true);
          expect(completed.dreamRunId).toBe(liveRunId);
          expect(completed.topicsUpdated).toBe(1);
          expect(dreaming.getActiveDreamRunIds?.() ?? []).toEqual([]);

          const finalRows = yield* tx.transact(dreamRuns.listRecent(WS_ID, 10));
          const finalLive = finalRows.find((r) => r.dreamRunId === liveRunId);
          expect(finalLive?.status).toBe("COMPLETED");
          expect(finalLive?.errorDetail).toBeNull();

          // Monotonicity: late FAILED finish cannot downgrade COMPLETED
          yield* tx.transact(
            dreamRuns.finish({
              dreamRunId: liveRunId,
              status: "FAILED",
              errorDetail: "late error",
              finishedAt: "2026-12-18T10:26:00.000Z",
            }),
          );
          const afterLateFail = yield* tx.transact(
            dreamRuns.listRecent(WS_ID, 10),
          );
          const persistedLive = afterLateFail.find(
            (r) => r.dreamRunId === liveRunId,
          );
          expect(persistedLive?.status).toBe("COMPLETED");
          expect(persistedLive?.errorDetail).toBeNull();

          // T1 startup unconditional recovery reaps crashed RUNNING rows
          yield* tx.transact(
            dreamRuns.insert({
              dreamRunId: "drm_crashed_before_restart",
              workspaceId: WS_ID,
              triggerKind: "AUTO",
              status: "RUNNING",
              dailyBucket: "2026-12-18",
              coveredThroughSeq: 0,
              summaryText: null,
              errorDetail: null,
              startedAt: "2026-12-18T10:26:05.000Z",
              finishedAt: null,
            }),
          );
          const reapedAtStartup = yield* tx.transact(
            dreamRuns.reconcileStaleRunning(
              "2026-12-18T10:26:06.000Z",
              "Daemon restarted while Dreaming was RUNNING",
            ),
          );
          expect(reapedAtStartup).toBe(1);

          // Explicitly finishing a previously FAILED row as COMPLETED clears error_detail
          yield* tx.transact(
            dreamRuns.finish({
              dreamRunId: "drm_crashed_before_restart",
              status: "COMPLETED",
              summaryText: "recovered",
              finishedAt: "2026-12-18T10:26:07.000Z",
            }),
          );
          const afterClear = yield* tx.transact(
            dreamRuns.listRecent(WS_ID, 10),
          );
          const clearedRow = afterClear.find(
            (r) => r.dreamRunId === "drm_crashed_before_restart",
          );
          expect(clearedRow?.status).toBe("COMPLETED");
          expect(clearedRow?.errorDetail).toBeNull();
        }).pipe(Effect.provide(harness.fullLayer)),
      );
    } finally {
      harness.cleanup();
    }
  });

  it("enforces per-workspace single-flight concurrency between runScheduledSweep and triggerManualDream", async () => {
    const currentIso = "2026-12-18T10:30:00.000Z";
    const modelStarted = Deferred.makeUnsafe<void>();
    const releaseModel = Deferred.makeUnsafe<void>();
    let modelCalls = 0;

    const harness = await buildDreamingHarness({
      getNow: () => currentIso,
      runModelTurn: () =>
        Effect.gen(function* () {
          modelCalls += 1;
          yield* Deferred.succeed(modelStarted, undefined);
          yield* Deferred.await(releaseModel);
          return JSON.stringify({
            summary: "Single-flight memory update",
            indexMarkdown: "# Workspace Memory\n- Only one writer ran\n",
            topicUpdates: [],
          });
        }),
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* harness.seedWorkspace;
          const dreaming = yield* WorkspaceDreamingService;

          const sweepFiber = yield* Effect.forkChild(
            dreaming.runScheduledSweep(),
          );
          yield* Deferred.await(modelStarted);

          // Concurrent manual trigger on the same workspace is deterministically skipped!
          const concurrentManual = yield* dreaming.triggerManualDream(WS_ID);
          expect(concurrentManual).toEqual({
            executed: false,
            skippedReason: "WorkspaceActive",
          });

          yield* Deferred.succeed(releaseModel, undefined);
          const sweepResults = yield* Fiber.join(sweepFiber);
          expect(sweepResults).toHaveLength(1);
          expect(sweepResults[0]?.result.executed).toBe(true);
          expect(modelCalls).toBe(1);
        }).pipe(Effect.provide(harness.fullLayer)),
      );
    } finally {
      harness.cleanup();
    }
  });

  it("does not inflate topicsUpdated and surfaces observable failure when writeTopic fails", async () => {
    const currentIso = "2026-12-18T10:30:00.000Z";
    const writtenIndexes: string[] = [];

    const failingMemoryLayer = Layer.succeed(
      WorkspaceLongTermMemoryPort,
      WorkspaceLongTermMemoryPort.of({
        loadIndex: () =>
          Effect.succeed({
            indexMarkdown: "# Existing Index\n",
            topics: [],
            totalBytes: 17,
            indexLineCount: 1,
          } as never),
        writeIndex: (_wsId: WorkspaceId, markdown: string) =>
          Effect.sync(() => {
            writtenIndexes.push(markdown);
          }),
        readTopic: () => Effect.succeed(null),
        writeTopic: (_wsId: WorkspaceId, slug: string) =>
          slug === "broken-topic"
            ? Effect.fail(new Error("EACCES: read-only memory dir") as never)
            : Effect.void,
        deleteTopic: () => Effect.succeed(false),
      } as never),
    );

    const harness = await buildDreamingHarness({
      getNow: () => currentIso,
      overrideLongTermMemory: failingMemoryLayer,
      runModelTurn: () =>
        Effect.succeed(
          JSON.stringify({
            summary: "Attempted two topic updates",
            indexMarkdown: "# Updated Index pointing to broken-topic\n",
            topicUpdates: [
              {
                slug: "healthy-topic",
                action: "upsert",
                markdown: "# Healthy\n",
              },
              {
                slug: "broken-topic",
                action: "upsert",
                markdown: "# Broken\n",
              },
            ],
          }),
        ),
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* harness.seedWorkspace;
          const tx = yield* TransactionPort;
          const dreamRuns = yield* WorkspaceDreamRunStore;
          const dreaming = yield* WorkspaceDreamingService;

          const result = yield* dreaming.triggerManualDream(WS_ID);
          expect(result.executed).toBe(false);
          // Only healthy-topic succeeded; broken-topic must NOT be counted
          expect(result.topicsUpdated).toBe(1);
          expect(result.errorDetail).toContain("broken-topic");
          expect(result.errorDetail).toContain("EACCES");
          expect(result.topicErrors).toHaveLength(1);
          // MEMORY.md index must not be overwritten with dangling broken-topic link
          expect(writtenIndexes).toEqual([]);

          const recent = yield* tx.transact(dreamRuns.listRecent(WS_ID, 5));
          expect(recent[0]?.status).toBe("FAILED");
          expect(recent[0]?.errorDetail).toContain("broken-topic");
        }).pipe(Effect.provide(harness.fullLayer)),
      );
    } finally {
      harness.cleanup();
    }
  });
});

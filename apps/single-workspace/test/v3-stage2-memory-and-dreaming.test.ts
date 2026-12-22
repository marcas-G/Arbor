import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateExternalWakeGuard } from "@arbor/agent-runtime";
import {
  ContextEpochNumber,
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
  type CpuIrqRecord,
  CpuWorkingNotesStore,
  IdGenerator,
  ModelCapabilityPort,
  ProjectToolRegistry,
  ProviderRuntime,
  TransactionPort,
} from "@arbor/ports";
import { ToolCatalogPortLive } from "@arbor/tool-runtime";
import { Effect, Layer, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import {
  createUserDataBackup,
  restoreUserDataBackup,
  verifyUserDataBackup,
} from "../src/maintenance/user-data-backup.js";
import {
  makeWorkspaceDreamingServiceLayer,
  WorkspaceDreamingService,
} from "../src/runtime/workspace-dreaming-service.js";
import {
  MEMORY_INDEX_MAX_LINES,
  makeFilesystemWorkspaceLongTermMemory,
  makeWorkspaceLongTermMemoryLayer,
} from "../src/runtime/workspace-long-term-memory.js";
import { makeDreamingSettingsStore } from "../src/settings/dreaming-settings.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-00000000a001");
const WS_ID = parse(WorkspaceId)("ws_01960000-0000-7000-8000-00000000a002");
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-00000000a003");
const EXEC_ID = parse(ExecutionId)("exe_01960000-0000-7000-8000-00000000a004");

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Arbor v3.0 Stage 2 — Long-Term Memory, Backup Closure, Dreaming Guardrails & WaitExternal Guard", () => {
  it("persists MEMORY.md + topic files with 200-line cap, rejects traversal, and completes backup/verify/restore", async () => {
    const factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: "arbor-v3-s2-mem-",
    });
    const fixture = factory.create();
    try {
      const memDir = join(fixture.directory, "workspace-memory");
      const store = makeFilesystemWorkspaceLongTermMemory(memDir);

      // 1. Write oversized MEMORY.md (>200 lines) -> clamped to <= 200 lines
      const manyLines = Array.from(
        { length: 260 },
        (_, i) => `- Entry ${i + 1}`,
      ).join("\n");
      await Effect.runPromise(store.writeIndex(WS_ID, manyLines));
      const snap = await Effect.runPromise(store.loadIndex(WS_ID));
      expect(snap.indexMarkdown.split("\n").length).toBeLessThanOrEqual(
        MEMORY_INDEX_MAX_LINES,
      );

      // 2. Write topic file & reject path traversal
      await Effect.runPromise(
        store.writeTopic(WS_ID, "architecture-notes", "# Notes\nClean DAG.\n"),
      );
      expect(
        await Effect.runPromise(store.readTopic(WS_ID, "architecture-notes")),
      ).toContain("Clean DAG.");
      const traversalExit = await Effect.runPromiseExit(
        store.readTopic(WS_ID, "../escape"),
      );
      expect(traversalExit._tag).toBe("Failure");

      // 3. Full backup -> verify -> restore preserves workspace-memory/**
      const backupDest = join(makeTempDir("arbor-v3-s2-bkp-"), "snapshot-1");
      const manifest = await createUserDataBackup(
        fixture.databaseFilename,
        backupDest,
      );
      expect(
        manifest.files.some(
          (f) => f.path === `workspace-memory/${WS_ID}/MEMORY.md`,
        ),
      ).toBe(true);
      expect(
        manifest.files.some(
          (f) => f.path === `workspace-memory/${WS_ID}/architecture-notes.md`,
        ),
      ).toBe(true);

      verifyUserDataBackup(backupDest);

      const restoreDest = join(
        makeTempDir("arbor-v3-s2-restore-"),
        "restored-1",
      );
      await restoreUserDataBackup(backupDest, restoreDest);
      const restoredStore = makeFilesystemWorkspaceLongTermMemory(
        join(restoreDest, "workspace-memory"),
      );
      expect(
        await Effect.runPromise(
          restoredStore.readTopic(WS_ID, "architecture-notes"),
        ),
      ).toContain("Clean DAG.");

      // 4. archiveWorkspace moves active dir out cleanly
      await Effect.runPromise(store.archiveWorkspace(WS_ID));
      expect(existsSync(join(memDir, String(WS_ID)))).toBe(false);
    } finally {
      fixture.cleanup();
      factory.cleanup();
    }
  });

  it("retires live memory_write from ToolCatalogPortLive.visibleRefs()", async () => {
    const emptyRegistry = Layer.succeed(ProjectToolRegistry, {
      register: () => Effect.void,
      lookup: () => Effect.succeed(Option.none()),
      listRegisteredToolDefinitions: () => Effect.succeed([]),
    });
    const refs = await Effect.runPromise(
      Effect.gen(function* () {
        const { ToolCatalogPort } = yield* Effect.promise(
          () => import("@arbor/ports"),
        );
        const catalog = yield* ToolCatalogPort;
        return yield* catalog.visibleRefs();
      }).pipe(
        Effect.provide(
          Layer.provide(
            ToolCatalogPortLive({
              testOnlyAllowTrustedLocalProcessExecution: true,
            }),
            emptyRegistry,
          ),
        ),
      ),
    );
    expect(refs.some((r) => r.name === "memory_write")).toBe(false);
    expect(refs.some((r) => r.name === "read")).toBe(true);
  });

  it("enforces all 5 WaitExternal anti-ping-pong and origin_frontier_epoch ghost-revival guard layers", () => {
    const baseIrq: CpuIrqRecord = {
      irqId: "irq_1",
      workspaceId: WS_ID,
      executionId: null,
      originFrontierEpoch: 2,
      priority: 1,
      sourceKind: "Deliver",
      trust: { trustLevel: "UNTRUSTED_DATA", externalTainted: false },
      dedupKey: "evt_dup_1",
      payloadMode: "INLINE",
      inlineJson: JSON.stringify({ correlationId: "corr_1" }),
      blobId: null,
      previewText: "child delivered",
      payloadRegRef: null,
      status: "PENDING",
      createdAt: "2026-12-16T10:00:00.000Z",
      consumedAt: null,
    };
    const baseState = {
      currentFrontierEpoch: 2,
      waitCorrelationId: null,
      watchedWorkspaceRefs: [],
      existingIrqs: [baseIrq],
      consecutiveEmptyWakes: 0,
      lastWakeAtMs: 1_000,
    };

    // Layer 1: Stale origin_frontier_epoch -> DROP_STALE_EPOCH (no ghost revival)
    expect(
      evaluateExternalWakeGuard(
        {
          eventId: "evt_old",
          kind: "Deliver",
          originFrontierEpoch: 1,
          occurredAtMs: 10_000,
          summary: "late delivery from cleared epoch",
        },
        baseState,
      ).action,
    ).toBe("DROP_STALE_EPOCH");

    // Layer 2: Duplicate event -> DROP_DUPLICATE
    expect(
      evaluateExternalWakeGuard(
        {
          eventId: "evt_dup_1",
          kind: "Deliver",
          originFrontierEpoch: 2,
          occurredAtMs: 10_000,
          summary: "dup",
        },
        baseState,
      ).action,
    ).toBe("DROP_DUPLICATE");

    // Layer 3: Passive chatter -> QUEUE_PASSIVE
    expect(
      evaluateExternalWakeGuard(
        {
          eventId: "evt_chat",
          kind: "Chatter",
          originFrontierEpoch: 2,
          occurredAtMs: 10_000,
          summary: "status ping",
        },
        baseState,
      ).action,
    ).toBe("QUEUE_PASSIVE");

    // Layer 4: Consecutive empty wakes limit -> ESCALATE_PING_PONG_LIMIT
    expect(
      evaluateExternalWakeGuard(
        {
          eventId: "evt_loop",
          kind: "Deliver",
          originFrontierEpoch: 2,
          occurredAtMs: 10_000,
          summary: "looping wake",
        },
        { ...baseState, consecutiveEmptyWakes: 3 },
      ).action,
    ).toBe("ESCALATE_PING_PONG_LIMIT");

    // Layer 5: Rapid child burst within debounce window -> DEBOUNCE_COALESCE
    expect(
      evaluateExternalWakeGuard(
        {
          eventId: "evt_fast",
          kind: "Deliver",
          originFrontierEpoch: 2,
          occurredAtMs: 1_500,
          summary: "fast burst",
        },
        baseState,
      ).action,
    ).toBe("DEBOUNCE_COALESCE");

    // Human message always wakes immediately with priority 0
    expect(
      evaluateExternalWakeGuard(
        {
          eventId: "evt_human",
          kind: "HumanMessage",
          occurredAtMs: 1_100,
          summary: "user override",
        },
        { ...baseState, consecutiveEmptyWakes: 5 },
      ),
    ).toMatchObject({ action: "WAKE_NOW", priority: 0 });
  });

  it("enforces 4-guardrail Dreaming eligibility and runs manual structured consolidation", async () => {
    const dir = makeTempDir("arbor-v3-s2-dream-");
    const dbFile = join(dir, "arbor.db");
    const settingsStore = makeDreamingSettingsStore(dir);
    // INV-10: background Dreaming defaults to disabled until explicitly opted in.
    expect(settingsStore.read()).toEqual({
      enabled: false,
      minIdleMinutes: 10,
      maxDailyAutoRunsPerWorkspace: 2,
    });
    settingsStore.save({ minIdleMinutes: 15, maxDailyAutoRunsPerWorkspace: 1 });
    expect(settingsStore.read()).toEqual({
      enabled: false,
      minIdleMinutes: 15,
      maxDailyAutoRunsPerWorkspace: 1,
    });

    const factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: "arbor-v3-s2-dream-db-",
    });
    const fixture = factory.create();
    try {
      let currentIso = "2026-12-16T12:00:00.000Z";
      let providerTurnCount = 0;
      const sqlLayer = sqliteLayer({ filename: fixture.databaseFilename });
      const clockLayer = Layer.succeed(Clock, {
        now: () => Effect.sync(() => currentIso),
      });
      const sqlAndClock = Layer.merge(sqlLayer, clockLayer);
      const repos = Layer.mergeAll(
        Layer.provide(TransactionPortLive, sqlLayer),
        Layer.provide(ProjectRepositoryLive, sqlAndClock),
        Layer.provide(WorkspaceRepositoryLive, sqlAndClock),
        Layer.provide(SessionRepositoryLive, sqlAndClock),
        Layer.provide(ExecutionRepositoryLive, sqlAndClock),
        Layer.provide(CpuRunStoreLive, sqlLayer),
        Layer.provide(CpuWorkingNotesStoreLive, sqlLayer),
        Layer.provide(WorkspaceDreamRunStoreLive, sqlLayer),
        makeWorkspaceLongTermMemoryLayer({ databaseFile: dbFile }),
        clockLayer,
        Layer.succeed(IdGenerator, {
          generate: <T>(_kind: string) =>
            Effect.succeed(
              "ptn_01960000-0000-7000-8000-000000009999" as unknown as T,
            ),
        }),
        Layer.succeed(ModelCapabilityPort, {
          resolve: () =>
            Effect.succeed({
              modelRef: "deepseek-v4-flash",
              family: "openai-responses",
              contextWindow: 128_000,
              outputCeiling: 8_192,
              toolProtocol: "native",
            }),
        }),
        Layer.succeed(ProviderRuntime, {
          runTurn: () =>
            Effect.sync(() => {
              providerTurnCount += 1;
              return {
                attemptNo: 0,
                retryDecisions: [],
                events: [
                  {
                    _tag: "TextDelta" as const,
                    text: JSON.stringify({
                      summary: "Consolidated build conventions",
                      indexMarkdown:
                        "# Workspace Memory\n- [build-rules](build-rules.md): Always run pnpm lint.\n",
                      topicUpdates: [
                        {
                          slug: "build-rules",
                          action: "upsert",
                          markdown:
                            "# Build Rules\nRun pnpm lint before push.\n",
                        },
                      ],
                    }),
                  },
                  { _tag: "TurnCompleted" as const, finishReason: "Stop" },
                ],
              };
            }),
        }),
        sqlLayer,
      );

      const fullLayer = Layer.mergeAll(
        repos,
        Layer.provide(
          makeWorkspaceDreamingServiceLayer({
            readPolicy: () => settingsStore.read(),
          }),
          repos,
        ),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const {
            ProjectRepository,
            WorkspaceRepository,
            SessionRepository,
            ExecutionRepository,
          } = yield* Effect.promise(() => import("@arbor/ports"));
          const projects = yield* ProjectRepository;
          const workspaces = yield* WorkspaceRepository;
          const sessions = yield* SessionRepository;
          const executions = yield* ExecutionRepository;
          const workingNotes = yield* CpuWorkingNotesStore;
          const dreaming = yield* WorkspaceDreamingService;

          // Seed project + workspace + session + settled execution + recent WorkingNote
          yield* tx.transact(
            Effect.gen(function* () {
              yield* projects.create({
                projectId: PROJECT_ID,
                name: "DreamTest",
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
                name: "Root",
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
                      "msg_01960000-0000-7000-8000-00000000a009",
                    ),
                    responseJobRevision: 0,
                  },
                },
                state: { status: "Active", settlement: null },
                admittedAt: currentIso,
                stopRequestedAt: null,
              });
              yield* executions.settle(
                EXEC_ID,
                {
                  _tag: "Completed",
                  result: {
                    _tag: "ConversationResponseProduced",
                    messageId: parse(MessageId)(
                      "msg_01960000-0000-7000-8000-00000000a009",
                    ),
                  },
                },
                currentIso,
              );
              yield* workingNotes.upsert({
                sessionId: SESSION_ID,
                workspaceId: WS_ID,
                frontierEpoch: 0,
                noteKey: "build_note",
                version: 1,
                status: "ACTIVE",
                valueMode: "INLINE",
                inlineJson: JSON.stringify("Always run pnpm lint"),
                blobId: null,
                previewText: "Always run pnpm lint",
                charCount: 20,
                trust: makeAuditProvenance("TOOL_FS_CONTENT"),
                sourceRegRef: null,
                invalidateReason: null,
                materializedAtContextEpoch: 0,
                updatedAt: currentIso,
              });
            }),
          );

          // INV-10 default-off check: even after 20m idle with new activity,
          // scheduled Dreaming makes ZERO model calls until explicitly enabled.
          currentIso = "2026-12-16T12:20:00.000Z";
          const skippedDisabled =
            yield* dreaming.evaluateAndRunScheduledDream(WS_ID);
          expect(skippedDisabled).toEqual({
            executed: false,
            skippedReason: "Disabled",
          });
          const sweepWhileDisabled = yield* dreaming.runScheduledSweep();
          expect(
            sweepWhileDisabled.filter((entry) => entry.result.executed),
          ).toHaveLength(0);
          expect(providerTurnCount).toBe(0);

          // User explicitly enables background Dreaming; verify remaining guardrails.
          settingsStore.save({ enabled: true });
          currentIso = "2026-12-16T12:00:00.000Z";

          // Guardrail: idle window not met (0m < 15m) -> skipped
          const skippedIdle =
            yield* dreaming.evaluateAndRunScheduledDream(WS_ID);
          expect(skippedIdle).toEqual({
            executed: false,
            skippedReason: "IdleWindowNotMet",
          });
          expect(providerTurnCount).toBe(0);

          // Advance clock 20 minutes -> AUTO Dreaming executes & writes MEMORY.md + topic!
          currentIso = "2026-12-16T12:20:00.000Z";
          const autoRun = yield* dreaming.evaluateAndRunScheduledDream(WS_ID);
          expect(autoRun.executed).toBe(true);
          expect(autoRun.topicsUpdated).toBe(1);
          expect(providerTurnCount).toBe(1);

          const overview = yield* dreaming.getWorkspaceMemoryOverview(WS_ID);
          expect(overview.longTerm.indexMarkdown).toContain("build-rules");
          expect(overview.longTerm.topics.map((t) => t.slug)).toEqual([
            "build-rules",
          ]);
          expect(overview.latestDreamRun?.status).toBe("COMPLETED");
          expect(overview.latestDreamRun).not.toBeNull();

          // Guardrail: 2nd AUTO run same day -> DailyCapReached (or NoNewActivity)
          const secondAuto =
            yield* dreaming.evaluateAndRunScheduledDream(WS_ID);
          expect(secondAuto.executed).toBe(false);

          // Manual trigger bypasses idle & daily auto-quota guardrails!
          const manualRun = yield* dreaming.triggerManualDream(WS_ID);
          expect(manualRun.executed).toBe(true);
        }).pipe(Effect.provide(fullLayer)),
      );
    } finally {
      fixture.cleanup();
      factory.cleanup();
    }
  });
});

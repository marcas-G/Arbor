import {
  ContextEpochNumber,
  ExecutionId,
  MessageId,
  makeProjectPolicy,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  ProviderTurnId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  CpuBlobPinStoreLive,
  CpuIntentStoreLive,
  CpuPacketStoreLive,
  CpuRunStoreLive,
  CpuWorkingNotesStoreLive,
  ExecutionRepositoryLive,
  ProjectRepositoryLive,
  SessionRepositoryLive,
  layer as sqliteLayer,
  TransactionPortLive,
  WorkspaceRepositoryLive,
} from "@arbor/persistence-sqlite";
import {
  type BlobStorePortService,
  Clock,
  CpuBlobPinStore,
  CpuRunStore,
  CpuWorkingNotesStore,
  ExecutionRepository,
  ProjectRepository,
  SessionRepository,
  sha256Hex,
  TransactionPort,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  withSchema44TestDatabase,
} from "../../../tests/support/schema44-database.js";
import {
  makeSemanticCpuControlActionHandlers,
  makeWarmExecutorStateRegistry,
} from "../src/runtime/control-actions/semantic-cpu.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-000000002001");
const WORKSPACE_ID = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000002002",
);
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-000000002003");
const EXECUTION_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000002004",
);
const NOW = "2026-12-16T17:00:00.000Z";

let factory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;

beforeAll(async () => {
  factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "arbor-cpu-ctrl-",
  });
}, 120_000);

afterAll(() => {
  factory?.cleanup();
  factory = undefined;
});

const makeMemoryBlobStore = (): BlobStorePortService => {
  const map = new Map<string, Uint8Array>();
  const store: BlobStorePortService = {
    put: (bytes) =>
      Effect.sync(() => {
        const ref = sha256Hex(Buffer.from(bytes).toString("utf8"));
        map.set(ref, bytes);
        return ref;
      }),
    get: (ref) =>
      Effect.sync(() => {
        const found = map.get(ref);
        if (found === undefined) throw new Error(`missing blob ${ref}`);
        return found;
      }),
    stream: (ref) => Stream.fromEffect(store.get(ref)),
  };
  return store;
};

describe("Single-Workspace Semantic-CPU Control Actions (mem, dispatch_executor, wait_external)", () => {
  it("runs WorkingNoteMem, WarmMain DispatchExecutor (across consecutive steps), and WaitExternal against real Schema 60 SQLite", async () => {
    if (factory === undefined) throw new Error("factory not ready");
    await withSchema44TestDatabase(factory, async (fixture) => {
      const base = Layer.merge(
        sqliteLayer({ filename: fixture.databaseFilename }),
        Layer.succeed(Clock, { now: () => Effect.succeed(NOW) }),
      );
      const storesLayer = Layer.provideMerge(
        Layer.mergeAll(
          TransactionPortLive,
          ProjectRepositoryLive,
          WorkspaceRepositoryLive,
          SessionRepositoryLive,
          ExecutionRepositoryLive,
          CpuRunStoreLive,
          CpuPacketStoreLive,
          CpuIntentStoreLive,
          CpuWorkingNotesStoreLive,
          CpuBlobPinStoreLive,
        ),
        base,
      );

      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const clock = yield* Clock;
              const projects = yield* ProjectRepository;
              const workspaces = yield* WorkspaceRepository;
              const sessions = yield* SessionRepository;
              const executions = yield* ExecutionRepository;
              const cpuRuns = yield* CpuRunStore;
              const workingNotes = yield* CpuWorkingNotesStore;
              const blobPins = yield* CpuBlobPinStore;

              const execution = {
                executionId: EXECUTION_ID,
                projectId: PROJECT_ID,
                workspaceId: WORKSPACE_ID,
                binding: {
                  _tag: "WorkspaceExecution" as const,
                  workspaceId: WORKSPACE_ID,
                  episode: {
                    _tag: "ConversationResponseEpisode" as const,
                    messageId: parse(MessageId)(
                      "msg_01960000-0000-7000-8000-000000002005",
                    ),
                    responseJobRevision: 1,
                  },
                },
                sessionId: SESSION_ID,
                state: { status: "Active" as const, settlement: null },
                admittedAt: NOW,
                stopRequestedAt: null,
              };

              yield* tx.transact(
                Effect.gen(function* () {
                  yield* projects.create({
                    projectId: PROJECT_ID,
                    name: "ctrl-test",
                    rootWorkspaceId: WORKSPACE_ID,
                    projectPolicy: makeProjectPolicy({}),
                    projectPolicyRevision: parse(Revision)(0),
                    defaultConfiguration: {},
                    environmentRef: "env:local",
                    resourceSource: { _tag: "LegacyUnknown" },
                    lifecycle: "Open",
                    revision: parse(Revision)(0),
                  });
                  yield* workspaces.create({
                    workspaceId: WORKSPACE_ID,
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
                      basisResponsibilityRevision: parse(
                        ResponsibilityRevision,
                      )(0),
                      addresses: [],
                    },
                    resourceBoundaryRevision: parse(ResourceBoundaryRevision)(
                      0,
                    ),
                    agentBinding: responsibilityBound(WORKSPACE_ID),
                    primarySessionId: SESSION_ID,
                    currentWorkId: null,
                    workspacePolicy: makeWorkspacePolicy({}),
                    workspacePolicyRevision: parse(Revision)(0),
                    lifecycle: "Active",
                    revision: parse(Revision)(0),
                  });
                  yield* sessions.create({
                    sessionId: SESSION_ID,
                    binding: {
                      _tag: "WorkspacePrimary",
                      workspaceId: WORKSPACE_ID,
                    },
                    contextEpoch: parse(ContextEpochNumber)(0),
                    entries: [],
                    checkpoints: [],
                    providerContinuation: { state: null },
                    modelContinuation: null,
                  });
                  yield* executions.admitExecution(execution);
                }),
              );

              const warmRegistry = makeWarmExecutorStateRegistry();
              const seenPrefixLengths: number[] = [];
              const handlers = makeSemanticCpuControlActionHandlers({
                tx,
                clock,
                blobs: makeMemoryBlobStore(),
                cpuRuns,
                workingNotes,
                blobPins,
                warmRegistry,
                directExecutorHooks: {
                  modelRef: "deepseek-v4-flash",
                  contextWindowTokens: 128_000,
                  maxOutputTokens: 2048,
                  availableTools: [],
                  invokeModel: (req) => {
                    seenPrefixLengths.push(req.inputItems.length);
                    return Effect.succeed({
                      text: `Done step #${seenPrefixLengths.length}`,
                      toolCalls: [],
                    });
                  },
                  invokeTool: () =>
                    Effect.succeed({ status: "Succeeded", output: "ok" }),
                },
              });

              const findHandler = (tag: string) => {
                const found = handlers.find((h) => h.action === tag);
                if (found === undefined) throw new Error(`missing ${tag}`);
                return found;
              };
              const baseReq = {
                execution,
                context: {
                  _tag: "External" as const,
                  principal: parse(Principal)("user:local"),
                },
                controlBasis: {
                  projectPolicyRevision: 0,
                  workspacePolicyRevision: 0,
                  responsibilityRevision: 0,
                  resourceBoundaryRevision: 0,
                  authorizationDigest: "d",
                  environmentRevision: "e",
                },
                invocation: {
                  callRef: "c1",
                  toolName: "dispatch_executor",
                  argumentsJson: "{}",
                  providerTurnId: parse(ProviderTurnId)(
                    "ptn_01960000-0000-7000-8000-000000000099",
                  ),
                  outputPosition: 0,
                },
              };

              // 1. WorkingNoteMem STORE -> LOAD -> INVALIDATE
              const storeRes = yield* findHandler("WorkingNoteMem").handle({
                ...baseReq,
                action: {
                  _tag: "WorkingNoteMem",
                  action: "STORE",
                  key: "local_plan",
                  val: { step: "inspect auth" },
                },
              });
              expect(storeRes._tag).toBe("Observation");
              const loadRes = yield* findHandler("WorkingNoteMem").handle({
                ...baseReq,
                action: {
                  _tag: "WorkingNoteMem",
                  action: "LOAD",
                  key: "local_plan",
                },
              });
              expect(
                loadRes._tag === "Observation" &&
                  loadRes.observation.text.includes("inspect auth"),
              ).toBe(true);

              // 2. DispatchExecutor across 2 consecutive WarmMain steps -> preserves warm prefix!
              const step1Res = yield* findHandler("DispatchExecutor").handle({
                ...baseReq,
                action: {
                  _tag: "DispatchExecutor",
                  mode: "WarmMain",
                  goal: "Inspect auth.ts",
                },
              });
              expect(step1Res._tag).toBe("Observation");
              const step2Res = yield* findHandler("DispatchExecutor").handle({
                ...baseReq,
                action: {
                  _tag: "DispatchExecutor",
                  mode: "WarmMain",
                  goal: "Patch auth.ts",
                },
              });
              expect(step2Res._tag).toBe("Observation");
              // Step 2 appended onto Step 1's warm messages (1 -> 3 items), proving warm cache continuity!
              expect(seenPrefixLengths).toEqual([1, 3]);

              // 3. WaitExternal persists SUSPENDED_WAIT_EXTERNAL in cpu_runs
              const waitRes = yield* findHandler("WaitExternal").handle({
                ...baseReq,
                action: {
                  _tag: "WaitExternal",
                  reason: "Awaiting child workspace delivery",
                  watchWorkspaceRefs: ["wref_child_1"],
                },
              });
              expect(
                waitRes._tag === "Observation" &&
                  waitRes.observation.text.includes("SUSPENDED_WAIT_EXTERNAL"),
              ).toBe(true);
              const persistedRun = yield* tx.transact(
                cpuRuns.findByExecutionId(EXECUTION_ID),
              );
              expect(Option.isSome(persistedRun)).toBe(true);
              if (Option.isSome(persistedRun)) {
                expect(persistedRun.value.status).toBe(
                  "SUSPENDED_WAIT_EXTERNAL",
                );
                expect(persistedRun.value.waitTargetKind).toBe("EXTERNAL");
              }
            }),
            storesLayer,
          ),
        ),
      );
    });
  }, 60_000);
});

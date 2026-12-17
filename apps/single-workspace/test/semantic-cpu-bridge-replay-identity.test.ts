import { createFreshWarmExecutorState } from "@arbor/agent-runtime";
import {
  ContextEpochNumber,
  ExecutionId,
  LeaseGeneration,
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
  EnvironmentRevisionStoreLive,
  ExecutionRepositoryLive,
  ProjectRepositoryLive,
  SessionRepositoryLive,
  layer as sqliteLayer,
  ToolInvocationStoreLive,
  TransactionPortLive,
  WorkRepositoryLive,
  WorkspaceRepositoryLive,
} from "@arbor/persistence-sqlite";
import {
  BlobStorePort,
  type BlobStorePortService,
  Clock,
  deriveToolInvocationId,
  ExecutionRepository,
  IdGenerator,
  ModelCapabilityPort,
  ProjectRepository,
  ProviderRuntime,
  SessionRepository,
  sha256Hex,
  ToolCatalogPort,
  ToolInvocationStore,
  TransactionPort,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  withSchema44TestDatabase,
} from "../../../tests/support/schema44-database.js";
import { ExecutableToolHandler } from "../src/runtime/executable-tool-handler.js";
import {
  makeSemanticCpuExecutorBridgeLayer,
  SemanticCpuExecutorBridge,
} from "../src/runtime/semantic-cpu-executor-bridge.js";
import { makeInnerToolIndexAllocator } from "../src/runtime/semantic-cpu-helpers.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-000000003101");
const WORKSPACE_ID = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000003102",
);
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-000000003103");
const EXECUTION_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000003104",
);
const TURN_ID = parse(ProviderTurnId)(
  "ptn_01960000-0000-7000-8000-000000003105",
);
const LEASE_GEN = parse(LeaseGeneration)(1);
const PRINCIPAL = parse(Principal)("execution:test");
const NOW = "2026-12-18T00:30:00.000Z";

let factory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;

beforeAll(async () => {
  factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "arbor-bridge-replay-",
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

describe("SemanticCpuExecutorBridge inner tool replay identity", () => {
  it("skips settled inner tool slots when replaying after SandboxPolicyRequiredInterruption while preserving P39 unsettled crash-replay identity", async () => {
    if (factory === undefined) throw new Error("factory not ready");
    await withSchema44TestDatabase(factory, async (fixture) => {
      const observedCallRefs: string[] = [];
      let allowShell = false;
      let providerTurnIndex = 0;

      const toolTurn = (
        calls: ReadonlyArray<
          readonly [string, string, Readonly<Record<string, unknown>>]
        >,
      ): ReadonlyArray<Readonly<Record<string, unknown>>> => [
        ...calls.map(([callRef, toolName, args], outputPosition) => ({
          _tag: "ToolCallProposed",
          callRef,
          toolName,
          argumentsJson: JSON.stringify(args),
          outputPosition,
        })),
        { _tag: "TurnCompleted", finishReason: "ToolCalls" },
      ];
      const stopTurn = (
        text: string,
      ): ReadonlyArray<Readonly<Record<string, unknown>>> => [
        { _tag: "TextDelta", text },
        { _tag: "TurnCompleted", finishReason: "Stop" },
      ];

      // Attempt 1 (call_plan_1): 2 parallel reads (:ex:0..1) -> shell interrupts (:ex:2)
      // Attempt 2 (replay call_plan_1): 3 new reads + shell -> must skip :ex:0..2
      // Attempt 3 (fresh call_plan_2): read -> starts at :ex:0 (P39 contract)
      // Attempt 4 (crash replay call_plan_3): pre-recorded unsettled edit at :ex:0 -> reuses :ex:0
      const scriptedTurns = [
        toolTurn([
          ["m_0", "grep", { query: "old_a" }],
          ["m_1", "read", { path: "a.py" }],
        ]),
        toolTurn([["m_2", "shell", { command: "pytest -q" }]]),
        toolTurn([
          ["m_3", "list", { path: "." }],
          ["m_4", "grep", { query: "new_b" }],
          ["m_5", "read", { path: "b.py" }],
        ]),
        toolTurn([["m_6", "shell", { command: "pytest -q tests/" }]]),
        stopTurn("Attempt 2 completed cleanly."),
        toolTurn([["m_7", "read", { path: "fresh.py" }]]),
        stopTurn("Fresh chunk done."),
        toolTurn([["m_8", "edit", { path: "target.py", content: "v2" }]]),
        stopTurn("Crash-recovered edit done."),
      ];

      let idSeq = 0;
      const base = Layer.mergeAll(
        sqliteLayer({ filename: fixture.databaseFilename }),
        Layer.succeed(Clock, { now: () => Effect.succeed(NOW) }),
        Layer.succeed(IdGenerator, {
          generate: <T>(prefix: string) =>
            Effect.sync(() => `${prefix}_${++idSeq}` as unknown as T),
        }),
        Layer.succeed(BlobStorePort, makeMemoryBlobStore()),
      );

      const repos = Layer.provideMerge(
        Layer.mergeAll(
          TransactionPortLive,
          ProjectRepositoryLive,
          WorkspaceRepositoryLive,
          SessionRepositoryLive,
          ExecutionRepositoryLive,
          WorkRepositoryLive,
          EnvironmentRevisionStoreLive,
          ToolInvocationStoreLive,
        ),
        base,
      );

      const stubToolDefs = ["grep", "read", "list", "edit", "shell"].map(
        (name) => ({
          name,
          version: "1",
          hash: `${name}-v1`,
          description: name,
          schemaJson: "{}",
          sideEffectSemantics:
            name === "edit" || name === "shell"
              ? ("Reconcilable" as const)
              : ("ReadOnly" as const),
          capabilityMetadata:
            name === "shell"
              ? ["shell:exec"]
              : name === "edit"
                ? ["fs:write"]
                : ["fs:read"],
        }),
      );

      const runtimeDeps = Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(ProviderRuntime, {
            runTurn: () =>
              Effect.sync(() => {
                const events = scriptedTurns[providerTurnIndex++];
                if (events === undefined) {
                  throw new Error(
                    `unexpected provider turn ${providerTurnIndex}`,
                  );
                }
                return { events, settled: true as const };
              }),
          } as never),
          Layer.succeed(ModelCapabilityPort, {
            resolve: () =>
              Effect.succeed({
                modelRef: "deepseek-v4-flash",
                family: "openai-responses",
                contextWindow: 128_000,
                outputCeiling: 8192,
                toolProtocol: "json" as const,
                capabilities: ["text", "tools", "reasoning"] as const,
              }),
          }),
          Layer.succeed(ToolCatalogPort, {
            visibleRefs: () =>
              Effect.succeed(
                stubToolDefs.map((d) => ({ name: d.name, version: d.version })),
              ),
            resolveForModel: (ref: { readonly name: string }) =>
              Effect.sync(() => {
                const found = stubToolDefs.find((d) => d.name === ref.name);
                if (found === undefined) {
                  throw new Error(`missing stub tool ${ref.name}`);
                }
                return found;
              }),
          } as never),
          Layer.effect(
            ExecutableToolHandler,
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const invocations = yield* ToolInvocationStore;
              return ExecutableToolHandler.of({
                handle: (req) =>
                  Effect.gen(function* () {
                    observedCallRefs.push(req.invocation.callRef);
                    const invId = deriveToolInvocationId(
                      req.execution.executionId,
                      req.invocation.callRef,
                    );
                    const fence = {
                      executionId: req.execution.executionId,
                      workerId: "worker_test",
                      workerIncarnationId: "inc_1",
                      fencingGeneration: LEASE_GEN,
                    };
                    // Enforce the exact Ring-0 ToolInvocationIdentityConflict check
                    const prior = yield* tx.transact(
                      invocations.findById(invId),
                    );
                    if (Option.isSome(prior)) {
                      const rec = prior.value;
                      if (
                        rec.toolName !== req.invocation.toolName ||
                        rec.argumentsJson !== req.invocation.argumentsJson
                      ) {
                        return yield* Effect.fail({
                          _tag: "AgentActionOperationalFailure" as const,
                          operation: "ToolRuntime.IntentJournal",
                          cause: { _tag: "ToolInvocationIdentityConflict" },
                        });
                      }
                    } else {
                      yield* tx.transact(
                        invocations.recordIntent(
                          {
                            invocationId: invId,
                            executionId: req.execution.executionId,
                            workspaceId: req.execution.workspaceId,
                            toolName: req.invocation.toolName,
                            toolVersion: "1",
                            sideEffectSemantics:
                              req.invocation.toolName === "edit" ||
                              req.invocation.toolName === "shell"
                                ? "Reconcilable"
                                : "ReadOnly",
                            argumentsJson: req.invocation.argumentsJson,
                            resolvedRegions: [],
                            approvalId: null,
                            intentAt: NOW,
                          },
                          fence,
                          NOW,
                        ),
                      );
                    }
                    if (req.invocation.toolName === "shell" && !allowShell) {
                      return {
                        _tag: "SandboxPolicyRequiredInterruption" as const,
                        reason: "workspace sandbox policy decision required",
                      };
                    }
                    if (
                      Option.isNone(prior) &&
                      req.invocation.toolName !== "edit" &&
                      req.invocation.toolName !== "shell"
                    ) {
                      yield* tx.transact(
                        invocations.recordNoEffectInterruption(
                          invId,
                          NOW,
                          fence,
                          NOW,
                        ),
                      );
                    }
                    return {
                      _tag: "Observation" as const,
                      source: "Tool" as const,
                      status: "Succeeded" as const,
                      observation: {
                        text: JSON.stringify({
                          ok: true,
                          callRef: req.invocation.callRef,
                        }),
                        truncated: false,
                      },
                    };
                  }).pipe(
                    Effect.mapError((cause) =>
                      typeof cause === "object" &&
                      cause !== null &&
                      "_tag" in cause &&
                      (cause as { readonly _tag: unknown })._tag ===
                        "AgentActionOperationalFailure"
                        ? (cause as {
                            readonly _tag: "AgentActionOperationalFailure";
                            readonly operation: string;
                            readonly cause: unknown;
                          })
                        : {
                            _tag: "AgentActionOperationalFailure" as const,
                            operation: "TestStub.handle",
                            cause,
                          },
                    ),
                  ),
              });
            }),
          ),
        ),
        repos,
      );

      const bridgeLayer = Layer.provideMerge(
        makeSemanticCpuExecutorBridgeLayer(),
        runtimeDeps,
      );

      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const projects = yield* ProjectRepository;
              const workspaces = yield* WorkspaceRepository;
              const sessions = yield* SessionRepository;
              const executions = yield* ExecutionRepository;
              const invocations = yield* ToolInvocationStore;
              const bridge = yield* SemanticCpuExecutorBridge;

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
                      "msg_01960000-0000-7000-8000-000000003106",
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
                    name: "replay-test",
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
              const sql = yield* SqlClient;
              yield* sql.unsafe(
                "INSERT INTO execution_leases (execution_id, worker_id, worker_incarnation_id, generation, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                [
                  EXECUTION_ID,
                  "worker_test",
                  "inc_1",
                  1,
                  "2999-01-01T00:00:00.000Z",
                  NOW,
                ],
              );

              const execContext = {
                _tag: "ExecutionOrigin" as const,
                principal: PRINCIPAL,
                executionId: EXECUTION_ID,
                workerId: "worker_test",
                workerIncarnationId: "inc_1",
                fencingGeneration: LEASE_GEN,
              };
              const warm0 = createFreshWarmExecutorState({
                workspaceId: WORKSPACE_ID,
                frontierEpoch: 0,
              });

              // 1. Attempt 1: runs 2 reads then hits SandboxPolicyRequiredInterruption on shell
              const attempt1 = yield* bridge.runExecutorStep({
                execution,
                context: execContext,
                invocation: {
                  providerTurnId: TURN_ID,
                  callRef: "call_plan_1",
                  toolName: "dispatch_executor",
                  argumentsJson: "{}",
                  outputPosition: 0,
                },
                logicalActionId: "act_plan_1",
                frontierEpoch: 0,
                permissionMode: "Bypass",
                mode: "WarmMain",
                goal: "Inspect and test",
                warmState: warm0,
              });
              expect(
                attempt1.terminalOutcome?._tag,
                `attempt1=${JSON.stringify({ report: attempt1.serializedReportJson, observedCallRefs })}`,
              ).toBe("SandboxPolicyRequiredInterruption");

              // 2. Sandbox policy decided -> replay EXACT same Planner callRef ("call_plan_1")
              allowShell = true;
              const beforeReplayCount = observedCallRefs.length;
              const attempt2 = yield* bridge.runExecutorStep({
                execution,
                context: execContext,
                invocation: {
                  providerTurnId: TURN_ID,
                  callRef: "call_plan_1",
                  toolName: "dispatch_executor",
                  argumentsJson: "{}",
                  outputPosition: 0,
                },
                logicalActionId: "act_plan_1",
                frontierEpoch: 0,
                permissionMode: "Bypass",
                mode: "WarmMain",
                goal: "Inspect and test",
                warmState: attempt1.nextWarmState,
              });
              const parsed2 = JSON.parse(attempt2.serializedReportJson) as {
                status: string;
                metrics: { failedRetries: number };
              };
              expect(parsed2.status).toBe("OK");
              expect(
                parsed2.metrics.failedRetries,
                `attempt2=${JSON.stringify({ report: attempt2.serializedReportJson, observedCallRefs })}`,
              ).toBe(0);
              const replayRefs = observedCallRefs.slice(beforeReplayCount);
              expect(replayRefs).toHaveLength(4);
              // None of the replay callRefs may collide with Attempt 1's :ex:0..2!
              expect(new Set(replayRefs).size).toBe(4);
              for (const ref of replayRefs) {
                expect([
                  "call_plan_1:ex:0",
                  "call_plan_1:ex:1",
                  "call_plan_1:ex:2",
                ]).not.toContain(ref);
              }

              // 3. Brand-new Planner dispatch_executor ("call_plan_2") still starts at :ex:0
              const beforeFreshCount = observedCallRefs.length;
              const attempt3 = yield* bridge.runExecutorStep({
                execution,
                context: execContext,
                invocation: {
                  providerTurnId: TURN_ID,
                  callRef: "call_plan_2",
                  toolName: "dispatch_executor",
                  argumentsJson: "{}",
                  outputPosition: 0,
                },
                logicalActionId: "act_plan_2",
                frontierEpoch: 0,
                permissionMode: "Bypass",
                mode: "WarmMain",
                goal: "Fresh read",
                warmState: attempt2.nextWarmState,
              });
              expect(JSON.parse(attempt3.serializedReportJson).status).toBe(
                "OK",
              );
              expect(observedCallRefs[beforeFreshCount]).toBe(
                "call_plan_2:ex:0",
              );

              // 4. P39 crash replay: pre-existing UNSETTLED intent at call_plan_3:ex:0
              //    with identical (toolName, argumentsJson) MUST reuse call_plan_3:ex:0!
              const crashInvId = deriveToolInvocationId(
                EXECUTION_ID,
                "call_plan_3:ex:0",
              );
              yield* tx.transact(
                invocations.recordIntent(
                  {
                    invocationId: crashInvId,
                    executionId: EXECUTION_ID,
                    workspaceId: WORKSPACE_ID,
                    toolName: "edit",
                    toolVersion: "1",
                    sideEffectSemantics: "Reconcilable",
                    argumentsJson: JSON.stringify({
                      path: "target.py",
                      content: "v2",
                    }),
                    resolvedRegions: [],
                    approvalId: null,
                    intentAt: NOW,
                  },
                  {
                    executionId: EXECUTION_ID,
                    workerId: "worker_test",
                    workerIncarnationId: "inc_1",
                    fencingGeneration: LEASE_GEN,
                  },
                  NOW,
                ),
              );
              const beforeCrashReplayCount = observedCallRefs.length;
              const attempt4 = yield* bridge.runExecutorStep({
                execution,
                context: execContext,
                invocation: {
                  providerTurnId: TURN_ID,
                  callRef: "call_plan_3",
                  toolName: "dispatch_executor",
                  argumentsJson: "{}",
                  outputPosition: 0,
                },
                logicalActionId: "act_plan_3",
                frontierEpoch: 0,
                permissionMode: "Bypass",
                mode: "WarmMain",
                goal: "Apply edit",
                warmState: attempt3.nextWarmState,
              });
              expect(JSON.parse(attempt4.serializedReportJson).status).toBe(
                "OK",
              );
              expect(observedCallRefs[beforeCrashReplayCount]).toBe(
                "call_plan_3:ex:0",
              );
            }),
            bridgeLayer,
          ),
        ),
      );
    });
  }, 60_000);

  it("distinguishes settled ReadOnly skips from MayHaveStarted receipt replays and serializes concurrent parallel-read allocations", async () => {
    const records = new Map<
      string,
      {
        readonly executionId: typeof EXECUTION_ID;
        readonly toolName: string;
        readonly argumentsJson: string;
        readonly settlement: { readonly _tag: "Success" } | null;
        readonly effectAdmissionState: "NotAdmitted" | "MayHaveStarted";
      }
    >();
    const put = (
      idx: number,
      rec: {
        readonly toolName: string;
        readonly argumentsJson: string;
        readonly settlement: { readonly _tag: "Success" } | null;
        readonly effectAdmissionState: "NotAdmitted" | "MayHaveStarted";
      },
    ) => {
      const id = String(
        deriveToolInvocationId(EXECUTION_ID, `call_unit:ex:${idx}`),
      );
      records.set(id, { executionId: EXECUTION_ID, ...rec });
    };

    // Slot 0: settled ReadOnly (NotAdmitted) -> MUST be skipped even for identical args
    put(0, {
      toolName: "read",
      argumentsJson: '{"path":"a.ts"}',
      settlement: { _tag: "Success" },
      effectAdmissionState: "NotAdmitted",
    });
    // Slot 1: settled Reconcilable (MayHaveStarted) -> MUST be reused for identical args (P39 receipt replay)
    put(1, {
      toolName: "edit",
      argumentsJson: '{"path":"a.ts","v":2}',
      settlement: { _tag: "Success" },
      effectAdmissionState: "MayHaveStarted",
    });
    // Slot 2: unsettled intent with different args -> MUST be skipped when args differ
    put(2, {
      toolName: "shell",
      argumentsJson: '{"command":"old"}',
      settlement: null,
      effectAdmissionState: "NotAdmitted",
    });

    const stubTx = {
      transact: <A, E, R>(eff: Effect.Effect<A, E, R>) => eff,
    } as never;
    const stubStore = {
      findById: (id: string) =>
        Effect.sync(() => {
          const found = records.get(String(id));
          return found === undefined ? Option.none() : Option.some(found);
        }),
    } as never;

    const allocator = makeInnerToolIndexAllocator({
      executionId: EXECUTION_ID,
      parentCallRef: "call_unit",
      initialIndex: 0,
      tx: stubTx,
      toolInvocations: stubStore,
    });

    // Requesting identical edit skips slot 0 (settled ReadOnly) and reuses slot 1 (MayHaveStarted receipt)
    const idxEdit = await Effect.runPromise(
      allocator.next({
        toolName: "edit",
        argumentsJson: '{"path":"a.ts","v":2}',
      }),
    );
    expect(idxEdit).toBe(1);

    // Parallel batch of 5 read calls skips occupied slot 2 and allocates 5 distinct fresh slots (3..7)
    const parallelIndices = await Effect.runPromise(
      Effect.all(
        Array.from({ length: 5 }, (_, i) =>
          allocator.next({
            toolName: "read",
            argumentsJson: JSON.stringify({ path: `f${i}.ts` }),
          }),
        ),
        { concurrency: "unbounded" },
      ),
    );
    expect(parallelIndices.sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7]);
  });
});

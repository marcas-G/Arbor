import {
  ContextEpochNumber,
  ExecutionId,
  MessageId,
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
  CpuBlobPinStoreLive,
  CpuIrqStoreLive,
  CpuRegisterStoreLive,
  CpuRunStoreLive,
  CpuWarmSessionStoreLive,
  CpuWorkingNotesStoreLive,
  ExecutionRepositoryLive,
  ProjectRepositoryLive,
  SessionRepositoryLive,
  layer as sqliteLayer,
  TransactionPortLive,
  WorkspacePermissionStoreLive,
  WorkspaceRepositoryLive,
} from "@arbor/persistence-sqlite";
import {
  BlobStorePort,
  Clock,
  CpuBlobPinStore,
  CpuRegisterStore,
  CpuRunStore,
  CpuWarmSessionStore,
  CpuWorkingNotesStore,
  ExecutionRepository,
  ProjectRepository,
  type SandboxProcessRunner,
  SessionRepository,
  TransactionPort,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  withSchema44TestDatabase,
} from "../../../tests/support/schema44-database.js";
import { makeWorkspaceBackgroundProcessManager } from "../src/runtime/background-process-manager.js";
import {
  makeSemanticCpuControlActionHandlers,
  makeWarmExecutorStateRegistry,
} from "../src/runtime/control-actions/semantic-cpu.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-000000000311");
const ROOT_WS_ID = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000312",
);
const CHILD_WS_ID = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000313",
);
const ROOT_SES_ID = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000000314",
);
const CHILD_SES_ID = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000000315",
);
const EXEC_ID = parse(ExecutionId)("exe_01960000-0000-7000-8000-000000000316");
const CHILD_EXEC_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000317",
);
const NOW = "2026-12-17T14:30:00.000Z";

let factory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;

beforeAll(async () => {
  factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "arbor-v31-s1-endurance-",
  });
}, 120_000);

afterAll(() => {
  factory?.cleanup();
  factory = undefined;
});

const makeMemoryBlobLayer = () => {
  const map = new Map<string, Uint8Array>();
  let seq = 0;
  const get = (id: string) =>
    Effect.suspend(() => {
      const hit = map.get(id);
      return hit !== undefined
        ? Effect.succeed(hit)
        : Effect.fail({
            _tag: "BlobStoreError" as const,
            cause: new Error(`Blob not found: ${id}`),
          });
    });
  return Layer.succeed(BlobStorePort, {
    put: (bytes) =>
      Effect.sync(() => {
        seq += 1;
        const id = seq.toString(16).padStart(64, "0");
        map.set(id, new Uint8Array(bytes));
        return id;
      }),
    get,
    stream: (id) => Stream.fromEffect(get(id)),
    delete: (id) =>
      Effect.sync(() => {
        map.delete(id);
      }),
  });
};

describe("Arbor v3.1 Stage 1 runtime endurance", () => {
  it("hydrates WarmMain state across restarts from cpu_warm_sessions, binds dst->inputs into PureExtract, and inherits ancestor Plan mode", async () => {
    if (factory === undefined) throw new Error("factory not ready");

    await withSchema44TestDatabase(factory, async (fixture) => {
      const base = Layer.mergeAll(
        sqliteLayer({ filename: fixture.databaseFilename }),
        Layer.succeed(Clock, { now: () => Effect.succeed(NOW) }),
        makeMemoryBlobLayer(),
      );
      const stores = Layer.provideMerge(
        Layer.mergeAll(
          TransactionPortLive,
          ProjectRepositoryLive,
          WorkspaceRepositoryLive,
          SessionRepositoryLive,
          ExecutionRepositoryLive,
          WorkspacePermissionStoreLive,
          CpuRunStoreLive,
          CpuRegisterStoreLive,
          CpuWarmSessionStoreLive,
          CpuWorkingNotesStoreLive,
          CpuBlobPinStoreLive,
          CpuIrqStoreLive,
        ),
        base,
      );

      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const clock = yield* Clock;
              const blobs = yield* BlobStorePort;
              const projects = yield* ProjectRepository;
              const workspaces = yield* WorkspaceRepository;
              const sessions = yield* SessionRepository;
              const executions = yield* ExecutionRepository;
              const perms = yield* WorkspacePermissionStore;
              const cpuRuns = yield* CpuRunStore;
              const cpuRegisters = yield* CpuRegisterStore;
              const warmSessions = yield* CpuWarmSessionStore;
              const workingNotes = yield* CpuWorkingNotesStore;
              const blobPins = yield* CpuBlobPinStore;

              yield* tx.transact(
                Effect.gen(function* () {
                  yield* projects.create({
                    projectId: PROJECT_ID,
                    name: "v31-endurance",
                    rootWorkspaceId: ROOT_WS_ID,
                    projectPolicy: makeProjectPolicy({}),
                    projectPolicyRevision: parse(Revision)(0),
                    defaultConfiguration: {},
                    environmentRef: "env:local",
                    resourceSource: { _tag: "LegacyUnknown" },
                    lifecycle: "Open",
                    revision: parse(Revision)(0),
                  });
                  yield* workspaces.create({
                    workspaceId: ROOT_WS_ID,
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
                    agentBinding: responsibilityBound(ROOT_WS_ID),
                    primarySessionId: ROOT_SES_ID,
                    currentWorkId: null,
                    workspacePolicy: makeWorkspacePolicy({}),
                    workspacePolicyRevision: parse(Revision)(0),
                    lifecycle: "Active",
                    revision: parse(Revision)(0),
                  });
                  yield* workspaces.create({
                    workspaceId: CHILD_WS_ID,
                    projectId: PROJECT_ID,
                    parentWorkspaceId: ROOT_WS_ID,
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
                    agentBinding: responsibilityBound(CHILD_WS_ID),
                    primarySessionId: CHILD_SES_ID,
                    currentWorkId: null,
                    workspacePolicy: makeWorkspacePolicy({}),
                    workspacePolicyRevision: parse(Revision)(0),
                    lifecycle: "Active",
                    revision: parse(Revision)(0),
                  });
                  yield* sessions.create({
                    sessionId: ROOT_SES_ID,
                    binding: {
                      _tag: "WorkspacePrimary",
                      workspaceId: ROOT_WS_ID,
                    },
                    contextEpoch: parse(ContextEpochNumber)(0),
                    entries: [],
                    checkpoints: [],
                    providerContinuation: { state: null },
                    modelContinuation: null,
                  });
                  yield* sessions.create({
                    sessionId: CHILD_SES_ID,
                    binding: {
                      _tag: "WorkspacePrimary",
                      workspaceId: CHILD_WS_ID,
                    },
                    contextEpoch: parse(ContextEpochNumber)(0),
                    entries: [],
                    checkpoints: [],
                    providerContinuation: { state: null },
                    modelContinuation: null,
                  });
                  yield* executions.admitExecution({
                    executionId: EXEC_ID,
                    projectId: PROJECT_ID,
                    workspaceId: ROOT_WS_ID,
                    binding: {
                      _tag: "WorkspaceExecution",
                      workspaceId: ROOT_WS_ID,
                      episode: {
                        _tag: "ConversationResponseEpisode",
                        messageId: parse(MessageId)(
                          "msg_01960000-0000-7000-8000-000000000318",
                        ),
                        responseJobRevision: 1,
                      },
                    },
                    sessionId: ROOT_SES_ID,
                    state: { status: "Active", settlement: null },
                    admittedAt: NOW,
                    stopRequestedAt: null,
                  });
                  yield* executions.admitExecution({
                    executionId: CHILD_EXEC_ID,
                    projectId: PROJECT_ID,
                    workspaceId: CHILD_WS_ID,
                    binding: {
                      _tag: "WorkspaceExecution",
                      workspaceId: CHILD_WS_ID,
                      episode: {
                        _tag: "ConversationResponseEpisode",
                        messageId: parse(MessageId)(
                          "msg_01960000-0000-7000-8000-000000000319",
                        ),
                        responseJobRevision: 1,
                      },
                    },
                    sessionId: CHILD_SES_ID,
                    state: { status: "Active", settlement: null },
                    admittedAt: NOW,
                    stopRequestedAt: null,
                  });
                }),
              );

              const rootExecOpt = yield* tx.transact(
                executions.findById(EXEC_ID),
              );
              const childExecOpt = yield* tx.transact(
                executions.findById(CHILD_EXEC_ID),
              );
              if (Option.isNone(rootExecOpt) || Option.isNone(childExecOpt)) {
                throw new Error("seeded executions missing");
              }

              const seenRequests: Array<{
                readonly messageCount: number;
                readonly promptText: string;
                readonly toolNames: ReadonlyArray<string>;
              }> = [];

              const buildHandlers = () =>
                makeSemanticCpuControlActionHandlers({
                  tx,
                  clock,
                  blobs,
                  cpuRuns,
                  cpuRegisters,
                  warmSessions,
                  workingNotes,
                  blobPins,
                  workspacePermissions: perms,
                  workspaces,
                  warmRegistry: makeWarmExecutorStateRegistry(),
                  directExecutorHooks: {
                    modelRef: "deepseek-v4-flash",
                    contextWindowTokens: 128_000,
                    maxOutputTokens: 4096,
                    availableTools: [
                      {
                        name: "read",
                        version: "2",
                        hash: "h-read",
                        description: "Read",
                        schemaJson: "{}",
                        sideEffectSemantics: "ReadOnly",
                        capabilityMetadata: ["fs:read"],
                      },
                      {
                        name: "write",
                        version: "1",
                        hash: "h-write",
                        description: "Write",
                        schemaJson: "{}",
                        sideEffectSemantics: "Idempotent",
                        capabilityMetadata: ["fs:write"],
                      },
                    ],
                    invokeModel: (req) => {
                      const lastMsg = req.inputItems.at(-1);
                      seenRequests.push({
                        messageCount: req.inputItems.length,
                        promptText:
                          lastMsg !== undefined && "text" in lastMsg
                            ? String(lastMsg.text)
                            : "",
                        toolNames: req.toolDefinitions.map((t) => t.name),
                      });
                      return Effect.succeed({
                        text: JSON.stringify({ key: "found-alpha" }),
                        toolCalls: [],
                      });
                    },
                    invokeTool: () =>
                      Effect.succeed({ status: "Succeeded", output: "ok" }),
                  },
                });

              // Step 1 on fresh registry: writes dst register "scan" and persists cpu_warm_sessions.
              const dispatch1 = buildHandlers().find(
                (h) => h.action === "DispatchExecutor",
              );
              if (dispatch1 === undefined) throw new Error("missing handler");
              yield* dispatch1.handle({
                action: {
                  _tag: "DispatchExecutor",
                  mode: "WarmMain",
                  goal: "Scan codebase",
                  dst: "scan",
                },
                execution: rootExecOpt.value,
                context: { _tag: "External", principal: "user:local" as never },
                invocation: {
                  providerTurnId: "ptn_1" as never,
                  callRef: "c1",
                  toolName: "dispatch_executor",
                  argumentsJson: "{}",
                  outputPosition: 0,
                },
              });

              // Simulate daemon restart: build brand-new in-memory registry & handlers.
              const dispatchAfterRestart = buildHandlers().find(
                (h) => h.action === "DispatchExecutor",
              );
              if (dispatchAfterRestart === undefined) {
                throw new Error("missing handler");
              }
              yield* dispatchAfterRestart.handle({
                action: {
                  _tag: "DispatchExecutor",
                  mode: "WarmMain",
                  goal: "Continue after restart",
                },
                execution: rootExecOpt.value,
                context: { _tag: "External", principal: "user:local" as never },
                invocation: {
                  providerTurnId: "ptn_2" as never,
                  callRef: "c2",
                  toolName: "dispatch_executor",
                  argumentsJson: "{}",
                  outputPosition: 0,
                },
              });
              // Second WarmMain step saw persisted prior messages (not reset to 1)!
              expect(seenRequests[0]?.messageCount).toBe(1);
              expect(seenRequests[1]?.messageCount).toBeGreaterThan(1);

              // PureExtract receives hydrated $scan register from Step 1!
              yield* dispatchAfterRestart.handle({
                action: {
                  _tag: "DispatchExecutor",
                  mode: "PureExtract",
                  goal: "Extract findings",
                  inputs: ["$scan"],
                },
                execution: rootExecOpt.value,
                context: { _tag: "External", principal: "user:local" as never },
                invocation: {
                  providerTurnId: "ptn_3" as never,
                  callRef: "c3",
                  toolName: "dispatch_executor",
                  argumentsJson: "{}",
                  outputPosition: 0,
                },
              });
              expect(seenRequests[2]?.promptText).toContain("found-alpha");

              // Ancestor Plan mode strips write tools from child WarmMain even if child is Ask/Bypass.
              yield* tx.transact(
                Effect.gen(function* () {
                  yield* perms.setMode({
                    record: {
                      projectId: PROJECT_ID,
                      workspaceId: ROOT_WS_ID,
                      mode: "Plan",
                      humanLocked: true,
                      revision: 1,
                      updatedAt: NOW,
                      updatedBy: "user:local" as never,
                      reason: null,
                    },
                    expectedRevision: 0,
                  });
                  yield* perms.setMode({
                    record: {
                      projectId: PROJECT_ID,
                      workspaceId: CHILD_WS_ID,
                      mode: "Bypass",
                      humanLocked: false,
                      revision: 1,
                      updatedAt: NOW,
                      updatedBy: "user:local" as never,
                      reason: null,
                    },
                    expectedRevision: 0,
                  });
                }),
              );
              yield* dispatchAfterRestart.handle({
                action: {
                  _tag: "DispatchExecutor",
                  mode: "WarmMain",
                  goal: "Try editing child",
                },
                execution: childExecOpt.value,
                context: { _tag: "External", principal: "user:local" as never },
                invocation: {
                  providerTurnId: "ptn_4" as never,
                  callRef: "c4",
                  toolName: "dispatch_executor",
                  argumentsJson: "{}",
                  outputPosition: 0,
                },
              });
              expect(seenRequests[3]?.toolNames).toEqual(["read"]);
            }),
            stores,
          ),
        ),
      );
    });
  }, 60_000);

  it("streams live outputTail chunks while background_process is running and invokes onProcessExited", async () => {
    const manager = makeWorkspaceBackgroundProcessManager();
    let releaseProcess: (() => void) | undefined;
    let exitedCode: number | null = null;
    const streamingRunner: SandboxProcessRunner = (invocation) =>
      Effect.promise(
        () =>
          new Promise((resolve) => {
            invocation.onOutputChunk?.("stdout", "booting server...\n");
            releaseProcess = () => {
              invocation.onOutputChunk?.("stdout", "ready on :3000\n");
              resolve({
                _tag: "Completed" as const,
                exitCode: 0,
                stdout: "booting server...\nready on :3000\n",
                stderr: "",
                timedOut: false,
                truncated: false,
              });
            };
          }),
      );

    const started = await manager.runCommand({
      workspaceId: String(ROOT_WS_ID),
      command: "node server.js",
      background: true,
      runner: streamingRunner,
      onProcessExited: (evt) => {
        exitedCode = evt.exitCode;
      },
    });
    expect(started.background).toBe(true);

    // Live tail is populated WHILE status is still "running"!
    const live = manager.listForWorkspace(String(ROOT_WS_ID))[0];
    expect(live?.status).toBe("running");
    expect(live?.outputTail).toBe("booting server...\n");

    releaseProcess?.();
    await new Promise((r) => setTimeout(r, 20));
    const finished = manager.listForWorkspace(String(ROOT_WS_ID))[0];
    expect(finished?.status).toBe("exited");
    expect(finished?.exitCode).toBe(0);
    // Zero duplicated lines after completion!
    expect(finished?.outputTail).toBe("booting server...\nready on :3000\n");
    expect(exitedCode).toBe(0);
  });
});

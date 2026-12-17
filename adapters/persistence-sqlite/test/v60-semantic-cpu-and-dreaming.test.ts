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
  Clock,
  CpuBlobPinStore,
  CpuIntentStore,
  CpuIrqStore,
  CpuPacketStore,
  CpuRegisterStore,
  CpuRunStore,
  CpuWorkingNotesStore,
  ExecutionRepository,
  ProjectRepository,
  SessionRepository,
  TransactionPort,
  WorkspaceDreamRunStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  withSchema44TestDatabase,
} from "../../../tests/support/schema44-database.js";
import {
  CpuBlobPinStoreLive,
  CpuIntentStoreLive,
  CpuIrqStoreLive,
  CpuPacketStoreLive,
  CpuRegisterStoreLive,
  CpuRunStoreLive,
  CpuWorkingNotesStoreLive,
  CURRENT_SCHEMA_VERSION,
  ExecutionRepositoryLive,
  ProjectRepositoryLive,
  SessionRepositoryLive,
  layer as sqliteLayer,
  TransactionPortLive,
  V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION,
  WorkspaceDreamRunStoreLive,
  WorkspaceRepositoryLive,
} from "../src/index.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-000000000001");
const WORKSPACE_ID = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000000002",
);
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-000000000003");
const EXECUTION_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000004",
);
const NOW = "2026-12-16T16:00:00.000Z";

let factory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;

beforeAll(async () => {
  factory = await createCurrentSchemaTestDatabaseFactory({
    prefix: "arbor-v60-cpu-",
  });
}, 120_000);

afterAll(() => {
  factory?.cleanup();
  factory = undefined;
});

const makeStoresLayer = (filename: string) => {
  const base = Layer.merge(
    sqliteLayer({ filename }),
    Layer.succeed(Clock, { now: () => Effect.succeed(NOW) }),
  );
  return Layer.provideMerge(
    Layer.mergeAll(
      TransactionPortLive,
      ProjectRepositoryLive,
      WorkspaceRepositoryLive,
      SessionRepositoryLive,
      ExecutionRepositoryLive,
      CpuRunStoreLive,
      CpuPacketStoreLive,
      CpuIntentStoreLive,
      CpuRegisterStoreLive,
      CpuWorkingNotesStoreLive,
      CpuBlobPinStoreLive,
      CpuIrqStoreLive,
      WorkspaceDreamRunStoreLive,
    ),
    base,
  );
};

describe("Schema 60 Semantic-CPU & Dreaming SQLite stores", () => {
  it("creates all 8 tables, extends workspaces & action_approvals, and passes round-trip CRUD", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(60);
    expect(V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION).toMatchObject({
      id: 60,
      requiresUserVersion: 59,
    });
    if (factory === undefined) throw new Error("factory not ready");

    await withSchema44TestDatabase(factory, async (fixture) => {
      const stores = makeStoresLayer(fixture.databaseFilename);

      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const projects = yield* ProjectRepository;
              const workspaces = yield* WorkspaceRepository;
              const sessions = yield* SessionRepository;
              const executions = yield* ExecutionRepository;
              const runs = yield* CpuRunStore;
              const packets = yield* CpuPacketStore;
              const intents = yield* CpuIntentStore;
              const registers = yield* CpuRegisterStore;
              const notes = yield* CpuWorkingNotesStore;
              const pins = yield* CpuBlobPinStore;
              const irqs = yield* CpuIrqStore;
              const dreams = yield* WorkspaceDreamRunStore;

              yield* tx.transact(
                Effect.gen(function* () {
                  yield* projects.create({
                    projectId: PROJECT_ID,
                    name: "v60-test",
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
                  yield* executions.admitExecution({
                    executionId: EXECUTION_ID,
                    projectId: PROJECT_ID,
                    workspaceId: WORKSPACE_ID,
                    binding: {
                      _tag: "WorkspaceExecution",
                      workspaceId: WORKSPACE_ID,
                      episode: {
                        _tag: "ConversationResponseEpisode",
                        messageId: parse(MessageId)(
                          "msg_01960000-0000-7000-8000-000000000005",
                        ),
                        responseJobRevision: 1,
                      },
                    },
                    sessionId: SESSION_ID,
                    state: { status: "Active", settlement: null },
                    admittedAt: NOW,
                    stopRequestedAt: null,
                  });

                  expect(
                    yield* runs.getWorkspaceFrontierEpoch(WORKSPACE_ID),
                  ).toBe(0);
                  expect(yield* runs.nextTurnSeqForSession(SESSION_ID)).toBe(1);

                  yield* runs.upsert({
                    executionId: EXECUTION_ID,
                    workspaceId: WORKSPACE_ID,
                    sessionId: SESSION_ID,
                    workId: null,
                    workRevision: null,
                    frontierEpoch: 0,
                    contextEpochNumber: 0,
                    turnSeq: 1,
                    nextPacketSeq: 1,
                    warmExecutorSessionId: null,
                    warmExecutorEpoch: 0,
                    status: "RUNNING",
                    consecutiveFormatErrors: 0,
                    budgetSpecJson: null,
                    budgetUsageJson: "{}",
                    suspendedPacketId: null,
                    suspendedInstrIndex: null,
                    waitTargetKind: null,
                    waitCorrelationId: null,
                    waitWatchWorkspacesJson: null,
                    createdAt: NOW,
                    updatedAt: NOW,
                  });

                  expect(
                    Option.isSome(yield* runs.findByExecutionId(EXECUTION_ID)),
                  ).toBe(true);

                  yield* packets.insert({
                    executionId: EXECUTION_ID,
                    packetId: "t1_p1",
                    packetSeq: 1,
                    providerTurnId: "pt_1",
                    toolCallRefsJson: JSON.stringify(["call_1"]),
                    packetJson: "{}",
                    decodePlanJson: "{}",
                    status: "EXECUTING",
                    reportJson: null,
                    createdAt: NOW,
                    committedAt: null,
                  });
                  expect(
                    (yield* packets.listOpenByExecution(EXECUTION_ID)).length,
                  ).toBe(1);

                  const intent = yield* intents.insert({
                    executionId: EXECUTION_ID,
                    packetId: "t1_p1",
                    instructionIndex: 0,
                    attempt: 1,
                    opcode: "CALL",
                    targetName: "shell",
                    effectClass: "SIDE_EFFECT",
                    nonIdempotent: true,
                    argsCanonicalSha256: "a".repeat(64),
                    argsSummaryJson: '{"command":"pnpm test"}',
                    status: "INTENT_DISPATCHED",
                    toolInvocationId: null,
                    approvalId: null,
                    commandId: null,
                    resultRegRef: null,
                    failureJson: null,
                    resolvedByPrincipal: null,
                    resolvedAt: null,
                    createdAt: NOW,
                    updatedAt: NOW,
                  });
                  expect(intent.seq).toBeGreaterThan(0);
                  expect(
                    (yield* intents.listUnfinished(EXECUTION_ID)).length,
                  ).toBe(1);

                  const blobId = "b".repeat(64);
                  yield* registers.insert({
                    sessionId: SESSION_ID,
                    regRef: "t1_p1.out",
                    frontierEpoch: 0,
                    executionId: EXECUTION_ID,
                    packetId: "t1_p1",
                    sourceOp: "shell",
                    flag: "OK",
                    kind: "shell_output",
                    sizeBytes: 8192,
                    trust: makeAuditProvenance("TOOL_SHELL_OUTPUT"),
                    valueMode: "BLOB_REF",
                    inlineJson: null,
                    blobId,
                    previewText: "[shell 8192B]",
                    archivedAt: null,
                    createdAt: NOW,
                  });

                  yield* pins.pin({
                    blobId,
                    ownerKind: "REGISTER_SLOT",
                    ownerId: `${SESSION_ID}:t1_p1.out`,
                    workspaceId: WORKSPACE_ID,
                    frontierEpoch: 0,
                    trust: {
                      trustLevel: "UNTRUSTED_DATA",
                      externalTainted: false,
                    },
                    createdAt: NOW,
                  });
                  expect(yield* pins.countPins(blobId)).toBe(1);

                  yield* notes.upsert({
                    sessionId: SESSION_ID,
                    workspaceId: WORKSPACE_ID,
                    frontierEpoch: 0,
                    noteKey: "local_plan",
                    version: 1,
                    status: "ACTIVE",
                    valueMode: "INLINE",
                    inlineJson: JSON.stringify({ step: 1 }),
                    blobId: null,
                    previewText: null,
                    charCount: 10,
                    trust: makeAuditProvenance("MODEL_DERIVED"),
                    sourceRegRef: null,
                    invalidateReason: null,
                    materializedAtContextEpoch: 0,
                    updatedAt: NOW,
                  });

                  const irq1 = yield* irqs.enqueueIdempotent({
                    irqId: "irq_p2",
                    workspaceId: WORKSPACE_ID,
                    executionId: EXECUTION_ID,
                    originFrontierEpoch: 0,
                    priority: 2,
                    sourceKind: "CHILD_PROGRESS",
                    trust: {
                      trustLevel: "UNTRUSTED_DATA",
                      externalTainted: true,
                    },
                    dedupKey: "k_p2",
                    payloadMode: "INLINE",
                    inlineJson: '{"msg":"progress"}',
                    blobId: null,
                    previewText: null,
                    payloadRegRef: null,
                    status: "PENDING",
                    createdAt: NOW,
                    consumedAt: null,
                  });
                  expect(irq1.inserted).toBe(true);
                  const irqDup = yield* irqs.enqueueIdempotent({
                    ...irq1.record,
                    irqId: "irq_p2_dup",
                  });
                  expect(irqDup.inserted).toBe(false);

                  yield* irqs.enqueueIdempotent({
                    irqId: "irq_p0",
                    workspaceId: WORKSPACE_ID,
                    executionId: EXECUTION_ID,
                    originFrontierEpoch: 0,
                    priority: 0,
                    sourceKind: "HUMAN_STEER",
                    trust: { trustLevel: "CONTROL", externalTainted: false },
                    dedupKey: "k_p0",
                    payloadMode: "INLINE",
                    inlineJson: '{"msg":"stop"}',
                    blobId: null,
                    previewText: null,
                    payloadRegRef: null,
                    status: "PENDING",
                    createdAt: NOW,
                    consumedAt: null,
                  });
                  const pendingIrqs = yield* irqs.listPending(WORKSPACE_ID, 0);
                  expect(pendingIrqs.map((i) => i.irqId)).toEqual([
                    "irq_p0",
                    "irq_p2",
                  ]);

                  yield* dreams.insert({
                    dreamRunId: "drm_1",
                    workspaceId: WORKSPACE_ID,
                    triggerKind: "AUTO",
                    status: "RUNNING",
                    dailyBucket: "2026-12-16",
                    coveredThroughSeq: 42,
                    summaryText: null,
                    errorDetail: null,
                    startedAt: NOW,
                    finishedAt: null,
                  });
                  yield* dreams.finish({
                    dreamRunId: "drm_1",
                    status: "COMPLETED",
                    coveredThroughSeq: 50,
                    summaryText: "Pruned 2 obsolete notes",
                    finishedAt: NOW,
                  });
                  expect(
                    yield* dreams.countAutoRunsForDay(
                      WORKSPACE_ID,
                      "2026-12-16",
                    ),
                  ).toBe(1);
                  expect(
                    Option.isSome(yield* dreams.latestCompleted(WORKSPACE_ID)),
                  ).toBe(true);

                  const nextEpoch =
                    yield* runs.advanceWorkspaceFrontierEpoch(WORKSPACE_ID);
                  expect(nextEpoch).toBe(1);
                  expect(
                    yield* notes.archiveUpToFrontier(SESSION_ID, 0, NOW),
                  ).toBe(1);
                  expect(
                    yield* registers.archiveUpToFrontier(SESSION_ID, 0, NOW),
                  ).toBe(1);
                  expect(yield* pins.releaseByFrontier(WORKSPACE_ID, 0)).toBe(
                    1,
                  );
                  expect(yield* pins.countPins(blobId)).toBe(0);
                  expect(yield* irqs.cancelUpToFrontier(WORKSPACE_ID, 0)).toBe(
                    2,
                  );
                }),
              );
            }),
            stores,
          ),
        ),
      );
    });
  }, 60_000);
});

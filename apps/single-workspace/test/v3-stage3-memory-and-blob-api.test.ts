import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BlobTextPreviewDto,
  DreamingGuardrailPolicyDto,
  DreamingTriggerResultDto,
  WorkspaceMemoryOverviewDto,
  WorkspaceMemoryTopicDetailDto,
} from "@arbor/api-contracts";
import { makeBlobStorePortLive } from "@arbor/blob-local";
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
  type Workspace,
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
  BlobStorePort,
  Clock,
  CpuRunStore,
  CpuWorkingNotesStore,
  ExecutionRepository,
  IdGenerator,
  ModelCapabilityPort,
  ProjectRepository,
  ProviderRuntime,
  SessionRepository,
  TransactionPort,
  WorkspaceRepository,
} from "@arbor/ports";
import { buildTreeView } from "@arbor/projection-runtime";
import { Effect, Layer, ManagedRuntime, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import {
  makeWorkspaceDreamingServiceLayer,
  WorkspaceDreamingService,
} from "../src/runtime/workspace-dreaming-service.js";
import { makeWorkspaceLongTermMemoryLayer } from "../src/runtime/workspace-long-term-memory.js";
import { makeDreamingSettingsStore } from "../src/settings/dreaming-settings.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import {
  startWebTransport,
  type WebTransportHandle,
} from "../src/transport/server.js";
import type { V1TransportConfig } from "../src/transport/v1-transport-common.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

const tempDirs: string[] = [];
const handles: WebTransportHandle[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const startTestV1Server = async (
  config: Pick<
    V1TransportConfig,
    "tx" | "workspaces" | "blobs" | "workspaceDreaming"
  > & { readonly sql: SqlClient },
): Promise<{ readonly baseUrl: string }> => {
  const core = makeTransportCore({
    views: {
      query: () =>
        Effect.succeed({
          data: { nodes: [] },
          watermark: 1,
          freshness: "Fresh" as const,
        }),
    } as never,
    authenticator: {
      authenticate: () => Effect.succeed("user:local" as never),
    } as never,
    submission: {
      submit: () =>
        Effect.succeed({
          ok: true as const,
          status: 200,
          body: { commandId: "cmd_1", resolution: "Committed" as const },
        }),
    } as never,
  });
  const handle = await startWebTransport({
    http: makeHttpShell(core),
    webSocket: makeWebSocketShell(core),
    authenticatorConfigured: false,
    host: "127.0.0.1",
    port: 0,
    projectDirectory: { list: () => Effect.succeed([]) } as never,
    ...config,
  });
  handles.push(handle);
  return { baseUrl: `http://127.0.0.1:${handle.port}` };
};

interface ApiEnvelope<T> {
  readonly ok: boolean;
  readonly status: number;
  readonly body: T;
}

describe("Arbor v3.0 Stage 3 — Workspace Memory, Dreaming Policy, Blob Preview & WaitExternal Tree API", () => {
  it("serves memory CRUD, manual dreaming, dreaming policy guardrails, blob preview, and calm waitingExternal projection", async () => {
    const root = mkdtempSync(join(tmpdir(), "arbor-v3-s3-api-"));
    tempDirs.push(root);
    const blobDir = join(root, "blobs");
    const configDir = join(root, "config");

    const factory = await createCurrentSchemaTestDatabaseFactory({
      prefix: "arbor-v3-s3-db-",
    });
    const fixture = factory.create();

    const projectId = parse(ProjectId)(
      "prj_01960000-0000-7000-8000-000000000301",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-000000000302",
    );
    const sessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-000000000303",
    );
    const executionId = parse(ExecutionId)(
      "exe_01960000-0000-7000-8000-000000000304",
    );
    const messageId = parse(MessageId)(
      "msg_01960000-0000-7000-8000-000000000305",
    );

    const nowIso = "2026-12-16T12:00:00.000Z";
    const rootWorkspace: Workspace = {
      workspaceId,
      projectId,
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
      agentBinding: responsibilityBound(workspaceId),
      primarySessionId: sessionId,
      currentWorkId: null,
      workspacePolicy: makeWorkspacePolicy({}),
      workspacePolicyRevision: parse(Revision)(0),
      lifecycle: "Active",
      revision: parse(Revision)(0),
    };

    try {
      const sqlLayer = sqliteLayer({ filename: fixture.databaseFilename });
      const clockLayer = Layer.succeed(Clock, {
        now: () => Effect.succeed(nowIso),
      });
      const sqlAndClock = Layer.merge(sqlLayer, clockLayer);
      const blobLayer = makeBlobStorePortLive(blobDir);
      const longTermLayer = makeWorkspaceLongTermMemoryLayer({
        databaseFile: fixture.databaseFilename,
      });
      const dreamingSettings = makeDreamingSettingsStore(configDir);

      let seq = 0;
      const baseRepos = Layer.mergeAll(
        sqlLayer,
        clockLayer,
        blobLayer,
        longTermLayer,
        Layer.provide(TransactionPortLive, sqlLayer),
        Layer.provide(ProjectRepositoryLive, sqlAndClock),
        Layer.provide(WorkspaceRepositoryLive, sqlAndClock),
        Layer.provide(SessionRepositoryLive, sqlAndClock),
        Layer.provide(ExecutionRepositoryLive, sqlAndClock),
        Layer.provide(CpuRunStoreLive, sqlLayer),
        Layer.provide(CpuWorkingNotesStoreLive, sqlLayer),
        Layer.provide(WorkspaceDreamRunStoreLive, sqlLayer),
        Layer.succeed(IdGenerator, {
          generate: <T>(prefix: string) =>
            Effect.sync(() => `${prefix}_${++seq}` as T),
        }),
        Layer.succeed(ModelCapabilityPort, {
          resolve: () =>
            Effect.succeed({
              modelRef: "test-dream-model",
              family: "openai-responses",
              contextWindow: 64_000,
              outputCeiling: 4096,
              toolProtocol: "native",
            }),
        }),
        Layer.succeed(ProviderRuntime, {
          runTurn: () =>
            Effect.succeed({
              attemptNo: 0,
              retryDecisions: [],
              events: [
                {
                  _tag: "TextDelta" as const,
                  text: JSON.stringify({
                    summary: "Consolidated workspace architecture notes",
                    indexMarkdown: "# Consolidated\n- [auth](auth.md)",
                    topicUpdates: [
                      {
                        slug: "auth",
                        action: "upsert",
                        markdown:
                          "# Auth\nToken refresh uses atomic rotation.\n",
                      },
                    ],
                  }),
                },
                { _tag: "TurnCompleted" as const, finishReason: "Stop" },
              ],
            }),
        }),
      );

      const dreamingLayer = Layer.provide(
        makeWorkspaceDreamingServiceLayer({
          readPolicy: () => dreamingSettings.read(),
          savePolicy: (next) => dreamingSettings.save(next),
        }),
        baseRepos,
      );

      const fullLayer = Layer.mergeAll(baseRepos, dreamingLayer);
      const managedRuntime = ManagedRuntime.make(fullLayer);

      try {
        const runtime = await managedRuntime.runPromise(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            const tx = yield* TransactionPort;
            const blobs = yield* BlobStorePort;
            const projects = yield* ProjectRepository;
            const workspaces = yield* WorkspaceRepository;
            const sessions = yield* SessionRepository;
            const executions = yield* ExecutionRepository;
            const cpuRuns = yield* CpuRunStore;
            const workingNotes = yield* CpuWorkingNotesStore;
            const dreamingSvc = yield* WorkspaceDreamingService;

            const sampleBlobRef = yield* blobs.put(
              new TextEncoder().encode(
                "full raw executor output line 1\nline 2\n",
              ),
            );
            const bigBlobRef = yield* blobs.put(
              new TextEncoder().encode("A".repeat(150 * 1024)),
            );

            yield* tx.transact(
              Effect.gen(function* () {
                yield* projects.create({
                  projectId,
                  name: "Stage3Test",
                  rootWorkspaceId: workspaceId,
                  projectPolicy: makeProjectPolicy({}),
                  projectPolicyRevision: parse(Revision)(0),
                  defaultConfiguration: {},
                  environmentRef: "env:local",
                  resourceSource: { _tag: "LegacyUnknown" },
                  lifecycle: "Open",
                  revision: parse(Revision)(0),
                });
                yield* workspaces.create(rootWorkspace);
                yield* sessions.create({
                  sessionId,
                  binding: { _tag: "WorkspacePrimary", workspaceId },
                  contextEpoch: parse(ContextEpochNumber)(0),
                  entries: [],
                  checkpoints: [],
                  providerContinuation: { state: null },
                  modelContinuation: null,
                });
                yield* executions.admitExecution({
                  executionId,
                  projectId,
                  workspaceId,
                  sessionId,
                  binding: {
                    _tag: "WorkspaceExecution",
                    workspaceId,
                    episode: {
                      _tag: "ConversationResponseEpisode",
                      messageId,
                      responseJobRevision: 0,
                    },
                  },
                  state: { status: "Active", settlement: null },
                  admittedAt: nowIso,
                  stopRequestedAt: null,
                });
                yield* executions.settle(
                  executionId,
                  {
                    _tag: "Completed",
                    result: {
                      _tag: "ConversationResponseProduced",
                      messageId,
                    },
                  },
                  nowIso,
                );
                yield* workingNotes.upsert({
                  sessionId,
                  workspaceId,
                  frontierEpoch: 0,
                  noteKey: "build_log",
                  version: 1,
                  status: "ACTIVE",
                  valueMode: "BLOB_REF",
                  inlineJson: null,
                  blobId: sampleBlobRef,
                  previewText: "full raw executor output line 1",
                  charCount: 31,
                  trust: makeAuditProvenance("TOOL_FS_CONTENT"),
                  sourceRegRef: null,
                  invalidateReason: null,
                  materializedAtContextEpoch: 0,
                  updatedAt: "2026-12-16T11:55:00.000Z",
                });
                yield* cpuRuns.upsert({
                  executionId,
                  workspaceId,
                  sessionId,
                  workId: null,
                  workRevision: null,
                  frontierEpoch: 0,
                  contextEpochNumber: 0,
                  turnSeq: 1,
                  nextPacketSeq: 1,
                  warmExecutorSessionId: null,
                  warmExecutorEpoch: 0,
                  status: "SUSPENDED_WAIT_EXTERNAL",
                  consecutiveFormatErrors: 0,
                  budgetSpecJson: null,
                  budgetUsageJson: "{}",
                  suspendedPacketId: null,
                  suspendedInstrIndex: null,
                  waitTargetKind: "EXTERNAL",
                  waitCorrelationId: "waiting-on-ci-webhook",
                  waitWatchWorkspacesJson: null,
                  createdAt: "2026-12-16T11:58:00.000Z",
                  updatedAt: "2026-12-16T11:59:00.000Z",
                });
              }),
            );

            // Verify calm SUSPENDED_WAIT_EXTERNAL tree projection with 0 attention
            const tree = yield* buildTreeView(
              { projectId },
              {
                listWorkspacesByProject: () => Effect.succeed([rootWorkspace]),
                findWork: () => Effect.succeed(Option.none()),
                listWorksByWorkspace: () => Effect.succeed([]),
                findActiveMainExecution: (wsId) =>
                  tx
                    .transact(executions.findActiveMainByWorkspace(wsId))
                    .pipe(Effect.orDie),
                listActiveWaits: () => Effect.succeed([]),
                listOpenVerifications: () => Effect.succeed([]),
                classify: () =>
                  Effect.succeed({
                    current: Option.none(),
                    runnable: [],
                  }),
                readAttentionRows: () => Effect.succeed([]),
                listUsageTurns: () => Effect.succeed([]),
                listWaitingExternalWorkspaces: () =>
                  Effect.succeed(
                    new Map([[workspaceId, "waiting-on-ci-webhook"]]),
                  ),
              },
            );

            return {
              sql,
              tx,
              blobs,
              workspaces,
              dreamingSvc,
              sampleBlobRef,
              bigBlobRef,
              tree,
            };
          }),
        );

        expect(runtime.tree.waitingExternal).toBe(true);
        expect(runtime.tree.waitExternalReason).toBe("waiting-on-ci-webhook");
        expect(runtime.tree.subtreeAttention).toEqual({
          attention: 0,
          actionRequired: 0,
        });

        const { baseUrl } = await startTestV1Server({
          sql: runtime.sql,
          tx: runtime.tx,
          workspaces: runtime.workspaces,
          blobs: runtime.blobs,
          workspaceDreaming: runtime.dreamingSvc,
        });

        // 1. GET memory overview (includes read-only WorkingNotes)
        const overviewRes = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspaceId}/memory`,
        );
        expect(overviewRes.status).toBe(200);
        const overviewJson =
          (await overviewRes.json()) as ApiEnvelope<WorkspaceMemoryOverviewDto>;
        expect(overviewJson.ok).toBe(true);
        expect(overviewJson.body.activeWorkingNotes).toHaveLength(1);
        expect(overviewJson.body.activeWorkingNotes[0]).toMatchObject({
          key: "build_log",
          blobId: runtime.sampleBlobRef,
        });

        // 2. PUT MEMORY.md index & CRUD topic + reject invalid slug traversal
        const putIdx = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspaceId}/memory/index`,
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ markdown: "# Index\nLine 2" }),
          },
        );
        expect(putIdx.status).toBe(200);
        const putTopic = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspaceId}/memory/topics/build-rules`,
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ markdown: "# Build Rules\nUse pnpm." }),
          },
        );
        expect(putTopic.status).toBe(200);
        const getTopic = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspaceId}/memory/topics/build-rules`,
        );
        expect(getTopic.status).toBe(200);
        const topicJson =
          (await getTopic.json()) as ApiEnvelope<WorkspaceMemoryTopicDetailDto>;
        expect(topicJson.body.markdown).toContain("Use pnpm.");

        const badSlug = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspaceId}/memory/topics/..%2Fetc`,
        );
        expect(badSlug.status).toBe(400);

        const delTopic = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspaceId}/memory/topics/build-rules`,
          { method: "DELETE" },
        );
        expect(delTopic.status).toBe(200);
        const delJson = (await delTopic.json()) as ApiEnvelope<{
          readonly deleted: boolean;
        }>;
        expect(delJson.body.deleted).toBe(true);

        // 3. POST manual Dreaming consolidation
        const dreamRes = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspaceId}/memory/dream`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          },
        );
        expect(dreamRes.status).toBe(200);
        const dreamJson =
          (await dreamRes.json()) as ApiEnvelope<DreamingTriggerResultDto>;
        expect(dreamJson.body.executed).toBe(true);
        expect(dreamJson.body.summary).toContain("Consolidated");

        const afterDream = await fetch(
          `${baseUrl}/api/v1/workspaces/${workspaceId}/memory`,
        );
        const afterDreamJson =
          (await afterDream.json()) as ApiEnvelope<WorkspaceMemoryOverviewDto>;
        expect(afterDreamJson.body.indexMarkdown).toContain("# Consolidated");
        expect(
          afterDreamJson.body.topics.some((topic) => topic.slug === "auth"),
        ).toBe(true);

        // 4. GET default (disabled per INV-10), PUT explicit opt-in, + 405 check
        const policyGetDefault = await fetch(
          `${baseUrl}/api/v1/settings/dreaming-policy`,
        );
        expect(policyGetDefault.status).toBe(200);
        const defaultPolicyJson =
          (await policyGetDefault.json()) as ApiEnvelope<{
            readonly policy: DreamingGuardrailPolicyDto;
          }>;
        expect(defaultPolicyJson.body.policy).toEqual({
          enabled: false,
          minIdleMinutes: 10,
          maxDailyAutoRunsPerWorkspace: 2,
        });

        const policyPut = await fetch(
          `${baseUrl}/api/v1/settings/dreaming-policy`,
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              enabled: true,
              minIdleMinutes: 45,
              maxDailyAutoRunsPerWorkspace: 3,
            }),
          },
        );
        expect(policyPut.status).toBe(200);
        const policyJson = (await policyPut.json()) as ApiEnvelope<{
          readonly policy: DreamingGuardrailPolicyDto;
        }>;
        expect(policyJson.body.policy).toEqual({
          enabled: true,
          minIdleMinutes: 45,
          maxDailyAutoRunsPerWorkspace: 3,
        });
        const policy405 = await fetch(
          `${baseUrl}/api/v1/settings/dreaming-policy`,
          {
            method: "DELETE",
          },
        );
        expect(policy405.status).toBe(405);
        expect(policy405.headers.get("allow")).toContain("GET");

        // 5. GET /api/v1/blobs/:blobId (normal, prefixed, >128KiB truncation, invalid 400, missing 404)
        const blobOk = await fetch(
          `${baseUrl}/api/v1/blobs/blob:sha256:${runtime.sampleBlobRef}`,
        );
        expect(blobOk.status).toBe(200);
        const blobOkJson =
          (await blobOk.json()) as ApiEnvelope<BlobTextPreviewDto>;
        expect(blobOkJson.body).toMatchObject({
          blobId: runtime.sampleBlobRef,
          truncated: false,
          encoding: "utf-8",
          content: "full raw executor output line 1\nline 2\n",
        });

        const blobBig = await fetch(
          `${baseUrl}/api/v1/blobs/${runtime.bigBlobRef}`,
        );
        expect(blobBig.status).toBe(200);
        const blobBigJson =
          (await blobBig.json()) as ApiEnvelope<BlobTextPreviewDto>;
        expect(blobBigJson.body.truncated).toBe(true);

        const blobBad = await fetch(`${baseUrl}/api/v1/blobs/..%2Fsecret`);
        expect(blobBad.status).toBe(400);

        const blobMissing = await fetch(
          `${baseUrl}/api/v1/blobs/${"0".repeat(64)}`,
        );
        expect(blobMissing.status).toBe(404);
      } finally {
        await managedRuntime.dispose();
      }
    } finally {
      fixture.cleanup();
      factory.cleanup();
    }
  });
});

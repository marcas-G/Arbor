import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ContextEpochNumber,
  ExecutionId,
  makeProjectPolicy,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  Revision,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  ExecutionRepository,
  FinOpsBudgetReadPort,
  type PortableModelRequest,
  ProjectRepository,
  SessionRepository,
  TransactionPort,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { AnthropicMessagesFetchClient } from "@arbor/provider-anthropic";
import { GeminiGenerateContentFetchClient } from "@arbor/provider-gemini";
import { OpenAIResponsesFetchClient } from "@arbor/provider-openai-responses";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { buildWorkspaceEnvironmentSnapshot } from "../src/runtime/workspace-environment-snapshot.js";
import { makeFinOpsBudgetReadService } from "../src/settings/finops-budget-read.js";

const mockRequest = (modelRef: string): PortableModelRequest => ({
  modelRef,
  instructions: [
    { slotId: "runtime-safety", authorityRole: "A0", text: "Be concise." },
  ],
  messages: [{ role: "user", text: "Hi" }],
  toolDefinitions: [],
  outputContractRef: "agent-directive-v1",
  budget: { maxOutputTokens: 1024 },
  cacheHints: [],
});

describe("Wave 4 — workspace environment snapshot, provider wire routing & FinOps pricing", () => {
  let factory: Awaited<
    ReturnType<typeof createCurrentSchemaTestDatabaseFactory>
  >;

  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory();
  }, 60_000);

  afterAll(() => {
    factory?.cleanup();
  });

  it("captures branch, short SHA, depth-2 directory tree while skipping .git and node_modules", () => {
    const root = mkdtempSync(join(tmpdir(), "arbor-wave4-snap-"));
    try {
      mkdirSync(join(root, "src", "nested"), { recursive: true });
      mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(root, "package.json"), "{}\n");
      writeFileSync(join(root, "src", "index.ts"), "export {};\n");
      writeFileSync(join(root, "src", "nested", "deep.ts"), "export {};\n");

      const nonGitSnap = buildWorkspaceEnvironmentSnapshot(root);
      expect(nonGitSnap).toContain("package.json");
      expect(nonGitSnap).toContain("src/");
      expect(nonGitSnap).toContain("src/index.ts");
      expect(nonGitSnap).not.toContain("node_modules");

      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["config", "user.email", "test@arbor.local"], {
        cwd: root,
      });
      execFileSync("git", ["config", "user.name", "Arbor Test"], {
        cwd: root,
      });
      execFileSync("git", ["add", "package.json", "src/index.ts"], {
        cwd: root,
      });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

      const gitSnap = buildWorkspaceEnvironmentSnapshot(root);
      expect(gitSnap).toMatch(/git: branch=.+ \([0-9a-f]{7,}\)/);
      expect(gitSnap).not.toContain(".git/");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses role-routed wire model when request.modelRef differs from defaultModelRef across Anthropic, Gemini, and OpenAI", async () => {
    const drain = async (iter: AsyncIterable<unknown>) => {
      for await (const _item of iter) {
        // drain SSE chunks
      }
    };
    const sseResponse = (payload: string) =>
      new Response(payload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }) as never;
    const providerContext = {
      providerTurnId: "ptn_018f2b3c-4d5e-7abc-8def-0123456789e9",
      attemptNo: 0,
      cancellationSignal: new AbortController().signal,
      turnDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
    } as never;

    let anthropicBody: Record<string, unknown> | undefined;
    const anthropic = AnthropicMessagesFetchClient({
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "claude-sonnet-4-default",
      defaultModelRef: "anthropic:default",
      allowUnauthenticated: true,
      fetch: (async (_url: string, init: { readonly body?: unknown }) => {
        anthropicBody = JSON.parse(String(init?.body ?? "{}"));
        return sseResponse(
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        );
      }) as never,
    });
    await drain(
      anthropic.streamChat({
        modelRef: "claude-haiku-4-5",
        request: mockRequest("claude-haiku-4-5"),
        context: providerContext,
      }),
    );
    expect(anthropicBody?.model).toBe("claude-haiku-4-5");
    await drain(
      anthropic.streamChat({
        modelRef: "anthropic:default",
        request: mockRequest("anthropic:default"),
        context: providerContext,
      }),
    );
    expect(anthropicBody?.model).toBe("claude-sonnet-4-default");

    let openaiBody: Record<string, unknown> | undefined;
    const openai = OpenAIResponsesFetchClient({
      baseUrl: "http://127.0.0.1:8081/v1",
      model: "gpt-4o",
      defaultModelRef: "openai:default",
      allowUnauthenticated: true,
      fetch: (async (_url: string, init: { readonly body?: unknown }) => {
        openaiBody = JSON.parse(String(init?.body ?? "{}"));
        return sseResponse(
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n',
        );
      }) as never,
    });
    await drain(
      openai.streamResponse({
        modelRef: "gpt-4o-mini",
        request: mockRequest("gpt-4o-mini"),
        context: providerContext,
      }),
    );
    expect(openaiBody?.model).toBe("gpt-4o-mini");
    await drain(
      openai.streamResponse({
        modelRef: "openai:default",
        request: mockRequest("openai:default"),
        context: providerContext,
      }),
    );
    expect(openaiBody?.model).toBe("gpt-4o");

    let geminiUrl = "";
    const gemini = GeminiGenerateContentFetchClient({
      baseUrl: "http://127.0.0.1:8082/v1beta",
      model: "gemini-2.5-pro",
      defaultModelRef: "gemini:default",
      allowUnauthenticated: true,
      fetch: (async (url: string) => {
        geminiUrl = String(url);
        return sseResponse(
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
        );
      }) as never,
    });
    await drain(
      gemini.streamChat({
        modelRef: "gemini-2.5-flash",
        request: mockRequest("gemini-2.5-flash"),
        context: providerContext,
      }),
    );
    expect(geminiUrl).toContain("models/gemini-2.5-flash:");
    await drain(
      gemini.streamChat({
        modelRef: "gemini:default",
        request: mockRequest("gemini:default"),
        context: providerContext,
      }),
    );
    expect(geminiUrl).toContain("models/gemini-2.5-pro:");
  });

  it("computes FinOps cost for logical provider:default model refs via transport wireModelName and resolver fallback", async () => {
    const db = factory.create();
    const projectId = parse(ProjectId)(
      "prj_018f2b3c-4d5e-7abc-8def-0123456789e1",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-0123456789e1",
    );
    const sessionId = parse(SessionId)(
      "ses_018f2b3c-4d5e-7abc-8def-0123456789e1",
    );
    const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789e1");
    const executionId = parse(ExecutionId)(
      "exe_018f2b3c-4d5e-7abc-8def-0123456789e1",
    );
    const app = buildSingleWorkspaceLayer({
      databaseFile: db.databaseFilename,
      projectId,
    });

    try {
      const snapshot = await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const tx = yield* TransactionPort;
              const projects = yield* ProjectRepository;
              const workspaces = yield* WorkspaceRepository;
              const sessions = yield* SessionRepository;
              const works = yield* WorkRepository;
              const executions = yield* ExecutionRepository;
              const sql = yield* SqlClient;

              yield* tx.transact(
                Effect.gen(function* () {
                  yield* projects.create({
                    projectId,
                    name: "finops-wire",
                    rootWorkspaceId: workspaceId,
                    projectPolicy: makeProjectPolicy({}),
                    projectPolicyRevision: parse(Revision)(0),
                    defaultConfiguration: {},
                    environmentRef: "env:local",
                    resourceSource: { _tag: "LegacyUnknown" },
                    lifecycle: "Open",
                    revision: parse(Revision)(0),
                  });
                  yield* workspaces.create({
                    workspaceId,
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
                    responsibilityRevision: parse(Revision)(0) as never,
                    resourceBoundary: {
                      basisResponsibilityRevision: parse(Revision)(0) as never,
                      addresses: [],
                    },
                    resourceBoundaryRevision: parse(Revision)(0) as never,
                    agentBinding: { _tag: "Unbound" } as never,
                    primarySessionId: sessionId,
                    currentWorkId: null,
                    workspacePolicy: makeWorkspacePolicy({}),
                    workspacePolicyRevision: parse(Revision)(0),
                    lifecycle: "Active",
                    revision: parse(Revision)(0),
                  });
                  yield* sessions.create({
                    sessionId,
                    binding: { _tag: "WorkspacePrimary", workspaceId },
                    contextEpoch: parse(ContextEpochNumber)(0),
                    entries: [],
                    checkpoints: [],
                    providerContinuation: { state: null },
                    modelContinuation: null,
                  });
                  yield* works.create({
                    workId,
                    projectId,
                    workspaceId,
                    objective: "FinOps",
                    why: "cost",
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
                    executionId,
                    projectId,
                    workspaceId,
                    binding: {
                      _tag: "WorkspaceExecution",
                      workspaceId,
                      episode: {
                        _tag: "WorkEpisode",
                        workId,
                        targetWorkRevision: parse(WorkRevision)(1),
                      },
                    },
                    sessionId,
                    admittedAt: "2026-03-01T01:00:00.000Z",
                    stopRequestedAt: null,
                    state: { status: "Active", settlement: null },
                  });
                }),
              );

              yield* sql.unsafe(
                "INSERT INTO provider_turns (provider_turn_id, execution_id, session_id, context_epoch, model_ref, output_contract_ref, manifest_id, started_at, settled_at, finish_reason, usage_json, created_at) VALUES ('pt_wire_1', ?, ?, 1, 'openai:default', 'out', 'man_1', '2026-03-01T01:00:00.000Z', '2026-03-01T01:01:00.000Z', 'Completed', NULL, '2026-03-01T01:00:00.000Z')",
                [executionId, sessionId],
              );
              yield* sql.unsafe(
                "INSERT INTO provider_attempts (provider_turn_id, attempt_no, started_at, settled_at, outcome, transport_metadata_json) VALUES ('pt_wire_1', 1, '2026-03-01T01:00:00.000Z', '2026-03-01T01:01:00.000Z', 'Success', ?)",
                [
                  JSON.stringify({
                    wireModelName: "gpt-4o",
                    usage: { inputTokens: 1000, outputTokens: 200 },
                  }),
                ],
              );
              yield* sql.unsafe(
                "INSERT INTO provider_turns (provider_turn_id, execution_id, session_id, context_epoch, model_ref, output_contract_ref, manifest_id, started_at, settled_at, finish_reason, usage_json, created_at) VALUES ('pt_wire_2', ?, ?, 1, 'anthropic:default', 'out', 'man_2', '2026-03-01T01:02:00.000Z', '2026-03-01T01:03:00.000Z', 'Completed', NULL, '2026-03-01T01:02:00.000Z')",
                [executionId, sessionId],
              );
              yield* sql.unsafe(
                "INSERT INTO provider_attempts (provider_turn_id, attempt_no, started_at, settled_at, outcome, transport_metadata_json) VALUES ('pt_wire_2', 1, '2026-03-01T01:02:00.000Z', '2026-03-01T01:03:00.000Z', 'Success', ?)",
                [
                  JSON.stringify({
                    usage: { inputTokens: 1000, outputTokens: 200 },
                  }),
                ],
              );

              const finops = makeFinOpsBudgetReadService({
                dataDir: db.directory,
                sql,
                resolveWireModelName: (ref) =>
                  ref === "anthropic:default" ? "claude-sonnet-4" : undefined,
              });
              // Sanity-check default layer service resolves too
              yield* FinOpsBudgetReadPort;
              return yield* finops.readBudgetSnapshot({
                projectId,
                workspaceId,
                workId,
                sinceIso: "2026-03-01T00:00:00.000Z",
              });
            }),
            app,
          ),
        ),
      );

      expect(snapshot.usage.workTokens).toBe(2400);
      expect(snapshot.usage.workCostUsd).toBeGreaterThan(0.01);
    } finally {
      db.cleanup();
    }
  }, 60_000);
});

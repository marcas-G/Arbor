import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecutionId,
  Principal,
  ProjectId,
  ProviderTurnId,
  parse,
  SessionId,
  VerificationId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { RuntimeSafetyGateLive } from "@arbor/execution-runtime";
import {
  ExecutionDriverPort,
  ExecutionRepository,
  ProviderAdmission,
  RuntimeSafetyGate,
  TransactionPort,
} from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { makeProviderHotReloadController } from "../src/composition/provider-and-repos.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { ProductionDaemonService } from "../src/production.js";
import {
  SemanticCpuExecutorBridge,
  SemanticCpuRoleModelResolver,
  SemanticCpuWarmRegistry,
} from "../src/runtime/semantic-cpu-executor-bridge.js";
import { WorkspaceDreamingService } from "../src/runtime/workspace-dreaming-service.js";
import { makeModelRoutingStore } from "../src/settings/model-routing.js";

interface CapturedRequest {
  readonly url: string;
  readonly authorization: string | null;
  readonly xApiKey: string | null;
  readonly model: string | undefined;
  readonly maxTokens: number | undefined;
}

const openAiTextSse = (text: string): string =>
  [
    `event: response.output_text.delta\ndata: ${JSON.stringify({
      type: "response.output_text.delta",
      delta: text,
    })}`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_multi_dep",
        status: "completed",
        usage: { input_tokens: 12, output_tokens: 6 },
      },
    })}`,
    "",
  ].join("\n\n");

const anthropicTextSse = (text: string): string =>
  [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_multi_dep",
        usage: { input_tokens: 15, output_tokens: 0 },
      },
    })}`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    })}`,
    `event: content_block_stop\ndata: ${JSON.stringify({
      type: "content_block_stop",
      index: 0,
    })}`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 8 },
    })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    "",
  ].join("\n\n");

const seedBaseWorkspaceSql = (params: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(
          "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [
            params.projectId,
            "Multi-Deployment Routing Project",
            params.workspaceId,
            "{}",
            0,
            "{}",
            "local",
            "Open",
            0,
            "2026-12-01T00:00:00.000Z",
            "2026-12-01T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,NULL,?,?)",
          [
            params.sessionId,
            "WorkspacePrimary",
            params.workspaceId,
            0,
            "2026-12-01T00:00:00.000Z",
          ],
        );
        yield* sql.unsafe(
          "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
          [
            params.workspaceId,
            params.projectId,
            "root",
            JSON.stringify({
              purpose: "Verify multi-deployment role routing.",
              ownedResponsibilities: [],
              obligations: [],
              includes: [],
              excludes: [],
              interfaces: [],
            }),
            0,
            JSON.stringify({ addresses: [] }),
            0,
            "{}",
            params.sessionId,
            "{}",
            0,
            0,
            "Active",
            "2026-12-01T00:00:00.000Z",
            "2026-12-01T00:00:00.000Z",
          ],
        );
      }),
    );
    yield* ensureLegacyProjectResourceSourceFixture();
  });

describe("Multi-deployment role routing, hot-reload, Ollama, and fail-closed (#346)", () => {
  const dirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes Planner, Executor, Dreaming (Ollama), and IndependentVerifier across distinct protocols, endpoints, secrets, wireModelNames, budgets, and ProviderAdmission buckets", async () => {
    const configDir = makeTempDir("arbor-multi-route-");
    const configPath = join(configDir, "config.json");
    const depA = {
      deploymentId: "dep-anthropic-cloud",
      protocolFamily: "anthropic-messages" as const,
      modelRef: "model-anthropic",
      endpoint: "https://cloud-a.example.test",
      wireModelName: "claude-wire-alpha",
      secret: { kind: "inline" as const, value: "sk-ant-cloud-a" },
      executionPolicyOverrides: { connectTimeoutMs: 31_000 },
    };
    const depB = {
      deploymentId: "dep-local-openai",
      protocolFamily: "openai-responses" as const,
      modelRef: "model-openai-compat-echo",
      endpoint: "http://127.0.0.1:18443/v1",
      wireModelName: "local-wire-beta",
      executionPolicyOverrides: { connectTimeoutMs: 12_000 },
    };
    const depC = {
      deploymentId: "dep-cloud-openai-c",
      protocolFamily: "openai-responses" as const,
      modelRef: "model-openai",
      endpoint: "https://cloud-c.example.test/v1",
      wireModelName: "gpt-wire-gamma",
      secret: { kind: "inline" as const, value: "sk-openai-cloud-c" },
      executionPolicyOverrides: { connectTimeoutMs: 22_000 },
    };
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          provider: depA,
          deployments: [depA, depB, depC],
          defaultDeploymentId: depA.deploymentId,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const routingStore = makeModelRoutingStore(configDir);
    routingStore.save({
      ollamaBaseUrl: "http://127.0.0.1:11434",
      roleBindings: {
        // Primary Planner follows default depA (Anthropic)
        // Executor addressed by wireModelName (matching Web UI dropdown) -> depC
        Executor: "gpt-wire-gamma",
        // IndependentVerifier addressed by deploymentId -> depB (keyless loopback, 64k/2048)
        IndependentVerifier: "dep-local-openai",
        // Dreaming routed to local loopback Ollama
        Dreaming: "ollama/qwen2.5-coder:14b",
      },
    });

    const captured: CapturedRequest[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (rawUrl, init) => {
      const url = String(rawUrl);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly model?: string;
        readonly max_tokens?: number;
        readonly max_output_tokens?: number;
      };
      captured.push({
        url,
        authorization: headers.get("authorization"),
        xApiKey: headers.get("x-api-key"),
        model: body.model,
        maxTokens: body.max_output_tokens ?? body.max_tokens,
      });
      if (url.includes("cloud-a.example.test")) {
        return new Response(anthropicTextSse("PLANNER_FROM_ANTHROPIC_A"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.includes("127.0.0.1:11434")) {
        return new Response(
          openAiTextSse(
            JSON.stringify({
              summary: "Consolidated via Ollama",
              indexMarkdown: "# Memory\n- Routed to Ollama cleanly\n",
              topicUpdates: [],
            }),
          ),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        );
      }
      if (url.includes("127.0.0.1:18443")) {
        return new Response(openAiTextSse("VERIFIER_FROM_LOCAL_B"), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(openAiTextSse("EXECUTOR_FROM_CLOUD_C"), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const dbFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-multi-route-db-",
    });
    const dbFixture = dbFactory.create();
    const projectId = parse(ProjectId)(
      "prj_01960000-0000-7000-8000-00000000a346",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000a346",
    );
    const sessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000a346",
    );
    const verifierSessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000b346",
    );
    const executorExecutionId = parse(ExecutionId)(
      "exe_01960000-0000-7000-8000-00000000e346",
    );
    const workId = parse(WorkId)("wrk_01960000-0000-7000-8000-00000000a346");
    const verificationId = parse(VerificationId)(
      "ver_01960000-0000-7000-8000-00000000a346",
    );
    const verifierExecutionId = parse(ExecutionId)(
      "exe_01960000-0000-7000-8000-00000000b346",
    );

    try {
      // Compose directly from explicitConfigPath (startup multi-deployment loading without manual reload).
      const app = buildSingleWorkspaceLayer({
        databaseFile: dbFixture.databaseFilename,
        explicitConfigPath: configPath,
        projectId,
        requireRealProvider: true,
      });

      const outcome = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            yield* seedBaseWorkspaceSql({ projectId, workspaceId, sessionId });
            const sql = yield* SqlClient;

            // 1) Root conversation (Planner -> default depA: Anthropic)
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO human_messages (message_id, project_id, root_workspace_id, human_principal, body_ref, command_id, fingerprint, state, claimed_by_execution_id, created_at, settled_at, response_body, attempt_no) VALUES (?,?,?,?,?,?,?,'Pending',NULL,?,NULL,NULL,0)",
                  [
                    "msg_01960000-0000-7000-8000-00000000a346",
                    projectId,
                    workspaceId,
                    parse(Principal)("user:local"),
                    "Reply concisely.",
                    "cmd_01960000-0000-7000-8000-00000000a346",
                    "fp-multi-dep-conv",
                    "2026-12-01T00:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO conversation_response_jobs (message_id, project_id, root_workspace_id, state, active_execution_id, next_attempt_no, next_eligible_at, attention_reason, last_failure_class, last_failure_fingerprint, policy_version, response_body, response_execution_id, provider_reasoning_json, revision, created_at, updated_at) VALUES (?,?,?,'Queued',NULL,0,NULL,NULL,NULL,NULL,'conversation-retry-v1',NULL,NULL,NULL,0,?,?)",
                  [
                    "msg_01960000-0000-7000-8000-00000000a346",
                    projectId,
                    workspaceId,
                    "2026-12-01T00:00:00.000Z",
                    "2026-12-01T00:00:00.000Z",
                  ],
                );
              }),
            );
            const daemon = yield* ProductionDaemonService;
            yield* daemon.daemon.conversationTick;
            yield* daemon.daemon.conversationTick;

            // 2) SemanticCPU Executor -> depC (gpt-wire-gamma on cloud-c)
            const roleResolver = yield* SemanticCpuRoleModelResolver;
            const executorTarget = yield* roleResolver.resolveForRole(
              "Executor",
              workspaceId,
            );
            const executorBridge = yield* SemanticCpuExecutorBridge;
            const warmRegistry = yield* SemanticCpuWarmRegistry;
            const tx = yield* TransactionPort;
            const executions = yield* ExecutionRepository;
            yield* sql.withTransaction(
              sql.unsafe(
                "INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, episode_kind, episode_ref, episode_revision, parent_execution_id, mission, session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                [
                  executorExecutionId,
                  projectId,
                  "workspace",
                  workspaceId,
                  "InboxEpisode",
                  "inbox:exec-routing",
                  0,
                  null,
                  null,
                  sessionId,
                  "2026-12-01T00:00:01.000Z",
                  null,
                  null,
                  null,
                  null,
                ],
              ),
            );
            const execOpt = yield* tx.transact(
              executions.findById(executorExecutionId),
            );
            if (execOpt._tag !== "Some") {
              throw new Error("expected running executor execution");
            }
            const runningExec = execOpt.value;
            const execStep = yield* executorBridge.runExecutorStep({
              execution: runningExec,
              context: {
                _tag: "ExecutionOrigin",
                principal: parse(Principal)("system:single-workspace"),
                executionId: runningExec.executionId,
                fencingGeneration: 1 as never,
              },
              invocation: {
                providerTurnId: parse(ProviderTurnId)(
                  "ptn_01960000-0000-7000-8000-00000000e346",
                ),
                callRef: "call_exec_1",
                toolName: "dispatch_executor",
                argumentsJson: "{}",
                outputPosition: 0,
              },
              frontierEpoch: 0,
              permissionMode: "Ask",
              mode: "PureExtract",
              goal: "Return a concise inspection summary.",
              warmState: warmRegistry.getOrCreate(workspaceId, 0),
            });
            // Mark temporary main execution settled before triggering Dreaming (Dreaming skips active main executions).
            yield* sql.withTransaction(
              sql.unsafe(
                "UPDATE executions SET settlement_kind = 'Completed', settlement_json = ?, settled_at = ? WHERE execution_id = ?",
                [
                  JSON.stringify({ _tag: "Completed" }),
                  "2026-12-01T00:00:02.000Z",
                  executorExecutionId,
                ],
              ),
            );

            // 3) Dreaming -> Ollama loopback (ollama/qwen2.5-coder:14b)
            const dreaming = yield* WorkspaceDreamingService;
            const dreamResult = yield* dreaming.triggerManualDream(workspaceId);

            // 4) IndependentVerifier -> depB (keyless loopback, 64k contextWindow / 2048 outputCeiling)
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO works (work_id, project_id, workspace_id, objective, why, constraints, completion_expectation, verification_mission, provenance, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                  [
                    workId,
                    projectId,
                    workspaceId,
                    "Verify multi-deployment routing",
                    "Confirm IndependentVerifier hits target deployment.",
                    "[]",
                    "Independent verification completed.",
                    JSON.stringify({
                      goal: "Verify changes",
                      criteria: [
                        {
                          criterionId: "crit-1",
                          requirement: "Checks pass",
                          required: true,
                        },
                      ],
                      riskRequirements: [],
                    }),
                    JSON.stringify({ kind: "Human" }),
                    "Open",
                    0,
                    "2026-12-01T00:00:00.000Z",
                    "2026-12-01T00:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO verifications (verification_id, project_id, work_id, target_work_revision, owner_workspace_id, mission_snapshot, target_deliverables, target_artifact_versions, target_environment_revision, environment_snapshot_ref, verification_execution_ids, state, created_at, updated_at, trigger_kind, verification_tier, source_execution_id, changeset_digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                  [
                    verificationId,
                    projectId,
                    workId,
                    0,
                    workspaceId,
                    JSON.stringify({
                      goal: "Verify changes",
                      criteria: [
                        {
                          criterionId: "crit-1",
                          requirement: "Checks pass",
                          required: true,
                        },
                      ],
                      riskRequirements: [],
                    }),
                    "[]",
                    "[]",
                    "env-rev-0",
                    "snap-0",
                    JSON.stringify([verifierExecutionId]),
                    "Open",
                    "2026-12-01T00:00:00.000Z",
                    "2026-12-01T00:00:00.000Z",
                    "WorkCompletion",
                    "Standard",
                    null,
                    null,
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,?,?,?,?,?)",
                  [
                    verifierSessionId,
                    "ExecutionScoped",
                    null,
                    verifierExecutionId,
                    0,
                    "2026-12-01T00:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO executions (execution_id, project_id, binding_kind, workspace_id, episode_kind, episode_ref, episode_revision, parent_execution_id, mission, session_id, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                  [
                    verifierExecutionId,
                    projectId,
                    "execution_bound",
                    workspaceId,
                    null,
                    null,
                    null,
                    executorExecutionId,
                    "Independently verify work outcome.",
                    verifierSessionId,
                    "2026-12-01T00:00:03.000Z",
                    null,
                    null,
                    null,
                    null,
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO verification_executions (verification_id, execution_id, bound_at) VALUES (?,?,?)",
                  [
                    verificationId,
                    verifierExecutionId,
                    "2026-12-01T00:00:03.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO execution_leases (execution_id, worker_id, worker_incarnation_id, generation, expires_at, updated_at) VALUES (?,?,?,?,?,?)",
                  [
                    verifierExecutionId,
                    "worker-multi-route",
                    "inc-multi-route",
                    1,
                    "2099-01-01T00:00:00.000Z",
                    "2026-12-01T00:00:03.000Z",
                  ],
                );
              }),
            );
            const verifierExecOpt = yield* tx.transact(
              executions.findById(verifierExecutionId),
            );
            if (verifierExecOpt._tag !== "Some") {
              throw new Error("expected verifier execution");
            }
            const verifierExec = verifierExecOpt.value;
            const driver = yield* ExecutionDriverPort;
            const safetyGate = yield* Effect.provide(
              Effect.gen(function* () {
                return yield* RuntimeSafetyGate;
              }),
              RuntimeSafetyGateLive(),
            );
            yield* driver.drive({
              execution: verifierExec,
              wakeReason: { _tag: "Recovery" },
              safetyGate,
              context: {
                _tag: "ExecutionOrigin",
                principal: parse(Principal)("system:delivery-gate"),
                executionId: verifierExecutionId,
                fencingGeneration: 1 as never,
                workerId: "worker-multi-route",
                workerIncarnationId: "inc-multi-route",
              },
              agentExecutionState: {
                episode: {
                  _tag: "ExecutionBoundEpisode",
                  executionId: verifierExecutionId,
                },
                executionId: verifierExecutionId,
                wakeReason: { _tag: "Recovery" },
                currentMode: "verify",
                activeSkillRefs: [],
                turnNo: 0,
                recentDirectiveRefs: [],
                recentActionFingerprints: [],
                updatedAt: "2026-12-01T00:00:03.000Z",
              },
            });

            const admission = yield* ProviderAdmission;
            const buckets = {
              cloudA: admission.inspect("dep-anthropic-cloud"),
              cloudC: admission.inspect("dep-cloud-openai-c"),
              localB: admission.inspect("dep-local-openai"),
              ollama: admission.inspect(
                "ollama:http://127.0.0.1:11434:qwen2.5-coder:14b",
              ),
            };
            const turnRows = yield* sql.unsafe<{
              readonly model_ref: string;
              readonly execution_policy_json: string;
            }>("SELECT model_ref, execution_policy_json FROM provider_turns");
            return {
              executorTarget,
              execStep,
              dreamResult,
              buckets,
              turnRows,
            };
          }),
          app,
        ),
      );

      // Verify Executor resolved depC capability (200k / 16384), not default depA (32768)
      expect(outcome.executorTarget.contextWindowTokens).toBe(200_000);
      expect(outcome.executorTarget.maxOutputTokens).toBe(16_384);
      expect(outcome.execStep.serializedReportJson).toContain(
        "EXECUTOR_FROM_CLOUD_C",
      );

      // Verify Dreaming succeeded cleanly via Ollama
      expect(outcome.dreamResult.executed).toBe(true);
      expect(outcome.dreamResult.summary).toBe("Consolidated via Ollama");

      // Inspect captured HTTP calls across all 4 roles
      const reqPlanner = captured.find((r) =>
        r.url.includes("cloud-a.example.test"),
      );
      const reqExecutor = captured.find((r) =>
        r.url.includes("cloud-c.example.test"),
      );
      const reqDreaming = captured.find((r) =>
        r.url.includes("127.0.0.1:11434"),
      );
      const reqVerifier = captured.find((r) =>
        r.url.includes("127.0.0.1:18443"),
      );

      expect(reqPlanner).toMatchObject({
        url: "https://cloud-a.example.test/v1/messages",
        xApiKey: "sk-ant-cloud-a",
        authorization: null,
        model: "claude-wire-alpha",
        maxTokens: 32_768,
      });
      expect(reqExecutor).toMatchObject({
        url: "https://cloud-c.example.test/v1/responses",
        authorization: "Bearer sk-openai-cloud-c",
        xApiKey: null,
        model: "gpt-wire-gamma",
      });
      expect(reqDreaming).toMatchObject({
        url: "http://127.0.0.1:11434/v1/responses",
        authorization: null,
        xApiKey: null,
        model: "qwen2.5-coder:14b",
      });
      expect(reqVerifier).toMatchObject({
        url: "http://127.0.0.1:18443/v1/responses",
        authorization: null,
        xApiKey: null,
        model: "local-wire-beta",
        // Target depB outputCeiling (2048), NOT default depA outputCeiling (32768)!
        maxTokens: 2048,
      });

      // Verify independent ProviderAdmission buckets & local vs cloud limits
      expect(outcome.buckets.cloudA.lastHealthyAtMs).not.toBeNull();
      expect(outcome.buckets.cloudA.inFlight).toBe(0);
      expect(outcome.buckets.cloudA.limit).toBeGreaterThan(2);
      expect(outcome.buckets.cloudC.lastHealthyAtMs).not.toBeNull();
      expect(outcome.buckets.cloudC.inFlight).toBe(0);
      expect(outcome.buckets.cloudC.limit).toBeGreaterThan(2);
      expect(outcome.buckets.localB.lastHealthyAtMs).not.toBeNull();
      expect(outcome.buckets.localB.inFlight).toBe(0);
      expect(outcome.buckets.localB.limit).toBe(2);
      expect(outcome.buckets.ollama.lastHealthyAtMs).not.toBeNull();
      expect(outcome.buckets.ollama.inFlight).toBe(0);
      expect(outcome.buckets.ollama.limit).toBe(2);

      // Verify each turn persisted its own deployment executionPolicyOverrides
      const policiesByRef = new Map(
        outcome.turnRows.map((row) => [
          row.model_ref,
          JSON.parse(row.execution_policy_json) as {
            readonly connectTimeoutMs?: number;
          },
        ]),
      );
      expect(policiesByRef.get("model-anthropic")?.connectTimeoutMs).toBe(
        31_000,
      );
      expect(policiesByRef.get("gpt-wire-gamma")?.connectTimeoutMs).toBe(
        22_000,
      );
      expect(policiesByRef.get("dep-local-openai")?.connectTimeoutMs).toBe(
        12_000,
      );
    } finally {
      dbFixture.cleanup();
      dbFactory.cleanup();
    }
  }, 60_000);

  it("hot-reloads non-default deployments and fails closed on deleted, quarantined, or non-loopback Ollama targets without leaking traffic to default", async () => {
    const configDir = makeTempDir("arbor-multi-hotreload-");
    const configPath = join(configDir, "config.json");
    const depA = {
      deploymentId: "dep-default-a",
      protocolFamily: "openai-responses" as const,
      modelRef: "model-openai-responses",
      endpoint: "https://default-a.example.test/v1",
      wireModelName: "default-wire-a",
      secret: { kind: "inline" as const, value: "sk-default-a" },
    };
    const depB1 = {
      deploymentId: "dep-secondary-b",
      protocolFamily: "anthropic-messages" as const,
      modelRef: "model-anthropic",
      endpoint: "https://secondary-b1.example.test",
      wireModelName: "claude-b1",
      secret: { kind: "inline" as const, value: "sk-ant-b1" },
    };
    const depLegacy = {
      deploymentId: "dep-legacy-quarantined",
      protocolFamily: "openai-chat-completions",
      modelRef: "model-legacy-chat",
      endpoint: "https://legacy.example.test/v1",
      secret: { kind: "inline" as const, value: "sk-legacy" },
    };
    writeFileSync(
      configPath,
      JSON.stringify({
        provider: depA,
        deployments: [depA, depB1, depLegacy],
        defaultDeploymentId: depA.deploymentId,
      }),
      { mode: 0o600 },
    );

    const routingStore = makeModelRoutingStore(configDir);
    routingStore.save({
      ollamaBaseUrl: "http://127.0.0.1:11434",
      roleBindings: { Dreaming: "dep-secondary-b" },
    });

    const capturedUrls: string[] = [];
    const capturedKeys: Array<string | null> = [];
    const capturedModels: Array<string | undefined> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (rawUrl, init) => {
      const url = String(rawUrl);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        readonly model?: string;
      };
      capturedUrls.push(url);
      capturedKeys.push(
        headers.get("x-api-key") ?? headers.get("authorization"),
      );
      capturedModels.push(body.model);
      const jsonPlan = JSON.stringify({
        summary: "Hot-reloaded dream ok",
        indexMarkdown: "# Memory\n- ok\n",
        topicUpdates: [],
      });
      return new Response(
        url.includes("/v1/messages")
          ? anthropicTextSse(jsonPlan)
          : openAiTextSse(jsonPlan),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const dbFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-multi-hotreload-db-",
    });
    const dbFixture = dbFactory.create();
    const projectId = parse(ProjectId)(
      "prj_01960000-0000-7000-8000-00000000c346",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-00000000c346",
    );
    const sessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-00000000c346",
    );

    try {
      const hotReload = makeProviderHotReloadController(configPath);
      expect(hotReload.reloadFromConfigPath(configPath)).toBe(true);
      const app = buildSingleWorkspaceLayer({
        databaseFile: dbFixture.databaseFilename,
        explicitConfigPath: configPath,
        projectId,
        providerHotReload: hotReload,
        requireRealProvider: true,
      });

      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            yield* seedBaseWorkspaceSql({ projectId, workspaceId, sessionId });
            const dreaming = yield* WorkspaceDreamingService;

            // Step 1: Initial secondary deployment B1
            const r1 = yield* dreaming.triggerManualDream(workspaceId);
            expect(r1.executed).toBe(true);
            expect(capturedUrls.at(-1)).toBe(
              "https://secondary-b1.example.test/v1/messages",
            );
            expect(capturedKeys.at(-1)).toBe("sk-ant-b1");
            expect(capturedModels.at(-1)).toBe("claude-b1");

            // Step 2: Hot-reload updated secondary deployment B2 (endpoint, key, wireModelName)
            const depB2 = {
              ...depB1,
              endpoint: "https://secondary-b2.example.test",
              wireModelName: "claude-b2",
              secret: { kind: "inline" as const, value: "sk-ant-b2" },
            };
            writeFileSync(
              configPath,
              JSON.stringify({
                provider: depA,
                deployments: [depA, depB2, depLegacy],
                defaultDeploymentId: depA.deploymentId,
              }),
              { mode: 0o600 },
            );
            expect(hotReload.reloadFromConfigPath(configPath)).toBe(true);

            const r2 = yield* dreaming.triggerManualDream(workspaceId);
            expect(r2.executed).toBe(true);
            expect(capturedUrls.at(-1)).toBe(
              "https://secondary-b2.example.test/v1/messages",
            );
            expect(capturedKeys.at(-1)).toBe("sk-ant-b2");
            expect(capturedModels.at(-1)).toBe("claude-b2");

            // Step 3: Route to quarantined legacy deployment -> Fail-Closed, 0 requests sent
            const callsBeforeQuarantined = capturedUrls.length;
            routingStore.save({
              ollamaBaseUrl: "http://127.0.0.1:11434",
              roleBindings: { Dreaming: "dep-legacy-quarantined" },
            });
            const rLegacy = yield* dreaming.triggerManualDream(workspaceId);
            expect(rLegacy.executed).toBe(false);
            expect(rLegacy.errorDetail).toContain(
              "model-routing-target-protocol-unsupported",
            );
            expect(capturedUrls.length).toBe(callsBeforeQuarantined);

            // Step 4: Delete secondary deployment B and hot-reload -> Fail-Closed, 0 requests to default A
            writeFileSync(
              configPath,
              JSON.stringify({
                provider: depA,
                deployments: [depA],
                defaultDeploymentId: depA.deploymentId,
              }),
              { mode: 0o600 },
            );
            expect(hotReload.reloadFromConfigPath(configPath)).toBe(true);
            routingStore.save({
              ollamaBaseUrl: "http://127.0.0.1:11434",
              roleBindings: { Dreaming: "dep-secondary-b" },
            });
            const callsBeforeDeleted = capturedUrls.length;
            const rDeleted = yield* dreaming.triggerManualDream(workspaceId);
            expect(rDeleted.executed).toBe(false);
            expect(rDeleted.errorDetail).toContain(
              "model-routing-target-not-configured:dep-secondary-b",
            );
            expect(capturedUrls.length).toBe(callsBeforeDeleted);

            // Step 5: Non-loopback ollamaBaseUrl -> Fail-Closed, 0 requests sent
            routingStore.save({
              ollamaBaseUrl: "http://169.254.169.254:11434",
              roleBindings: { Dreaming: "ollama/llama3:latest" },
            });
            const callsBeforeBadOllama = capturedUrls.length;
            const rBadOllama = yield* dreaming.triggerManualDream(workspaceId);
            expect(rBadOllama.executed).toBe(false);
            expect(rBadOllama.errorDetail).toContain(
              "model-routing-ollama-url-not-loopback",
            );
            expect(capturedUrls.length).toBe(callsBeforeBadOllama);

            // Confirm ZERO requests ever leaked to default-a.example.test
            expect(
              capturedUrls.some((u) => u.includes("default-a.example.test")),
            ).toBe(false);
          }),
          app,
        ),
      );
    } finally {
      dbFixture.cleanup();
      dbFactory.cleanup();
    }
  }, 60_000);
});

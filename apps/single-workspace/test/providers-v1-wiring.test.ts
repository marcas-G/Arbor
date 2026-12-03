import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import { DEFAULT_MODEL_CATALOG } from "@arbor/model-context";
import { secretRef } from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import {
  makeProviderHotReloadController,
  resolveProviderSelection,
} from "../src/composition/provider-and-repos.js";
import {
  buildSingleWorkspaceLayer,
  ProductionDaemonService,
} from "../src/index.js";
import {
  ExternalServiceSettingsError,
  makeExternalServiceSettings,
} from "../src/settings/external-service-settings.js";
import {
  hasConfiguredModel,
  makeModelSetup,
} from "../src/settings/model-setup.js";
import { findArborConfigFile } from "../src/settings/provider-config.js";
import { PROVIDER_REGISTRY_TABLE } from "../src/settings/provider-registry.table.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  delete process.env.ARBOR_CONFIG;
  delete process.env.ARBOR_MODEL_BASE_URL;
  delete process.env.ARBOR_MODEL_NAME;
  delete process.env.ARBOR_MODEL_API_KEY;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("BE-P0-06, BE-P0-07 & BE-P1-20: native adapters, hot reload, and keyless loopback", () => {
  it("registers all 3 native adapters and catalog families and resolves custom modelRefs", () => {
    expect(PROVIDER_REGISTRY_TABLE.map((a) => a.adapterId)).toEqual([
      "provider-openai-responses",
      "provider-anthropic",
      "provider-gemini",
    ]);

    for (const modelRef of [
      "model-openai-responses",
      "model-anthropic",
      "model-gemini",
    ]) {
      expect(
        DEFAULT_MODEL_CATALOG.entries.some((e) => e.modelRef === modelRef),
      ).toBe(true);
    }

    const customDeepseek = resolveProviderSelection(
      {
        databaseFile: ":memory:",
        modelRef: "deepseek-chat",
        providerProtocolFamily: "anthropic-messages",
        deployment: {
          deploymentId: "dep-deepseek",
          modelRef: "deepseek-chat",
          endpoint: "https://api.deepseek.com/anthropic",
          wireModelName: "deepseek-chat",
          secretRef: secretRef("DEEPSEEK_API_KEY"),
        },
        requireRealProvider: true,
      },
      {},
    );
    expect(customDeepseek.modelAdapter.adapterId).toBe("provider-anthropic");
    expect(customDeepseek.deploymentBinding?.deployment.modelRef).toBe(
      "deepseek-chat",
    );

    const customAnthropic = resolveProviderSelection(
      {
        databaseFile: ":memory:",
        modelRef: "claude-sonnet-custom",
        providerProtocolFamily: "anthropic-messages",
        deployment: {
          deploymentId: "dep-claude",
          modelRef: "claude-sonnet-custom",
          endpoint: "https://api.anthropic.com",
          wireModelName: "claude-sonnet-4-20250514",
          secretRef: secretRef("ANTHROPIC_API_KEY"),
        },
        requireRealProvider: true,
      },
      {},
    );
    expect(customAnthropic.modelAdapter.adapterId).toBe("provider-anthropic");
  });

  it("unblocks modelSetup waitUntilConfigured and hot-reloads ProviderPort when settings change", async () => {
    const dir = makeTempDir("arbor-hot-reload-");
    const configPath = join(dir, "arbor.config.json");
    const setup = makeModelSetup({
      loaded: undefined,
      configured: false,
      configPath,
      firstRunProcessExecutionMode: "NativeOsSupportedOnly",
      requestRestart: vi.fn(),
    });
    expect(setup.configured).toBe(false);

    const hotReload = makeProviderHotReloadController();
    expect(hotReload.getProviderPort()).toBeUndefined();

    let unblocked = false;
    const waitPromise = setup.waitUntilConfigured?.().then(() => {
      unblocked = true;
    });

    const settings = makeExternalServiceSettings({
      configPath,
      firstRunProcessExecutionMode: "NativeOsSupportedOnly",
      onConfiguredChange: (configured) => {
        if (configured) hotReload.reloadFromConfigPath(configPath);
        setup.notifyConfiguredChange?.(configured);
      },
      onDeploymentConfigChange: () => {
        hotReload.reloadFromConfigPath(configPath);
      },
    });

    settings.createModelDeployment({
      deploymentId: "dep-local-vllm",
      protocolFamily: "openai-responses",
      modelRef: "llama3.2",
      endpoint: "http://127.0.0.1:8000/v1",
      wireModelName: "llama3.2",
    });

    await waitPromise;
    expect(unblocked).toBe(true);
    expect(setup.configured).toBe(true);
    expect(setup.status()).toEqual({ configured: true, model: "llama3.2" });
    expect(hotReload.getProviderPort()).toBeDefined();
    expect(hotReload.getSecretStorePort()).toBeDefined();
  });

  it("allows keyless loopback local models and surfaces env-configured models in listModelDeployments", () => {
    const dir = makeTempDir("arbor-loopback-");
    const configPath = join(dir, "arbor.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        provider: {
          deploymentId: "dep-vllm",
          protocolFamily: "openai-responses",
          modelRef: "model-openai-responses",
          endpoint: "http://127.0.0.1:8000/v1",
          wireModelName: "llama3.2",
        },
      }),
    );
    process.env.ARBOR_CONFIG = configPath;
    expect(hasConfiguredModel(findArborConfigFile())).toBe(true);

    // Env-configured fallback when config file does not exist
    const emptyConfigPath = join(dir, "missing.config.json");
    process.env.ARBOR_MODEL_BASE_URL = "http://127.0.0.1:11434/v1";
    process.env.ARBOR_MODEL_NAME = "qwen2.5-coder";
    const settings = makeExternalServiceSettings({
      configPath: emptyConfigPath,
    });
    const listed = settings.listModelDeployments();
    expect(listed.configured).toBe(true);
    expect(listed.deployments[0]).toMatchObject({
      deploymentId: "env-default",
      wireModelName: "qwen2.5-coder",
      isDefault: true,
    });
  });

  it("fails closed when a local config file still specifies removed openai-chat-completions or openai-compatible", () => {
    const dir = makeTempDir("arbor-legacy-protocol-fail-closed-");
    for (const legacyFamily of [
      "openai-chat-completions",
      "openai-compatible",
    ]) {
      const configPath = join(dir, `legacy-${legacyFamily}.json`);
      writeFileSync(
        configPath,
        JSON.stringify({
          provider: {
            deploymentId: "legacy-removed",
            protocolFamily: legacyFamily,
            modelRef: "model-openai",
            endpoint: "https://api.openai.com/v1",
          },
        }),
        { mode: 0o600 },
      );
      process.env.ARBOR_CONFIG = configPath;
      const loaded = findArborConfigFile();
      expect(loaded?.ok).toBe(false);
      if (loaded && !loaded.ok) {
        expect(loaded.error.reason).toContain("openai-responses");
        expect(loaded.error.reason).toContain("anthropic-messages");
      }
      const settings = makeExternalServiceSettings({ configPath });
      expect(() => settings.listModelDeployments()).toThrow(
        ExternalServiceSettingsError,
      );
      const hotReload = makeProviderHotReloadController();
      expect(hotReload.reloadFromConfigPath(configPath)).toBe(false);
    }
  });

  it("applies hot-reloaded modelRef, secretRef, and executionPolicyOverrides on live turns without restart", async () => {
    const dir = makeTempDir("arbor-hot-reload-live-turn-");
    const secretFile = join(dir, "provider-deepseek-chat.key");
    const configPath = join(dir, "arbor.config.json");
    writeFileSync(secretFile, "sk-hot-reload-live-secret\n", { mode: 0o600 });

    let receivedAuthHeader: string | undefined;
    let receivedWireModel: string | undefined;
    const ssePayload = [
      `event: response.output_text.delta\ndata: ${JSON.stringify({
        type: "response.output_text.delta",
        delta: "HOT_RELOAD_OK",
      })}`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_hot_reload",
          status: "completed",
          usage: {
            input_tokens: 10,
            output_tokens: 4,
          },
        },
      })}`,
      "",
    ].join("\n\n");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => {
        const headers = new Headers(init?.headers);
        receivedAuthHeader = headers.get("authorization") ?? undefined;
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          model?: string;
        };
        receivedWireModel = parsed.model;
        return new Response(ssePayload, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      });

    const dbFactory = await createCurrentSchemaTestDatabaseFactory({
      prefix: ".arbor-hot-reload-db-",
    });
    const dbFixture = dbFactory.create();
    const projectId = parse(ProjectId)(
      "prj_018f2b3c-4d5e-7abc-8def-0123456789b1",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-0123456789b1",
    );
    const sessionId = parse(SessionId)(
      "ses_018f2b3c-4d5e-7abc-8def-0123456789b1",
    );

    try {
      // Start an unconfigured composition layer (no deployment, no modelRef, no secretRef).
      const hotReload = makeProviderHotReloadController();
      expect(hotReload.getActiveSelection?.()).toBeUndefined();
      const app = buildSingleWorkspaceLayer({
        databaseFile: dbFixture.databaseFilename,
        projectId,
        providerHotReload: hotReload,
        requireRealProvider: true,
      });

      const turns = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                  [
                    projectId,
                    "Hot Reload Project",
                    workspaceId,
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
                    sessionId,
                    "WorkspacePrimary",
                    workspaceId,
                    0,
                    "2026-12-01T00:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)",
                  [
                    workspaceId,
                    projectId,
                    "root",
                    JSON.stringify({
                      purpose: "Verify first-run hot-reload binding.",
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
                    sessionId,
                    "{}",
                    0,
                    0,
                    "Active",
                    "2026-12-01T00:00:00.000Z",
                    "2026-12-01T00:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO human_messages (message_id, project_id, root_workspace_id, human_principal, body_ref, command_id, fingerprint, state, claimed_by_execution_id, created_at, settled_at, response_body, attempt_no) VALUES (?,?,?,?,?,?,?,'Pending',NULL,?,NULL,NULL,0)",
                  [
                    "msg_018f2b3c-4d5e-7abc-8def-0123456789b2",
                    projectId,
                    workspaceId,
                    parse(Principal)("user:local"),
                    "Say hello after hot-reload",
                    "cmd_018f2b3c-4d5e-7abc-8def-0123456789b2",
                    "hot-reload-msg-fp",
                    "2026-12-01T00:00:00.000Z",
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO conversation_response_jobs (message_id, project_id, root_workspace_id, state, active_execution_id, next_attempt_no, next_eligible_at, attention_reason, last_failure_class, last_failure_fingerprint, policy_version, response_body, response_execution_id, provider_reasoning_json, revision, created_at, updated_at) VALUES (?,?,?,'Queued',NULL,0,NULL,NULL,NULL,NULL,'conversation-retry-v1',NULL,NULL,NULL,0,?,?)",
                  [
                    "msg_018f2b3c-4d5e-7abc-8def-0123456789b2",
                    projectId,
                    workspaceId,
                    "2026-12-01T00:00:00.000Z",
                    "2026-12-01T00:00:00.000Z",
                  ],
                );
              }),
            );
            yield* ensureLegacyProjectResourceSourceFixture();

            // Write first-run model config + secret and hot-reload WITHOUT restarting the layer.
            writeFileSync(
              configPath,
              JSON.stringify({
                provider: {
                  deploymentId: "gpt-4-1",
                  protocolFamily: "openai-responses",
                  modelRef: "gpt-4.1",
                  endpoint: "https://api.openai.com/v1",
                  wireModelName: "gpt-4.1",
                  secret: { kind: "file", ref: secretFile, root: dir },
                  executionPolicyOverrides: { connectTimeoutMs: 45000 },
                },
              }),
            );
            expect(hotReload.reloadFromConfigPath(configPath)).toBe(true);
            expect(hotReload.getActiveSelection?.()).toMatchObject({
              modelRef: "gpt-4.1",
              providerRef: "provider-openai-responses",
              protocolFamily: "openai-responses",
              secretRef: secretFile,
              executionPolicyOverrides: { connectTimeoutMs: 45000 },
            });

            const daemon = yield* ProductionDaemonService;
            yield* daemon.daemon.conversationTick;
            yield* daemon.daemon.conversationTick;

            return yield* sql.unsafe<{
              readonly model_ref: string;
              readonly execution_policy_json: string;
              readonly finish_reason: string | null;
            }>(
              "SELECT model_ref, execution_policy_json, finish_reason FROM provider_turns",
            );
          }),
          app,
        ),
      );

      expect(receivedAuthHeader).toBe("Bearer sk-hot-reload-live-secret");
      expect(receivedWireModel).toBe("gpt-4.1");
      expect(turns.length).toBeGreaterThanOrEqual(1);
      expect(turns[0]?.model_ref).toBe("gpt-4.1");
      expect(turns[0]?.finish_reason?.toLowerCase()).toBe("stop");
      const policy = JSON.parse(turns[0]?.execution_policy_json ?? "{}") as {
        connectTimeoutMs?: number;
      };
      expect(policy.connectTimeoutMs).toBe(45000);
    } finally {
      fetchSpy.mockRestore();
      dbFixture.cleanup();
      dbFactory.cleanup();
    }
  }, 60_000);
});

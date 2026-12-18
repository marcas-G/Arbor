import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectId, parse, SessionId, WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { makeProviderHotReloadController } from "../src/composition/provider-and-repos.js";
import { buildSingleWorkspaceLayer } from "../src/composition.js";
import { WorkspaceDreamingService } from "../src/runtime/workspace-dreaming-service.js";
import { makeModelRoutingStore } from "../src/settings/model-routing.js";
import {
  anthropicTextSse,
  openAiTextSse,
  seedBaseWorkspaceSql,
} from "./multi-deployment-test-helpers.js";

describe("Multi-deployment hot-reload and fail-closed guards (#346)", () => {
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

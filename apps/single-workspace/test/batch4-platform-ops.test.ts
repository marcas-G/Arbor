import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_GLOBAL_INSTRUCTIONS_CHARS } from "@arbor/api-contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGitHubPullRequest,
  makeCronScheduleStore,
  matchesCronExpression,
} from "../src/runtime/cron-and-git-pr.js";
import { makeWorkspaceCheckpointAndBridgeManager } from "../src/runtime/step-checkpoints.js";
import {
  AgentPreferencesValidationError,
  makeAgentPreferencesStore,
  resolveEffectiveLanguage,
} from "../src/settings/agent-preferences.js";
import {
  discoverOllamaModels,
  makeModelRoutingStore,
} from "../src/settings/model-routing.js";
import {
  makeProjectMemoryStore,
  migrateExternalAgentConfigs,
} from "../src/settings/project-memory.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import { startWebTransport } from "../src/transport/server.js";
import {
  formatTuiStatusLine,
  parseArborCliArgs,
  runHeadlessPrompt,
} from "../src/transport/tui-cli.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

describe("Batch 4 (Issues 217, 218): CLI/TUI, Checkpoints, IDE Bridge, Memory, Migration, Routing, Ollama, Cron & Git PR", () => {
  const dirs: string[] = [];
  const makeTmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-b4-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("parses arbor CLI args and runs headless JSON prompt over transport", async () => {
    const cmd = parseArborCliArgs([
      "run",
      "fix",
      "tests",
      "--json",
      "--url",
      "http://127.0.0.1:4310/",
      "--project",
      "prj_1",
    ]);
    expect(cmd.kind).toBe("run");
    if (cmd.kind !== "run") throw new Error("expected run command");
    const res = await runHeadlessPrompt(cmd, async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ resolution: "Committed" }),
    }));
    expect(res.ok).toBe(true);
    expect(res.outputText).toContain("Committed");
    expect(formatTuiStatusLine({ baseUrl: "http://127.0.0.1:4310" })).toContain(
      "[Arbor TUI]",
    );
  });

  it("creates/restores /undo file checkpoints, branches sessions, and stores IDE bridge context", () => {
    const root = makeTmp();
    const target = join(root, "app.ts");
    writeFileSync(target, "export const v = 1;\n");

    const mgr = makeWorkspaceCheckpointAndBridgeManager();
    const chk = mgr.createCheckpoint({
      workspaceId: "ws_1",
      workspaceRoot: root,
      label: "Before refactor",
      filePaths: ["app.ts", "added.ts"],
    });
    writeFileSync(target, "export const v = 2;\n");
    writeFileSync(join(root, "added.ts"), "temp\n");

    const restored = mgr.restoreCheckpoint({
      workspaceId: "ws_1",
      workspaceRoot: root,
      checkpointId: chk.checkpointId,
    });
    expect(restored.restored).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("export const v = 1;\n");

    const br = mgr.createBranch({
      workspaceId: "ws_1",
      name: "experiment-a",
      parentCheckpointId: chk.checkpointId,
    });
    expect(mgr.listBranches("ws_1")[0]?.branchId).toBe(br.branchId);

    const ide = mgr.updateIdeContext({
      workspaceId: "ws_1",
      activeFile: "src/app.ts",
      cursorLine: 18,
      openFiles: ["src/app.ts"],
    });
    expect(mgr.getIdeContext("ws_1")?.activeFile).toBe(ide.activeFile);
  });

  it("persists /learn project memory and migrates .claude/.cursor/.codex configs", () => {
    const root = makeTmp();
    mkdirSync(join(root, ".cursor", "rules"), { recursive: true });
    writeFileSync(join(root, ".cursor", "rules", "style.mdc"), "Use strict TS");
    mkdirSync(join(root, ".claude", "skills", "deploy"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "skills", "deploy", "SKILL.md"),
      "# Deploy",
    );
    writeFileSync(join(root, "CLAUDE.md"), "Run pnpm test before PR.");

    const mig = migrateExternalAgentConfigs(root);
    expect(mig.rulesImported).toBe(1);
    expect(mig.skillsImported).toBe(1);
    expect(mig.memoriesImported).toBe(1);

    const store = makeProjectMemoryStore(root);
    store.upsert({
      category: "pitfall",
      title: "No child_process",
      content: "Use SandboxProcessRunner",
    });
    expect(store.list().length).toBeGreaterThanOrEqual(2);
    expect(store.renderMarkdown()).toContain("No child_process");
  });

  it("stores role-based model routing, discovers Ollama models, evaluates cron schedules, and creates GitHub PRs", async () => {
    const root = makeTmp();
    const routing = makeModelRoutingStore(root);
    routing.save({
      roleBindings: {
        Planning: "claude-opus-4",
        IndependentVerifier: "gpt-5",
      },
      ollamaBaseUrl: "http://127.0.0.1:11434",
    });
    expect(routing.resolveModelForRole("IndependentVerifier", "default")).toBe(
      "gpt-5",
    );
    expect(routing.resolveModelForRole("Execution", "default")).toBe("default");

    const ollama = await discoverOllamaModels(
      "http://127.0.0.1:11434",
      async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            models: [
              {
                name: "qwen2.5-coder:32b",
                size: 12345,
                modified_at: "2026-12-03",
              },
            ],
          }),
      }),
    );
    expect(ollama.reachable).toBe(true);
    expect(ollama.models[0]?.name).toBe("qwen2.5-coder:32b");

    expect(
      matchesCronExpression("30 9 * * 1-5", new Date("2026-12-03T09:30:00Z")),
    ).toBe(true);
    expect(
      matchesCronExpression("30 9 * * 1-5", new Date("2026-12-03T10:30:00Z")),
    ).toBe(false);
    const sched = makeCronScheduleStore(root);
    sched.upsert({
      name: "Daily review",
      workspaceId: "ws_1",
      cronExpression: "*/5 * * * *",
      prompt: "Check CI",
    });
    expect(sched.dueAt(new Date("2026-12-03T09:15:00Z"))).toHaveLength(1);

    const pr = await createGitHubPullRequest({
      owner: "marcas-G",
      repo: "Arbor",
      title: "feat: test",
      body: "body",
      head: "feat/x",
      base: "master",
      token: "ghp_test",
      fetchImpl: async () => ({
        ok: true,
        status: 201,
        text: async () =>
          JSON.stringify({
            number: 999,
            title: "feat: test",
            state: "open",
            html_url: "https://github.com/marcas-G/Arbor/pull/999",
            head: { ref: "feat/x" },
            base: { ref: "master" },
          }),
      }),
    });
    expect(pr.number).toBe(999);
  });

  it("persists agent preferences store with zero-injection before first write, partial merge, and 4000-char limit", () => {
    expect(resolveEffectiveLanguage("follow-ui", "zh-CN")).toBe("zh-CN");
    expect(resolveEffectiveLanguage("follow-ui", "en")).toBe("en");
    expect(resolveEffectiveLanguage("zh-CN", "en")).toBe("zh-CN");
    expect(resolveEffectiveLanguage("en", "zh-CN")).toBe("en");
    expect(resolveEffectiveLanguage("follow-input", "zh-CN")).toBeNull();

    const hostDir = makeTmp();
    const store = makeAgentPreferencesStore(hostDir);

    expect(readdirSync(hostDir)).not.toContain("agent-preferences.json");
    expect(store.readPersisted()).toBeUndefined();
    expect(store.read()).toEqual({
      responseLanguage: "follow-ui",
      uiLocale: "zh-CN",
      effectiveLanguage: "zh-CN",
      globalInstructions: "",
      updatedAt: new Date(0).toISOString(),
    });
    expect(readdirSync(hostDir)).not.toContain("agent-preferences.json");

    // Partial update merges uiLocale without clobbering responseLanguage or globalInstructions.
    const first = store.update({
      globalInstructions: "  Always prefer TypeScript strict types.  ",
    });
    expect(readdirSync(hostDir)).toContain("agent-preferences.json");
    expect(first.responseLanguage).toBe("follow-ui");
    expect(first.uiLocale).toBe("zh-CN");
    expect(first.effectiveLanguage).toBe("zh-CN");
    expect(first.globalInstructions).toBe(
      "Always prefer TypeScript strict types.",
    );
    expect(store.readPersisted()).toEqual(first);

    const localeOnly = store.update({ uiLocale: "en" });
    expect(localeOnly.responseLanguage).toBe("follow-ui");
    expect(localeOnly.uiLocale).toBe("en");
    expect(localeOnly.effectiveLanguage).toBe("en");
    expect(localeOnly.globalInstructions).toBe(
      "Always prefer TypeScript strict types.",
    );

    const explicitEn = store.update({ responseLanguage: "en" });
    expect(explicitEn.effectiveLanguage).toBe("en");

    const uiBackToZh = store.update({ uiLocale: "zh-CN" });
    expect(uiBackToZh.responseLanguage).toBe("en");
    expect(uiBackToZh.effectiveLanguage).toBe("en");

    const followInput = store.update({ responseLanguage: "follow-input" });
    expect(followInput.effectiveLanguage).toBeNull();

    expect(() =>
      store.update({
        globalInstructions: "a".repeat(MAX_GLOBAL_INSTRUCTIONS_CHARS + 1),
      }),
    ).toThrowError(AgentPreferencesValidationError);
    try {
      store.update({
        globalInstructions: "a".repeat(MAX_GLOBAL_INSTRUCTIONS_CHARS + 1),
      });
    } catch (error) {
      expect(error).toBeInstanceOf(AgentPreferencesValidationError);
      expect((error as AgentPreferencesValidationError).code).toBe(
        "agent-preferences/instructions-too-long",
      );
    }

    // Corrupt file on disk falls back cleanly to defaults.
    const corruptDir = makeTmp();
    writeFileSync(
      join(corruptDir, "agent-preferences.json"),
      "{not-valid-json",
      "utf8",
    );
    expect(makeAgentPreferencesStore(corruptDir).read()).toEqual({
      responseLanguage: "follow-ui",
      uiLocale: "zh-CN",
      effectiveLanguage: "zh-CN",
      globalInstructions: "",
      updatedAt: new Date(0).toISOString(),
    });
  });

  it("serves GET/PUT/POST on /api/v1/settings/agent-preferences and /host-config/agent-preferences with 400/405 validation", async () => {
    const dir = makeTmp();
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
      sql: {
        unsafe: () => Effect.succeed([{ watermark: 1 }]),
      } as unknown as SqlClient,
      projectDirectory: { list: () => Effect.succeed([]) } as never,
      authenticatorConfigured: false,
      databaseFile: join(dir, "arbor.sqlite"),
      modelSetup: {
        configured: true,
        configPath: join(dir, "arbor.config.json"),
        status: () => ({ configured: true, model: "gpt-4.1" }),
        save: async () => undefined,
        requestRestart: () => undefined,
      },
    });
    try {
      const base = `http://127.0.0.1:${handle.port}`;

      const initialGet = await fetch(
        `${base}/api/v1/settings/agent-preferences`,
      );
      expect(initialGet.status).toBe(200);
      expect(await initialGet.json()).toMatchObject({
        ok: true,
        status: 200,
        body: {
          responseLanguage: "follow-ui",
          uiLocale: "zh-CN",
          effectiveLanguage: "zh-CN",
          globalInstructions: "",
        },
      });
      // GET alone must not create agent-preferences.json on disk.
      expect(readdirSync(dir)).not.toContain("agent-preferences.json");

      const putUiLocale = await fetch(
        `${base}/api/v1/settings/agent-preferences`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ uiLocale: "en" }),
        },
      );
      expect(putUiLocale.status).toBe(200);
      expect(await putUiLocale.json()).toMatchObject({
        ok: true,
        status: 200,
        body: {
          responseLanguage: "follow-ui",
          uiLocale: "en",
          effectiveLanguage: "en",
          globalInstructions: "",
        },
      });
      expect(readdirSync(dir)).toContain("agent-preferences.json");

      const legacyPost = await fetch(`${base}/host-config/agent-preferences`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          responseLanguage: "zh-CN",
          globalInstructions: "  Keep summaries terse.  ",
        }),
      });
      expect(legacyPost.status).toBe(200);
      expect(legacyPost.headers.get("deprecation")).toBe("true");
      expect(await legacyPost.json()).toMatchObject({
        ok: true,
        status: 200,
        body: {
          responseLanguage: "zh-CN",
          uiLocale: "en",
          effectiveLanguage: "zh-CN",
          globalInstructions: "Keep summaries terse.",
        },
      });

      const invalidMode = await fetch(
        `${base}/api/v1/settings/agent-preferences`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ responseLanguage: "ja" }),
        },
      );
      expect(invalidMode.status).toBe(400);
      expect(await invalidMode.json()).toMatchObject({
        ok: false,
        problem: { code: "agent-preferences/invalid-input" },
      });

      const tooLong = await fetch(`${base}/api/v1/settings/agent-preferences`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          globalInstructions: "z".repeat(MAX_GLOBAL_INSTRUCTIONS_CHARS + 1),
        }),
      });
      expect(tooLong.status).toBe(400);
      expect(await tooLong.json()).toMatchObject({
        ok: false,
        problem: { code: "agent-preferences/instructions-too-long" },
      });

      const badMethod = await fetch(
        `${base}/api/v1/settings/agent-preferences`,
        { method: "DELETE" },
      );
      expect(badMethod.status).toBe(405);
      expect(badMethod.headers.get("allow")).toContain("GET");
    } finally {
      await handle.close();
    }
  });
});

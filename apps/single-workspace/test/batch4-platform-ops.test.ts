import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGitHubPullRequest,
  makeCronScheduleStore,
  matchesCronExpression,
} from "../src/runtime/cron-and-git-pr.js";
import { makeWorkspaceCheckpointAndBridgeManager } from "../src/runtime/step-checkpoints.js";
import {
  discoverOllamaModels,
  makeModelRoutingStore,
} from "../src/settings/model-routing.js";
import {
  makeProjectMemoryStore,
  migrateExternalAgentConfigs,
} from "../src/settings/project-memory.js";
import {
  formatTuiStatusLine,
  parseArborCliArgs,
  runHeadlessPrompt,
} from "../src/transport/tui-cli.js";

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
});

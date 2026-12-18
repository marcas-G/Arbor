import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLoadSkillExecutor, runLifecycleHooks } from "@arbor/tool-runtime";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { checkVersionManual } from "../src/maintenance/maintenance-service.js";
import {
  isValidCronExpression,
  makeCronScheduleStore,
} from "../src/runtime/cron-and-git-pr.js";
import { makeMcpToolBridge } from "../src/runtime/mcp-tool-bridge.js";
import {
  discoverEnabledPluginSkillRoots,
  discoverPluginBundles,
  makeMcpConfigStore,
  makePluginStateStore,
} from "../src/settings/mcp-and-plugins.js";
import {
  deleteManagedSkill,
  listManagedSkills,
  makeSkillStateStore,
  readManagedSkill,
  upsertManagedSkill,
} from "../src/settings/skills-store.js";
import {
  isSafeMcpHttpUrl,
  isSafeMcpHttpUrlWithDns,
  validateMcpServerPayload,
} from "../src/transport/v1-mcp-ssrf.js";

const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Settings & Extensions Overhaul", () => {
  it("stores MCP headers/env in private mcp-secrets.json without leaking values and supports loopback opt-in", async () => {
    const hostDir = makeTemp("arbor-mcp-secrets-");
    const store = makeMcpConfigStore(hostDir);
    store.upsert({
      id: "local-mcp",
      name: "Local MCP",
      transport: "streamable-http",
      enabled: true,
      url: "http://127.0.0.1:8787/mcp",
      allowLocalhost: true,
      headers: { Authorization: "Bearer super-secret-token" },
      scope: "global",
    });

    const publicServers = store.read();
    expect(publicServers).toHaveLength(1);
    expect(publicServers[0]?.headersConfigured).toBe(true);
    expect(publicServers[0]?.headerKeys).toEqual(["Authorization"]);
    expect(publicServers[0]?.headers).toBeUndefined();
    const rawMcpJson = readFileSync(join(hostDir, "mcp.json"), "utf8");
    expect(rawMcpJson).not.toContain("super-secret-token");
    expect(store.readSecrets("local-mcp").headers).toEqual({
      Authorization: "Bearer super-secret-token",
    });

    // SSRF default stays fail-closed for localhost and cloud metadata
    expect(isSafeMcpHttpUrl("http://127.0.0.1:8787/mcp")).toBe(false);
    expect(
      isSafeMcpHttpUrl("http://127.0.0.1:8787/mcp", { allowLoopback: true }),
    ).toBe(true);
    expect(
      isSafeMcpHttpUrl("http://169.254.169.254/latest/meta-data", {
        allowLoopback: true,
      }),
    ).toBe(false);
    expect(
      await isSafeMcpHttpUrlWithDns("http://localhost:3000/mcp", {
        allowLoopback: true,
      }),
    ).toBe(true);
    expect(
      await validateMcpServerPayload(
        {
          id: "local-mcp",
          name: "Local MCP",
          transport: "streamable-http",
          enabled: true,
          url: "http://127.0.0.1:8787/mcp",
          allowLocalhost: true,
          scope: "global",
        },
        undefined,
      ),
    ).toBe(true);

    // Bridge forwards custom headers and returns live serverStatuses
    let observedAuthHeader: string | undefined;
    const bridge = makeMcpToolBridge({
      hostConfigDir: hostDir,
      fetchImpl: async (_input, init) => {
        observedAuthHeader = init?.headers?.Authorization;
        const req = JSON.parse(init?.body ?? "{}") as {
          readonly id?: number;
          readonly method?: string;
        };
        if (req.method === "initialize") {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () =>
              JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: { protocolVersion: "2025-03-26", capabilities: {} },
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                tools: [
                  {
                    name: "ping",
                    description: "Ping tool",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            }),
        };
      },
    });
    const synced = await bridge.syncServers();
    expect(observedAuthHeader).toBe("Bearer super-secret-token");
    expect(synced.discoveredTools).toHaveLength(1);
    expect(synced.serverStatuses[0]?.state).toBe("connected");
    expect(synced.serverStatuses[0]?.toolCount).toBe(1);
  });

  it("manages skills CRUD, enforces trusted workspace gating, toggles skills, and loads plugin skills", () => {
    const prevDataDir = process.env.ARBOR_DATA_DIR;
    const dataDir = makeTemp("arbor-skills-data-");
    const hostDir = makeTemp("arbor-skills-host-");
    const wsRoot = makeTemp("arbor-skills-ws-");
    process.env.ARBOR_DATA_DIR = dataDir;
    try {
      // Create a workspace skill manually before trusting -> suppressed
      mkdirSync(join(wsRoot, ".arbor", "skills", "ws-only"), {
        recursive: true,
      });
      writeFileSync(
        join(wsRoot, ".arbor", "skills", "ws-only", "SKILL.md"),
        "---\nname: WS Only\ndescription: Workspace skill\n---\n\nFollow workspace rules.\n",
      );

      // Create a plugin with a skill in hostDir/plugins/demo-plugin/skills/plug-skill
      mkdirSync(
        join(hostDir, "plugins", "demo-plugin", "skills", "plug-skill"),
        { recursive: true },
      );
      writeFileSync(
        join(hostDir, "plugins", "demo-plugin", "arbor-plugin.json"),
        JSON.stringify({
          id: "demo-plugin",
          name: "Demo Plugin",
          version: "1.0.0",
          enabled: true,
        }),
      );
      writeFileSync(
        join(
          hostDir,
          "plugins",
          "demo-plugin",
          "skills",
          "plug-skill",
          "SKILL.md",
        ),
        "---\nname: Plugin Skill\ndescription: From plugin\n---\n\nPlugin body.\n",
      );

      const untrustedList = listManagedSkills({
        hostConfigDir: hostDir,
        workspaceRoot: wsRoot,
        isWorkspaceRootTrusted: () => false,
      });
      expect(untrustedList.workspaceTrusted).toBe(false);
      expect(untrustedList.suppressedWorkspaceSkillCount).toBe(1);
      expect(untrustedList.skills.some((s) => s.skillId === "ws-only")).toBe(
        false,
      );
      expect(
        untrustedList.skills.some(
          (s) => s.skillId === "plug-skill" && s.scope === "plugin",
        ),
      ).toBe(true);

      // Create a global skill via API store
      const created = upsertManagedSkill({
        hostConfigDir: hostDir,
        input: {
          skillId: "review-checklist",
          name: "Review Checklist",
          description: "Check security before merge",
          body: "Always verify tests and auth boundaries.",
          scope: "global",
        },
      });
      expect(created.ok).toBe(true);
      const detail = readManagedSkill({
        skillId: "review-checklist",
        hostConfigDir: hostDir,
      });
      expect(detail?.body).toContain("Always verify tests");

      // Toggle off -> load_skill respects disabled state & plugin roots
      makeSkillStateStore(hostDir).setEnabled("review-checklist", false);
      const loadExec = makeLoadSkillExecutor({
        isWorkspaceRootTrusted: () => true,
        resolveExtraSkillRoots: () =>
          discoverEnabledPluginSkillRoots({ hostConfigDir: hostDir }).map(
            (r) => r.rootDir,
          ),
        isSkillEnabled: (id) => makeSkillStateStore(hostDir).isEnabled(id),
      });
      const disabledResult = Effect.runSync(
        loadExec.execute({
          intent: {
            toolName: "load_skill",
            argumentsJson: JSON.stringify({ skillId: "review-checklist" }),
          },
          sandbox: { rootPath: wsRoot, mounts: [] },
        } as never),
      );
      expect(JSON.stringify(disabledResult.observation)).toContain(
        "skill is disabled",
      );

      const pluginResult = Effect.runSync(
        loadExec.execute({
          intent: {
            toolName: "load_skill",
            argumentsJson: JSON.stringify({ skillId: "plug-skill" }),
          },
          sandbox: { rootPath: wsRoot, mounts: [] },
        } as never),
      );
      expect(JSON.stringify(pluginResult.observation)).toContain(
        "Plugin body.",
      );

      // Disable plugin -> plugin skill disappears
      makePluginStateStore(hostDir).setEnabled("demo-plugin", false);
      const pluginsAfterToggle = discoverPluginBundles({
        hostConfigDir: hostDir,
      });
      expect(
        pluginsAfterToggle.find((p) => p.dto.id === "demo-plugin")?.dto.enabled,
      ).toBe(false);
      expect(
        discoverEnabledPluginSkillRoots({ hostConfigDir: hostDir }),
      ).toHaveLength(0);

      // Delete editable global skill
      const deleted = deleteManagedSkill({
        skillId: "review-checklist",
        hostConfigDir: hostDir,
      });
      expect(deleted.ok).toBe(true);
    } finally {
      if (prevDataDir === undefined) delete process.env.ARBOR_DATA_DIR;
      else process.env.ARBOR_DATA_DIR = prevDataDir;
    }
  });

  it("blocks failClosed command hooks when processRunner is missing and exports ARBOR_* env vars", async () => {
    const blocked = await runLifecycleHooks({
      rules: [
        {
          id: "require-runner",
          event: "PreToolUse",
          enabled: true,
          matcher: "shell",
          kind: "command",
          command: "echo",
          args: ["ok"],
          failClosed: true,
        },
      ],
      payload: {
        event: "PreToolUse",
        workspaceId: "ws_1",
        toolName: "shell",
      },
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockedByHookId).toBe("require-runner");

    let observedCmd = "";
    const ran = await runLifecycleHooks({
      rules: [
        {
          id: "env-check",
          event: "UserPromptSubmit",
          enabled: true,
          kind: "command",
          command: "true",
        },
      ],
      payload: {
        event: "UserPromptSubmit",
        workspaceId: "ws_123",
      },
      processRunner: (req) => {
        observedCmd = req.args.join(" ");
        return Effect.succeed({
          _tag: "Completed" as const,
          exitCode: 0,
          stdout: "",
          stderr: "",
          timedOut: false,
          truncated: false,
        });
      },
    });
    expect(ran.allowed).toBe(true);
    expect(observedCmd).toContain(
      "export ARBOR_HOOK_EVENT='UserPromptSubmit';",
    );
    expect(observedCmd).toContain("export ARBOR_WORKSPACE_ID='ws_123';");
  });

  it("validates 5-field cron expressions, records lastRunAt, and parses GitHub release check cleanly", async () => {
    expect(isValidCronExpression("0 9 * * 1-5")).toBe(true);
    expect(isValidCronExpression("*/15 * * * *")).toBe(true);
    expect(isValidCronExpression("99 * * * *")).toBe(false);
    expect(isValidCronExpression("bad cron")).toBe(false);

    const hostDir = makeTemp("arbor-cron-");
    const store = makeCronScheduleStore(hostDir);
    const created = store.upsert({
      name: "Daily check",
      workspaceId: "ws_test",
      cronExpression: "0 9 * * *",
      prompt: "Check CI",
    });
    expect(created.lastRunAt).toBeNull();
    const updated = store.markRan(created.id, "2026-12-18T09:00:00.000Z");
    expect(updated?.lastRunAt).toBe("2026-12-18T09:00:00.000Z");

    const ghCheck = await checkVersionManual({
      currentVersion: "3.1.0",
      manifestUrl:
        "https://api.github.com/repos/marcas-G/Arbor/releases/latest",
      commitSha: "582c73ea",
      sandboxQualification: "NativeOsSupportedOnly",
      fetcher: async () => ({
        ok: true,
        json: async () => ({
          tag_name: "v3.2.0",
          html_url: "https://github.com/marcas-G/Arbor/releases/tag/v3.2.0",
          body: "Settings & Extensions overhaul",
        }),
      }),
    });
    expect(ghCheck.updateAvailable).toBe(true);
    expect(ghCheck.latestVersion).toBe("3.2.0");
    expect(ghCheck.checkStatus).toBe("ok");
    expect(ghCheck.commitSha).toBe("582c73ea");

    const failedCheck = await checkVersionManual({
      currentVersion: "3.1.0",
      manifestUrl:
        "https://api.github.com/repos/marcas-G/Arbor/releases/latest",
      fetcher: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(failedCheck.checkStatus).toBe("error");
    expect(failedCheck.checkError).toContain("ECONNREFUSED");
  });
});

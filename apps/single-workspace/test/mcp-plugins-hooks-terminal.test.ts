import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxProcessRunner } from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeWorkspaceBackgroundProcessManager } from "../src/runtime/background-process-manager.js";
import {
  discoverPluginBundles,
  makeHooksConfigStore,
  makeMcpConfigStore,
} from "../src/settings/mcp-and-plugins.js";

describe("Batch 3 (Issues 214, 215, 216): MCP/Hooks config stores, plugin bundles & background process manager", () => {
  const dirs: string[] = [];
  const makeTmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-b3-app-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("persists MCP servers, discovers arbor-plugin.json bundles, and stores lifecycle hooks", () => {
    const root = makeTmp();
    const hostDir = join(root, "host");
    const wsRoot = join(root, "ws");
    mkdirSync(
      join(wsRoot, ".arbor", "plugins", "demo-plugin", "skills", "s1"),
      {
        recursive: true,
      },
    );
    writeFileSync(
      join(wsRoot, ".arbor", "plugins", "demo-plugin", "arbor-plugin.json"),
      JSON.stringify({
        id: "demo-plugin",
        name: "Demo Plugin",
        version: "1.2.0",
        description: "Bundled test plugin",
        hooks: [
          {
            id: "h1",
            event: "PreToolUse",
            enabled: true,
            kind: "command",
            command: "true",
          },
        ],
      }),
    );

    const mcp = makeMcpConfigStore(hostDir);
    mcp.upsert({
      id: "linear",
      name: "Linear",
      transport: "streamable-http",
      enabled: true,
      url: "https://mcp.linear.app/mcp",
      scope: "global",
    });
    expect(mcp.read(wsRoot).some((s) => s.id === "linear")).toBe(true);
    expect(mcp.remove("linear")).toHaveLength(0);

    const hooks = makeHooksConfigStore(hostDir);
    hooks.save([
      {
        id: "pre-commit",
        event: "PreClaimCompletion",
        enabled: true,
        kind: "command",
        command: "pnpm lint",
      },
    ]);
    expect(hooks.read(wsRoot)[0]?.id).toBe("pre-commit");

    const plugins = discoverPluginBundles({
      globalPluginsDir: join(root, "empty-global"),
      workspaceRoot: wsRoot,
    });
    expect(plugins).toHaveLength(1);
    expect(plugins[0]?.dto.skillCount).toBe(1);
    expect(plugins[0]?.dto.hookCount).toBe(1);
  });

  it("manages workspace terminal commands and cleans up background jobs on workspace stop", async () => {
    const mgr = makeWorkspaceBackgroundProcessManager();
    const fastRunner: SandboxProcessRunner = () =>
      Effect.succeed({
        _tag: "Completed",
        exitCode: 0,
        stdout: "hello from sandbox\n",
        stderr: "",
        timedOut: false,
        truncated: false,
      });

    const fg = await mgr.runCommand({
      workspaceId: "ws_1",
      command: "echo hello",
      runner: fastRunner,
    });
    expect(fg.exitCode).toBe(0);
    expect(fg.stdout).toContain("hello from sandbox");

    let resolveBg: (() => void) | undefined;
    const hangingRunner: SandboxProcessRunner = () =>
      Effect.promise(
        () =>
          new Promise((resolve) => {
            resolveBg = () =>
              resolve({
                _tag: "Completed",
                exitCode: 0,
                stdout: "",
                stderr: "",
                timedOut: false,
                truncated: false,
              });
          }),
      );
    const bg = await mgr.runCommand({
      workspaceId: "ws_1",
      command: "npm run dev",
      background: true,
      runner: hangingRunner,
    });
    expect(bg.background).toBe(true);
    expect(mgr.stopAllForWorkspace("ws_1")).toBe(1);
    resolveBg?.();
    const list = mgr.listForWorkspace("ws_1");
    expect(
      list.some((p) => p.processId === bg.processId && p.status === "stopped"),
    ).toBe(true);
  });
});

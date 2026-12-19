import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxProcessRunner } from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeWorkspaceBackgroundProcessManager } from "../src/runtime/background-process-manager.js";
import { startWebTransport } from "../src/transport/server.js";
import { makeWorkspaceTerminalSessionManager } from "../src/transport/workspace-terminal-session.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const parseSseEvents = (
  raw: string,
): ReadonlyArray<{ readonly event: string; readonly data: unknown }> => {
  const out: Array<{ readonly event: string; readonly data: unknown }> = [];
  for (const block of raw.split("\n\n")) {
    const trimmed = block.trim();
    if (trimmed.length === 0) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/u)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:"))
        dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      out.push({ event, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return out;
};

describe("Pillar 3B — Stateful Streaming Web Terminal & Live Cancel", () => {
  it("persists workspace-contained cwd & env across commands, streams SSE chunks, and cancels running processes", async () => {
    const wsRoot = makeTempDir("arbor-term-ws-");
    mkdirSync(join(wsRoot, "packages", "core"), { recursive: true });
    const capturedCalls: Array<{
      readonly command: string;
      readonly cwd: string;
      readonly env: Readonly<Record<string, string | undefined>>;
    }> = [];

    let interruptedCount = 0;
    const streamingRunner: SandboxProcessRunner = (input) => {
      const cmd = input.args[1] ?? "";
      capturedCalls.push({
        command: cmd,
        cwd: input.cwd.path,
        env: input.ambientEnvironment,
      });

      if (cmd.includes("sleep-long")) {
        return Effect.callback((resume) => {
          input.onOutputChunk?.("stdout", "started-long-job\n");
          const timer = setTimeout(() => {
            resume(
              Effect.succeed({
                _tag: "Completed" as const,
                exitCode: 0,
                stdout: "started-long-job\nfinished\n",
                stderr: "",
                timedOut: false,
                truncated: false,
              }),
            );
          }, 10_000);
          return Effect.sync(() => {
            interruptedCount += 1;
            clearTimeout(timer);
          });
        });
      }

      return Effect.callback((resume) => {
        input.onOutputChunk?.("stdout", `chunk1:${input.cwd.path}\n`);
        const timer = setTimeout(() => {
          input.onOutputChunk?.(
            "stdout",
            `chunk2:env=${input.ambientEnvironment.DEMO_VAR ?? ""}\n`,
          );
          input.onOutputChunk?.("stderr", "warn:note\n");
          resume(
            Effect.succeed({
              _tag: "Completed" as const,
              exitCode: 0,
              stdout: `chunk1:${input.cwd.path}\nchunk2:env=${input.ambientEnvironment.DEMO_VAR ?? ""}\n`,
              stderr: "warn:note\n",
              timedOut: false,
              truncated: false,
            }),
          );
        }, 25);
        return Effect.sync(() => clearTimeout(timer));
      });
    };

    const fakeSql = {
      unsafe: (sql: string) => {
        if (sql.includes("FROM workspaces")) {
          return Effect.succeed([
            {
              project_id: "prj_term",
              resource_boundary: JSON.stringify({
                mounts: [{ ref: "workspace", rootPath: wsRoot }],
              }),
            },
          ]);
        }
        return Effect.succeed([{ watermark: 0 }]);
      },
    };

    const procMgr = makeWorkspaceBackgroundProcessManager();
    const sessionMgr = makeWorkspaceTerminalSessionManager();
    const handle = await startWebTransport({
      http: {
        handle: () => Effect.succeed({ ok: false, status: 404 } as never),
      } as never,
      webSocket: { connect: () => Effect.succeed({} as never) } as never,
      authenticatorConfigured: false,
      projectDirectory: { list: () => Effect.succeed([]) } as never,
      sql: fakeSql as never,
      processManager: procMgr,
      terminalSessionManager: sessionMgr,
      terminalRunner: streamingRunner,
      host: "127.0.0.1",
      port: 0,
    } as never);

    const base = `http://127.0.0.1:${handle.port}`;
    try {
      // 1. Initial session state
      const initSess = (await (
        await fetch(`${base}/api/v1/workspaces/ws_1/terminal/session`)
      ).json()) as {
        readonly ok: boolean;
        readonly body: {
          readonly cwd: string;
          readonly running: boolean;
          readonly envKeys: ReadonlyArray<string>;
        };
      };
      expect(initSess.ok).toBe(true);
      expect(initSess.body.cwd).toBe(".");
      expect(initSess.body.running).toBe(false);

      // 2. Stateful `cd packages/core` via streaming endpoint
      const cdRes = await fetch(
        `${base}/api/v1/workspaces/ws_1/terminal/stream`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ command: "cd packages/core" }),
        },
      );
      expect(cdRes.status).toBe(200);
      expect(cdRes.headers.get("content-type")).toContain("text/event-stream");
      const cdEvents = parseSseEvents(await cdRes.text());
      const cdExit = cdEvents.find((e) => e.event === "exit")?.data as {
        readonly exitCode: number;
        readonly cwd: string;
      };
      expect(cdExit.exitCode).toBe(0);
      expect(cdExit.cwd).toBe("packages/core");

      // 3. Reject escaping workspace root (`cd ../../../..`)
      const escapeRes = await fetch(
        `${base}/api/v1/workspaces/ws_1/terminal/stream`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ command: "cd ../../../.." }),
        },
      );
      const escapeEvents = parseSseEvents(await escapeRes.text());
      const escapeExit = escapeEvents.find((e) => e.event === "exit")?.data as {
        readonly exitCode: number;
        readonly cwd: string;
      };
      expect(escapeExit.exitCode).toBe(1);
      expect(escapeExit.cwd).toBe("packages/core");

      // 4. Persist session env variable via `export DEMO_VAR=hello`
      const expRes = await fetch(`${base}/api/v1/workspaces/ws_1/terminal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: "export DEMO_VAR=hello" }),
      });
      expect(expRes.status).toBe(200);

      // 5. Run a real streaming command inheriting persisted cwd + env
      const runRes = await fetch(
        `${base}/api/v1/workspaces/ws_1/terminal/stream`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ command: "echo hi" }),
        },
      );
      const runEvents = parseSseEvents(await runRes.text());
      const stdoutChunks = runEvents
        .filter((e) => e.event === "stdout")
        .map((e) => (e.data as { readonly text: string }).text);
      const stderrChunks = runEvents
        .filter((e) => e.event === "stderr")
        .map((e) => (e.data as { readonly text: string }).text);
      expect(stdoutChunks).toEqual([
        "chunk1:packages/core\n",
        "chunk2:env=hello\n",
      ]);
      expect(stderrChunks).toEqual(["warn:note\n"]);
      expect(capturedCalls[0]?.cwd).toBe("packages/core");
      expect(capturedCalls[0]?.env.DEMO_VAR).toBe("hello");

      // 6. Start a long-running streamed command and cancel it via /terminal/cancel
      const longPromise = fetch(
        `${base}/api/v1/workspaces/ws_1/terminal/stream`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ command: "sleep-long" }),
        },
      );

      // Wait briefly until active run is registered in session snapshot
      let activeRunId: string | null = null;
      for (let i = 0; i < 30; i += 1) {
        const snap = sessionMgr.getSnapshot("ws_1");
        if (snap.running && snap.activeRunId !== null) {
          activeRunId = snap.activeRunId;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(activeRunId).not.toBeNull();

      const cancelRes = (await (
        await fetch(`${base}/api/v1/workspaces/ws_1/terminal/cancel`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runId: activeRunId }),
        })
      ).json()) as {
        readonly ok: boolean;
        readonly body: { readonly cancelled: boolean };
      };
      expect(cancelRes.ok).toBe(true);
      expect(cancelRes.body.cancelled).toBe(true);

      const longStreamRes = await longPromise;
      const longEvents = parseSseEvents(await longStreamRes.text());
      const longExit = longEvents.find((e) => e.event === "exit")?.data as {
        readonly cancelled?: boolean;
        readonly exitCode: number;
      };
      expect(longExit.cancelled).toBe(true);
      expect(longExit.exitCode).toBe(143);
      expect(interruptedCount).toBeGreaterThanOrEqual(1);
    } finally {
      sessionMgr.clearAll();
      procMgr.stopAll();
      await handle.close();
    }
  });
});

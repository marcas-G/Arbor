import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeExternalCommand } from "@arbor/application";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeWorkspaceBackgroundProcessManager } from "../src/runtime/background-process-manager.js";
import { makeDaemonWorkDiffProvider } from "../src/runtime/work-diff-provider.js";
import { makeWorkspaceSessionActionStore } from "../src/settings/workspace-session-actions.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import {
  startWebTransport,
  type WebTransportHandle,
} from "../src/transport/server.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

const UUID = "00000000-0000-7000-8000-0000000000bb";
const PROJECT_ID = `prj_${UUID}`;
const WORKSPACE_ID = `ws_${UUID}`;
const WORK_ID = `wrk_${UUID}`;

describe("Group 3 interoperability routes and runtime controls", () => {
  let tempDir: string;
  let repoDir: string;
  let handle: WebTransportHandle;
  const submittedCommands: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "arbor-group3-routes-"));
    repoDir = join(tempDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@arbor.dev"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Arbor Test"], {
      cwd: repoDir,
    });
    writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n");
    writeFileSync(join(repoDir, "new-file.ts"), "export const added = true;\n");

    const authenticator = {
      authenticate: (credential: { readonly token: string } | null) =>
        credential?.token === "tok-local"
          ? Effect.succeed("user:local" as never)
          : Effect.succeed(null),
    } as never;

    const core = makeTransportCore({
      views: {
        query: () =>
          Effect.succeed({
            data: {},
            watermark: 1,
            freshness: "Fresh" as const,
          }),
      } as never,
      authenticator,
      submission: {
        submit: (
          _principal: unknown,
          _context: unknown,
          envelope: Record<string, unknown>,
        ) => {
          submittedCommands.push(envelope);
          return Effect.succeed({
            ok: true as const,
            status: 200,
            body: {
              commandId: String(envelope.commandId),
              resolution: "Committed" as const,
              result: {
                workspaceId: WORKSPACE_ID,
                permissionMode: "Plan",
                effectiveMode: "Plan",
              },
            },
          });
        },
      } as never,
    });

    const sql = {
      unsafe: (query: string) => {
        if (query.includes("FROM workspaces w")) {
          return Effect.succeed([
            {
              resource_boundary: JSON.stringify({
                isolationRoot: {
                  _tag: "ProjectRootDirect",
                  hostRealPath: repoDir,
                },
                addresses: [{ _tag: "FileTree", path: repoDir }],
              }),
              root_resource_boundary: null,
            },
          ]);
        }
        if (
          query.includes("FROM workspaces WHERE workspace_id") ||
          query.includes("FROM workspaces WHERE project_id")
        ) {
          return Effect.succeed([
            {
              workspace_id: WORKSPACE_ID,
              project_id: PROJECT_ID,
              parent_workspace_id: null,
            },
          ]);
        }
        if (query.includes("FROM workspace_permission_modes")) {
          return Effect.succeed([
            {
              workspace_id: WORKSPACE_ID,
              mode: "Bypass",
              human_locked: 1,
              revision: 2,
              updated_at: "2026-12-01T00:00:00.000Z",
              updated_by: "user:local",
              reason: "test",
            },
          ]);
        }
        if (query.includes("FROM permission_grants")) {
          return Effect.succeed([
            {
              permission_grant_id: `pgr_${UUID}`,
              subject_kind: "WorkspaceAgent",
              subject_ref: WORKSPACE_ID,
              capability: "shell:exec",
              target: WORKSPACE_ID,
              expires_at: null,
              revision: 1,
            },
          ]);
        }
        if (query.includes("FROM conversation_checkpoint_owners")) {
          return Effect.succeed([{ context_epoch: 2 }]);
        }
        if (query.includes("FROM human_messages")) {
          return Effect.succeed([
            {
              message_id: `msg_${UUID}`,
              created_at: "2026-12-01T01:00:00.000Z",
            },
          ]);
        }
        if (query.includes("FROM works WHERE work_id")) {
          return Effect.succeed([
            {
              work_id: WORK_ID,
              project_id: PROJECT_ID,
              workspace_id: WORKSPACE_ID,
              revision: 3,
            },
          ]);
        }
        return Effect.succeed([{ watermark: 1 }]);
      },
    } as never;

    handle = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator,
      authenticatorConfigured: true,
      host: "127.0.0.1",
      port: 0,
      databaseFile: join(tempDir, "arbor.db"),
      sql,
      workDiffProvider: makeDaemonWorkDiffProvider(sql),
      projectDirectory: { list: () => Effect.succeed([]) } as never,
    });
  });

  afterAll(async () => {
    await handle?.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("emits codec-valid UUIDv7 CommandEnvelopes on permission-mode routes and returns permissionGrants on GET", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = {
      authorization: "Bearer tok-local",
      "content-type": "application/json",
    };

    const postRes = await fetch(`${base}/host-workspace/permission-mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        workspaceId: WORKSPACE_ID,
        permissionMode: "Plan",
      }),
    });
    expect(postRes.status).toBe(200);
    const envelope = submittedCommands.at(-1);
    expect(envelope).toBeDefined();
    expect(envelope).not.toHaveProperty("schemaVersion");
    const decoded = decodeExternalCommand(envelope);
    expect(decoded.ok).toBe(true);

    const getRes = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`,
      { headers },
    );
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      readonly body: {
        readonly effectiveMode: string;
        readonly permissionGrants: ReadonlyArray<{
          readonly capability: string;
        }>;
      };
    };
    expect(getJson.body.effectiveMode).toBe("Bypass");
    expect(getJson.body.permissionGrants).toHaveLength(1);
    expect(getJson.body.permissionGrants[0]?.capability).toBe("shell:exec");
  });

  it("persists monotonic /clear and /compact epochs via conversation_checkpoint_owners", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = {
      authorization: "Bearer tok-local",
      "content-type": "application/json",
    };

    const firstRes = await fetch(`${base}/host-workspace/session-action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ workspaceId: WORKSPACE_ID, action: "clear" }),
    });
    expect(firstRes.status).toBe(200);
    const firstJson = (await firstRes.json()) as {
      readonly body: { readonly newEpoch: number };
    };
    expect(firstJson.body.newEpoch).toBe(3);

    const secondRes = await fetch(`${base}/host-workspace/session-action`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        workspaceId: WORKSPACE_ID,
        action: "compact",
        focusHint: "keep API edits",
      }),
    });
    expect(secondRes.status).toBe(200);
    const secondJson = (await secondRes.json()) as {
      readonly body: { readonly newEpoch: number; readonly focusHint?: string };
    };
    expect(secondJson.body.newEpoch).toBe(4);
    expect(secondJson.body.focusHint).toBe("keep API edits");

    const stored = makeWorkspaceSessionActionStore(tempDir).get(WORKSPACE_ID);
    expect(stored?.epoch).toBe(4);
    expect(stored?.cutoffMessageId).toBe(`msg_${UUID}`);
  });

  it("returns real git unified diffs from makeDaemonWorkDiffProvider", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const diffRes = await fetch(`${base}/api/v1/works/${WORK_ID}/diff`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as {
      readonly body: {
        readonly files: ReadonlyArray<{
          readonly path: string;
          readonly status: string;
          readonly unifiedDiff: string;
        }>;
      };
    };
    const appFile = diffJson.body.files.find((f) => f.path === "app.ts");
    const newFile = diffJson.body.files.find((f) => f.path === "new-file.ts");
    expect(appFile?.status).toBe("Modified");
    expect(appFile?.unifiedDiff).toContain("-export const v = 1;");
    expect(appFile?.unifiedDiff).toContain("+export const v = 2;");
    expect(newFile?.status).toBe("Added");
    expect(newFile?.unifiedDiff).toContain("+export const added = true;");
  });

  it("fails closed (503) on /host-workspace/terminal without sandbox and interrupts running fibers on stopProcess", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const termRes = await fetch(`${base}/host-workspace/terminal`, {
      method: "POST",
      headers: {
        authorization: "Bearer tok-local",
        "content-type": "application/json",
      },
      body: JSON.stringify({ workspaceId: WORKSPACE_ID, command: "echo hi" }),
    });
    expect(termRes.status).toBe(503);

    const mgr = makeWorkspaceBackgroundProcessManager();
    let interrupted = false;
    const interruptibleRunner = () =>
      Effect.callback<never, never>((_resume, signal) => {
        signal.addEventListener(
          "abort",
          () => {
            interrupted = true;
          },
          { once: true },
        );
      });

    const bg = await mgr.runCommand({
      workspaceId: WORKSPACE_ID,
      command: "sleep 60",
      background: true,
      runner: interruptibleRunner as never,
    });
    expect(bg.background).toBe(true);
    const stopped = mgr.stopProcess(WORKSPACE_ID, bg.processId);
    expect(stopped?.status).toBe("stopped");
    await new Promise((r) => setTimeout(r, 20));
    expect(interrupted).toBe(true);
  });
});

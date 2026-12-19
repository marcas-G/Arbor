import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterEach, describe, it } from "node:test";
import { EXIT_CODES, parseCliArgs } from "./cli-parser.mjs";
import { createDaemonApiClient } from "./daemon-api-client.mjs";
import { formatCliHelp } from "./i18n-cli.mjs";
import { runHeadlessCli } from "./run-cli.mjs";
import { createTuiCommandExecutor } from "./tui-interactive.mjs";

const activeServers = [];

const startMockDaemon = async (handler) => {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let jsonBody = null;
      if (rawBody.length > 0) {
        try {
          jsonBody = JSON.parse(rawBody);
        } catch {
          jsonBody = null;
        }
      }
      void Promise.resolve(handler(req, res, jsonBody)).catch((err) => {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  activeServers.push(server);
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
};

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    await new Promise((resolve) => srv.close(resolve));
  }
});

describe("Pillar 3A: CLI parser for arbor run & arbor tui", () => {
  it("parses run and tui subcommand flags cleanly and keeps help tiered", () => {
    const runParsed = parseCliArgs([
      "run",
      "--project",
      "demo",
      "--workspace",
      "ws_root",
      "--mode",
      "bypass",
      "--timeout",
      "120",
      "--json",
      "--token",
      "local",
      "fix",
      "the",
      "bug",
    ]);
    assert.equal(runParsed.ok, true);
    assert.equal(runParsed.command, "run");
    assert.equal(runParsed.flags.project, "demo");
    assert.equal(runParsed.flags.workspace, "ws_root");
    assert.equal(runParsed.flags.mode, "Bypass");
    assert.equal(runParsed.flags.timeout, 120);
    assert.equal(runParsed.flags.wait, true);
    assert.equal(runParsed.flags.json, true);
    assert.equal(runParsed.flags.token, "local");
    assert.deepEqual(runParsed.args, ["fix", "the", "bug"]);

    const noWait = parseCliArgs([
      "run",
      "--prompt",
      "hello",
      "--no-wait",
      "--url",
      "http://127.0.0.1:5173",
    ]);
    assert.equal(noWait.ok, true);
    assert.equal(noWait.flags.prompt, "hello");
    assert.equal(noWait.flags.wait, false);
    assert.equal(noWait.flags.url, "http://127.0.0.1:5173");

    const badMode = parseCliArgs(["run", "--mode", "invalid", "hi"]);
    assert.equal(badMode.ok, false);
    assert.equal(badMode.exitCode, EXIT_CODES.USAGE_ERROR);

    const tuiParsed = parseCliArgs(["tui", "--mode", "plan", "--token", "tok"]);
    assert.equal(tuiParsed.ok, true);
    assert.equal(tuiParsed.command, "tui");
    assert.equal(tuiParsed.flags.mode, "Plan");

    assert.match(formatCliHelp("root", "en"), /run <prompt>/u);
    assert.match(formatCliHelp("root", "en"), /tui/u);
    assert.match(formatCliHelp("run", "en"), /--no-wait/u);
    assert.match(formatCliHelp("tui", "zh-CN"), /\/checkpoints/u);
  });
});

describe("Pillar 3A: Headless CLI (arbor run) end-to-end against HTTP/SSE daemon", () => {
  it("resolves project/workspace, switches mode, streams SSE deltas + tool events, and outputs structured JSON", async () => {
    const received = { commands: [], modes: [], authHeaders: [] };
    const baseUrl = await startMockDaemon((req, res, body) => {
      received.authHeaders.push(req.headers.authorization ?? "");
      if (req.url === "/api/v1/health") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({ ok: true, status: 200, body: { healthy: true } }),
        );
        return;
      }
      if (req.url === "/api/v1/projects") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              projects: [
                {
                  projectId: "prj_1",
                  name: "DemoApp",
                  lifecycle: "Open",
                  rootWorkspaceId: "ws_root",
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.url === "/views/responsibility-tree") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              value: {
                nodes: [
                  { workspaceId: "ws_root", name: "Root", status: "Idle" },
                  { workspaceId: "ws_child", name: "Frontend", status: "Idle" },
                ],
              },
            },
          }),
        );
        return;
      }
      if (req.url === "/api/v1/workspaces/ws_child/permission-mode") {
        received.modes.push(body?.permissionMode);
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              workspaceId: "ws_child",
              permissionMode: body?.permissionMode,
            },
          }),
        );
        return;
      }
      if (req.url === "/commands") {
        received.commands.push(body);
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { commandId: body.commandId, resolution: "Committed" },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/conversation-progress/")) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });
        const frames = [
          {
            sequence: 1,
            event: {
              type: "tool-started",
              toolName: "read",
              filePath: "src/index.ts",
            },
          },
          {
            sequence: 2,
            event: {
              type: "tool-finished",
              toolName: "read",
              ok: true,
              durationMs: 18,
            },
          },
          { sequence: 3, event: { type: "delta", text: "Fixed " } },
          { sequence: 4, event: { type: "delta", text: "all tests." } },
          { sequence: 5, event: { type: "settled", executionId: "exe_1" } },
        ];
        for (const frame of frames) {
          res.write(`data: ${JSON.stringify(frame)}\n\n`);
        }
        res.end();
        return;
      }
      if (req.url === "/views/transcript") {
        const msgId = received.commands[0]?.payload?.messageId;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              value: {
                entries: [
                  {
                    kind: "HumanConversationTurn",
                    messageId: msgId,
                    body: "Fix tests",
                    responseStatus: {
                      state: "Answered",
                      revision: 1,
                      executionId: "exe_1",
                      verificationVerdict: "Pass",
                    },
                  },
                  {
                    kind: "AssistantConversationTurn",
                    messageId: msgId,
                    executionId: "exe_1",
                    body: "Fixed all tests.",
                    verificationVerdict: "Pass",
                  },
                ],
              },
            },
          }),
        );
        return;
      }
      if (req.url === "/views/attention") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: { rows: [] } },
          }),
        );
        return;
      }
      if (req.url === "/views/inbox-view") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: { unconsumed: [] } },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const out = [];
    const err = [];
    const code = await runHeadlessCli({
      args: ["Fix", "tests"],
      flags: {
        url: baseUrl,
        token: "secret-tok",
        workspace: "Frontend",
        mode: "Bypass",
        json: true,
        wait: true,
        timeout: 15,
      },
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      pollIntervalMs: 25,
    });

    assert.equal(code, EXIT_CODES.SUCCESS);
    assert.deepEqual(received.modes, ["Bypass"]);
    assert.equal(received.commands.length, 1);
    assert.equal(received.commands[0].commandType, "SubmitHumanMessage");
    assert.equal(received.commands[0].payload.targetWorkspaceId, "ws_child");
    assert.ok(received.authHeaders.every((h) => h === "Bearer secret-tok"));

    const payload = JSON.parse(out.join(""));
    assert.equal(payload.ok, true);
    assert.equal(payload.status, "completed");
    assert.equal(payload.reply, "Fixed all tests.");
    assert.equal(payload.verificationVerdict, "Pass");
    assert.equal(payload.toolEvents.length, 2);
  });

  it("returns EXIT_CODES.ATTENTION_REQUIRED when pending approval blocks completion", async () => {
    const baseUrl = await startMockDaemon((req, res, body) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/v1/health") {
        res.end(JSON.stringify({ ok: true, body: { healthy: true } }));
        return;
      }
      if (req.url === "/api/v1/projects") {
        res.end(
          JSON.stringify({
            ok: true,
            body: {
              projects: [
                {
                  projectId: "prj_1",
                  name: "Demo",
                  lifecycle: "Open",
                  rootWorkspaceId: "ws_1",
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.url === "/views/responsibility-tree") {
        res.end(
          JSON.stringify({
            ok: true,
            body: { value: { nodes: [{ workspaceId: "ws_1", name: "Root" }] } },
          }),
        );
        return;
      }
      if (req.url === "/commands") {
        res.end(
          JSON.stringify({
            ok: true,
            body: { commandId: body.commandId, resolution: "Committed" },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/conversation-progress/")) {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      if (req.url === "/views/transcript") {
        res.end(JSON.stringify({ ok: true, body: { value: { entries: [] } } }));
        return;
      }
      if (req.url === "/views/attention") {
        res.end(JSON.stringify({ ok: true, body: { value: { rows: [] } } }));
        return;
      }
      if (req.url === "/views/inbox-view") {
        res.end(
          JSON.stringify({
            ok: true,
            body: {
              value: {
                unconsumed: [
                  {
                    entryKey: "apv_1",
                    kind: "ApprovalRequested",
                    summary: "Approve shell command",
                    target: {
                      kind: "ExecutableApproval",
                      approvalId: "apv_1",
                      revision: 0,
                      toolName: "shell",
                    },
                  },
                ],
              },
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const out = [];
    const code = await runHeadlessCli({
      args: ["deploy"],
      flags: {
        url: baseUrl,
        token: "tok",
        json: true,
        wait: true,
        timeout: 10,
      },
      stdout: (s) => out.push(s),
      stderr: () => {},
      pollIntervalMs: 10,
    });
    assert.equal(code, EXIT_CODES.ATTENTION_REQUIRED);
    const parsed = JSON.parse(out.join(""));
    assert.equal(parsed.status, "attention_required");
    assert.equal(parsed.pendingApprovals.length, 1);
  });
});

describe("Pillar 3A: Interactive TUI slash commands & streaming chat", () => {
  it("executes /mode, /workspaces, /switch, /attention, /approve, /checkpoints, /rewind, /git, /diff, /verify, /stop, and live chat", async () => {
    const calls = [];
    const baseUrl = await startMockDaemon((req, res, body) => {
      calls.push({ method: req.method, url: req.url, body });
      if (req.url?.startsWith("/conversation-progress/")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ sequence: 1, event: { type: "delta", text: "Hello from TUI" } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ sequence: 2, event: { type: "settled" } })}\n\n`,
        );
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      if (req.url === "/views/responsibility-tree") {
        res.end(
          JSON.stringify({
            ok: true,
            body: {
              value: {
                nodes: [
                  { workspaceId: "ws_root", name: "Root", status: "Idle" },
                  {
                    workspaceId: "ws_api",
                    name: "Backend API",
                    status: "Idle",
                  },
                ],
              },
            },
          }),
        );
        return;
      }
      if (req.url?.endsWith("/permission-mode")) {
        res.end(
          JSON.stringify({
            ok: true,
            body: { permissionMode: body?.permissionMode ?? "Ask" },
          }),
        );
        return;
      }
      if (req.url === "/views/attention") {
        res.end(
          JSON.stringify({
            ok: true,
            body: {
              value: {
                rows: [
                  {
                    severity: "ActionRequired",
                    source: "ConversationNeedsAttention",
                    targetWorkspaceId: "ws_api",
                    summaryRef: "Need approval",
                  },
                ],
              },
            },
          }),
        );
        return;
      }
      if (req.url === "/views/inbox-view") {
        res.end(
          JSON.stringify({
            ok: true,
            body: {
              value: {
                unconsumed: [
                  {
                    entryKey: "apv_42",
                    kind: "ApprovalRequested",
                    summary: "Run pnpm test",
                    target: {
                      kind: "ExecutableApproval",
                      approvalId: "apv_42",
                      revision: 2,
                      toolName: "shell",
                    },
                  },
                ],
              },
            },
          }),
        );
        return;
      }
      if (req.url === "/commands") {
        res.end(
          JSON.stringify({
            ok: true,
            body: { commandId: body.commandId, resolution: "Committed" },
          }),
        );
        return;
      }
      if (req.url === "/api/v1/workspaces/ws_api/checkpoints") {
        res.end(
          JSON.stringify({
            ok: true,
            body: {
              checkpoints: [
                {
                  checkpointId: "chk_1",
                  createdAt: "2026-12-19T00:00:00Z",
                  label: "Before edit",
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.url === "/api/v1/workspaces/ws_api/checkpoints/chk_1/rewind") {
        res.end(JSON.stringify({ ok: true, body: { restoredFiles: 2 } }));
        return;
      }
      if (req.url === "/api/v1/workspaces/ws_api/git/status") {
        res.end(
          JSON.stringify({
            ok: true,
            body: {
              branch: "feat/demo",
              clean: false,
              ahead: 1,
              behind: 0,
              entries: [
                { indexStatus: "M", worktreeStatus: " ", path: "src/app.ts" },
              ],
            },
          }),
        );
        return;
      }
      if (req.url === "/api/v1/workspaces/ws_api/diff") {
        res.end(
          JSON.stringify({
            ok: true,
            body: {
              files: [
                {
                  status: "M",
                  path: "src/app.ts",
                  additions: 10,
                  deletions: 2,
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.url === "/api/v1/workspaces/ws_api/verify") {
        res.end(
          JSON.stringify({ ok: true, body: { verificationId: "ver_99" } }),
        );
        return;
      }
      if (req.url === "/views/workspace-detail") {
        res.end(
          JSON.stringify({
            ok: true,
            body: {
              value: { activeMainExecution: { executionId: "exe_live_7" } },
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const streamed = [];
    const client = createDaemonApiClient({ baseUrl, token: "local" });
    const tui = createTuiCommandExecutor({
      client,
      projectId: "prj_1",
      projectName: "Demo",
      workspaceId: "ws_root",
      workspaceName: "Root",
      permissionMode: "Ask",
      color: false,
      write: (s) => streamed.push(s),
    });

    assert.match((await tui.executeLine("/help")).output, /\/checkpoints/u);
    assert.match((await tui.executeLine("/workspaces")).output, /Backend API/u);
    assert.match((await tui.executeLine("/switch Backend")).output, /ws_api/u);
    assert.equal(tui.state.workspaceId, "ws_api");
    assert.match((await tui.executeLine("/mode bypass")).output, /Bypass/u);
    assert.match((await tui.executeLine("/attention")).output, /apv_42/u);
    assert.match(
      (await tui.executeLine("/approve apv_42 looks good")).output,
      /Approve submitted/u,
    );
    assert.match((await tui.executeLine("/checkpoints")).output, /chk_1/u);
    assert.match(
      (await tui.executeLine("/rewind chk_1")).output,
      /Rewound workspace/u,
    );
    assert.match((await tui.executeLine("/git")).output, /feat\/demo/u);
    assert.match((await tui.executeLine("/diff")).output, /src\/app\.ts/u);
    assert.match((await tui.executeLine("/verify")).output, /ver_99/u);
    assert.match((await tui.executeLine("/stop")).output, /exe_live_7/u);

    await tui.executeLine("explain architecture");
    assert.equal(streamed.join("").trim(), "Hello from TUI");

    const quitRes = await tui.executeLine("/quit");
    assert.equal(quitRes.quit, true);

    const approveCmd = calls.find(
      (c) => c.body?.commandType === "ResolveExecutableApproval",
    );
    assert.equal(approveCmd.body.payload.approvalId, "apv_42");
    assert.equal(approveCmd.body.payload.expectedRevision, 2);
    assert.equal(approveCmd.body.payload.decision, "Approve");

    const stopCmd = calls.find((c) => c.body?.commandType === "StopExecution");
    assert.equal(stopCmd.body.payload.executionId, "exe_live_7");
  });
});

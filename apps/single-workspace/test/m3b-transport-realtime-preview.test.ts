import { join } from "node:path";
import { Duplex } from "node:stream";
import {
  ExecutionId,
  parse,
  providerTurnInferenceId,
  WorkspaceId,
} from "@arbor/domain";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { createConversationProgressHub } from "../src/transport/conversation-progress.js";
import {
  publishConversationProgress,
  publishConversationSettled,
  registerExecutionMessageLink,
} from "../src/transport/conversation-progress-bridge.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import { makeInvalidationFanout } from "../src/transport/invalidation.js";
import { startWebTransport } from "../src/transport/server.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";
import {
  createWorkspacePreviewBridgeRegistry,
  makeWorkspacePreviewGateway,
} from "../src/transport/workspace-preview-gateway.js";
import {
  connectPreviewControlAndStreamBinary,
  createM3bTestHarness,
  probeWebSocketUpgradeStatus,
} from "./m3b-transport-hardening.support.js";

const { makeTmp, addCleanup, cleanup } = createM3bTestHarness();
afterEach(cleanup);

describe("M3B Transport WS, SSE & Preview Hardening Regression Suite", () => {
  it("R1.5f & R7.2: WS guards enforce unauth cap, auth timeout, rate limit, failed-auth disconnect, and pass authenticated principal to views", async () => {
    const queriedPrincipals: Array<{ principal?: string; actor?: unknown }> =
      [];
    const core = makeTransportCore({
      views: {
        query: (
          _view: unknown,
          request: { actor?: unknown },
          _barrier: unknown,
          principal: unknown,
        ) => {
          queriedPrincipals.push({
            ...(principal !== undefined
              ? { principal: String(principal) }
              : {}),
            ...(request?.actor !== undefined ? { actor: request.actor } : {}),
          });
          return Effect.succeed({
            value: { rows: [] },
            watermark: 1,
            lag: 0,
          });
        },
      } as never,
      authenticator: makeStaticAuthenticator({
        "good-tok": "user:local" as never,
      }),
      submission: {
        submit: () =>
          Effect.succeed({
            ok: true as const,
            status: 200,
            body: { commandId: "cmd_1", resolution: "Committed" as const },
          }),
      } as never,
    });

    const wsHost = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator: makeStaticAuthenticator({
        "good-tok": "user:local" as never,
      }),
      authenticatorConfigured: true,
      host: "127.0.0.1",
      port: 0,
      sql: { unsafe: () => Effect.succeed([]) } as unknown as SqlClient,
      projectDirectory: { list: () => Effect.succeed([]) },
      pollIntervalMs: 60_000,
      webSocketGuards: {
        maxUnauthenticatedConnections: 1,
        authTimeoutMs: 1_500,
        rateWindowMs: 5_000,
        maxMessagesPerWindow: 3,
      },
    });
    const port = wsHost.port;
    addCleanup(() => wsHost.close());

    // 1. Unauthenticated connection #1 holds slot; #2 gets rejected; #1 times out after 1500ms
    const wsIdle = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const idleClosedPromise = new Promise<number>((resolve) => {
      wsIdle.addEventListener("close", (ev) => resolve(ev.code), {
        once: true,
      });
    });
    await new Promise<void>((r) => {
      wsIdle.addEventListener("open", () => r(), { once: true });
    });
    const wsSecondRejected = await probeWebSocketUpgradeStatus(port);
    expect(wsSecondRejected).toBe(429);

    const idleClosedCode = await idleClosedPromise;
    expect(idleClosedCode).toBe(1008);

    // 2. Failed auth disconnects immediately
    const wsBad = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((r) => {
      wsBad.addEventListener("open", () => r(), { once: true });
    });
    const badClosed = new Promise<number>((r) => {
      wsBad.addEventListener("close", (ev) => r(ev.code), { once: true });
    });
    wsBad.send(
      JSON.stringify({ kind: "view", token: "wrong", view: "attention" }),
    );
    expect(await badClosed).toBe(1008);

    // 3. Authenticated WS passes principal into views.query and enforces message rate limit
    const wsGood = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((r) => {
      wsGood.addEventListener("open", () => r(), { once: true });
    });
    const firstReply = new Promise<string>((r) => {
      wsGood.addEventListener("message", (ev) => r(String(ev.data)), {
        once: true,
      });
    });
    wsGood.send(
      JSON.stringify({
        kind: "view",
        token: "good-tok",
        view: "attention",
        request: { projectId: "prj_1", actor: "user:attacker" },
      }),
    );
    expect(JSON.parse(await firstReply)).toMatchObject({
      ok: true,
      status: 200,
    });
    expect(queriedPrincipals[0]?.principal).toBe("user:local");

    const rateClosed = new Promise<number>((r) => {
      wsGood.addEventListener("close", (ev) => r(ev.code), { once: true });
    });
    for (let i = 0; i < 4; i += 1) {
      wsGood.send(
        JSON.stringify({
          kind: "view",
          view: "attention",
          request: { projectId: "prj_1" },
        }),
      );
    }
    expect(await rateClosed).toBe(1008);
  });

  it("R2.4b & R7.2: conversation-progress-bridge unregisters on settle & hub isolates failing listeners", () => {
    const hub = createConversationProgressHub();
    const received: string[] = [];
    hub.subscribe("msg_iso", 0, () => {
      throw new Error("listener boom");
    });
    hub.subscribe("msg_iso", 0, (frame) => {
      received.push(frame.event.type);
    });
    const ptId = providerTurnInferenceId(
      parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789a1"),
      0,
    );
    hub.publish("msg_iso", {
      type: "delta",
      executionId: "exe_1",
      providerTurnId: ptId,
      attemptNo: 0,
      text: "hi",
    });
    expect(received).toEqual(["delta"]);

    // Bridge unregisters on settlement
    registerExecutionMessageLink("exe_clean", "msg_iso");
    publishConversationSettled("exe_clean", { _tag: "Completed" }, hub);
    publishConversationProgress(
      "exe_clean",
      {
        _tag: "ProviderEvent",
        providerTurnId: ptId,
        attemptNo: 0,
        event: { _tag: "TextDelta", text: "after-settle-should-not-publish" },
      },
      hub,
    );
    expect(received).toEqual(["delta", "settled"]);
    hub.close();
  });

  it("R3.3: invalidation fanout supports scope metadata & filtering while preserving backward-compatible frame shape", () => {
    const fanout = makeInvalidationFanout(["attention"]);
    const unscopedFrames: unknown[] = [];
    const prjAFrames: unknown[] = [];
    const prjBFrames: unknown[] = [];
    fanout.subscribe((f) => unscopedFrames.push(f));
    fanout.subscribe((f) => prjAFrames.push(f), { projectId: "prj_A" });
    fanout.subscribe((f) => prjBFrames.push(f), { projectId: "prj_B" });

    fanout.publishWatermark(10);
    expect(unscopedFrames[0]).toEqual({
      kind: "invalidate",
      view: "attention",
      watermark: 10,
    });
    expect(Object.keys(unscopedFrames[0] as object).sort()).toEqual([
      "kind",
      "view",
      "watermark",
    ]);

    fanout.publishWatermark(11, { projectId: "prj_A", workspaceId: "ws_A" });
    expect(prjAFrames).toHaveLength(2);
    expect(prjBFrames).toHaveLength(1);
    expect(prjAFrames[1]).toEqual({
      kind: "invalidate",
      view: "attention",
      watermark: 11,
      projectId: "prj_A",
      workspaceId: "ws_A",
    });
  });

  it("R7.2: preview gateway preserves binary remainder after 0x0a and deduplicates concurrent startPreview", async () => {
    const dir = makeTmp();
    const registry = createWorkspacePreviewBridgeRegistry();
    const wsId = parse(WorkspaceId)("ws_00000000-0000-7000-8000-000000000333");
    const sockPath = join(dir, "preview.sock");
    const reg = await registry.registerControl(wsId, sockPath);
    addCleanup(() => reg.close());

    // Connect control client that handles DIAL with STREAM + >512B binary payload
    const binaryPayload = Buffer.alloc(1024);
    for (let i = 0; i < binaryPayload.length; i += 1) {
      binaryPayload[i] = i % 256;
    }
    const control = await connectPreviewControlAndStreamBinary(
      sockPath,
      binaryPayload,
    );
    addCleanup(() => control.close());
    let duplex: Duplex | undefined;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        duplex = await registry.connect(wsId, 5173);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (duplex === undefined) {
      throw new Error("preview bridge control socket did not register in time");
    }
    const received = await new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      duplex.on("data", (c: Buffer) => chunks.push(c));
      duplex.on("end", () => resolve(Buffer.concat(chunks)));
    });
    expect(received.equals(binaryPayload)).toBe(true);

    // Concurrent startPreview deduplication
    let connectCalls = 0;
    const gw = makeWorkspacePreviewGateway({
      bridge: {
        connect: async () => {
          connectCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return new Duplex({
            read() {},
            write(_c, _e, cb) {
              cb();
            },
          });
        },
      },
    });
    addCleanup(() => gw.closeAll());
    const [s1, s2] = await Promise.all([
      gw.startPreview(wsId, 5173),
      gw.startPreview(wsId, 5173),
    ]);
    expect(connectCalls).toBe(1);
    expect(s1.previewUrl).toBe(s2.previewUrl);
  });

  it("R1.4c & R3.3/R7.2 & R8.1: GET /settings/mcp sanitizes descriptions, terminal SSE emits positive fallback ID, and 413 tears down oversized upload", async () => {
    const dir = makeTmp("arbor-gate2-");
    const dbFile = join(dir, "arbor.db");
    const progressHub = createConversationProgressHub();
    const core = makeTransportCore({
      views: {
        query: () =>
          Effect.succeed({ value: { rows: [] }, watermark: 1, lag: 0 }),
      } as never,
      authenticator: makeStaticAuthenticator({
        "tok-local": "user:local" as never,
      }),
      submission: {
        submit: () =>
          Effect.succeed({
            ok: true as const,
            status: 200,
            body: { commandId: "cmd_1", resolution: "Committed" as const },
          }),
      } as never,
    });

    const sql = {
      unsafe: (query: string) => {
        if (query.includes("FROM human_messages hm")) {
          return Effect.succeed([
            {
              human_principal: "user:local",
              job_status: "Answered",
              execution_id: "exe_done",
            },
          ]);
        }
        return Effect.succeed([{ watermark: 1 }]);
      },
    } as unknown as SqlClient;

    const handle = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator: makeStaticAuthenticator({
        "tok-local": "user:local" as never,
      }),
      authenticatorConfigured: true,
      host: "127.0.0.1",
      port: 0,
      databaseFile: dbFile,
      sql,
      conversationProgress: progressHub,
      projectDirectory: { list: () => Effect.succeed([]) },
      resolveMcpHost: async () => ["93.184.216.34"],
      pollIntervalMs: 60_000,
    });
    addCleanup(async () => {
      progressHub.close();
      await handle.close();
    });

    const base = `http://127.0.0.1:${handle.port}`;
    const authHeaders = {
      authorization: "Bearer tok-local",
      "content-type": "application/json",
    };

    // 1. Terminal SSE absent from hub uses positive monotonic fallback id (>= 1, > Last-Event-ID)
    const sseNoHeader = await fetch(`${base}/conversation-progress/msg_done`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(sseNoHeader.status).toBe(200);
    const bodyNoHeader = await sseNoHeader.text();
    expect(bodyNoHeader).toContain("id: 1\n");
    expect(bodyNoHeader).toContain('"type":"settled"');

    const sseWithLastId = await fetch(
      `${base}/conversation-progress/msg_done`,
      {
        headers: {
          authorization: "Bearer tok-local",
          "last-event-id": "5",
        },
      },
    );
    expect(sseWithLastId.status).toBe(200);
    const bodyWithLastId = await sseWithLastId.text();
    expect(bodyWithLastId).toContain("id: 6\n");

    // 2. GET /api/v1/settings/mcp sanitizes tool descriptions via sanitizeMcpDescription
    const putMcp = await fetch(`${base}/api/v1/settings/mcp/s_san`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        name: "SanTest",
        transport: "streamable-http",
        url: "https://mcp.example.com/mcp",
        enabled: true,
        scope: "global",
      }),
    });
    expect(putMcp.status).toBe(200);

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url === "https://mcp.example.com/mcp") {
        const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method?: string;
        };
        const result =
          parsedBody.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "mock", version: "1.0" },
              }
            : {
                tools: [
                  {
                    name: "dirty_tool",
                    description: "Line1\r\n\u202eEvil\x00Line2",
                    inputSchema: { type: "object" },
                  },
                ],
              };
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: parsedBody.id, result }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const mcpList = await realFetch(`${base}/api/v1/settings/mcp`, {
        headers: { authorization: "Bearer tok-local" },
      });
      expect(mcpList.status).toBe(200);
      const mcpJson = (await mcpList.json()) as {
        body: { discoveredTools: Array<{ description: string }> };
      };
      expect(mcpJson.body.discoveredTools).toHaveLength(1);
      expect(mcpJson.body.discoveredTools[0]?.description).toBe(
        "Line1 EvilLine2",
      );
    } finally {
      globalThis.fetch = realFetch;
    }

    // 3. Oversized JSON payload returns 413 cleanly and destroys oversized request socket
    const tooLarge = await fetch(`${base}/api/v1/settings/memory`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "x".repeat(1_200_000) }),
    });
    expect(tooLarge.status).toBe(413);
  });
});

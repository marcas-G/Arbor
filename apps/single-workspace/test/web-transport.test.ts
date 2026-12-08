import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ViewRequestMap } from "@arbor/api-contracts";
import {
  ExecutionId,
  type FreshnessRequirement,
  Principal,
  parse,
  providerTurnInferenceId,
  type ViewId,
} from "@arbor/domain";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect } from "vitest";
import type { AuthenticatorService } from "../src/transport/auth.js";
import {
  type ConversationProgressHub,
  createConversationProgressHub,
} from "../src/transport/conversation-progress.js";
import { makeTransportCore } from "../src/transport/core.js";
import type { HttpShell } from "../src/transport/http.js";
import { makeHttpShell } from "../src/transport/http.js";
import {
  startWebTransport,
  type WebTransportHandle,
} from "../src/transport/server.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

/** Native browser-style client (Node 24 global) — no transport import in
 * test territory (P12/P13 boundary: transport imports live only under the
 * apps transport source directory). */
type ClientSocket = {
  readonly send: (data: string) => void;
  readonly close: () => void;
  readonly onOpen: (handler: () => void) => void;
  readonly onMessage: (handler: (data: string) => void) => void;
};

const openClient = (port: number): Promise<ClientSocket> =>
  new Promise((resolveClient) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const wrap: ClientSocket = {
      send: (data) => {
        socket.send(data);
      },
      close: () => {
        socket.close();
      },
      onOpen: (handler) => {
        socket.onopen = () => {
          handler();
        };
      },
      onMessage: (handler) => {
        socket.onmessage = (event) => {
          handler(String(event.data));
        };
      },
    };
    socket.onopen = () => {
      resolveClient(wrap);
    };
  });

const fakeViews = {
  query: () =>
    Effect.succeed({
      data: { nodes: [] },
      watermark: 7,
      freshness: "Fresh" as const,
    }),
};

const fakeAuthenticator = {
  authenticate: () => Effect.succeed("user:local" as never),
};

const fakeSubmission = {
  submit: () =>
    Effect.succeed({
      ok: true as const,
      status: 200,
      body: { commandId: "cmd_1", resolution: "Committed" as const },
    }),
};

const core = makeTransportCore({
  views: fakeViews as never,
  authenticator: fakeAuthenticator as never,
  submission: fakeSubmission as never,
});

const http: HttpShell = makeHttpShell(core);
const webSocket = makeWebSocketShell(core);

const fakeSql = {
  unsafe: (query: string) =>
    query.includes("human_messages")
      ? Effect.succeed([{ human_principal: "user:local" }])
      : Effect.succeed([{ watermark: 0 }]),
} as unknown as SqlClient;

let handle: WebTransportHandle;
let dist: string;
let progress: ConversationProgressHub;

beforeAll(async () => {
  dist = mkdtempSync(join(tmpdir(), "arbor-web-e2e-"));
  mkdirSync(join(dist, "assets"));
  writeFileSync(
    join(dist, "index.html"),
    "<!doctype html><title>arbor-e2e</title>",
  );
  writeFileSync(join(dist, "assets", "index-xyz.js"), "export {}");
  progress = createConversationProgressHub();
  handle = await startWebTransport({
    http,
    webSocket,
    authenticator: fakeAuthenticator,
    authenticatorConfigured: true,
    conversationProgress: progress,
    sql: fakeSql,
    projectDirectory: {
      list: () =>
        Effect.succeed([
          {
            projectId: "prj_1" as never,
            name: "Project One",
            lifecycle: "Open" as const,
            rootWorkspaceId: "ws_1" as never,
            revision: 2 as never,
            updatedAt: "t",
            resourceSource: {
              _tag: "Profile",
              resourceProfileRef: "repo-default",
              version: "7",
            },
          },
        ]),
    },
    staticRoot: dist,
    pollIntervalMs: 10_000,
  });
});

afterAll(async () => {
  await handle.close();
  rmSync(dist, { recursive: true, force: true });
});

const base = () => `http://127.0.0.1:${handle.port}`;

describe("web transport server (TR-W1/W2 binding)", () => {
  it.effect(
    "passes the credential-authenticated principal to view composition, never a body actor",
    () =>
      Effect.gen(function* () {
        const principals: Array<string | undefined> = [];
        const authenticatedCore = makeTransportCore({
          views: {
            query: <V extends ViewId>(
              _view: V,
              _request: ViewRequestMap[V],
              _barrier?: FreshnessRequirement,
              principal?: Principal,
            ) => {
              principals.push(
                principal === undefined ? undefined : String(principal),
              );
              return Effect.succeed({
                value: { rows: [] },
                watermark: 0,
                lag: 0,
              });
            },
          } as never,
          authenticator: {
            authenticate: () => Effect.succeed(parse(Principal)("user:local")),
          } as never,
          submission: fakeSubmission as never,
        });
        const authenticatedHttp = makeHttpShell(authenticatedCore);
        const response = yield* authenticatedHttp.handle({
          method: "POST",
          path: "/views/attention",
          authorization: "Bearer trusted-token",
          body: { projectId: "prj_1", actor: "user:attacker" },
        });

        expect(response.ok).toBe(true);
        expect(principals).toEqual(["user:local"]);
      }),
  );

  it("serves the SPA index same-origin at /", async () => {
    const response = await fetch(base());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("arbor-e2e");
  });

  it("serves hashed assets with immutable caching", async () => {
    const response = await fetch(`${base()}/assets/index-xyz.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("immutable");
  });

  it("keeps the frozen API surface: POST /views/:view returns the DTO JSON", async () => {
    const response = await fetch(`${base()}/views/responsibility-tree`, {
      method: "POST",
      body: JSON.stringify({ projectId: "prj_1" }),
    });
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      ok: boolean;
      body: { data: { nodes: unknown[] } };
    };
    expect(payload.ok).toBe(true);
    expect(payload.body.data.nodes).toEqual([]);
  });

  it("keeps the frozen API surface: POST /commands forwards the envelope", async () => {
    const response = await fetch(`${base()}/commands`, {
      method: "POST",
      body: JSON.stringify({
        commandType: "RecordDecision",
        commandId: "cmd_1",
      }),
    });
    const payload = (await response.json()) as {
      ok: boolean;
      body: { resolution: string };
    };
    expect(payload.ok).toBe(true);
    expect(payload.body.resolution).toBe("Committed");
  });

  it("serves the local project directory through its injected read port", async () => {
    const response = await fetch(`${base()}/projects`, {
      headers: { Authorization: "Bearer local" },
    });
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      body: {
        projects: ReadonlyArray<{
          projectId: string;
          name: string;
          lifecycle: string;
          rootWorkspaceId: string;
          revision: number;
          updatedAt: string;
          resourceSource: Readonly<Record<string, unknown>>;
        }>;
      };
    };
    expect(payload.body.projects).toEqual([
      {
        projectId: "prj_1",
        name: "Project One",
        lifecycle: "Open",
        rootWorkspaceId: "ws_1",
        revision: 2,
        updatedAt: "t",
        resourceSource: {
          _tag: "Profile",
          resourceProfileRef: "repo-default",
          version: "7",
        },
      },
    ]);
  });

  it("WS request frames answer with the frozen shell response", async () => {
    const ws = await openClient(handle.port);
    const reply = new Promise<unknown>((resolveReply) => {
      ws.onMessage((data) => {
        resolveReply(JSON.parse(data));
      });
    });
    ws.send(
      JSON.stringify({
        kind: "view",
        token: "local",
        view: "attention",
        request: { projectId: "prj_1" },
      }),
    );
    const payload = (await reply) as { ok: boolean; status: number };
    expect(payload.ok).toBe(true);
    expect(payload.status).toBe(200);
    ws.close();
  });

  it("does not query or retain a socket closed while first-view authentication is pending", async () => {
    let authenticationCalls = 0;
    let viewCalls = 0;
    let signalAuthenticationStarted!: () => void;
    let resolveAuthentication!: (principal: Principal) => void;
    const authenticationStarted = new Promise<void>((resolve) => {
      signalAuthenticationStarted = resolve;
    });
    const authenticationResult = new Promise<Principal>((resolve) => {
      resolveAuthentication = resolve;
    });
    const delayedAuthenticator: AuthenticatorService = {
      authenticate: () => {
        authenticationCalls += 1;
        signalAuthenticationStarted();
        return Effect.promise(() => authenticationResult);
      },
    };
    const delayedCore = makeTransportCore({
      views: {
        query: () => {
          viewCalls += 1;
          return Effect.succeed({
            data: { rows: [] },
            watermark: 9,
            freshness: "Fresh" as const,
          });
        },
      } as never,
      authenticator: delayedAuthenticator,
      submission: fakeSubmission,
    });
    const delayedHandle = await startWebTransport({
      http: makeHttpShell(delayedCore),
      webSocket: makeWebSocketShell(delayedCore),
      authenticator: delayedAuthenticator,
      authenticatorConfigured: true,
      sql: fakeSql,
      projectDirectory: { list: () => Effect.succeed([]) },
      host: "127.0.0.1",
      port: 0,
      pollIntervalMs: 60_000,
    });

    try {
      const socket = new WebSocket(
        `ws://127.0.0.1:${String(delayedHandle.port)}/ws`,
      );
      await new Promise<void>((resolveOpen, rejectOpen) => {
        socket.onopen = () => resolveOpen();
        socket.onerror = () =>
          rejectOpen(new Error("websocket failed to open"));
      });
      const closed = new Promise<void>((resolveClose) => {
        socket.onclose = () => resolveClose();
      });
      const frame = JSON.stringify({
        kind: "view",
        token: "slow-local-token",
        view: "attention",
        request: { projectId: "prj_1" },
      });
      socket.send(frame);
      socket.send(frame);
      await authenticationStarted;
      expect(authenticationCalls).toBe(1);
      expect(viewCalls).toBe(0);
      expect(delayedHandle.webSocketSubscriberCount()).toBe(0);

      socket.close();
      await closed;
      resolveAuthentication(parse(Principal)("user:local"));
      await new Promise((resolveTick) => setTimeout(resolveTick, 0));

      delayedHandle.fanout.publishWatermark(10);
      expect(viewCalls).toBe(0);
      expect(delayedHandle.webSocketSubscriberCount()).toBe(0);
      expect(socket.readyState).toBe(WebSocket.CLOSED);
    } finally {
      await delayedHandle.close();
    }
  });

  it("pushes invalidation frames (view + watermark, no payload) on watermark advance", async () => {
    const ws = await openClient(handle.port);
    const proof = new Promise<unknown>((resolveProof) => {
      ws.onMessage((data) => {
        resolveProof(JSON.parse(data));
      });
    });
    ws.send(
      JSON.stringify({
        kind: "view",
        token: "local",
        view: "attention",
        request: { projectId: "prj_1" },
      }),
    );
    expect(await proof).toMatchObject({ ok: true, status: 200 });
    const frames: unknown[] = [];
    ws.onMessage((data) => {
      frames.push(JSON.parse(data));
    });
    handle.fanout.publishWatermark(9);
    await new Promise((resolveTick) => {
      setTimeout(resolveTick, 150);
    });
    const invalidations = frames.filter(
      (frame) =>
        typeof frame === "object" &&
        frame !== null &&
        (frame as { kind?: string }).kind === "invalidate",
    );
    expect(invalidations.length).toBeGreaterThan(0);
    const allowedKeys = new Set([
      "kind",
      "view",
      "watermark",
      "projectId",
      "workspaceId",
    ]);
    for (const frame of invalidations) {
      expect(frame).toMatchObject({
        kind: "invalidate",
        view: expect.any(String),
        watermark: expect.any(Number),
      });
      for (const key of Object.keys(frame as object)) {
        expect(allowedKeys.has(key)).toBe(true);
      }
    }
    ws.close();
  });

  it("streams authenticated conversation progress without changing transcript DTOs", async () => {
    progress.publish("msg_1", {
      type: "delta",
      executionId: "exe_1",
      providerTurnId: providerTurnInferenceId(
        parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789a1"),
        0,
      ),
      attemptNo: 0,
      text: "hello",
    });
    progress.publish("msg_1", { type: "settled", executionId: "exe_1" });
    const response = await fetch(`${base()}/conversation-progress/msg_1`, {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('"type":"delta"');
    expect(body).toContain('"text":"hello"');
    expect(body).toContain('"type":"settled"');
  });

  it("keeps the SSE listener alive after the GET request has completed", async () => {
    const response = await fetch(`${base()}/conversation-progress/msg_live`, {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(response.status).toBe(200);
    if (response.body === null) {
      throw new Error("expected an SSE response body");
    }

    const reader = response.body.getReader();
    const pendingRead = reader.read();
    progress.publish("msg_live", {
      type: "delta",
      executionId: "exe_live",
      providerTurnId: providerTurnInferenceId(
        parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789a1"),
        0,
      ),
      attemptNo: 0,
      text: "live delta",
    });
    const liveChunk = await pendingRead;
    expect(new TextDecoder().decode(liveChunk.value)).toContain(
      '"text":"live delta"',
    );

    progress.publish("msg_live", { type: "settled", executionId: "exe_live" });
    await reader.read();
  });

  it("rejects startWebTransport cleanly on EADDRINUSE instead of throwing uncaught", async () => {
    await expect(
      startWebTransport({
        host: "127.0.0.1",
        port: handle.port,
        authenticatorConfigured: false,
        projectDirectory: {} as never,
        http: {
          handle: () => Effect.succeed({ ok: true, status: 200 }),
        } as never,
        webSocket: {
          authorizeViewFrame: () => Effect.succeed(null),
          handleAuthorizedViewFrame: () =>
            Effect.succeed({ ok: true, status: 200 }),
          handleFrame: () => Effect.succeed({ ok: true, status: 200 }),
        } as never,
        sql: {
          unsafe: () => Effect.succeed([{ watermark: 0 }]),
        } as never,
      }),
    ).rejects.toThrow(/EADDRINUSE/u);
  });

  it("catches Effect.runPromise rejections in websocket-upgrade without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const failingHandle = await startWebTransport({
      host: "127.0.0.1",
      port: 0,
      authenticatorConfigured: false,
      projectDirectory: {} as never,
      http: {
        handle: () => Effect.succeed({ ok: true, status: 200 }),
      } as never,
      webSocket: {
        authorizeViewFrame: () => Effect.die(new Error("auth boom")),
        handleAuthorizedViewFrame: () => Effect.die(new Error("view boom")),
        handleFrame: () => Effect.die(new Error("frame boom")),
      } as never,
      sql: {
        unsafe: () => Effect.succeed([{ watermark: 0 }]),
      } as never,
    });
    try {
      const ws = await openClient(failingHandle.port);
      const reply = new Promise<string>((resolveReply) => {
        ws.onMessage((data) => resolveReply(data));
      });
      ws.send(JSON.stringify({ kind: "view", view: "inbox" }));
      expect(JSON.parse(await reply)).toMatchObject({
        ok: false,
        status: 500,
        problem: { code: "transport/internal-error" },
      });
      ws.close();
      await new Promise((r) => setTimeout(r, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await failingHandle.close();
    }
  });
});

import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import {
  startWebTransport,
  type WebTransportHandle,
} from "../src/transport/server.js";
import { handleV1Request } from "../src/transport/v1-routes.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

const UUID = "00000000-0000-7000-8000-000000000001";
const WORKSPACE_ID = `ws_${UUID}`;
const WORK_ID = `wrk_${UUID}`;
const PROJECT_ID = `prj_${UUID}`;

const makeStubTransportDeps = () => {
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
      authenticate: (credential: { readonly token: string } | null) =>
        credential?.token === "valid-local-token"
          ? Effect.succeed("user:local" as never)
          : credential?.token === "remote-user-token"
            ? Effect.succeed("user:remote" as never)
            : Effect.succeed(null),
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
  const sql = {
    unsafe: () => Effect.succeed([{ watermark: 1 }]),
  } as unknown as SqlClient;
  const projectDirectory = {
    list: () => Effect.succeed([]),
  } as never;
  return {
    http: makeHttpShell(core),
    webSocket: makeWebSocketShell(core),
    sql,
    projectDirectory,
  };
};

describe("/api/v1/* transport shell", () => {
  let handle: WebTransportHandle;
  let staticRoot: string;

  beforeAll(async () => {
    staticRoot = mkdtempSync(join(tmpdir(), "arbor-v1-routes-"));
    mkdirSync(join(staticRoot, "assets"));
    writeFileSync(
      join(staticRoot, "index.html"),
      "<!doctype html><title>arbor-spa</title>",
    );

    const deps = makeStubTransportDeps();
    handle = await startWebTransport({
      ...deps,
      authenticator: {
        authenticate: (credential) =>
          credential?.token === "valid-local-token"
            ? Effect.succeed("user:local" as never)
            : credential?.token === "remote-user-token"
              ? Effect.succeed("user:remote" as never)
              : Effect.fail({
                  _tag: "AuthenticationRejected",
                  reason: "invalid token",
                } as never),
      },
      authenticatorConfigured: true,
      staticRoot,
      runtimeInfo: {
        product: "Arbor",
        protocolVersion: 1,
        instanceId: "inst-1",
        pid: process.pid,
        processStart: null,
        databaseFingerprint: "a".repeat(64),
        buildId: "v1-test",
      },
      modelSetup: {
        configured: true,
        status: () => ({ configured: true, model: "gpt-4.1" }),
        save: async () => undefined,
        requestRestart: () => undefined,
      },
    });
  });

  afterAll(async () => {
    await handle.close();
    rmSync(staticRoot, { recursive: true, force: true });
  });

  it("enforces browser boundary on /api/v1/* requests", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const crossSite = await fetch(`${base}/api/v1/runtime`, {
      headers: {
        authorization: "Bearer valid-local-token",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({
      ok: false,
      problem: { code: "transport/untrusted-origin" },
    });

    const foreignOrigin = await fetch(`${base}/api/v1/environment`, {
      headers: {
        authorization: "Bearer valid-local-token",
        origin: "https://evil.example",
      },
    });
    expect(foreignOrigin.status).toBe(403);
    expect(await foreignOrigin.json()).toMatchObject({
      ok: false,
      problem: { code: "transport/untrusted-origin" },
    });
  });

  it("enforces local authentication and listener guards on /api/v1/*", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const unauthenticated = await fetch(`${base}/api/v1/runtime`);
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({
      ok: false,
      problem: { code: "auth/unauthenticated" },
    });

    const nonLocal = await fetch(`${base}/api/v1/runtime`, {
      headers: { authorization: "Bearer remote-user-token" },
    });
    expect(nonLocal.status).toBe(403);
    expect(await nonLocal.json()).toMatchObject({
      ok: false,
      problem: { code: "api/forbidden" },
    });

    const deps = makeStubTransportDeps();
    const nonLoopback = await startWebTransport({
      ...deps,
      host: "0.0.0.0",
      authenticator: {
        authenticate: () => Effect.succeed("user:local" as never),
      },
      authenticatorConfigured: true,
    });
    await nonLoopback.close();

    // Non-loopback without authenticatorConfigured throws at startup, whereas
    // explicit test of auth/local-listener-required is also covered when
    // authenticatorConfigured is false and host is non-loopback; verify
    // local-listener check rejects non-loopback configs.
    await expect(
      startWebTransport({
        ...deps,
        host: "0.0.0.0",
        authenticatorConfigured: false,
      }),
    ).rejects.toThrow(/non-loopback listener/i);

    const mockReq = Object.assign(new EventEmitter(), {
      headers: {} as Record<string, string>,
    });
    let writtenStatus = 0;
    let writtenPayload = "";
    const mockRes = {
      writeHead(status: number) {
        writtenStatus = status;
        return this;
      },
      end(chunk?: Buffer) {
        writtenPayload = chunk ? chunk.toString("utf8") : "";
      },
    };
    await handleV1Request(
      mockReq as never,
      mockRes as never,
      "/api/v1/runtime",
      "GET",
      {
        authenticatorConfigured: false,
        host: "0.0.0.0",
      },
    );
    expect(writtenStatus).toBe(503);
    expect(JSON.parse(writtenPayload)).toMatchObject({
      ok: false,
      status: 503,
      problem: { code: "auth/local-listener-required" },
    });
  });

  it("never falls back to static index.html for unknown /api/v1/* routes", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const res = await fetch(`${base}/api/v1/unknown-endpoint`, {
      headers: { authorization: "Bearer valid-local-token" },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as {
      ok: boolean;
      status: number;
      problem: { code: string; category: string };
    };
    expect(body.ok).toBe(false);
    expect(body.status).toBe(404);
    expect(body.problem).toMatchObject({
      code: "transport/not-found",
      category: "not-found",
      correlationId: null,
      retryDisposition: "non-retryable",
    });
  });

  it("validates request payloads with effect/Schema (400) before returning 501 stubs", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = {
      authorization: "Bearer valid-local-token",
      "content-type": "application/json",
    };

    const invalidPermission = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ permissionMode: "GodMode" }),
      },
    );
    expect(invalidPermission.status).toBe(400);
    expect(await invalidPermission.json()).toMatchObject({
      ok: false,
      status: 400,
      problem: {
        code: "transport/invalid-request",
        category: "validation",
        retryDisposition: "non-retryable",
      },
    });

    const validPermission = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ permissionMode: "Ask" }),
      },
    );
    expect(validPermission.status).toBe(501);
    expect(await validPermission.json()).toMatchObject({
      ok: false,
      status: 501,
      problem: {
        code: "transport/not-implemented",
        category: "not-implemented",
        retryDisposition: "non-retryable",
      },
    });

    const invalidModel = await fetch(`${base}/api/v1/settings/models`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocolFamily: "provider-fake",
        modelRef: "m1",
        endpoint: "ftp://bad",
      }),
    });
    expect(invalidModel.status).toBe(400);

    const validModel = await fetch(`${base}/api/v1/settings/models`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        protocolFamily: "openai-responses",
        modelRef: "gpt-4.1",
        endpoint: "https://api.openai.com/v1",
      }),
    });
    expect(validModel.status).toBe(501);

    const invalidSearch = await fetch(`${base}/api/v1/settings/search`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ providerKind: "unknown", enabled: true }),
    });
    expect(invalidSearch.status).toBe(400);

    const validSearch = await fetch(`${base}/api/v1/settings/search`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        providerKind: "tavily",
        endpoint: "https://api.tavily.com/search",
        enabled: true,
      }),
    });
    expect(validSearch.status).toBe(501);

    const invalidPreview = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/preview`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceId: WORKSPACE_ID, port: 99999 }),
      },
    );
    expect(invalidPreview.status).toBe(400);

    const validPreview = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/preview`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceId: WORKSPACE_ID, port: 5173 }),
      },
    );
    expect(validPreview.status).toBe(501);

    const invalidReplacement = await fetch(
      `${base}/api/v1/works/${WORK_ID}/replacement`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          sealedWorkId: WORK_ID,
          confirmFromSealed: false,
        }),
      },
    );
    expect(invalidReplacement.status).toBe(400);

    const validReplacement = await fetch(
      `${base}/api/v1/works/${WORK_ID}/replacement`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          sealedWorkId: WORK_ID,
          confirmFromSealed: true,
        }),
      },
    );
    expect(validReplacement.status).toBe(501);

    const invalidRebind = await fetch(
      `${base}/api/v1/projects/${PROJECT_ID}/rebind`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          directoryPath: "",
          expectedRevision: 0,
          confirmRebind: true,
        }),
      },
    );
    expect(invalidRebind.status).toBe(400);

    const validRebind = await fetch(
      `${base}/api/v1/projects/${PROJECT_ID}/rebind`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          directoryPath: "/home/user/repo",
          expectedRevision: 0,
          confirmRebind: true,
        }),
      },
    );
    expect(validRebind.status).toBe(501);

    for (const [method, path] of [
      ["POST", "/api/v1/environment/recheck"],
      ["GET", `/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`],
      ["GET", `/api/v1/workspaces/${WORKSPACE_ID}/preview`],
      ["DELETE", `/api/v1/workspaces/${WORKSPACE_ID}/preview`],
      ["GET", `/api/v1/works/${WORK_ID}/diff`],
      ["POST", `/api/v1/works/${WORK_ID}/seal`],
      ["GET", "/api/v1/maintenance/backups"],
      ["POST", "/api/v1/maintenance/backups"],
      ["POST", "/api/v1/maintenance/blobs/scan"],
      ["POST", "/api/v1/maintenance/version-check"],
      ["GET", "/api/v1/settings/external-services"],
      ["GET", "/api/v1/settings/git-credentials"],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method, headers });
      expect(res.status).toBe(501);
    }
  });

  it("serves live read-only diagnostics on /api/v1/runtime, /api/v1/environment, and /api/v1/settings/models without secrets", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { authorization: "Bearer valid-local-token" };

    const runtimeRes = await fetch(`${base}/api/v1/runtime`, { headers });
    expect(runtimeRes.status).toBe(200);
    expect(await runtimeRes.json()).toMatchObject({
      ok: true,
      status: 200,
      body: {
        runtime: { product: "Arbor", protocolVersion: 1 },
        modelSetup: { configured: true, model: "gpt-4.1" },
      },
    });

    const envRes = await fetch(`${base}/api/v1/environment`, { headers });
    expect(envRes.status).toBe(200);
    expect(await envRes.json()).toMatchObject({
      ok: true,
      status: 200,
      body: {
        platform: process.platform,
        processExecutionMode: expect.stringMatching(
          /^(Disabled|NativeOsSupportedOnly)$/,
        ),
      },
    });

    const modelsRes = await fetch(`${base}/api/v1/settings/models`, {
      headers,
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      ok: boolean;
      body: { configured: boolean; deployments: ReadonlyArray<unknown> };
    };
    expect(modelsJson.ok).toBe(true);
    expect(modelsJson.body.configured).toBe(true);
    expect(JSON.stringify(modelsJson)).not.toContain("apiKey");
  });

  it("gates operational /api/v1/* routes behind 503 when modelSetup.configured === false while keeping diagnostics accessible", async () => {
    const deps = makeStubTransportDeps();
    const unconfigured = await startWebTransport({
      ...deps,
      authenticatorConfigured: false,
      runtimeInfo: {
        product: "Arbor",
        protocolVersion: 1,
        instanceId: "inst-2",
        pid: process.pid,
        processStart: null,
        databaseFingerprint: "b".repeat(64),
        buildId: null,
      },
      modelSetup: {
        configured: false,
        status: () => ({ configured: false, model: null }),
        save: async () => undefined,
        requestRestart: () => undefined,
      },
    });
    try {
      const base = `http://127.0.0.1:${unconfigured.port}`;
      const diagRuntime = await fetch(`${base}/api/v1/runtime`);
      expect(diagRuntime.status).toBe(200);
      expect(await diagRuntime.json()).toMatchObject({
        ok: true,
        body: { modelSetup: { configured: false, model: null } },
      });

      const diagEnv = await fetch(`${base}/api/v1/environment`);
      expect(diagEnv.status).toBe(200);

      const diagModels = await fetch(`${base}/api/v1/settings/models`);
      expect(diagModels.status).toBe(200);
      expect(await diagModels.json()).toMatchObject({
        ok: true,
        body: { configured: false, deployments: [] },
      });

      const blockedOp = await fetch(
        `${base}/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ permissionMode: "Ask" }),
        },
      );
      expect(blockedOp.status).toBe(503);
      expect(await blockedOp.json()).toMatchObject({
        ok: false,
        problem: { code: "model/configuration-required" },
      });
    } finally {
      await unconfigured.close();
    }
  });

  it("enforces auth before 503 setup gate, rejects malformed percent-encoding with 400, and avoids host config fallback when unconfigured", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const badEncoding = await fetch(
      `${base}/api/v1/workspaces/%E0%A4%A/preview`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer valid-local-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ port: 5173 }),
      },
    );
    expect(badEncoding.status).toBe(400);
    expect(await badEncoding.json()).toMatchObject({
      ok: false,
      status: 400,
      problem: {
        code: "transport/invalid-request",
        category: "validation",
      },
    });

    const prevHome = process.env.HOME;
    const prevConfig = process.env.ARBOR_CONFIG;
    const fakeHome = mkdtempSync(join(tmpdir(), "arbor-v1-env-home-"));
    mkdirSync(join(fakeHome, ".config", "arbor"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".config", "arbor", "arbor.config.json"),
      JSON.stringify({
        version: 1,
        processExecutionMode: "NativeOsSupportedOnly",
        provider: {
          deploymentId: "host-leak",
          protocolFamily: "openai-responses",
          modelRef: "gpt-4.1",
          endpoint: "https://api.openai.com/v1",
          secret: { kind: "inline", value: "sk-host-leak" },
        },
      }),
    );

    const deps = makeStubTransportDeps();
    const gatedAuthUnconfigured = await startWebTransport({
      ...deps,
      authenticator: {
        authenticate: (credential) =>
          credential?.token === "valid-local-token"
            ? Effect.succeed("user:local" as never)
            : Effect.fail({
                _tag: "AuthenticationRejected",
                reason: "invalid token",
              } as never),
      },
      authenticatorConfigured: true,
      modelSetup: {
        configured: false,
        status: () => ({ configured: false, model: null }),
        save: async () => undefined,
        requestRestart: () => undefined,
      },
    });
    try {
      process.env.HOME = fakeHome;
      delete process.env.ARBOR_CONFIG;

      const gatedBase = `http://127.0.0.1:${gatedAuthUnconfigured.port}`;
      const unauthOp = await fetch(
        `${gatedBase}/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ permissionMode: "Ask" }),
        },
      );
      expect(unauthOp.status).toBe(401);
      expect(await unauthOp.json()).toMatchObject({
        ok: false,
        problem: { code: "auth/unauthenticated" },
      });

      const authOp = await fetch(
        `${gatedBase}/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`,
        {
          method: "PUT",
          headers: {
            authorization: "Bearer valid-local-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ permissionMode: "Ask" }),
        },
      );
      expect(authOp.status).toBe(503);
      expect(await authOp.json()).toMatchObject({
        ok: false,
        problem: { code: "model/configuration-required" },
      });

      const envRes = await fetch(`${gatedBase}/api/v1/environment`, {
        headers: { authorization: "Bearer valid-local-token" },
      });
      expect(envRes.status).toBe(200);
      expect(await envRes.json()).toMatchObject({
        ok: true,
        status: 200,
        body: {
          processExecutionMode: "Disabled",
        },
      });
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
      if (prevConfig === undefined) {
        delete process.env.ARBOR_CONFIG;
      } else {
        process.env.ARBOR_CONFIG = prevConfig;
      }
      await gatedAuthUnconfigured.close();
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

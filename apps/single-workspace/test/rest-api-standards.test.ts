import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeExternalServiceSettings } from "../src/settings/external-service-settings.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import {
  startWebTransport,
  type WebTransportHandle,
} from "../src/transport/server.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

const WORKSPACE_ID = "ws_00000000-0000-7000-8000-000000000091";
const PROJECT_ID = "prj_00000000-0000-7000-8000-000000000091";

describe("REST API & HTTP transport standards", () => {
  let handle: WebTransportHandle;
  let tempDir: string;
  let wsRoot: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "arbor-rest-standards-"));
    wsRoot = join(tempDir, "workspace");
    mkdirSync(join(wsRoot, "src"), { recursive: true });
    writeFileSync(join(wsRoot, "src", "index.ts"), "export const x = 1;\n");

    const externalServiceSettings = makeExternalServiceSettings({
      configPath: join(tempDir, "arbor.config.json"),
    });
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
          credential?.token === "tok-local"
            ? Effect.succeed("user:local" as never)
            : credential?.token === "tok-remote"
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
      unsafe: (query: string) => {
        if (query.includes("resource_boundary")) {
          return Effect.succeed([
            {
              workspace_id: WORKSPACE_ID,
              name: "root",
              parent_workspace_id: null,
              resource_boundary: JSON.stringify({
                addresses: [{ _tag: "FileTree", path: wsRoot }],
              }),
              root_resource_boundary: JSON.stringify({
                addresses: [{ _tag: "FileTree", path: wsRoot }],
              }),
            },
          ]);
        }
        if (query.includes("SELECT project_id FROM workspaces")) {
          return Effect.succeed([{ project_id: PROJECT_ID }]);
        }
        if (query.includes("FROM domain_events")) {
          return Effect.succeed([{ watermark: 1 }]);
        }
        return Effect.succeed([]);
      },
    } as unknown as SqlClient;

    handle = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator: {
        authenticate: (credential) =>
          credential?.token === "tok-local"
            ? Effect.succeed("user:local" as never)
            : credential?.token === "tok-remote"
              ? Effect.succeed("user:remote" as never)
              : Effect.fail({
                  _tag: "AuthenticationRejected",
                  reason: "bad token",
                } as never),
      },
      authenticatorConfigured: true,
      host: "127.0.0.1",
      port: 0,
      databaseFile: join(tempDir, "arbor.db"),
      sql,
      externalServiceSettings,
      projectDirectory: { list: () => Effect.succeed([]) } as never,
    });
  });

  afterAll(async () => {
    await handle?.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const authHeaders = {
    authorization: "Bearer tok-local",
    "content-type": "application/json",
  };

  it("enforces authentication on legacy /host-workspace/* and /host-config/* routes", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const unauth = await fetch(
      `${base}/host-workspace/files/tree?workspaceId=${WORKSPACE_ID}`,
    );
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toMatchObject({
      ok: false,
      status: 401,
      problem: {
        code: "auth/unauthenticated",
        category: "unauthenticated",
        retryDisposition: "non-retryable",
      },
    });

    const remote = await fetch(
      `${base}/host-workspace/files/tree?workspaceId=${WORKSPACE_ID}`,
      { headers: { authorization: "Bearer tok-remote" } },
    );
    expect(remote.status).toBe(403);
    expect(await remote.json()).toMatchObject({
      ok: false,
      status: 403,
      problem: { code: "api/forbidden", category: "forbidden" },
    });
  });

  it("sets baseline security headers and legacy Deprecation/Link headers", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const v1Res = await fetch(`${base}/api/v1/runtime`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(v1Res.status).toBe(200);
    expect(v1Res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(v1Res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(v1Res.headers.get("x-frame-options")).toBe("DENY");
    expect(v1Res.headers.get("cache-control")).toBe("no-store");
    expect(v1Res.headers.get("deprecation")).toBeNull();

    const legacyRes = await fetch(`${base}/host-config/models`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.headers.get("deprecation")).toBe("true");
    expect(legacyRes.headers.get("link")).toBe(
      '</api/v1/settings/models>; rel="successor-version"',
    );
    expect(legacyRes.headers.get("x-content-type-options")).toBe("nosniff");

    const legacyWsRes = await fetch(
      `${base}/host-workspace/files/tree?workspaceId=${WORKSPACE_ID}`,
      { headers: { authorization: "Bearer tok-local" } },
    );
    expect(legacyWsRes.status).toBe(200);
    expect(legacyWsRes.headers.get("deprecation")).toBe("true");
    expect(legacyWsRes.headers.get("link")).toBe(
      '</api/v1/workspaces/{workspaceId}/files/tree>; rel="successor-version"',
    );
  });

  it("returns 405 with RFC 9110 Allow headers and canonical Problem on wrong verbs", async () => {
    const base = `http://127.0.0.1:${handle.port}`;

    const wrongRuntime = await fetch(`${base}/api/v1/runtime`, {
      method: "DELETE",
      headers: { authorization: "Bearer tok-local" },
    });
    expect(wrongRuntime.status).toBe(405);
    expect(wrongRuntime.headers.get("allow")).toBe("GET");
    expect(await wrongRuntime.json()).toMatchObject({
      ok: false,
      status: 405,
      problem: {
        code: "transport/method-not-allowed",
        category: "method-not-allowed",
        retryDisposition: "non-retryable",
        safeDetails: { allowedMethods: ["GET"] },
      },
    });

    const wrongTerminal = await fetch(`${base}/host-workspace/terminal`, {
      method: "GET",
      headers: { authorization: "Bearer tok-local" },
    });
    expect(wrongTerminal.status).toBe(405);
    expect(wrongTerminal.headers.get("allow")).toBe("POST");

    const wrongOllama = await fetch(`${base}/api/v1/settings/ollama`, {
      method: "DELETE",
      headers: { authorization: "Bearer tok-local" },
    });
    expect(wrongOllama.status).toBe(405);
    expect(wrongOllama.headers.get("allow")).toBe("GET");
  });

  it("rejects explicit non-JSON Content-Type with 415 Unsupported Media Type", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const res = await fetch(`${base}/api/v1/settings/finops`, {
      method: "PUT",
      headers: {
        authorization: "Bearer tok-local",
        "content-type": "text/plain",
      },
      body: "not json",
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toMatchObject({
      ok: false,
      status: 415,
      problem: {
        code: "transport/unsupported-media-type",
        category: "unsupported-media-type",
        retryDisposition: "non-retryable",
      },
    });
  });

  it("supports RESTful CRUD verbs, 201 Location, GET query params, and canonical 404 Problems", async () => {
    const base = `http://127.0.0.1:${handle.port}`;

    // Models: POST 201 + Location header + GET /models/:id + 404 on missing id
    const createModel = await fetch(`${base}/api/v1/settings/models`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deploymentId: "dep-rest",
        protocolFamily: "openai-responses",
        modelRef: "gpt-5",
        endpoint: "https://api.openai.com/v1",
      }),
    });
    expect(createModel.status).toBe(201);
    expect(createModel.headers.get("location")).toBe(
      "/api/v1/settings/models/dep-rest",
    );
    const getModel = await fetch(`${base}/api/v1/settings/models/dep-rest`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(getModel.status).toBe(200);
    expect(await getModel.json()).toMatchObject({
      ok: true,
      body: { deploymentId: "dep-rest" },
    });
    const missingModel = await fetch(`${base}/api/v1/settings/models/missing`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(missingModel.status).toBe(404);
    expect(await missingModel.json()).toMatchObject({
      ok: false,
      status: 404,
      problem: { code: "settings/model-not-found", category: "not-found" },
    });

    // MCP: PUT /mcp/:id + GET /mcp/:id + DELETE /mcp/:id
    const putMcp = await fetch(`${base}/api/v1/settings/mcp/github`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        name: "GitHub MCP",
        transport: "streamable-http",
        url: "https://mcp.example.com",
        enabled: true,
        scope: "global",
      }),
    });
    expect(putMcp.status).toBe(200);
    const getMcp = await fetch(`${base}/api/v1/settings/mcp/github`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(getMcp.status).toBe(200);
    expect(await getMcp.json()).toMatchObject({
      ok: true,
      body: { server: { id: "github", name: "GitHub MCP" } },
    });
    const delMcp = await fetch(`${base}/api/v1/settings/mcp/github`, {
      method: "DELETE",
      headers: { authorization: "Bearer tok-local" },
    });
    expect(delMcp.status).toBe(200);
    const missingMcp = await fetch(`${base}/api/v1/settings/mcp/github`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(missingMcp.status).toBe(404);

    // FinOps, Notifications, Routing, Hooks via PUT
    const putFinops = await fetch(`${base}/api/v1/settings/finops`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        maxWorkCostUsd: 50,
        maxDailyCostUsd: 10,
        maxWorkTokens: 100000,
        warningRatio: 0.75,
      }),
    });
    expect(putFinops.status).toBe(200);

    const putNotif = await fetch(`${base}/api/v1/settings/notifications`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        browserNotificationsEnabled: true,
        tabBadgeEnabled: true,
        soundEnabled: false,
        webhookEvents: ["ActionRequired"],
      }),
    });
    expect(putNotif.status).toBe(200);

    const putRouting = await fetch(`${base}/api/v1/settings/routing`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ ollamaBaseUrl: "http://127.0.0.1:11434" }),
    });
    expect(putRouting.status).toBe(200);

    const putHooks = await fetch(`${base}/api/v1/settings/hooks`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ hooks: [] }),
    });
    expect(putHooks.status).toBe(200);

    // Memory & Schedules item PUT + DELETE
    const putMem = await fetch(`${base}/api/v1/settings/memory/mem-1`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ title: "Rule", content: "Always check types." }),
    });
    expect(putMem.status).toBe(200);
    const delMem = await fetch(`${base}/api/v1/settings/memory/mem-1`, {
      method: "DELETE",
      headers: { authorization: "Bearer tok-local" },
    });
    expect(delMem.status).toBe(200);

    const putSched = await fetch(`${base}/api/v1/settings/schedules/sched-1`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        name: "Nightly",
        workspaceId: WORKSPACE_ID,
        cronExpression: "0 0 * * *",
        prompt: "Run nightly summary",
      }),
    });
    expect(putSched.status).toBe(200);
    const delSched = await fetch(`${base}/api/v1/settings/schedules/sched-1`, {
      method: "DELETE",
      headers: { authorization: "Bearer tok-local" },
    });
    expect(delSched.status).toBe(200);

    // GET query-param routes
    const pluginsGet = await fetch(
      `${base}/api/v1/settings/plugins?workspaceId=${WORKSPACE_ID}`,
      { headers: { authorization: "Bearer tok-local" } },
    );
    expect(pluginsGet.status).toBe(200);

    const searchGet = await fetch(`${base}/api/v1/global-search?q=index`, {
      headers: { authorization: "Bearer tok-local" },
    });
    expect(searchGet.status).toBe(200);

    const codeIntelGet = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/code-intelligence?q=index`,
      { headers: { authorization: "Bearer tok-local" } },
    );
    expect(codeIntelGet.status).toBe(200);

    const bgGet = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/background-processes`,
      { headers: { authorization: "Bearer tok-local" } },
    );
    expect(bgGet.status).toBe(200);

    const bgDelItem = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/background-processes/proc_none`,
      {
        method: "DELETE",
        headers: { authorization: "Bearer tok-local" },
      },
    );
    expect(bgDelItem.status).toBe(200);

    // PUT files/write + clarifications/:requestId/answer
    const putFile = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/files/write`,
      {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          path: "src/rest.txt",
          content: "rest write ok",
        }),
      },
    );
    expect(putFile.status).toBe(200);
    expect(readFileSync(join(wsRoot, "src", "rest.txt"), "utf8")).toBe(
      "rest write ok",
    );

    const createClar = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/clarifications`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          questions: [
            {
              id: "q1",
              question: "Which format?",
              options: [{ label: "JSON" }],
              multiSelect: false,
            },
          ],
        }),
      },
    );
    expect(createClar.status).toBe(200);
    const clarJson = (await createClar.json()) as {
      body: { requestId: string };
    };
    const answerClar = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/clarifications/${clarJson.body.requestId}/answer`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ answers: { q1: ["JSON"] } }),
      },
    );
    expect(answerClar.status).toBe(200);
  });

  it("enforces HEAD, 405-before-415, 503 on GET /projects for non-local principal, 413 oversized payload, RESTful 201 memory, MCP SSRF, workspaceId consistency, and files/write symlink guard", async () => {
    const base = `http://127.0.0.1:${handle.port}`;

    // HEAD /api/v1/runtime returns 200 with empty body and matching headers
    const headRes = await fetch(`${base}/api/v1/runtime`, {
      method: "HEAD",
      headers: { authorization: "Bearer tok-local" },
    });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");
    expect(Number(headRes.headers.get("content-length"))).toBeGreaterThan(0);

    // 405 before 415 on wrong method even with text/plain Content-Type
    const methodFirst = await fetch(`${base}/api/v1/runtime`, {
      method: "POST",
      headers: {
        authorization: "Bearer tok-local",
        "content-type": "text/plain",
      },
      body: "plain",
    });
    expect(methodFirst.status).toBe(405);
    expect(methodFirst.headers.get("allow")).toBe("GET");

    // 503 preserved on GET /projects for non-local principal
    const nonLocalProjects = await fetch(`${base}/projects`, {
      headers: { authorization: "Bearer tok-remote" },
    });
    expect(nonLocalProjects.status).toBe(503);

    // MCP SSRF rejected (private/metadata IP blocked even on https:// or metadata URL)
    for (const badUrl of [
      "http://169.254.169.254/latest/meta-data",
      "https://169.254.169.254/mcp",
    ]) {
      const ssrfRes = await fetch(`${base}/api/v1/settings/mcp/bad-srv`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          name: "Bad",
          transport: "streamable-http",
          url: badUrl,
          enabled: true,
          scope: "global",
        }),
      });
      expect(ssrfRes.status).toBe(400);
    }

    // :workspaceId path-vs-body mismatch rejected with 400
    const OTHER_WS = "ws_00000000-0000-7000-8000-000000000099";
    for (const subPath of [
      "code-intelligence",
      "background-processes",
      "terminal",
    ]) {
      const mismatchRes = await fetch(
        `${base}/api/v1/workspaces/${WORKSPACE_ID}/${subPath}`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            workspaceId: OTHER_WS,
            command: "echo hi",
          }),
        },
      );
      expect(mismatchRes.status).toBe(400);
    }

    // Symlink escape guard on files/write
    symlinkSync(join(tempDir, "outside.txt"), join(wsRoot, "src", "link.txt"));
    const symlinkWrite = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/files/write`,
      {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ path: "src/link.txt", content: "pwned" }),
      },
    );
    expect(symlinkWrite.status).toBe(403);

    // RESTful POST /api/v1/settings/memory -> 201 Created + Location
    const createMem = await fetch(`${base}/api/v1/settings/memory`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        category: "convention",
        title: "Strict REST",
        content: "Use 201 Location on creation.",
      }),
    });
    expect(createMem.status).toBe(201);
    const createdLocation = createMem.headers.get("location");
    expect(createdLocation).toMatch(/^\/api\/v1\/settings\/memory\/mem_/u);

    // Oversized body > 1 MiB -> 413 Payload Too Large
    const tooLarge = await fetch(`${base}/api/v1/settings/memory`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        content: "x".repeat(1_200_000),
      }),
    });
    expect(tooLarge.status).toBe(413);
  });
});

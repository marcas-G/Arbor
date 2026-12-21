import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, vi } from "vitest";
import { productionSingleWorkspaceConfig } from "../src/main/config.js";
import {
  LOCAL_PRINCIPAL,
  makeBasicAuthenticator,
  makeStaticAuthenticator,
} from "../src/transport/auth.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import { startWebTransport } from "../src/transport/server.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

const tempDirs: string[] = [];

const makeTmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const extractSessionCookie = (response: Response): string => {
  const raw = response.headers.get("set-cookie") ?? "";
  expect(raw).toContain("arbor_session=");
  expect(raw).toContain("HttpOnly");
  expect(raw).toContain("SameSite=Strict");
  expect(raw).toContain("Path=/");
  return raw.split(";")[0] ?? "";
};

const makeHarness = async (options?: {
  readonly host?: string;
  readonly modelConfigured?: boolean;
  readonly password?: string;
}) => {
  const validToken = "a".repeat(64);
  const wrongToken = "f".repeat(64);
  const authenticator =
    options?.password !== undefined
      ? makeBasicAuthenticator({
          username: "arbor",
          password: options.password,
        })
      : makeStaticAuthenticator({
          [validToken]: LOCAL_PRINCIPAL as never,
          ["b".repeat(64)]: "user:other" as never,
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
    authenticator,
    submission: {
      submit: () =>
        Effect.succeed({
          ok: true as const,
          status: 200,
          body: { commandId: "cmd_1", resolution: "Committed" as const },
        }),
    } as never,
  });
  let savedSetup = false;
  const transport = await startWebTransport({
    http: makeHttpShell(core),
    webSocket: makeWebSocketShell(core),
    authenticator,
    authenticatorConfigured: true,
    sql: { unsafe: () => Effect.succeed([]) } as unknown as SqlClient,
    projectDirectory: { list: () => Effect.succeed([]) },
    modelSetup: {
      configured: options?.modelConfigured ?? true,
      status: () => ({
        configured: options?.modelConfigured ?? true,
        model: null,
      }),
      save: async () => {
        savedSetup = true;
      },
      requestRestart: () => {},
    },
    host: options?.host ?? "127.0.0.1",
    port: 0,
  });
  return {
    transport,
    validToken,
    wrongToken,
    wasSetupSaved: () => savedSetup,
  };
};

describe("DRP-6: HttpOnly session cookie, Basic password & ARBOR_AUTH_TOKENS governance", () => {
  it("exchanges token for HttpOnly cookie, survives F5 reloads & Bearer local, preserves 401 on wrong explicit header, and revokes on logout", async () => {
    const { transport, validToken, wrongToken } = await makeHarness();
    const baseUrl = `http://127.0.0.1:${transport.port}`;
    try {
      const badExchange = await fetch(`${baseUrl}/auth/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: wrongToken }),
      });
      expect(badExchange.status).toBe(401);
      expect(badExchange.headers.get("set-cookie")).toBeNull();

      const unauthView = await fetch(`${baseUrl}/views/responsibility-tree`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: "prj_1" }),
      });
      expect(unauthView.status).toBe(401);

      const goodExchange = await fetch(`${baseUrl}/auth/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: validToken }),
      });
      expect(goodExchange.status).toBe(200);
      const cookie = extractSessionCookie(goodExchange);

      const reloadProjects = await fetch(`${baseUrl}/projects`, {
        headers: { Cookie: cookie },
      });
      expect(reloadProjects.status).toBe(200);

      const reloadViewWithLocalPlaceholder = await fetch(
        `${baseUrl}/views/responsibility-tree`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer local",
            Cookie: cookie,
          },
          body: JSON.stringify({ projectId: "prj_1" }),
        },
      );
      expect(reloadViewWithLocalPlaceholder.status).toBe(200);

      const explicitWrongToken = await fetch(`${baseUrl}/projects`, {
        headers: {
          Authorization: `Bearer ${wrongToken}`,
          Cookie: cookie,
        },
      });
      expect(explicitWrongToken.status).toBe(401);

      const execFileAsync = promisify(execFile);
      const { stdout: wsStdout } = await execFileAsync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import Ws from "ws";
const ws = new Ws(${JSON.stringify(`ws://127.0.0.1:${transport.port}/ws`)}, { headers: { Cookie: ${JSON.stringify(cookie)} } });
ws.on("error", (err) => { console.error(err); process.exit(1); });
ws.on("open", () => {
  ws.send(JSON.stringify({ kind: "view", token: "local", view: "responsibility-tree", request: { projectId: "prj_1" } }));
});
ws.on("message", (raw) => {
  process.stdout.write(raw.toString());
  ws.close();
});`,
        ],
        { cwd: join(import.meta.dirname, ".."), timeout: 10_000 },
      );
      const wsReply = JSON.parse(wsStdout) as Record<string, unknown>;
      expect(wsReply.ok).toBe(true);
      expect(wsReply.status).toBe(200);

      const logout = await fetch(`${baseUrl}/auth/logout`, {
        method: "POST",
        headers: { Cookie: cookie },
      });
      expect(logout.status).toBe(200);
      expect(logout.headers.get("set-cookie") ?? "").toContain("Max-Age=0");

      const afterLogout = await fetch(`${baseUrl}/projects`, {
        headers: { Cookie: cookie },
      });
      expect(afterLogout.status).toBe(401);
    } finally {
      await transport.close();
    }
  });

  it("authenticates plain ARBOR_SERVER_PASSWORD and Basic headers via /auth/exchange and allows authenticated loopback POST /model-setup", async () => {
    const { transport, wasSetupSaved } = await makeHarness({
      host: "127.0.0.1",
      modelConfigured: false,
      password: "secret-gate-password",
    });
    const baseUrl = `http://127.0.0.1:${transport.port}`;
    try {
      const badPass = await fetch(`${baseUrl}/auth/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "wrong-pass" }),
      });
      expect(badPass.status).toBe(401);

      const plainExchange = await fetch(`${baseUrl}/auth/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "secret-gate-password" }),
      });
      expect(plainExchange.status).toBe(200);
      const cookie = extractSessionCookie(plainExchange);

      const setupRes = await fetch(`${baseUrl}/model-setup`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Cookie: cookie,
        },
        body: JSON.stringify({ protocol: "openai-responses" }),
      });
      expect(setupRes.status).toBe(200);
      expect(wasSetupSaved()).toBe(true);
    } finally {
      await transport.close();
    }
  });

  it("populates governance.authenticatedHumans from ARBOR_AUTH_TOKENS unique user principals", () => {
    const dir = makeTmp("arbor-drp6-auth-tokens-");
    vi.stubEnv("ARBOR_DATA_DIR", dir);
    vi.stubEnv("ARBOR_DB", "");
    vi.stubEnv("ARBOR_SERVER_PASSWORD", "");
    vi.stubEnv(
      "ARBOR_AUTH_TOKENS",
      "tok1=user:alice,tok2=user:bob,tok3=user:alice,tok4=agent:worker",
    );
    const cfg = productionSingleWorkspaceConfig();
    expect(cfg.authenticator).toBeDefined();
    expect(cfg.governance).toEqual({
      authenticatedHumans: ["user:alice", "user:bob"],
      directParentOf: [],
    });
  });
});

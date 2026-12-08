import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  mkdtempSync,
  openSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, vi } from "vitest";
import { productionSingleWorkspaceConfig } from "../src/main/config.js";
import {
  issueEphemeralDaemonToken,
  readDaemonTokenFile,
} from "../src/main/daemon-token.js";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import { startWebTransport } from "../src/transport/server.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

describe("DRP-2: Ephemeral daemon.token & authenticated loopback model-setup", () => {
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

  it("issues 0600 64-hex daemon.token, rejects overly permissive mode, and cleans up only matching token", () => {
    const dataDir = makeTmp("arbor-drp2-tok-");
    const dbFile = join(dataDir, "arbor.db");
    const tokenPath = join(dataDir, "daemon.token");

    const issued = issueEphemeralDaemonToken(dbFile);
    expect(issued.token).toMatch(/^[a-f0-9]{64}$/u);
    expect(issued.tokenPath).toBe(tokenPath);
    const readFd = openSync(
      tokenPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      expect(fstatSync(readFd).mode & 0o777).toBe(0o600);
      // Overly permissive permissions fail closed
      fchmodSync(readFd, 0o644);
    } finally {
      closeSync(readFd);
    }
    expect(readDaemonTokenFile(dataDir)).toBeNull();

    // Simulate newer instance atomically replacing daemon.token -> cleanup preserves newer token
    const newerToken = "b".repeat(64);
    unlinkSync(tokenPath);
    writeFileSync(tokenPath, `${newerToken}\n`, { flag: "wx", mode: 0o600 });
    issued.cleanup();
    expect(existsSync(tokenPath)).toBe(true);
    expect(readDaemonTokenFile(dataDir)).toBe(newerToken);

    // Cleanup with matching token deletes the file
    const matching = issueEphemeralDaemonToken(dbFile, newerToken);
    matching.cleanup();
    expect(existsSync(tokenPath)).toBe(false);
  });

  it("authenticates loopback POST /model-setup for user:local when authenticatorConfigured is true", async () => {
    const authenticator = makeStaticAuthenticator({
      ["a".repeat(64)]: "user:local" as never,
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
      submission: { submit: () => Effect.void } as never,
    });
    let saved = false;
    let restarted = false;
    const transport = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator,
      authenticatorConfigured: true,
      sql: { unsafe: () => Effect.succeed([]) } as unknown as SqlClient,
      projectDirectory: { list: () => Effect.succeed([]) },
      modelSetup: {
        configured: false,
        status: () => ({ configured: false, model: null }),
        save: async () => {
          saved = true;
        },
        requestRestart: () => {
          restarted = true;
        },
      },
      host: "127.0.0.1",
      port: 0,
    });

    try {
      const setupUrl = `http://127.0.0.1:${transport.port}/model-setup`;
      expect((await fetch(setupUrl)).status).toBe(200);

      // Missing bearer token -> 401
      const noAuth = await fetch(setupUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ protocol: "openai" }),
      });
      expect(noAuth.status).toBe(401);

      // Non-local principal -> 403
      const nonLocal = await fetch(setupUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${"b".repeat(64)}`,
        },
        body: JSON.stringify({ protocol: "openai" }),
      });
      expect(nonLocal.status).toBe(403);

      // Authenticated user:local -> 200
      const ok = await fetch(setupUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${"a".repeat(64)}`,
        },
        body: JSON.stringify({ protocol: "openai" }),
      });
      expect(ok.status).toBe(200);
      expect(saved).toBe(true);
      expect(restarted).toBe(true);
    } finally {
      await transport.close();
    }
  });

  it("populates single-user governance membership when ARBOR_SERVER_PASSWORD is configured", () => {
    const dir = makeTmp("arbor-drp2-basic-");
    vi.stubEnv("ARBOR_DATA_DIR", dir);
    vi.stubEnv("ARBOR_DB", "");
    vi.stubEnv("ARBOR_SERVER_PASSWORD", "test-secret-pass");
    const cfg = productionSingleWorkspaceConfig();
    expect(cfg.authenticator).toBeDefined();
    expect(cfg.governance).toEqual({
      authenticatedHumans: ["user:local"],
      directParentOf: [],
    });
  });
});

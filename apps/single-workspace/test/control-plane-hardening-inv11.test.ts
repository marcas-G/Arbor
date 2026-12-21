import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Principal, parse } from "@arbor/domain";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectProductionBundleRoot,
  evaluateControlPlaneStartupSecurity,
} from "../src/main/startup-security.js";
import { makeProjectResourceProfilePort } from "../src/settings/project-resource-profiles.js";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { startWebTransport } from "../src/transport/server.js";
import { handleV1Request } from "../src/transport/v1-routes.js";

const dirs: string[] = [];
const makeTmp = (prefix = "arbor-inv11-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("INV-11 control-plane production auth guard & strict loopback listener (#433)", () => {
  it("refuses ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 in production bundles even if test env vars are spoofed", () => {
    const bundleRoot = makeTmp("arbor-prod-bundle-");
    const entryPath = join(
      bundleRoot,
      "apps",
      "single-workspace",
      "dist",
      "main.js",
    );
    mkdirSync(join(bundleRoot, "apps", "single-workspace", "dist"), {
      recursive: true,
    });
    writeFileSync(join(bundleRoot, "RELEASE_MANIFEST.json"), "{}");
    writeFileSync(entryPath, "// bundle main\n");

    expect(detectProductionBundleRoot(entryPath)).toBe(bundleRoot);

    const spoofedTestEnv = evaluateControlPlaneStartupSecurity({
      entryFilePath: entryPath,
      env: {
        ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "1",
        ARBOR_TEST_HARNESS: "1",
        NODE_ENV: "test",
        VITEST: "true",
      },
    });
    expect(spoofedTestEnv.ok).toBe(false);
    if (!spoofedTestEnv.ok) {
      expect(spoofedTestEnv.code).toBe(
        "UNAUTHENTICATED_LOOPBACK_FORBIDDEN_IN_PRODUCTION",
      );
      expect(spoofedTestEnv.exitCode).toBe(2);
    }

    const normalBundleStart = evaluateControlPlaneStartupSecurity({
      entryFilePath: entryPath,
      env: {},
    });
    expect(normalBundleStart).toEqual({
      ok: true,
      allowUnauthenticatedLoopback: false,
      isProductionBundle: true,
    });
  });

  it("distinguishes explicit test builds from non-test source runs for ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1", () => {
    const sourceRoot = makeTmp("arbor-src-root-");
    const entryPath = join(
      sourceRoot,
      "apps",
      "single-workspace",
      "dist",
      "main.js",
    );
    mkdirSync(join(sourceRoot, "apps", "single-workspace", "dist"), {
      recursive: true,
    });
    writeFileSync(entryPath, "// source main\n");

    // Non-test run outside test harness -> rejected fail-closed
    const plainRun = evaluateControlPlaneStartupSecurity({
      entryFilePath: entryPath,
      env: { ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "1" },
    });
    expect(plainRun.ok).toBe(false);
    if (!plainRun.ok) {
      expect(plainRun.code).toBe(
        "UNAUTHENTICATED_LOOPBACK_REQUIRES_TEST_BUILD",
      );
    }

    // NODE_ENV=production -> rejected fail-closed
    const prodEnvRun = evaluateControlPlaneStartupSecurity({
      entryFilePath: entryPath,
      env: {
        ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "1",
        NODE_ENV: "production",
        ARBOR_TEST_HARNESS: "1",
      },
    });
    expect(prodEnvRun.ok).toBe(false);
    if (!prodEnvRun.ok) {
      expect(prodEnvRun.code).toBe(
        "UNAUTHENTICATED_LOOPBACK_FORBIDDEN_IN_PRODUCTION",
      );
    }

    // Explicit test build (no RELEASE_MANIFEST.json + ARBOR_TEST_HARNESS=1) -> allowed
    const testRun = evaluateControlPlaneStartupSecurity({
      entryFilePath: entryPath,
      env: {
        ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "1",
        ARBOR_TEST_HARNESS: "1",
      },
    });
    expect(testRun).toEqual({
      ok: true,
      allowUnauthenticatedLoopback: true,
      isProductionBundle: false,
    });
  });

  it("rejects non-loopback ARBOR_HTTP_HOST at daemon startup evaluation", () => {
    for (const host of [
      "0.0.0.0",
      "::",
      "[::]",
      "192.168.1.25",
      "example.com",
    ]) {
      const decision = evaluateControlPlaneStartupSecurity({
        env: {
          ARBOR_HTTP_HOST: host,
          ARBOR_SERVER_PASSWORD: "strong-password",
        },
      });
      expect(decision.ok).toBe(false);
      if (!decision.ok) {
        expect(decision.code).toBe("NON_LOOPBACK_HOST_FORBIDDEN");
      }
    }

    for (const host of [
      "127.0.0.1",
      "localhost",
      "::1",
      "[::1]",
      "127.0.0.2",
    ]) {
      const decision = evaluateControlPlaneStartupSecurity({
        env: { ARBOR_HTTP_HOST: host },
      });
      expect(decision.ok).toBe(true);
    }
  });

  it("forbids non-loopback control-plane listeners in startWebTransport and V1 routes even with an explicit authenticator", async () => {
    const authenticator = makeStaticAuthenticator({
      "tok-local": parse(Principal)("user:local"),
    });
    for (const host of [
      "0.0.0.0",
      "::",
      "[::]",
      "192.168.0.10",
      "::ffff:0.0.0.0",
      "example.com",
      "",
    ]) {
      await expect(
        startWebTransport({
          http: {
            handle: () => Effect.succeed({ ok: true, status: 404 }),
          } as never,
          webSocket: {
            handleFrame: () => Effect.succeed({ ok: true }),
          } as never,
          authenticator,
          authenticatorConfigured: true,
          sql: { unsafe: () => Effect.succeed([]) } as never,
          projectDirectory: { list: () => Effect.succeed([]) } as never,
          projectResourceProfiles: makeProjectResourceProfilePort([]),
          host,
          port: 0,
          pollIntervalMs: 60_000,
        }),
      ).rejects.toThrow(/restricted to loopback addresses/i);
    }

    // Route-level guard also rejects non-loopback config even when authenticatorConfigured=true
    const mockReq = Object.assign(new EventEmitter(), {
      headers: { authorization: "Bearer tok-local" } as Record<string, string>,
    });
    let status = 0;
    let payload = "";
    const mockRes = {
      writeHead(code: number) {
        status = code;
        return this;
      },
      end(chunk?: Buffer) {
        payload = chunk ? chunk.toString("utf8") : "";
      },
    };
    await handleV1Request(
      mockReq as never,
      mockRes as never,
      "/api/v1/runtime",
      "GET",
      {
        authenticator,
        authenticatorConfigured: true,
        host: "0.0.0.0",
      },
    );
    expect(status).toBe(503);
    expect(JSON.parse(payload)).toMatchObject({
      ok: false,
      status: 503,
      problem: { code: "auth/local-listener-required" },
    });

    // Loopback listener still binds cleanly
    const loopback = await startWebTransport({
      http: {
        handle: () => Effect.succeed({ ok: true, status: 404 }),
      } as never,
      webSocket: { handleFrame: () => Effect.succeed({ ok: true }) } as never,
      authenticator,
      authenticatorConfigured: true,
      sql: { unsafe: () => Effect.succeed([]) } as never,
      projectDirectory: { list: () => Effect.succeed([]) } as never,
      projectResourceProfiles: makeProjectResourceProfilePort([]),
      host: "127.0.0.1",
      port: 0,
      pollIntervalMs: 60_000,
    });
    try {
      expect(loopback.port).toBeGreaterThan(0);
    } finally {
      await loopback.close();
    }
  });

  it("fails closed in real daemon main.js and CLI start-user.mjs subprocesses on production unauth or non-loopback host", () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const mainJs = join(repoRoot, "apps/single-workspace/dist/main.js");
    const cliMjs = join(repoRoot, "scripts/cli/start-user.mjs");

    // 1. Daemon refuses ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 when ARBOR_PRODUCTION_BUNDLE=1
    const prodUnauth = spawnSync(process.execPath, [mainJs], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "/tmp",
        ARBOR_PRODUCTION_BUNDLE: "1",
        ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "1",
        ARBOR_TEST_HARNESS: "1",
      },
    });
    expect(prodUnauth.status).toBe(2);
    expect(prodUnauth.stderr).toMatch(
      /ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 is forbidden in production/i,
    );

    // 2. Daemon refuses non-loopback ARBOR_HTTP_HOST=0.0.0.0 even with ARBOR_SERVER_PASSWORD
    const daemonNonLoopback = spawnSync(process.execPath, [mainJs], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "/tmp",
        ARBOR_HTTP_HOST: "0.0.0.0",
        ARBOR_SERVER_PASSWORD: "secret-password",
      },
    });
    expect(daemonNonLoopback.status).toBe(2);
    expect(daemonNonLoopback.stderr).toMatch(/not a loopback address/i);

    // 3. CLI start-user.mjs refuses ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 outside test harness
    const cliUnauth = spawnSync(process.execPath, [cliMjs, "status"], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "/tmp",
        ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK: "1",
      },
    });
    expect(cliUnauth.status).not.toBe(0);
    expect(cliUnauth.stderr).toMatch(
      /ARBOR_ALLOW_UNAUTHENTICATED_LOOPBACK=1 is forbidden/i,
    );

    // 4. CLI start-user.mjs refuses non-loopback ARBOR_HTTP_HOST=0.0.0.0
    const cliNonLoopback = spawnSync(process.execPath, [cliMjs, "status"], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "/tmp",
        ARBOR_HTTP_HOST: "0.0.0.0",
      },
    });
    expect(cliNonLoopback.status).not.toBe(0);
    expect(cliNonLoopback.stderr).toMatch(/restricted to loopback addresses/i);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeExternalServiceSettings } from "../src/settings/external-service-settings.js";
import {
  isPreSetupWave4SettingsPath,
  makeV1Wave4Handlers,
  startWave4SettingsServer,
} from "../src/transport/v1-external-service-handlers.js";

const tempDirs: string[] = [];
const servers: Array<{ readonly close: () => Promise<void> }> = [];

const startTestServer = async (options?: {
  readonly configured?: () => boolean;
  readonly fetch?: typeof globalThis.fetch;
}) => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-wave4-http-"));
  tempDirs.push(dir);
  const configPath = join(dir, "arbor.config.json");
  const settings = makeExternalServiceSettings({
    configPath,
    ...(options?.fetch ? { fetch: options.fetch } : {}),
  });
  const handlers = makeV1Wave4Handlers(settings);
  const server = await startWave4SettingsServer(handlers, {
    isConfigured:
      options?.configured ?? (() => settings.listModelDeployments().configured),
  });
  servers.push(server);
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    settings,
  };
};

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 4 HTTP settings handlers (all 11 endpoints)", () => {
  it("enforces pre-setup gating while admitting model list/create/test", async () => {
    expect(isPreSetupWave4SettingsPath("/api/v1/settings/models", "GET")).toBe(
      true,
    );
    expect(isPreSetupWave4SettingsPath("/api/v1/settings/models", "POST")).toBe(
      true,
    );
    expect(
      isPreSetupWave4SettingsPath("/api/v1/settings/models/draft/test", "POST"),
    ).toBe(true);
    expect(isPreSetupWave4SettingsPath("/api/v1/settings/search", "GET")).toBe(
      false,
    );
    expect(
      isPreSetupWave4SettingsPath("/api/v1/settings/git-credentials", "PUT"),
    ).toBe(false);

    const mockFetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(JSON.stringify({ id: "resp_1", output: [] }), {
          status: 200,
        }),
    );
    const { baseUrl } = await startTestServer({ fetch: mockFetch });

    // Pre-setup: GET /models returns empty unconfigured list
    const initialList = await fetch(`${baseUrl}/api/v1/settings/models`);
    expect(initialList.status).toBe(200);
    expect(await initialList.json()).toMatchObject({
      ok: true,
      body: { configured: false, defaultDeploymentId: null, deployments: [] },
    });

    // Pre-setup: search/git-credentials/external-services/PUT models are blocked with 503
    for (const [method, path] of [
      ["GET", "/api/v1/settings/search"],
      ["PUT", "/api/v1/settings/search"],
      ["GET", "/api/v1/settings/git-credentials"],
      ["PUT", "/api/v1/settings/git-credentials"],
      [
        "DELETE",
        "/api/v1/settings/git-credentials?projectId=prj_1&host=github.com",
      ],
      ["GET", "/api/v1/settings/external-services"],
      ["PUT", "/api/v1/settings/models/dep-1"],
      ["DELETE", "/api/v1/settings/models/dep-1"],
    ] as const) {
      const res = await fetch(`${baseUrl}${path}`, { method });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({
        ok: false,
        problem: { code: "model/configuration-required" },
      });
    }

    // Pre-setup: POST /models/:id/test works with draft payload
    const draftTest = await fetch(
      `${baseUrl}/api/v1/settings/models/draft/test`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocolFamily: "openai-responses",
          modelRef: "gpt-4.1",
          endpoint: "https://api.openai.com/v1",
          apiKey: "sk-draft-probe-secret",
        }),
      },
    );
    expect(draftTest.status).toBe(200);
    expect(await draftTest.json()).toMatchObject({
      ok: true,
      body: {
        ok: true,
        qualificationBadge: "Experimental",
      },
    });

    // Pre-setup: POST /models creates first configured deployment
    const created = await fetch(`${baseUrl}/api/v1/settings/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deploymentId: "dep-primary",
        protocolFamily: "openai-responses",
        modelRef: "gpt-4.1",
        endpoint: "https://api.openai.com/v1",
        apiKey: "sk-primary-secret-123456",
      }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      ok: boolean;
      body: Record<string, unknown>;
    };
    expect(createdBody.ok).toBe(true);
    expect(createdBody.body.deploymentId).toBe("dep-primary");
    expect(createdBody.body.secretConfigured).toBe(true);
    expect(createdBody.body.secretHint).toBe("sk-…3456");
    expect(JSON.stringify(createdBody)).not.toContain(
      "sk-primary-secret-123456",
    );
  });

  it("handles full CRUD, validation 400s, 404s, search, git-credentials delete via query & body, and disclosure", async () => {
    const mockFetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response("unauthorized", { status: 401 }),
    );
    const { baseUrl } = await startTestServer({ fetch: mockFetch });

    // Create initial deployment
    const postRes = await fetch(`${baseUrl}/api/v1/settings/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deploymentId: "dep-1",
        protocolFamily: "openai-responses",
        modelRef: "model-openai-responses",
        wireModelName: "gpt-4.1",
        endpoint: "https://api.openai.com/v1",
        apiKey: "sk-secret-key-alpha-1234",
      }),
    });
    expect(postRes.status).toBe(201);

    // Invalid endpoint -> 400
    const badEndpoint = await fetch(`${baseUrl}/api/v1/settings/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocolFamily: "openai-responses",
        modelRef: "gpt-4.1",
        endpoint: "ftp://bad.example/v1",
      }),
    });
    expect(badEndpoint.status).toBe(400);

    // Malformed JSON -> 400
    const badJson = await fetch(`${baseUrl}/api/v1/settings/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    });
    expect(badJson.status).toBe(400);

    // Malformed percent-encoding -> 400
    const badPct = await fetch(`${baseUrl}/api/v1/settings/models/%ZZ`, {
      method: "DELETE",
    });
    expect(badPct.status).toBe(400);

    // PUT /models/:id -> 200 (rotates key), unknown -> 404, id mismatch -> 400
    const putOk = await fetch(`${baseUrl}/api/v1/settings/models/dep-1`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        protocolFamily: "openai-responses",
        modelRef: "model-openai-responses",
        wireModelName: "gpt-4.1",
        endpoint: "https://api.openai.com/v1",
        apiKey: "sk-rotated-key-beta-5678",
      }),
    });
    expect(putOk.status).toBe(200);
    const putBody = (await putOk.json()) as { body: { secretHint: string } };
    expect(putBody.body.secretHint).toBe("sk-…5678");
    expect(JSON.stringify(putBody)).not.toContain("sk-rotated-key-beta-5678");

    const putMissing = await fetch(
      `${baseUrl}/api/v1/settings/models/no-such`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          protocolFamily: "openai-responses",
          modelRef: "model-openai-responses",
          endpoint: "https://api.openai.com/v1",
        }),
      },
    );
    expect(putMissing.status).toBe(404);

    const putMismatch = await fetch(`${baseUrl}/api/v1/settings/models/dep-1`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deploymentId: "other-id",
        protocolFamily: "openai-responses",
        modelRef: "model-openai-responses",
        endpoint: "https://api.openai.com/v1",
      }),
    });
    expect(putMismatch.status).toBe(400);

    // POST /models/:id/test with empty body tests saved deployment; returns 200 ok=false problemCode=auth/unauthenticated on 401
    const testSaved = await fetch(
      `${baseUrl}/api/v1/settings/models/dep-1/test`,
      {
        method: "POST",
      },
    );
    expect(testSaved.status).toBe(200);
    expect(await testSaved.json()).toMatchObject({
      ok: true,
      body: {
        ok: false,
        qualificationBadge: "Experimental",
        problemCode: "auth/unauthenticated",
      },
    });

    // POST /models/unknown/test without draft fields -> 404
    const testMissing = await fetch(
      `${baseUrl}/api/v1/settings/models/unknown/test`,
      {
        method: "POST",
      },
    );
    expect(testMissing.status).toBe(404);

    // Search GET/PUT
    const searchInit = await fetch(`${baseUrl}/api/v1/settings/search`);
    expect(searchInit.status).toBe(200);
    expect(await searchInit.json()).toMatchObject({ ok: true, body: null });

    const searchBad = await fetch(`${baseUrl}/api/v1/settings/search`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerKind: "custom-json", enabled: true }),
    });
    expect(searchBad.status).toBe(400);

    const searchPut = await fetch(`${baseUrl}/api/v1/settings/search`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerKind: "tavily",
        endpoint: "https://api.tavily.com/search",
        apiKey: "tvly-secret-never-return",
        enabled: true,
      }),
    });
    expect(searchPut.status).toBe(200);
    const searchJson = await searchPut.json();
    expect(searchJson).toMatchObject({
      ok: true,
      body: {
        providerKind: "tavily",
        endpoint: "https://api.tavily.com/search",
        secretConfigured: true,
        enabled: true,
      },
    });
    expect(JSON.stringify(searchJson)).not.toContain(
      "tvly-secret-never-return",
    );

    // Git credentials GET/PUT/DELETE (via query AND via body)
    const gitBad = await fetch(`${baseUrl}/api/v1/settings/git-credentials`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: "bad-id",
        host: "github.com",
        token: "tok",
      }),
    });
    expect(gitBad.status).toBe(400);

    for (const pid of ["prj_query", "prj_body"]) {
      const putGit = await fetch(`${baseUrl}/api/v1/settings/git-credentials`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: pid,
          host: "github.com",
          username: "arbor-bot",
          token: `ghp_${pid}_secret`,
        }),
      });
      expect(putGit.status).toBe(200);
    }

    const listGit = await fetch(`${baseUrl}/api/v1/settings/git-credentials`);
    expect(listGit.status).toBe(200);
    const listGitBody = (await listGit.json()) as {
      body: { credentials: unknown[] };
    };
    expect(listGitBody.body.credentials).toHaveLength(2);
    expect(JSON.stringify(listGitBody)).not.toContain("ghp_");

    // Disclosure endpoint
    const disc = await fetch(`${baseUrl}/api/v1/settings/external-services`);
    expect(disc.status).toBe(200);
    const discBody = (await disc.json()) as { body: unknown };
    expect(discBody.body).toMatchObject({
      providers: [
        {
          deploymentId: "dep-1",
          protocolFamily: "openai-responses",
          endpoint: "https://api.openai.com/v1",
          qualificationBadge: "Experimental",
        },
      ],
      webSearch: {
        providerKind: "tavily",
        endpoint: "https://api.tavily.com/search",
        enabled: true,
      },
      gitCredentials: [
        { projectId: "prj_query", host: "github.com", secretConfigured: true },
        { projectId: "prj_body", host: "github.com", secretConfigured: true },
      ],
    });
    expect(JSON.stringify(discBody)).not.toContain("sk-rotated-key-beta-5678");
    expect(JSON.stringify(discBody)).not.toContain("tvly-secret-never-return");
    expect(JSON.stringify(discBody)).not.toContain("ghp_");

    // DELETE git-credentials via query
    const delQuery = await fetch(
      `${baseUrl}/api/v1/settings/git-credentials?projectId=prj_query&host=github.com`,
      { method: "DELETE" },
    );
    expect(delQuery.status).toBe(200);
    expect(await delQuery.json()).toMatchObject({
      ok: true,
      body: { deleted: true, projectId: "prj_query", host: "github.com" },
    });

    // DELETE git-credentials via JSON body
    const delBody = await fetch(`${baseUrl}/api/v1/settings/git-credentials`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: "prj_body", host: "github.com" }),
    });
    expect(delBody.status).toBe(200);

    // DELETE missing git-credential -> 404, missing params -> 400
    expect(
      (
        await fetch(
          `${baseUrl}/api/v1/settings/git-credentials?projectId=prj_body&host=github.com`,
          {
            method: "DELETE",
          },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/settings/git-credentials`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(400);

    // DELETE model deployment -> 200, second delete -> 404
    const secDep = await fetch(`${baseUrl}/api/v1/settings/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deploymentId: "dep-2",
        protocolFamily: "anthropic-messages",
        modelRef: "model-anthropic",
        endpoint: "https://api.anthropic.com",
        apiKey: "ant-secret-key",
      }),
    });
    expect(secDep.status).toBe(201);
    const delModel = await fetch(`${baseUrl}/api/v1/settings/models/dep-2`, {
      method: "DELETE",
    });
    expect(delModel.status).toBe(200);
    const delModelAgain = await fetch(
      `${baseUrl}/api/v1/settings/models/dep-2`,
      {
        method: "DELETE",
      },
    );
    expect(delModelAgain.status).toBe(404);

    // Unknown route delegates to caller 404
    expect((await fetch(`${baseUrl}/api/v1/settings/unknown`)).status).toBe(
      404,
    );
  });
});

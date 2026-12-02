import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { WorkDiffResSchema } from "@arbor/api-contracts";
import { Effect, Exit, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeExternalServiceSettings } from "../src/settings/external-service-settings.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import {
  startWebTransport,
  type WebTransportHandle,
} from "../src/transport/server.js";
import { makeV1Wave4Handlers } from "../src/transport/v1-external-service-handlers.js";
import {
  createEnvironmentRecheckService,
  makeWorkspacePreviewGateway,
  type WorkspacePreviewGateway,
} from "../src/transport/v1-runtime-preview-handlers.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

const UUID = "00000000-0000-7000-8000-0000000000aa";
const PROJECT_ID = `prj_${UUID}`;
const WORKSPACE_ID = `ws_${UUID}`;
const WORK_ID = `wrk_${UUID}`;

describe("/api/v1/* live Waves 2-5 route wiring through startWebTransport", () => {
  let tempDir: string;
  let handle: WebTransportHandle;
  let previewGateway: WorkspacePreviewGateway;
  const upstreamPort = 5173;
  let submittedCommands: Array<Record<string, unknown>>;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "arbor-v1-live-wiring-"));
    submittedCommands = [];

    const authenticator = {
      authenticate: (credential: { readonly token: string } | null) =>
        credential?.token === "valid-local-token"
          ? Effect.succeed("user:local" as never)
          : credential?.token === "remote-token"
            ? Effect.succeed("user:remote" as never)
            : Effect.succeed(null),
    } as never;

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
              commandId: String(envelope.commandId ?? "cmd_1"),
              resolution: "Committed" as const,
              result: {
                workspaceId: WORKSPACE_ID,
                permissionMode: "Plan",
                effectiveMode: "Plan",
                humanLocked: true,
                revision: 1,
              },
            },
          });
        },
      } as never,
    });

    const sql = {
      unsafe: (query: string) => {
        if (query.includes("FROM workspaces WHERE workspace_id")) {
          return Effect.succeed([
            {
              workspace_id: WORKSPACE_ID,
              project_id: PROJECT_ID,
              parent_workspace_id: null,
            },
          ]);
        }
        if (query.includes("FROM workspaces WHERE project_id")) {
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
              mode: "Ask",
              human_locked: 0,
              revision: 1,
              updated_at: "2026-12-01T00:00:00.000Z",
              updated_by: "user:local",
              reason: null,
            },
          ]);
        }
        if (query.includes("FROM works WHERE work_id")) {
          return Effect.succeed([
            {
              work_id: WORK_ID,
              project_id: PROJECT_ID,
              workspace_id: WORKSPACE_ID,
              revision: 2,
            },
          ]);
        }
        if (query.includes("FROM environment_changes")) {
          return Effect.succeed([
            {
              change_id: "chg_1",
              from_revision: "1",
              to_revision: "2",
              changed_regions_json: JSON.stringify([{ path: "src/index.ts" }]),
              cause: "Governance",
              recorded_at: "2026-12-01T00:00:00.000Z",
            },
          ]);
        }
        return Effect.succeed([{ watermark: 1 }]);
      },
    } as unknown as SqlClient;

    previewGateway = makeWorkspacePreviewGateway({
      bridge: {
        connect: async () => new PassThrough(),
      },
    });

    const settings = makeExternalServiceSettings({
      configPath: join(tempDir, "config.json"),
    });
    const wave4Handlers = makeV1Wave4Handlers(settings);
    const environmentService = createEnvironmentRecheckService({
      probeLinux: async () => ({
        providerId: "native-posix-linux-bwrap",
        providerVersion: "1.0.0",
        capabilityRevision: "1",
        status: "Supported",
        profiles: ["WorkspaceWrite"],
        networkModes: ["Enabled"],
        failureCode: null,
        prerequisites: {},
      }),
    });

    handle = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator,
      authenticatorConfigured: true,
      sql,
      projectDirectory: { list: () => Effect.succeed([]) } as never,
      previewGateway,
      environmentService,
      externalServiceSettings: settings,
      wave4Handlers,
      databaseFile: join(tempDir, "arbor.sqlite"),
      blobRoot: join(tempDir, "blobs"),
      modelSetup: {
        configured: true,
        status: () => ({
          configured: true,
          model: "gpt-4.1",
          endpoint: "https://api.openai.com/v1",
          processExecutionMode: "NativeOsSupportedOnly",
        }),
        save: async () => undefined,
        requestRestart: () => undefined,
      },
    });
  });

  afterAll(async () => {
    await handle.close();
    await previewGateway.closeAll();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const authHeaders = () => ({
    authorization: "Bearer valid-local-token",
    "content-type": "application/json",
  });

  it("enforces bearer auth on live Wave 2, 3, and 4 routes", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    for (const [method, path] of [
      ["POST", "/api/v1/environment/recheck"],
      ["GET", `/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`],
      ["GET", `/api/v1/works/${WORK_ID}/diff`],
      ["GET", "/api/v1/settings/search"],
    ] as const) {
      const unauth = await fetch(`${base}${path}`, { method });
      expect(unauth.status).toBe(401);
      const forbidden = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: "Bearer remote-token" },
      });
      expect(forbidden.status).toBe(403);
    }
  });

  it("wires Wave 2 environment recheck and workspace preview live (no 501)", async () => {
    const base = `http://127.0.0.1:${handle.port}`;

    const recheckRes = await fetch(`${base}/api/v1/environment/recheck`, {
      method: "POST",
      headers: authHeaders(),
    });
    expect(recheckRes.status).toBe(200);
    expect(await recheckRes.json()).toMatchObject({
      ok: true,
      status: 200,
    });

    const startRes = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/preview`,
      {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ port: upstreamPort }),
      },
    );
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toMatchObject({
      ok: true,
      status: 200,
      body: {
        workspaceId: WORKSPACE_ID,
        sandboxPort: upstreamPort,
        status: "Active",
      },
    });

    const getRes = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/preview`,
      { headers: authHeaders() },
    );
    expect(getRes.status).toBe(200);

    const stopRes = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/preview`,
      {
        method: "DELETE",
        headers: authHeaders(),
        body: JSON.stringify({ port: upstreamPort }),
      },
    );
    expect(stopRes.status).toBe(200);
  });

  it("wires Wave 3 permission-mode GET/PUT and work diff GET live (no 501)", async () => {
    const base = `http://127.0.0.1:${handle.port}`;

    const getModeRes = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`,
      { headers: authHeaders() },
    );
    expect(getModeRes.status).toBe(200);
    expect(await getModeRes.json()).toMatchObject({
      ok: true,
      status: 200,
      body: {
        workspaceId: WORKSPACE_ID,
        permissionMode: "Ask",
        effectiveMode: "Ask",
        revision: 1,
      },
    });

    const putModeRes = await fetch(
      `${base}/api/v1/workspaces/${WORKSPACE_ID}/permission-mode`,
      {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({
          permissionMode: "Plan",
          reason: "human audit lock",
        }),
      },
    );
    expect(putModeRes.status).toBe(200);
    expect(submittedCommands.at(-1)).toMatchObject({
      commandType: "SetWorkspacePermissionMode",
      projectId: PROJECT_ID,
      payload: {
        workspaceId: WORKSPACE_ID,
        permissionMode: "Plan",
        reason: "human audit lock",
      },
    });

    const diffRes = await fetch(`${base}/api/v1/works/${WORK_ID}/diff`, {
      headers: authHeaders(),
    });
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as {
      readonly ok: boolean;
      readonly body: unknown;
    };
    expect(diffJson.ok).toBe(true);
    const decoded = Schema.decodeUnknownExit(WorkDiffResSchema)(diffJson.body);
    expect(Exit.isSuccess(decoded)).toBe(true);
    expect(diffJson.body).toMatchObject({
      workId: WORK_ID,
      baseRevision: 2,
      files: [{ path: "src/index.ts", status: "Modified" }],
      truncated: false,
    });
  });

  it("wires Wave 4 models, search, git-credentials, and external-services live (no 501)", async () => {
    const base = `http://127.0.0.1:${handle.port}`;

    const createModelRes = await fetch(`${base}/api/v1/settings/models`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        deploymentId: "dep-primary",
        protocolFamily: "openai-responses",
        modelRef: "gpt-4.1",
        endpoint: "https://api.openai.com/v1",
        apiKey: "sk-test-secret",
        setAsDefault: true,
      }),
    });
    expect(createModelRes.status).toBe(201);

    const listModelsRes = await fetch(`${base}/api/v1/settings/models`, {
      headers: authHeaders(),
    });
    expect(listModelsRes.status).toBe(200);

    const updateModelRes = await fetch(
      `${base}/api/v1/settings/models/dep-primary`,
      {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({
          protocolFamily: "openai-responses",
          modelRef: "gpt-4.1-mini",
          endpoint: "https://api.openai.com/v1",
        }),
      },
    );
    expect(updateModelRes.status).toBe(200);

    const putSearchRes = await fetch(`${base}/api/v1/settings/search`, {
      method: "PUT",
      headers: authHeaders(),
      body: JSON.stringify({
        providerKind: "tavily",
        endpoint: "https://api.tavily.com/search",
        apiKey: "tvly-secret",
        enabled: true,
      }),
    });
    expect(putSearchRes.status).toBe(200);

    const getSearchRes = await fetch(`${base}/api/v1/settings/search`, {
      headers: authHeaders(),
    });
    expect(getSearchRes.status).toBe(200);

    const delSearchRes = await fetch(`${base}/api/v1/settings/search`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(delSearchRes.status).toBe(200);

    const putGitRes = await fetch(`${base}/api/v1/settings/git-credentials`, {
      method: "PUT",
      headers: authHeaders(),
      body: JSON.stringify({
        projectId: PROJECT_ID,
        host: "github.com",
        username: "arbor",
        token: "ghp-secret",
      }),
    });
    expect(putGitRes.status).toBe(200);

    const listGitRes = await fetch(`${base}/api/v1/settings/git-credentials`, {
      headers: authHeaders(),
    });
    expect(listGitRes.status).toBe(200);

    const delGitRes = await fetch(
      `${base}/api/v1/settings/git-credentials?projectId=${PROJECT_ID}&host=github.com`,
      {
        method: "DELETE",
        headers: authHeaders(),
      },
    );
    expect(delGitRes.status).toBe(200);

    const disclosureRes = await fetch(
      `${base}/api/v1/settings/external-services`,
      { headers: authHeaders() },
    );
    expect(disclosureRes.status).toBe(200);

    const delModelRes = await fetch(
      `${base}/api/v1/settings/models/dep-primary`,
      {
        method: "DELETE",
        headers: authHeaders(),
      },
    );
    expect(delModelRes.status).toBe(200);
  });

  it("wires live Wave 5 maintenance routes when databaseFile is supplied", async () => {
    const base = `http://127.0.0.1:${handle.port}`;
    const backupsRes = await fetch(`${base}/api/v1/maintenance/backups`, {
      headers: authHeaders(),
    });
    expect(backupsRes.status).toBe(200);
    expect(backupsRes.status).not.toBe(501);

    const versionRes = await fetch(`${base}/api/v1/maintenance/version-check`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    expect(versionRes.status).toBe(200);
    expect(versionRes.status).not.toBe(501);
  });
});

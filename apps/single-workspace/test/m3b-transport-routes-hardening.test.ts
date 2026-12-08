import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex } from "node:stream";
import {
  AuthorityResolverPort,
  CommandGateway,
  CommandHandlerRegistry,
} from "@arbor/application";
import { makeProjectPolicy } from "@arbor/domain";
import {
  Clock,
  ExecutionRepository,
  PermissionGrantRepository,
  ProjectRepository,
  TransactionPort,
  VerificationRepository,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { makeExternalSubmissionFromServices } from "../src/transport/composition/external-submission.js";
import { makeFallibleRepositoryInputsLoader } from "../src/transport/composition/repository-inputs-loader.js";
import { createConversationProgressHub } from "../src/transport/conversation-progress.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import { CONTENT_SECURITY_POLICY } from "../src/transport/http-standards.js";
import { startWebTransport } from "../src/transport/server.js";
import { queryGlobalSearch } from "../src/transport/v1-global-search.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";
import { makeWorkspacePreviewGateway } from "../src/transport/workspace-preview-gateway.js";
import { createProjectPayloadShape, p13Id } from "./e2e-fixtures.js";
import {
  createM3bTestHarness,
  sendRawTcpHttpRequest,
} from "./m3b-transport-hardening.support.js";

const { makeTmp, cleanup } = createM3bTestHarness();
afterEach(cleanup);

describe("M3B Transport HTTP & Persistence Hardening Regression Suite", () => {
  it("R2.2, R3.1, R6.4, R8.1: HealthPort readiness (503/200), CSP, X-Request-Id, HEAD suppression, global-search projectId filter, duplicate Idempotency-Key 400, terminal timeoutMs, and graceful close", async () => {
    const dir = makeTmp();
    const wsRoot = join(dir, "ws");
    mkdirSync(join(wsRoot, "src"), { recursive: true });
    writeFileSync(join(wsRoot, "src", "hello.ts"), "export const a = 1;\n");

    const WS_ID = "ws_00000000-0000-7000-8000-000000000444";
    const PRJ_ID = "prj_00000000-0000-7000-8000-000000000444";
    const WRK_ID = "wrk_00000000-0000-7000-8000-000000000444";
    let readyFlag = false;

    const progressHub = createConversationProgressHub();
    const core = makeTransportCore({
      views: {
        query: () =>
          Effect.succeed({
            value: { rows: [] },
            watermark: 1,
            lag: 0,
          }),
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
      unsafe: (query: string, params?: ReadonlyArray<unknown>) => {
        if (query.includes("FROM human_messages hm")) {
          return Effect.succeed([{ human_principal: "user:local" }]);
        }
        if (query.includes("FROM projects")) {
          return Effect.succeed(
            params?.[0] === PRJ_ID
              ? [
                  {
                    project_id: PRJ_ID,
                    name: "Match Project",
                    updated_at: "2026-12-06T00:00:00Z",
                  },
                ]
              : [
                  {
                    project_id: PRJ_ID,
                    name: "Match Project",
                    updated_at: "2026-12-06T00:00:00Z",
                  },
                  {
                    project_id: "prj_other",
                    name: "Match Project Other",
                    updated_at: "2026-12-06T00:00:00Z",
                  },
                ],
          );
        }
        if (query.includes("resource_boundary")) {
          if (params?.[0] === "ws_missing") return Effect.succeed([]);
          return Effect.succeed([
            {
              project_id: PRJ_ID,
              resource_boundary: JSON.stringify({
                addresses: [{ _tag: "FileTree", path: wsRoot }],
              }),
              root_resource_boundary: null,
            },
          ]);
        }
        if (
          query.includes("FROM works") ||
          query.includes("FROM workspaces") ||
          query.includes("FROM human_messages")
        ) {
          return Effect.succeed([]);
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
      databaseFile: join(dir, "arbor.db"),
      sql,
      conversationProgress: progressHub,
      health: {
        liveness: () => Effect.succeed({ processAlive: true }),
        readiness: () =>
          Effect.succeed({
            dbOpen: true,
            migrationBaseline: true,
            t1RecoveryComplete: readyFlag,
          }) as never,
      },
      projectDirectory: { list: () => Effect.succeed([]) },
      maintenance: {
        listBackups: () => [],
        createBackup: async () => ({}) as never,
        scanMissingBlobs: () => ({}) as never,
        recoverMissingBlobs: () => ({}) as never,
        checkVersionManual: async () => ({}) as never,
        sealWorkRecord: async () => ({ ok: true, value: {} }) as never,
        createReplacementWork: async () => ({ ok: true, value: {} }) as never,
        rebindProjectDirectory: async () => ({ ok: true, value: {} }) as never,
      },
      previewGateway: makeWorkspacePreviewGateway({
        bridge: {
          connect: async () =>
            new Duplex({
              read() {},
              write(_c, _e, cb) {
                cb();
              },
            }),
        },
      }),
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const authHeaders = {
      authorization: "Bearer tok-local",
      "content-type": "application/json",
    };

    try {
      // HealthPort readiness 503 -> 200, /healthz always 200, CSP & X-Request-Id present
      const liveRes = await fetch(`${base}/healthz`);
      expect(liveRes.status).toBe(200);
      expect(liveRes.headers.get("content-security-policy")).toBe(
        CONTENT_SECURITY_POLICY,
      );
      expect(liveRes.headers.get("x-request-id")).toMatch(/^req_/u);

      const unreadyRes = await fetch(`${base}/api/v1/health`, {
        headers: {
          authorization: "Bearer tok-local",
          "x-request-id": "trace-abc-123",
        },
      });
      expect(unreadyRes.status).toBe(503);
      expect(unreadyRes.headers.get("x-request-id")).toBe("trace-abc-123");
      expect(await unreadyRes.json()).toMatchObject({
        ok: false,
        status: 503,
        problem: { code: "health/not-ready", correlationId: "trace-abc-123" },
      });

      readyFlag = true;
      const readyRes = await fetch(`${base}/readyz`);
      expect(readyRes.status).toBe(200);

      // HEAD download & archive suppress body
      const headDl = await fetch(
        `${base}/api/v1/workspaces/${WS_ID}/files/download?path=src/hello.ts`,
        { method: "HEAD", headers: { authorization: "Bearer tok-local" } },
      );
      expect(headDl.status).toBe(200);
      expect(Number(headDl.headers.get("content-length"))).toBeGreaterThan(0);
      expect(await headDl.text()).toBe("");

      const headArch = await fetch(
        `${base}/api/v1/workspaces/${WS_ID}/files/archive`,
        { method: "HEAD", headers: { authorization: "Bearer tok-local" } },
      );
      expect(headArch.status).toBe(200);
      expect(Number(headArch.headers.get("content-length"))).toBeGreaterThan(0);
      expect(await headArch.text()).toBe("");

      // Non-existent workspace -> 404
      const missingWs = await fetch(
        `${base}/api/v1/workspaces/ws_missing/files/tree`,
        { headers: { authorization: "Bearer tok-local" } },
      );
      expect(missingWs.status).toBe(404);

      // Malformed %ZZ -> 400
      const badPct = await fetch(`${base}/conversation-progress/%ZZ`, {
        headers: { authorization: "Bearer tok-local" },
      });
      expect(badPct.status).toBe(400);

      // Mismatched preview workspaceId -> 400
      const badPreview = await fetch(
        `${base}/api/v1/workspaces/${WS_ID}/preview`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            workspaceId: "ws_00000000-0000-7000-8000-000000000999",
            port: 5173,
          }),
        },
      );
      expect(badPreview.status).toBe(400);

      // Terminal invalid timeoutMs -> 400
      const badTimeout = await fetch(
        `${base}/api/v1/workspaces/${WS_ID}/terminal`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ command: "echo hi", timeoutMs: -5 }),
        },
      );
      expect(badTimeout.status).toBe(400);

      // Multi-value / duplicate Idempotency-Key -> 400
      const multiIdem = await fetch(`${base}/api/v1/works/${WRK_ID}/seal`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "idempotency-key": "key-1, key-2",
        },
        body: JSON.stringify({}),
      });
      expect(multiIdem.status).toBe(400);

      // Raw TCP duplicate Idempotency-Key headers -> 400
      const payload = "{}";
      const dupText = await sendRawTcpHttpRequest(
        "127.0.0.1",
        handle.port,
        `POST /api/v1/works/${WRK_ID}/seal HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${handle.port}\r\n` +
          `Authorization: Bearer tok-local\r\n` +
          `Content-Type: application/json\r\n` +
          `Idempotency-Key: k1\r\n` +
          `Idempotency-Key: k2\r\n` +
          `Content-Length: ${payload.length}\r\n` +
          `Connection: close\r\n\r\n${payload}`,
      );
      const dupMatch = /^HTTP\/1\.[01]\s+(\d{3})/u.exec(dupText);
      const dupStatus = Number(dupMatch?.[1] ?? 0);
      expect(dupStatus).toBe(400);

      // Global search filters projects by projectId
      const searchRes = await queryGlobalSearch(sql, "Match", {
        projectId: PRJ_ID,
      });
      expect(searchRes.hits.every((h) => h.projectId === PRJ_ID)).toBe(true);

      // R2.2: open an SSE stream and verify handle.close() terminates it promptly without hanging
      const sseStream = await fetch(`${base}/conversation-progress/msg_sse`, {
        headers: { authorization: "Bearer tok-local" },
      });
      expect(sseStream.status).toBe(200);
      await handle.close();
      progressHub.close();
    } finally {
      await handle.close().catch(() => undefined);
    }
  });

  it("R6.1 & R7.1: repository-inputs-loader uses single atomic tx and external-submission maps SQL failures to 503 instead of Effect.orDie", async () => {
    let txCalls = 0;
    const txService = {
      transact: <A, E, R>(body: Effect.Effect<A, E, R>) => {
        txCalls += 1;
        return Effect.provideService(body, TransactionPort, txService as never);
      },
    };
    const fakeEnv = {
      commandType: "RetryVerification",
      commandId: "cmd_01950000-0000-7000-8000-000000000001",
      projectId: "prj_01950000-0000-7000-8000-000000000001",
      actor: "user:local",
      issuedAt: "2026-12-06T00:00:00Z",
      payload: { verificationId: "ver_1", workId: "wrk_1" },
    } as never;

    const loaderEffect = makeFallibleRepositoryInputsLoader({
      authenticatedHumans: ["user:local" as never],
      directParentOf: [],
    }).pipe(
      Effect.provideService(TransactionPort, txService as never),
      Effect.provideService(ProjectRepository, {
        findById: () =>
          Effect.succeed(
            Option.some({
              rootWorkspaceId: "ws_1",
              projectPolicy: makeProjectPolicy({}),
            } as never),
          ),
      } as never),
      Effect.provideService(WorkspaceRepository, {
        findById: () => Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(ExecutionRepository, {
        findById: () => Effect.succeed(Option.none()),
        findEpisodeRevision: () => Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(WorkRepository, {
        findById: () => Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(VerificationRepository, {
        findById: () =>
          Effect.succeed(
            Option.some({
              verificationId: "ver_1",
              workId: "wrk_1",
              targetWorkRevision: 1,
              state: { status: "Active" },
              ownerWorkspaceId: "ws_1",
              verificationExecutionIds: ["exe_1", "exe_2", "exe_3"],
            } as never),
          ),
        findByExecutionId: () => Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(PermissionGrantRepository, {
        activeGrants: () => Effect.succeed([]),
        findSandboxPolicyGrantIssuerProvenanceByGrantId: () =>
          Effect.succeed(Option.none()),
      } as never),
      Effect.provideService(Clock, {
        now: () => Effect.succeed("2026-12-06T00:00:00Z"),
      } as never),
    );
    const loadInputs = await Effect.runPromise(loaderEffect);
    await Effect.runPromise(loadInputs(fakeEnv));
    expect(txCalls).toBe(1);

    // Transient TransactionOperationalFailure returns 503 instead of crashing with Effect.orDie
    const failingTx = {
      transact: () =>
        Effect.fail({
          _tag: "TransactionOperationalFailure",
          cause: "SQLITE_BUSY",
        }),
    };
    const submission = await Effect.runPromise(
      makeExternalSubmissionFromServices({
        authenticatedHumans: ["user:local" as never],
        directParentOf: [],
      }).pipe(
        Effect.provideService(AuthorityResolverPort, {
          resolve: () => Effect.die("unused"),
        } as never),
        Effect.provideService(CommandGateway, {
          execute: () => Effect.die("unused"),
        } as never),
        Effect.provideService(CommandHandlerRegistry, {
          lookup: () => Option.some({ schemaVersion: 1 } as never),
        } as never),
        Effect.provideService(TransactionPort, failingTx as never),
        Effect.provideService(ProjectRepository, {} as never),
        Effect.provideService(WorkspaceRepository, {} as never),
        Effect.provideService(ExecutionRepository, {} as never),
        Effect.provideService(WorkRepository, {} as never),
        Effect.provideService(VerificationRepository, {} as never),
        Effect.provideService(PermissionGrantRepository, {} as never),
        Effect.provideService(Clock, {} as never),
      ),
    );
    const fixture = createProjectPayloadShape("m3b-sql-503");
    const res = await Effect.runPromise(
      submission.submit(
        "user:local" as never,
        { _tag: "External", principal: "user:local" as never },
        {
          commandType: "CreateProject",
          commandId: p13Id("cmd"),
          projectId: fixture.projectId,
          actor: "user:local",
          issuedAt: "2026-12-06T00:00:00Z",
          payload: fixture.payload,
        },
      ),
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe(503);
    if (!res.ok) {
      expect(res.problem.code).toBe("persistence/transaction-unavailable");
    }
  });
});

import type { EventEmitter } from "node:events";
import { Duplex, PassThrough } from "node:stream";
import { Principal, parse, WorkspaceId } from "@arbor/domain";
import { Effect, Layer } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runProductionDaemon } from "../src/main.js";
import { ProductionDaemonService } from "../src/production.js";
import { LOCAL_PRINCIPAL } from "../src/transport/auth.js";
import {
  bearerToken,
  createWave2V1Handlers,
  createWorkspacePreviewLifecycle,
  handleWave2V1Route,
  isWave2V1Route,
  PreviewPortUnavailableError,
  type Wave2V1TransportConfig,
} from "../src/transport/v1-runtime-preview-handlers.js";

const wsId = parse(WorkspaceId)("ws_00000000-0000-7000-8000-000000000044");

const invokeWave2Route = async (input: {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly config: Wave2V1TransportConfig;
}): Promise<{
  readonly handled: boolean;
  readonly status: number;
  readonly json?: Record<string, unknown>;
}> => {
  const req = new PassThrough() as unknown as EventEmitter & {
    headers: Record<string, string>;
  };
  req.headers = input.headers ?? {};

  let statusCode = 0;
  const chunks: Buffer[] = [];
  let finished!: () => void;
  const done = new Promise<void>((resolve) => {
    finished = resolve;
  });
  const res = {
    writeHead(status: number) {
      statusCode = status;
      return res;
    },
    end(data?: Buffer | string) {
      if (data !== undefined) {
        chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      }
      finished();
    },
  };

  const handlePromise = handleWave2V1Route(
    req as never,
    res as never,
    input.path,
    input.method,
    input.config,
  );

  queueMicrotask(() => {
    if (input.body !== undefined) {
      (req as unknown as PassThrough).write(
        Buffer.from(JSON.stringify(input.body)),
      );
    }
    (req as unknown as PassThrough).end();
  });

  const handled = await handlePromise;
  if (!handled) {
    return { handled: false, status: statusCode };
  }
  await done;
  return {
    handled: true,
    status: statusCode,
    json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
      string,
      unknown
    >,
  };
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

describe("unified Wave 2 /api/v1 handlers", () => {
  it("parses Wave 2 authorization headers with linear scanning", () => {
    expect(bearerToken("Bearer valid-token")).toBe("valid-token");
    expect(bearerToken("Bearer\tvalid-token")).toBe("valid-token");
    expect(bearerToken("Basic dXNlcjpwYXNz")).toBe("Basic dXNlcjpwYXNz");
    expect(bearerToken("Bearer ")).toBeNull();
    expect(bearerToken("Basic")).toBeNull();
  });

  it("dispatches POST /api/v1/environment/recheck and GET /api/v1/environment with local auth and dynamic unlock", async () => {
    let qualified = false;
    const config: Wave2V1TransportConfig = {
      authenticatorConfigured: true,
      authenticator: {
        authenticate: (creds) => {
          if (creds?.token === "valid-token") {
            return Effect.succeed(parse(Principal)(LOCAL_PRINCIPAL));
          }
          if (creds?.token === "foreign-token") {
            return Effect.succeed(parse(Principal)("user:other"));
          }
          return Effect.fail({
            _tag: "AuthenticationRejected",
            reason: "Invalid",
          } as never);
        },
      },
      host: "127.0.0.1",
      environmentDependencies: {
        findConfig: () => undefined,
        getAuthoritySource: () => undefined,
        probeLinux: async () =>
          qualified
            ? {
                providerId: "linux-bwrap",
                providerVersion: "0.10.0",
                capabilityRevision: "1",
                status: "Supported",
                profiles: ["WorkspaceWrite"],
                networkModes: ["Enabled"],
                failureCode: null,
                prerequisites: {},
              }
            : {
                providerId: "linux-bwrap",
                providerVersion: "0.0.0",
                capabilityRevision: "0",
                status: "Unavailable",
                profiles: [],
                networkModes: [],
                failureCode: "SandboxAuthorityMissing",
                prerequisites: {},
              },
        hasWorkspaceWriteEnabledSync: () => qualified,
        now: () => "2026-11-29T09:10:00.000Z",
      },
    };

    const unauth = await invokeWave2Route({
      method: "POST",
      path: "/api/v1/environment/recheck",
      config,
    });
    expect(unauth.handled).toBe(true);
    expect(unauth.status).toBe(401);

    const forbidden = await invokeWave2Route({
      method: "POST",
      path: "/api/v1/environment/recheck",
      headers: { authorization: "Bearer foreign-token" },
      config,
    });
    expect(forbidden.handled).toBe(true);
    expect(forbidden.status).toBe(403);

    const nonLoopback = await invokeWave2Route({
      method: "POST",
      path: "/api/v1/environment/recheck",
      config: {
        ...config,
        authenticatorConfigured: false,
        host: "0.0.0.0",
      },
    });
    expect(nonLoopback.handled).toBe(true);
    expect(nonLoopback.status).toBe(503);

    const before = await invokeWave2Route({
      method: "POST",
      path: "/api/v1/environment/recheck",
      headers: { authorization: "Bearer valid-token" },
      config,
    });
    expect(before.status).toBe(200);
    expect(before.json).toEqual({
      ok: true,
      status: 200,
      body: {
        processExecutionMode: "Disabled",
        sandboxStatus: "Unavailable",
        checkedAt: "2026-11-29T09:10:00.000Z",
        blockingReasons: [
          "SandboxAuthorityMissing",
          "workspace-write-enabled-tuple-unavailable",
        ],
      },
    });

    qualified = true;
    const after = await invokeWave2Route({
      method: "POST",
      path: "/api/v1/environment/recheck",
      headers: { authorization: "Bearer valid-token" },
      config,
    });
    expect(after.status).toBe(200);
    expect(after.json).toEqual({
      ok: true,
      status: 200,
      body: {
        processExecutionMode: "NativeOsSupportedOnly",
        sandboxStatus: "Available",
        checkedAt: "2026-11-29T09:10:00.000Z",
        blockingReasons: [],
      },
    });

    const snapshot = await invokeWave2Route({
      method: "GET",
      path: "/api/v1/environment",
      headers: { authorization: "Bearer valid-token" },
      config,
    });
    expect(snapshot.status).toBe(200);
    expect(snapshot.json).toMatchObject({
      ok: true,
      status: 200,
      body: {
        platform: process.platform,
        arch: process.arch,
        processExecutionMode: "NativeOsSupportedOnly",
        sandbox: { status: "Supported" },
      },
    });
  });

  it("dispatches GET, POST, and DELETE /api/v1/workspaces/:id/preview and leaves non-Wave-2 routes unhandled", async () => {
    const lifecycle = createWorkspacePreviewLifecycle();
    cleanups.push(() => lifecycle.closeAll());

    const handlers = createWave2V1Handlers({
      authenticatorConfigured: false,
      host: "127.0.0.1",
      previewGateway: {
        startPreview: async (workspaceId, port) => {
          if (port !== 5173) {
            throw new PreviewPortUnavailableError(
              "preview/port-unavailable",
              "sandbox port closed",
            );
          }
          return {
            workspaceId,
            sandboxPort: 5173,
            previewUrl: "http://127.0.0.1:41234",
            status: "Active",
            startedAt: "2026-11-29T09:10:00.000Z",
          };
        },
        getPreview: () => null,
        listPreviews: () => [],
        stopPreview: async (workspaceId) => ({
          workspaceId,
          sandboxPort: 5173,
          previewUrl: "http://127.0.0.1:41234",
          status: "Stopped",
          startedAt: "2026-11-29T09:10:00.000Z",
        }),
        destroyWorkspace: async () => {},
        closeAll: async () => {},
      },
    });

    const config: Wave2V1TransportConfig = {
      authenticatorConfigured: false,
      host: "127.0.0.1",
      previewGateway: handlers.previewGateway,
    };

    const getRes = await invokeWave2Route({
      method: "GET",
      path: `/api/v1/workspaces/${wsId}/preview`,
      config,
    });
    expect(getRes.handled).toBe(true);
    expect(getRes.status).toBe(200);
    expect(getRes.json?.body).toEqual({ session: null, sessions: [] });

    const invalidPost = await invokeWave2Route({
      method: "POST",
      path: `/api/v1/workspaces/${wsId}/preview`,
      body: { port: 70_000 },
      config,
    });
    expect(invalidPost.handled).toBe(true);
    expect(invalidPost.status).toBe(400);

    const postRes = await invokeWave2Route({
      method: "POST",
      path: `/api/v1/workspaces/${wsId}/preview`,
      body: { port: 5173 },
      config,
    });
    expect(postRes.handled).toBe(true);
    expect(postRes.status).toBe(200);
    expect(postRes.json?.body).toMatchObject({
      workspaceId: wsId,
      sandboxPort: 5173,
      status: "Active",
    });

    const deleteRes = await invokeWave2Route({
      method: "DELETE",
      path: `/api/v1/workspaces/${wsId}/preview`,
      config,
    });
    expect(deleteRes.handled).toBe(true);
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.json?.body).toMatchObject({
      stopped: { workspaceId: wsId, sandboxPort: 5173, status: "Stopped" },
    });

    const unmatched = await invokeWave2Route({
      method: "GET",
      path: "/api/v1/runtime",
      config,
    });
    expect(unmatched.handled).toBe(false);
    expect(isWave2V1Route("/api/v1/environment/recheck", "post")).toBe(true);
    expect(isWave2V1Route(`/api/v1/workspaces/${wsId}/preview`, "DELETE")).toBe(
      true,
    );
    expect(isWave2V1Route("/api/v1/runtime", "GET")).toBe(false);
  });

  it("closes preview gateway sessions and bridge controls via lifecycle helper and daemon exit finalizer", async () => {
    const lifecycle = createWorkspacePreviewLifecycle();
    cleanups.push(() => lifecycle.closeAll());

    const stubConnect = vi
      .spyOn(lifecycle.bridgeRegistry, "connect")
      .mockResolvedValue(
        new Duplex({
          read() {},
          write(_chunk, _enc, cb) {
            cb();
          },
        }),
      );
    const unregisterSpy = vi.spyOn(lifecycle.bridgeRegistry, "unregister");
    const closeAllSpy = vi.spyOn(lifecycle, "closeAll");

    const session = await lifecycle.previewGateway.startPreview(wsId, 5173);
    expect(session.status).toBe("Active");
    expect(stubConnect).toHaveBeenCalledWith(wsId, 5173);

    await lifecycle.destroyWorkspace(wsId);
    expect(unregisterSpy).toHaveBeenCalledWith(wsId);
    expect(lifecycle.previewGateway.getPreview(wsId)).toBeNull();

    await Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          runProductionDaemon({
            previewLifecycle: lifecycle,
            modelSetup: {
              configured: false,
              status: () => ({ configured: false, model: null }),
              save: async () => {},
              requestRestart: () => {},
            },
          }),
          Layer.succeed(ProductionDaemonService, {
            daemon: {
              start: Effect.void,
              pollConsumers: Effect.succeed([]),
              recoveryTick: Effect.void,
              conversationTick: Effect.void,
            },
            recovery: {} as never,
            consumers: [],
            driftWatcher: { trigger: () => Effect.void } as never,
          }) as Layer.Layer<never>,
        ) as Effect.Effect<unknown, unknown, never>,
      ),
    );
    expect(closeAllSpy).toHaveBeenCalledTimes(1);
  });
});

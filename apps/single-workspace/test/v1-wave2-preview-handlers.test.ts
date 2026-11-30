import type { EventEmitter } from "node:events";
import { Duplex, PassThrough } from "node:stream";
import { parse, WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { LOCAL_PRINCIPAL } from "../src/transport/auth.js";
import { handleWave2PreviewRoute } from "../src/transport/v1-wave2-preview-handlers.js";
import {
  makeWorkspacePreviewGateway,
  PreviewPortUnavailableError,
} from "../src/transport/workspace-preview-gateway.js";

const wsId = parse(WorkspaceId)("ws_00000000-0000-7000-8000-000000000033");

const invokePreviewHandler = async (input: {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly authenticatorConfigured?: boolean;
  readonly host?: string;
  readonly gateway: ReturnType<typeof makeWorkspacePreviewGateway>;
}): Promise<{ status: number; json: Record<string, unknown> }> => {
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

  const handlePromise = handleWave2PreviewRoute(
    req as never,
    res as never,
    input.path,
    input.method,
    {
      authenticatorConfigured: input.authenticatorConfigured ?? true,
      authenticator: {
        authenticate: (creds) =>
          creds?.token === "valid-token" ||
          creds?.token === "Basic dXNlcjpwYXNz"
            ? Effect.succeed(LOCAL_PRINCIPAL as never)
            : Effect.fail({
                _tag: "AuthenticationRejected",
                reason: "Invalid",
              } as never),
      },
      host: input.host ?? "127.0.0.1",
      previewGateway: input.gateway,
    },
  );

  queueMicrotask(() => {
    if (input.body !== undefined) {
      (req as unknown as PassThrough).write(
        Buffer.from(JSON.stringify(input.body)),
      );
    }
    (req as unknown as PassThrough).end();
  });

  await handlePromise;
  await done;
  return {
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

describe("wave 2 preview route handlers", () => {
  it("enforces local auth and serves GET, POST, and DELETE /api/v1/workspaces/:id/preview", async () => {
    const gateway = makeWorkspacePreviewGateway({
      bridge: {
        connect: async (_id, port) => {
          if (port !== 5173) {
            throw new PreviewPortUnavailableError(
              "preview/port-unavailable",
              "unavailable",
            );
          }
          return new Duplex({
            read() {},
            write(_c, _e, cb) {
              cb();
            },
          });
        },
      },
    });
    cleanups.push(() => gateway.closeAll());

    const unauth = await invokePreviewHandler({
      method: "GET",
      path: `/api/v1/workspaces/${wsId}/preview`,
      gateway,
    });
    expect(unauth.status).toBe(401);

    const authHeaders = { authorization: "Bearer valid-token" };
    const initial = await invokePreviewHandler({
      method: "GET",
      path: `/api/v1/workspaces/${wsId}/preview`,
      headers: authHeaders,
      gateway,
    });
    expect(initial.status).toBe(200);
    expect(initial.json.body).toEqual({ session: null, sessions: [] });

    const started = await invokePreviewHandler({
      method: "POST",
      path: `/api/v1/workspaces/${wsId}/preview`,
      headers: authHeaders,
      body: { port: 5173 },
      gateway,
    });
    expect(started.status).toBe(200);
    expect(started.json.body).toMatchObject({
      workspaceId: wsId,
      sandboxPort: 5173,
      status: "Active",
    });

    const unavailable = await invokePreviewHandler({
      method: "POST",
      path: `/api/v1/workspaces/${wsId}/preview`,
      headers: authHeaders,
      body: { port: 9999 },
      gateway,
    });
    expect(unavailable.status).toBe(503);
    expect((unavailable.json.problem as Record<string, unknown>).code).toBe(
      "preview/port-unavailable",
    );

    const stopped = await invokePreviewHandler({
      method: "DELETE",
      path: `/api/v1/workspaces/${wsId}/preview`,
      headers: authHeaders,
      gateway,
    });
    expect(stopped.status).toBe(200);
    expect(stopped.json.body).toMatchObject({
      stopped: { workspaceId: wsId, sandboxPort: 5173, status: "Stopped" },
    });
  });

  it("rejects hostname-shaped values that merely start with 127.", async () => {
    const gateway = makeWorkspacePreviewGateway({
      bridge: {
        connect: async () =>
          new Duplex({
            read() {},
            write(_chunk, _encoding, callback) {
              callback();
            },
          }),
      },
    });
    cleanups.push(() => gateway.closeAll());

    const response = await invokePreviewHandler({
      method: "GET",
      path: `/api/v1/workspaces/${wsId}/preview`,
      authenticatorConfigured: false,
      host: "127.evil.com",
      gateway,
    });

    expect(response.status).toBe(503);
    expect(response.json.problem).toMatchObject({
      code: "auth/local-listener-required",
    });
  });

  it("parses Bearer and Basic authorization headers without regex backtracking", async () => {
    const gateway = makeWorkspacePreviewGateway({
      bridge: {
        connect: async () =>
          new Duplex({
            read() {},
            write(_chunk, _encoding, callback) {
              callback();
            },
          }),
      },
    });
    cleanups.push(() => gateway.closeAll());

    const basic = await invokePreviewHandler({
      method: "GET",
      path: `/api/v1/workspaces/${wsId}/preview`,
      headers: { authorization: "Basic dXNlcjpwYXNz" },
      gateway,
    });
    expect(basic.status).toBe(200);

    const malformed = await invokePreviewHandler({
      method: "GET",
      path: `/api/v1/workspaces/${wsId}/preview`,
      headers: { authorization: "Bearer " },
      gateway,
    });
    expect(malformed.status).toBe(401);
  });
});

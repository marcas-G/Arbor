import { randomBytes } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import {
  createServer as createHttpServer,
  Agent as HttpAgent,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
  request as sendHttpRequest,
} from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { Duplex, PassThrough } from "node:stream";
import type { WorkspaceId } from "@arbor/domain";

export interface PreviewSessionDto {
  readonly workspaceId: WorkspaceId;
  readonly sandboxPort: number;
  readonly previewUrl: string;
  readonly status: "Active" | "Stopped";
  readonly startedAt: string;
}

export interface WorkspacePreviewBridge {
  readonly connect: (
    workspaceId: WorkspaceId,
    sandboxPort: number,
  ) => Promise<Duplex>;
}

export class PreviewPortUnavailableError extends Error {
  constructor(
    readonly code: "preview/port-unavailable" = "preview/port-unavailable",
    message = "preview port unavailable",
  ) {
    super(message);
    this.name = "PreviewPortUnavailableError";
  }
}

export class PreviewForbiddenError extends Error {
  constructor(
    readonly code: "api/forbidden" = "api/forbidden",
    message = "workspace preview forbidden",
  ) {
    super(message);
    this.name = "PreviewForbiddenError";
  }
}

const DIAL_TIMEOUT_MS = 5000;

export interface WorkspacePreviewBridgeRegistry extends WorkspacePreviewBridge {
  readonly registerControl: (
    workspaceId: WorkspaceId,
    socketPath: string,
  ) => Promise<{ readonly close: () => Promise<void> }>;
  readonly unregister: (workspaceId: WorkspaceId) => Promise<void>;
  readonly closeAll: () => Promise<void>;
}

export const createWorkspacePreviewBridgeRegistry =
  (): WorkspacePreviewBridgeRegistry => {
    interface WorkspaceControl {
      controlSocket: Socket | undefined;
      readonly server: ReturnType<typeof createNetServer>;
      readonly socketPath: string;
      readonly pending: Map<
        string,
        {
          readonly resolve: (socket: Duplex) => void;
          readonly reject: (error: Error) => void;
          readonly timer: ReturnType<typeof setTimeout>;
        }
      >;
      close: () => Promise<void>;
    }

    const controls = new Map<WorkspaceId, WorkspaceControl>();

    const unregister = async (workspaceId: WorkspaceId) => {
      const entry = controls.get(workspaceId);
      if (entry !== undefined) {
        controls.delete(workspaceId);
        await entry.close();
      }
    };

    const registerControl = async (
      workspaceId: WorkspaceId,
      socketPath: string,
    ) => {
      await unregister(workspaceId);
      const pending = new Map<
        string,
        {
          readonly resolve: (socket: Duplex) => void;
          readonly reject: (error: Error) => void;
          readonly timer: ReturnType<typeof setTimeout>;
        }
      >();
      const sockets = new Set<Socket>();
      let entry!: WorkspaceControl;
      let closing = false;

      const server = createNetServer((socket) => {
        if (closing) {
          socket.destroy();
          return;
        }
        sockets.add(socket);
        socket.on("close", () => {
          sockets.delete(socket);
          if (entry.controlSocket === socket) {
            entry.controlSocket = undefined;
          }
        });
        socket.on("error", () => socket.destroy());

        const headerChunks: Buffer[] = [];
        let headerBytes = 0;
        const onData = (chunk: Buffer) => {
          headerChunks.push(chunk);
          headerBytes += chunk.byteLength;
          const nlInChunk = chunk.indexOf(0x0a);
          if (nlInChunk < 0) {
            if (headerBytes > 512) {
              socket.destroy();
            }
            return;
          }
          const combined =
            headerChunks.length === 1 ? chunk : Buffer.concat(headerChunks);
          const nl = combined.indexOf(0x0a);
          if (nl > 512) {
            socket.destroy();
            return;
          }
          socket.removeListener("data", onData);
          const line = combined.subarray(0, nl).toString("utf8").trim();
          const remainder = combined.subarray(nl + 1);
          if (line === "REGISTER") {
            if (entry.controlSocket !== undefined) {
              socket.destroy();
              return;
            }
            entry.controlSocket = socket;
            return;
          }
          const streamMatch = /^STREAM\s+([a-f0-9]+)$/u.exec(line);
          if (streamMatch !== null) {
            const token = streamMatch[1] as string;
            const waiter = pending.get(token);
            if (waiter === undefined) {
              socket.destroy();
              return;
            }
            pending.delete(token);
            clearTimeout(waiter.timer);
            const out = new PassThrough();
            if (remainder.byteLength > 0) {
              out.write(remainder);
            }
            socket.on("error", (err) => out.destroy(err));
            if (socket.readableEnded) {
              out.end();
            } else {
              socket.pipe(out);
            }
            waiter.resolve(Duplex.from({ writable: socket, readable: out }));
            return;
          }
          socket.destroy();
        };
        socket.on("data", onData);
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      await chmod(socketPath, 0o600);

      entry = {
        controlSocket: undefined,
        server,
        socketPath,
        pending,
        close: async () => {
          closing = true;
          for (const [token, waiter] of pending) {
            pending.delete(token);
            clearTimeout(waiter.timer);
            waiter.reject(
              new PreviewPortUnavailableError(
                "preview/port-unavailable",
                "preview bridge closed",
              ),
            );
          }
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await rm(socketPath, { force: true }).catch(() => undefined);
        },
      };
      controls.set(workspaceId, entry);
      return {
        close: async () => {
          if (controls.get(workspaceId) === entry) {
            controls.delete(workspaceId);
          }
          await entry.close();
        },
      };
    };

    const connect = (
      workspaceId: WorkspaceId,
      sandboxPort: number,
    ): Promise<Duplex> => {
      const entry = controls.get(workspaceId);
      if (
        entry === undefined ||
        entry.controlSocket === undefined ||
        entry.controlSocket.destroyed
      ) {
        return Promise.reject(
          new PreviewPortUnavailableError(
            "preview/port-unavailable",
            "workspace preview bridge is not active",
          ),
        );
      }
      const token = randomBytes(16).toString("hex");
      return new Promise<Duplex>((resolve, reject) => {
        const timer = setTimeout(() => {
          entry.pending.delete(token);
          reject(
            new PreviewPortUnavailableError(
              "preview/port-unavailable",
              "sandbox preview dial timed out",
            ),
          );
        }, DIAL_TIMEOUT_MS);
        entry.pending.set(token, { resolve, reject, timer });
        entry.controlSocket?.write(`DIAL ${token} ${sandboxPort}\n`);
      });
    };

    const closeAll = async () => {
      const entries = [...controls.values()];
      controls.clear();
      await Promise.allSettled(entries.map((entry) => entry.close()));
    };

    return {
      registerControl,
      unregister,
      connect,
      closeAll,
    };
  };

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const sanitizePreviewHeaders = (
  headers: IncomingHttpHeaders,
  preserveUpgrade: boolean,
): OutgoingHttpHeaders => {
  const connectionExtra = new Set(
    (headers.connection ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0),
  );
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower.startsWith("x-arbor-")) continue;
    if (
      lower === "authorization" ||
      lower === "cookie" ||
      lower === "proxy-authorization" ||
      lower === "proxy-connection"
    )
      continue;
    if (
      !preserveUpgrade &&
      (HOP_HEADERS.has(lower) || connectionExtra.has(lower))
    )
      continue;
    out[key] = value;
  }
  return out;
};

const isValidPort = (port: number): boolean =>
  Number.isSafeInteger(port) && port >= 1 && port <= 65535;

export interface WorkspacePreviewGateway {
  readonly startPreview: (
    workspaceId: WorkspaceId,
    sandboxPort: number,
  ) => Promise<PreviewSessionDto>;
  readonly getPreview: (workspaceId: WorkspaceId) => PreviewSessionDto | null;
  readonly listPreviews: (
    workspaceId: WorkspaceId,
  ) => ReadonlyArray<PreviewSessionDto>;
  readonly stopPreview: (
    workspaceId: WorkspaceId,
    sandboxPort?: number,
  ) => Promise<PreviewSessionDto | null>;
  readonly destroyWorkspace: (workspaceId: WorkspaceId) => Promise<void>;
  readonly closeAll: () => Promise<void>;
}

interface ActivePreviewSession {
  readonly key: string;
  readonly workspaceId: WorkspaceId;
  readonly sandboxPort: number;
  readonly boundPort: number;
  readonly previewUrl: string;
  readonly startedAt: string;
  readonly server: Server;
  readonly activeSockets: Set<Duplex>;
  closed: boolean;
  close: () => Promise<PreviewSessionDto>;
}

export const makeWorkspacePreviewGateway = (dependencies: {
  readonly bridge: WorkspacePreviewBridge;
  readonly isWorkspaceAuthorized?: (
    workspaceId: WorkspaceId,
  ) => Promise<boolean> | boolean;
  readonly now?: () => string;
}): WorkspacePreviewGateway => {
  const sessions = new Map<string, ActivePreviewSession>();
  const pendingStarts = new Map<string, Promise<PreviewSessionDto>>();
  const nowFn = dependencies.now ?? (() => new Date().toISOString());
  const isAuthorized = dependencies.isWorkspaceAuthorized ?? (() => true);

  const sessionDto = (
    session: ActivePreviewSession,
    status: "Active" | "Stopped",
  ): PreviewSessionDto => ({
    workspaceId: session.workspaceId,
    sandboxPort: session.sandboxPort,
    previewUrl: session.previewUrl,
    status,
    startedAt: session.startedAt,
  });

  const handlePreviewHttp = async (
    session: ActivePreviewSession,
    request: IncomingMessage,
    response: ServerResponse,
  ) => {
    if (session.closed) {
      response.writeHead(503).end();
      return;
    }
    const expectedHost = `127.0.0.1:${session.boundPort}`;
    if (request.headers.host !== expectedHost) {
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("preview/host-mismatch");
      return;
    }
    let upstream: Duplex;
    try {
      upstream = await dependencies.bridge.connect(
        session.workspaceId,
        session.sandboxPort,
      );
    } catch {
      response.writeHead(502, { "content-type": "text/plain" });
      response.end("preview/port-unavailable");
      return;
    }
    if (session.closed || request.destroyed || response.destroyed) {
      upstream.destroy();
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(503).end();
      }
      return;
    }
    session.activeSockets.add(upstream);
    upstream.once("close", () => session.activeSockets.delete(upstream));

    const headOnly = request.method?.toUpperCase() === "HEAD";
    const headers = sanitizePreviewHeaders(request.headers, false);
    headers.connection = "close";
    await new Promise<void>((resolve) => {
      let settled = false;
      const oneShotAgent = new HttpAgent({ keepAlive: false });
      oneShotAgent.createConnection = () => upstream as Socket;
      let proxyReq: ReturnType<typeof sendHttpRequest> | undefined;
      const abortUpstream = () => {
        if (settled) return;
        proxyReq?.destroy();
        if (!upstream.destroyed) upstream.destroy();
        done();
      };
      const done = () => {
        if (settled) return;
        settled = true;
        request.off("aborted", abortUpstream);
        response.off("close", onResponseClose);
        oneShotAgent.destroy();
        resolve();
      };
      const onResponseClose = () => {
        if (!response.writableFinished) {
          abortUpstream();
        }
      };
      request.once("aborted", abortUpstream);
      response.once("close", onResponseClose);

      proxyReq = sendHttpRequest(
        {
          host: "127.0.0.1",
          port: session.sandboxPort,
          method: request.method ?? "GET",
          path: request.url ?? "/",
          headers,
          agent: oneShotAgent,
        },
        (proxyRes) => {
          const replyHeaders = sanitizePreviewHeaders(proxyRes.headers, false);
          replyHeaders.connection = "close";
          response.writeHead(proxyRes.statusCode ?? 502, replyHeaders);
          if (headOnly) {
            response.end();
            proxyRes.resume();
            done();
            return;
          }
          proxyRes.pipe(response);
          proxyRes.once("end", done);
          proxyRes.once("error", () => {
            if (!response.destroyed) response.destroy();
            done();
          });
        },
      );
      proxyReq.setTimeout(30_000, () => {
        proxyReq?.destroy(new Error("preview/upstream-timeout"));
      });
      proxyReq.once("error", () => {
        if (!response.headersSent && !response.destroyed) {
          response.writeHead(504, { "content-type": "text/plain" });
          response.end("preview/port-unavailable");
        } else if (!response.destroyed) {
          response.destroy();
        }
        if (!upstream.destroyed) upstream.destroy();
        done();
      });
      request.pipe(proxyReq);
    });
  };

  const handlePreviewUpgrade = async (
    session: ActivePreviewSession,
    request: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
  ) => {
    const expectedHost = `127.0.0.1:${session.boundPort}`;
    const origin = request.headers.origin;
    if (
      session.closed ||
      request.headers.host !== expectedHost ||
      (origin !== undefined && origin !== session.previewUrl)
    ) {
      clientSocket.end(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      return;
    }
    session.activeSockets.add(clientSocket);
    clientSocket.once("close", () =>
      session.activeSockets.delete(clientSocket),
    );
    clientSocket.on("error", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });

    let upstream: Duplex;
    try {
      upstream = await dependencies.bridge.connect(
        session.workspaceId,
        session.sandboxPort,
      );
    } catch {
      clientSocket.end(
        "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      return;
    }
    if (session.closed || clientSocket.destroyed) {
      upstream.destroy();
      return;
    }
    session.activeSockets.add(upstream);
    upstream.once("close", () => session.activeSockets.delete(upstream));
    upstream.on("error", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    upstream.on("close", () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    clientSocket.on("close", () => {
      if (!upstream.destroyed) upstream.destroy();
    });

    const sanitized = sanitizePreviewHeaders(request.headers, true);
    const headerLines: string[] = [
      `${request.method ?? "GET"} ${request.url ?? "/"} HTTP/1.1`,
    ];
    for (const [key, value] of Object.entries(sanitized)) {
      if (Array.isArray(value)) {
        for (const item of value) headerLines.push(`${key}: ${item}`);
      } else if (value !== undefined) {
        headerLines.push(`${key}: ${String(value)}`);
      }
    }
    upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
    if (head.byteLength > 0) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  };

  const startPreview = async (
    workspaceId: WorkspaceId,
    sandboxPort: number,
  ): Promise<PreviewSessionDto> => {
    if (!isValidPort(sandboxPort)) {
      throw new PreviewPortUnavailableError(
        "preview/port-unavailable",
        "invalid sandbox preview port",
      );
    }
    if (!(await isAuthorized(workspaceId))) {
      throw new PreviewForbiddenError();
    }
    const key = `${workspaceId}:${sandboxPort}`;
    const existing = sessions.get(key);
    if (existing !== undefined && !existing.closed) {
      return sessionDto(existing, "Active");
    }
    const inFlight = pendingStarts.get(key);
    if (inFlight !== undefined) {
      return inFlight;
    }

    const startPromise = (async (): Promise<PreviewSessionDto> => {
      let probe: Duplex;
      try {
        probe = await dependencies.bridge.connect(workspaceId, sandboxPort);
      } catch (error) {
        if (error instanceof PreviewPortUnavailableError) throw error;
        throw new PreviewPortUnavailableError(
          "preview/port-unavailable",
          String(error),
        );
      }
      probe.destroy();

      const activeSockets = new Set<Duplex>();
      const server = createHttpServer();
      let session!: ActivePreviewSession;
      server.on("connection", (socket) => {
        activeSockets.add(socket);
        socket.once("close", () => activeSockets.delete(socket));
      });
      server.on("request", (req, res) => {
        void handlePreviewHttp(session, req, res);
      });
      server.on("upgrade", (req, socket, head) => {
        void handlePreviewUpgrade(session, req, socket, head);
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      }).catch((cause) => {
        throw new PreviewPortUnavailableError(
          "preview/port-unavailable",
          String(cause),
        );
      });

      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        server.close();
        throw new PreviewPortUnavailableError(
          "preview/port-unavailable",
          "failed to bind preview port",
        );
      }
      const boundPort = addr.port;
      const previewUrl = `http://127.0.0.1:${boundPort}`;
      const startedAt = nowFn();

      session = {
        key,
        workspaceId,
        sandboxPort,
        boundPort,
        previewUrl,
        startedAt,
        server,
        activeSockets,
        closed: false,
        close: async () => {
          if (session.closed) return sessionDto(session, "Stopped");
          session.closed = true;
          sessions.delete(key);
          for (const sock of activeSockets) {
            if (!sock.destroyed) sock.destroy();
          }
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          return sessionDto(session, "Stopped");
        },
      };
      sessions.set(key, session);
      return sessionDto(session, "Active");
    })();

    pendingStarts.set(key, startPromise);
    try {
      return await startPromise;
    } finally {
      pendingStarts.delete(key);
    }
  };

  const listPreviews = (
    workspaceId: WorkspaceId,
  ): ReadonlyArray<PreviewSessionDto> =>
    [...sessions.values()]
      .filter((s) => s.workspaceId === workspaceId && !s.closed)
      .map((s) => sessionDto(s, "Active"));

  const getPreview = (workspaceId: WorkspaceId): PreviewSessionDto | null => {
    const active = listPreviews(workspaceId);
    return active.at(-1) ?? null;
  };

  const stopPreview = async (
    workspaceId: WorkspaceId,
    sandboxPort?: number,
  ): Promise<PreviewSessionDto | null> => {
    if (sandboxPort !== undefined) {
      const target = sessions.get(`${workspaceId}:${sandboxPort}`);
      if (target === undefined) return null;
      return await target.close();
    }
    const matching = [...sessions.values()].filter(
      (s) => s.workspaceId === workspaceId,
    );
    if (matching.length === 0) return null;
    const results = await Promise.all(matching.map((s) => s.close()));
    return results.at(-1) ?? null;
  };

  const destroyWorkspace = async (workspaceId: WorkspaceId): Promise<void> => {
    await stopPreview(workspaceId);
  };

  const closeAll = async (): Promise<void> => {
    const all = [...sessions.values()];
    await Promise.allSettled(all.map((s) => s.close()));
  };

  return {
    startPreview,
    getPreview,
    listPreviews,
    stopPreview,
    destroyWorkspace,
    closeAll,
  };
};

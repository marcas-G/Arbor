import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import type { Principal } from "@arbor/domain";
import { Effect } from "effect";
import type { WebSocket, WebSocketServer } from "ws";
import { LOCAL_PRINCIPAL } from "../auth.js";
import type { TransportResponse } from "../contracts.js";
import { isLoopbackListenerHost } from "../v1-transport-common.js";
import type { WebSocketFrame } from "../websocket.js";
import { acceptsBrowserBoundary, type WebTransportConfig } from "./boundary.js";

const DEFAULT_MAX_WS_CONNECTIONS = 64;
const DEFAULT_MAX_UNAUTHENTICATED_WS = 16;
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_RATE_WINDOW_MS = 10_000;
const DEFAULT_MAX_MESSAGES_PER_WINDOW = 120;
const DEFAULT_MAX_IP_MESSAGES_PER_WINDOW = 240;
export const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024;

export interface WebSocketGuardOptions {
  readonly maxConnections?: number;
  readonly maxUnauthenticatedConnections?: number;
  readonly authTimeoutMs?: number;
  readonly rateWindowMs?: number;
  readonly maxMessagesPerWindow?: number;
  readonly maxIpMessagesPerWindow?: number;
  readonly wsAlive?: WeakMap<WebSocket, boolean>;
}

export const attachWebSocketUpgradeHandler = (
  server: Server,
  wss: WebSocketServer,
  sockets: Set<WebSocket>,
  config: WebTransportConfig,
  allSockets: Set<WebSocket> = new Set<WebSocket>(),
  options: WebSocketGuardOptions = {},
): void => {
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_WS_CONNECTIONS;
  const maxUnauthenticated =
    options.maxUnauthenticatedConnections ?? DEFAULT_MAX_UNAUTHENTICATED_WS;
  const authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const maxMessagesPerWindow =
    options.maxMessagesPerWindow ?? DEFAULT_MAX_MESSAGES_PER_WINDOW;
  const maxIpMessagesPerWindow =
    options.maxIpMessagesPerWindow ?? DEFAULT_MAX_IP_MESSAGES_PER_WINDOW;

  const unauthenticatedSockets = new Set<WebSocket>();
  const ipMessageWindows = new Map<
    string,
    { count: number; resetAt: number }
  >();

  const checkIpRateLimit = (ip: string): boolean => {
    const now = Date.now();
    const existing = ipMessageWindows.get(ip);
    if (existing === undefined || now >= existing.resetAt) {
      if (ipMessageWindows.size > 1024) ipMessageWindows.clear();
      ipMessageWindows.set(ip, { count: 1, resetAt: now + rateWindowMs });
      return true;
    }
    existing.count += 1;
    return existing.count <= maxIpMessagesPerWindow;
  };

  server.on("upgrade", (request, socket: Duplex, head: Buffer) => {
    if (!acceptsBrowserBoundary(request, config)) {
      socket.end(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      return;
    }
    const path = (request.url ?? "").split("?")[0];
    if (path !== "/ws") {
      socket.destroy();
      return;
    }
    if (
      config.modelSetup?.configured === false ||
      (!config.authenticatorConfigured &&
        !isLoopbackListenerHost(config.host)) ||
      (config.authenticatorConfigured && config.authenticator === undefined)
    ) {
      socket.write(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      socket.destroy();
      return;
    }
    const cookieSession = config.authenticatorConfigured
      ? (config.sessionCookieStore?.resolve(request.headers.cookie) ?? null)
      : null;
    if (
      allSockets.size >= maxConnections ||
      (config.authenticatorConfigured &&
        cookieSession === null &&
        unauthenticatedSockets.size >= maxUnauthenticated)
    ) {
      socket.write(
        "HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      socket.destroy();
      return;
    }

    const remoteIp = request.socket.remoteAddress ?? "127.0.0.1";

    wss.handleUpgrade(request, socket, head, (ws) => {
      allSockets.add(ws);
      options.wsAlive?.set(ws, true);
      ws.on("pong", () => {
        options.wsAlive?.set(ws, true);
      });
      let viewAuthenticated =
        !config.authenticatorConfigured || cookieSession !== null;
      let authenticatedPrincipal: Principal | undefined =
        !config.authenticatorConfigured
          ? (LOCAL_PRINCIPAL as Principal)
          : cookieSession?.principal;
      let connectionClosed = false;
      let firstViewAuthenticationInFlight = false;
      let connWindowStart = Date.now();
      let connWindowCount = 0;

      if (viewAuthenticated) {
        sockets.add(ws);
      } else {
        unauthenticatedSockets.add(ws);
      }

      const authTimer = !viewAuthenticated
        ? setTimeout(() => {
            if (!viewAuthenticated && !connectionClosed) {
              ws.close(1008, "authentication timeout");
              ws.terminate();
            }
          }, authTimeoutMs)
        : undefined;
      authTimer?.unref();

      const sendSafe = (payload: unknown): void => {
        if (connectionClosed || ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
          ws.close(1008, "backpressure limit exceeded");
          ws.terminate();
          return;
        }
        ws.send(JSON.stringify(payload));
      };

      ws.on("close", () => {
        connectionClosed = true;
        if (authTimer !== undefined) clearTimeout(authTimer);
        sockets.delete(ws);
        unauthenticatedSockets.delete(ws);
        allSockets.delete(ws);
      });

      ws.on("error", () => {
        connectionClosed = true;
        if (authTimer !== undefined) clearTimeout(authTimer);
        sockets.delete(ws);
        unauthenticatedSockets.delete(ws);
        allSockets.delete(ws);
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
          ws.terminate();
        }
      });

      ws.on("message", (data) => {
        const now = Date.now();
        if (now - connWindowStart >= rateWindowMs) {
          connWindowStart = now;
          connWindowCount = 0;
        }
        connWindowCount += 1;
        if (
          connWindowCount > maxMessagesPerWindow ||
          !checkIpRateLimit(remoteIp)
        ) {
          ws.close(1008, "rate limit exceeded");
          ws.terminate();
          return;
        }

        void (async () => {
          let frame: WebSocketFrame;
          try {
            const parsed = JSON.parse(data.toString());
            if (
              typeof parsed !== "object" ||
              parsed === null ||
              Array.isArray(parsed)
            ) {
              throw new Error("frame must be an object");
            }
            frame = parsed as WebSocketFrame;
          } catch {
            sendSafe({
              ok: false,
              status: 400,
              problem: { code: "transport/invalid-request" },
            });
            if (!viewAuthenticated) {
              ws.close(1008, "view authentication required");
            }
            return;
          }

          let response: TransportResponse<unknown>;
          if (frame.kind === "view") {
            if (!viewAuthenticated) {
              if (firstViewAuthenticationInFlight) return;
              firstViewAuthenticationInFlight = true;
              let authorizationFailure: TransportResponse<unknown> | null =
                null;
              let resolvedPrincipal: Principal | undefined;
              try {
                if (
                  config.webSocket.authorizeViewFrameWithPrincipal !== undefined
                ) {
                  const authResult = await Effect.runPromise(
                    config.webSocket.authorizeViewFrameWithPrincipal(frame),
                  );
                  authorizationFailure = authResult.failure;
                  resolvedPrincipal = authResult.principal;
                } else {
                  authorizationFailure = await Effect.runPromise(
                    config.webSocket.authorizeViewFrame(frame),
                  );
                }
              } finally {
                firstViewAuthenticationInFlight = false;
              }
              if (connectionClosed || ws.readyState !== ws.OPEN) return;
              if (authorizationFailure !== null) {
                sendSafe(authorizationFailure);
                ws.close(1008, "view authentication required");
                ws.terminate();
                return;
              }
              if (authTimer !== undefined) clearTimeout(authTimer);
              viewAuthenticated = true;
              authenticatedPrincipal = resolvedPrincipal;
              unauthenticatedSockets.delete(ws);
              sockets.add(ws);
            }
            response = await Effect.runPromise(
              config.webSocket.handleAuthorizedViewFrame(
                frame,
                authenticatedPrincipal,
              ),
            );
          } else if (frame.kind === "command") {
            const effectiveFrame =
              cookieSession !== null &&
              (frame.token === undefined || frame.token.trim() === "local")
                ? { ...frame, token: cookieSession.credentialToken }
                : frame;
            response = await Effect.runPromise(
              config.webSocket.handleFrame(effectiveFrame),
            );
            if (!viewAuthenticated && !response.ok && response.status === 401) {
              sendSafe(response);
              ws.close(1008, "authentication failed");
              ws.terminate();
              return;
            }
          } else {
            sendSafe({
              ok: false,
              status: 400,
              problem: { code: "transport/invalid-request" },
            });
            if (!viewAuthenticated) {
              ws.close(1008, "view authentication required");
            }
            return;
          }
          sendSafe(response);
        })().catch((err) => {
          console.error("[arbor] websocket frame handling error:", err);
          firstViewAuthenticationInFlight = false;
          if (connectionClosed || ws.readyState !== ws.OPEN) return;
          sendSafe({
            ok: false,
            status: 500,
            problem: { code: "transport/internal-error" },
          });
          if (!viewAuthenticated) {
            ws.close(1011, "internal server error");
          }
        });
      });
    });
  });
};

import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import { Effect } from "effect";
import type { WebSocket, WebSocketServer } from "ws";
import type { TransportResponse } from "../contracts.js";
import { isLoopbackListenerHost } from "../v1-routes.js";
import type { WebSocketFrame } from "../websocket.js";
import { acceptsBrowserBoundary, type WebTransportConfig } from "./boundary.js";

export const attachWebSocketUpgradeHandler = (
  server: Server,
  wss: WebSocketServer,
  sockets: Set<WebSocket>,
  config: WebTransportConfig,
): void => {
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
    wss.handleUpgrade(request, socket, head, (ws) => {
      let viewAuthenticated = !config.authenticatorConfigured;
      let connectionClosed = false;
      let firstViewAuthenticationInFlight = false;
      if (viewAuthenticated) sockets.add(ws);
      ws.on("close", () => {
        connectionClosed = true;
        sockets.delete(ws);
      });
      ws.on("message", (data) => {
        void (async () => {
          let frame: WebSocketFrame;
          try {
            frame = JSON.parse(data.toString()) as WebSocketFrame;
          } catch {
            ws.send(
              JSON.stringify({
                ok: false,
                status: 400,
                problem: { code: "transport/invalid-request" },
              }),
            );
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
              let authorizationFailure: TransportResponse<unknown> | null;
              try {
                authorizationFailure = await Effect.runPromise(
                  config.webSocket.authorizeViewFrame(frame),
                );
              } finally {
                firstViewAuthenticationInFlight = false;
              }
              if (connectionClosed || ws.readyState !== ws.OPEN) return;
              if (authorizationFailure !== null) {
                ws.close(1008, "view authentication required");
                return;
              }
              viewAuthenticated = true;
              sockets.add(ws);
            }
            response = await Effect.runPromise(
              config.webSocket.handleAuthorizedViewFrame(frame),
            );
          } else {
            response = await Effect.runPromise(
              config.webSocket.handleFrame(frame),
            );
          }
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify(response));
          }
        })().catch(() => {
          firstViewAuthenticationInFlight = false;
          if (connectionClosed || ws.readyState !== ws.OPEN) return;
          ws.send(
            JSON.stringify({
              ok: false,
              status: 500,
              problem: { code: "transport/internal-error" },
            }),
          );
          if (!viewAuthenticated) {
            ws.close(1011, "internal server error");
          }
        });
      });
    });
  });
};

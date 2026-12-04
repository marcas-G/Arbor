import { createServer } from "node:http";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { type WebSocket, WebSocketServer } from "ws";
import type { TransportResponse } from "./contracts.js";
import {
  handleHostConfigRequest,
  isHostConfigPath,
} from "./host-config-routes.js";
import type { HttpTransportRequest } from "./http.js";
import {
  type InvalidationFrame,
  JOURNAL_WATERMARK_SQL,
  makeInvalidationFanout,
} from "./invalidation.js";
import {
  acceptsBrowserBoundary,
  isApiPath,
  isStaticCandidate,
  sendBytes,
  type WebTransportConfig,
  type WebTransportHandle,
} from "./server/boundary.js";
import {
  handleModelSetupRoute,
  handleProjectDirectories,
  handleStaticRoute,
  handleViewsRoute,
  readLocalProjectDirectory,
  readLocalProjectResourceProfiles,
  streamConversationProgress,
} from "./server/local-routes.js";
import { attachWebSocketUpgradeHandler } from "./server/websocket-upgrade.js";
import {
  handleBatch4PlatformRoute,
  isBatch4PlatformRoute,
} from "./v1-batch4-platform-handlers.js";
import {
  handleMcpHooksTerminalRoute,
  isMcpHooksTerminalRoute,
} from "./v1-mcp-hooks-terminal-handlers.js";
import {
  handleV1Request,
  isLoopbackListenerHost,
  readJsonBody as readBody,
  sendJson,
} from "./v1-routes.js";
import {
  handleWorkspaceFilesFinOpsRoute,
  isWorkspaceFilesFinOpsRoute,
} from "./v1-workspace-files-handlers.js";
import {
  handleWorkspaceInteractionRoute,
  isWorkspaceInteractionRoute,
} from "./v1-workspace-interactions-handlers.js";

export type { WebTransportConfig, WebTransportHandle };

/**
 * Same-origin node binding — static dist hosting, the frozen HTTP shell
 * (`/views/:view`, `/commands`), the WS shell plus the server-push
 * invalidation channel. Transport semantics stay in the frozen pure shells.
 */
export const startWebTransport = async (
  config: WebTransportConfig,
): Promise<WebTransportHandle> => {
  if (!config.authenticatorConfigured && !isLoopbackListenerHost(config.host)) {
    throw new Error(
      "web transport: a non-loopback listener requires an explicitly configured authenticator",
    );
  }

  const fanout = makeInvalidationFanout();
  const lastWatermark = { value: 0 };

  const server = createServer((request, response) => {
    void (async () => {
      if (!acceptsBrowserBoundary(request, config)) {
        sendJson(response, 403, {
          ok: false,
          problem: { code: "transport/untrusted-origin" },
        });
        return;
      }
      const url = request.url ?? "/";
      const path = url.split("?")[0] ?? url;
      const method = (request.method ?? "GET").toUpperCase();

      if (path === "/runtime" && method === "GET") {
        if (config.runtimeInfo === undefined) {
          response.writeHead(404).end();
        } else {
          sendJson(response, 200, config.runtimeInfo);
        }
        return;
      }

      if (path === "/model-setup") {
        await handleModelSetupRoute(request, response, method, config);
        return;
      }

      if (isHostConfigPath(path)) {
        await handleHostConfigRequest(request, response, path, method, config);
        return;
      }

      if (path === "/api/v1" || path.startsWith("/api/v1/")) {
        await handleV1Request(request, response, path, method, config);
        return;
      }

      if (isWorkspaceFilesFinOpsRoute(path)) {
        await handleWorkspaceFilesFinOpsRoute(
          request,
          response,
          path,
          method,
          config,
        );
        return;
      }

      if (isMcpHooksTerminalRoute(path)) {
        await handleMcpHooksTerminalRoute(
          request,
          response,
          path,
          method,
          config,
        );
        return;
      }

      if (isBatch4PlatformRoute(path)) {
        await handleBatch4PlatformRoute(
          request,
          response,
          path,
          method,
          config,
        );
        return;
      }

      if (isWorkspaceInteractionRoute(path)) {
        await handleWorkspaceInteractionRoute(
          request,
          response,
          path,
          method,
          config,
        );
        return;
      }

      if (config.modelSetup?.configured === false && isApiPath(path)) {
        sendJson(response, 503, {
          ok: false,
          problem: { code: "model/configuration-required" },
        });
        return;
      }

      const progressMatch = /^\/conversation-progress\/([^/]+)$/.exec(path);
      if (progressMatch !== null && method === "GET") {
        await streamConversationProgress(
          request,
          response,
          decodeURIComponent(progressMatch[1] ?? ""),
          config,
        );
        return;
      }

      if (path === "/projects" && method === "GET") {
        await readLocalProjectDirectory(request, response, config);
        return;
      }

      if (path === "/project-resources" && method === "GET") {
        await readLocalProjectResourceProfiles(request, response, config);
        return;
      }

      if (path === "/project-directories") {
        await handleProjectDirectories(request, response, config);
        return;
      }

      if (path.startsWith("/views/")) {
        await handleViewsRoute(request, response, method, path, config);
        return;
      }

      if (config.staticRoot !== undefined && isStaticCandidate(method, path)) {
        handleStaticRoute(response, config.staticRoot, url, method);
        return;
      }

      const body =
        method === "GET" || method === "HEAD"
          ? undefined
          : await readBody(request);
      const authorization = request.headers.authorization;
      const shellRequest: HttpTransportRequest = {
        method,
        path,
        ...(authorization !== undefined ? { authorization } : {}),
        body,
      };
      const result = await Effect.runPromise(config.http.handle(shellRequest));
      const payload: TransportResponse<unknown> = result;
      sendBytes(
        response,
        payload.status,
        "application/json; charset=utf-8",
        "no-store",
        Buffer.from(JSON.stringify(payload)),
        method === "HEAD",
      );
    })().catch(() => {
      if (!response.headersSent) {
        response.writeHead(500).end();
      } else {
        response.end();
      }
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  attachWebSocketUpgradeHandler(server, wss, sockets, config);

  const pushInvalidations = (frame: InvalidationFrame): void => {
    const payload = JSON.stringify(frame);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  };
  fanout.subscribe(pushInvalidations);

  const pollOnce = async (): Promise<void> => {
    const rows = await Effect.runPromise(
      config.sql.unsafe<{ watermark: number }>(JOURNAL_WATERMARK_SQL),
    );
    const row = rows[0];
    const watermark = row === undefined ? 0 : Number(row.watermark);
    if (watermark > lastWatermark.value) {
      lastWatermark.value = watermark;
      fanout.publishWatermark(watermark);
    }
  };

  const timer = setInterval(() => {
    void pollOnce().catch(() => undefined);
  }, config.pollIntervalMs ?? 300);

  await new Promise<void>((resolveListening, rejectListening) => {
    const onError = (error: Error) => {
      clearInterval(timer);
      rejectListening(error);
    };
    server.once("error", onError);
    server.listen(config.port ?? 0, config.host ?? "127.0.0.1", () => {
      server.off("error", onError);
      resolveListening();
    });
  });

  const address = server.address();
  const port =
    typeof address === "object" && address !== null
      ? address.port
      : (config.port ?? 0);

  return {
    port,
    fanout,
    webSocketSubscriberCount: () => sockets.size,
    pollNow: pollOnce,
    close: async () => {
      clearInterval(timer);
      for (const ws of sockets) {
        ws.close();
      }
      await new Promise<void>((resolveClosed) => {
        wss.close(() => {
          resolveClosed();
        });
      });
      await new Promise<void>((resolveClosed) => {
        server.close(() => {
          resolveClosed();
        });
      });
    },
  };
};

/** Effect wiring face: builds the handle from the slice's SqlClient. */
export const startWebTransportEffect = (
  config: Omit<WebTransportConfig, "sql">,
): Effect.Effect<WebTransportHandle, never, SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* Effect.promise(() => startWebTransport({ ...config, sql }));
  });

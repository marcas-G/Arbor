import { createServer, type ServerResponse } from "node:http";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { type WebSocket, WebSocketServer } from "ws";
import type { TransportResponse } from "./contracts.js";
import { makeProblem, unsupportedMediaTypeProblem } from "./errors.js";
import {
  handleHostConfigRequest,
  isHostConfigPath,
} from "./host-config-routes.js";
import type { HttpTransportRequest } from "./http.js";
import {
  allowedMethodsForKnownV1Path,
  applyLegacyDeprecationHeaders,
  isJsonContentTypeAcceptable,
  resolveLegacySuccessorPath,
  sendMethodNotAllowed,
} from "./http-standards.js";
import {
  type InvalidationFrame,
  JOURNAL_WATERMARK_WITH_SCOPE_SQL,
  makeInvalidationFanout,
} from "./invalidation.js";
import { runWithRequestTrace } from "./request-context.js";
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
  streamExecutionProgress,
} from "./server/local-routes.js";
import {
  applyCookieFallback,
  dispatchSessionEndpoint,
  makeSessionCookieStore,
} from "./server/session-cookie.js";
import {
  attachWebSocketUpgradeHandler,
  MAX_WS_BUFFERED_BYTES,
} from "./server/websocket-upgrade.js";
import {
  handleBatch4PlatformRoute,
  isBatch4PlatformRoute,
} from "./v1-batch4-platform-handlers.js";
import {
  handleMcpHooksTerminalRoute,
  isMcpHooksTerminalRoute,
  stopAllSharedBackgroundProcesses,
} from "./v1-mcp-hooks-terminal-handlers.js";
import { evaluateTransportReadiness, handleV1Request } from "./v1-routes.js";
import {
  authorizeV1,
  DEFAULT_MAX_BODY_BYTES,
  isLoopbackListenerHost,
  readStrictJsonBody,
  runSerializedSqlRead,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
} from "./v1-transport-common.js";
import {
  handleWorkspaceFilesFinOpsRoute,
  isWorkspaceFilesFinOpsRoute,
} from "./v1-workspace-files-handlers.js";
import {
  handleWorkspaceInteractionRoute,
  isWorkspaceInteractionRoute,
} from "./v1-workspace-interactions-handlers.js";

export type { WebTransportConfig, WebTransportHandle };

const WS_MAX_PAYLOAD_BYTES = 1024 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
/** Keep-alive timeout > reverse-proxy defaults (prevents Node 5s vs Caddy/Nginx 502 resets). */
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000;
/** Node requires headersTimeout strictly greater than keepAliveTimeout. */
export const HTTP_HEADERS_TIMEOUT_MS = 66_000;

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
  const sseResponses = new Set<ServerResponse>();
  const sessionCookieStore = makeSessionCookieStore();
  const runtimeConfig: WebTransportConfig = {
    ...config,
    sseResponses,
    invalidationFanout: fanout,
    sessionCookieStore,
  };

  const server = createServer((request, response) => {
    runWithRequestTrace(request, response, (trace) => {
      void (async () => {
        if (!acceptsBrowserBoundary(request, runtimeConfig)) {
          sendProblem(
            response,
            makeProblem(
              "transport/untrusted-origin",
              "forbidden",
              "non-retryable",
            ),
          );
          return;
        }
        const url = request.url ?? "/";
        const path = url.split("?")[0] ?? url;
        const method = (request.method ?? "GET").toUpperCase();

        if (path === "/healthz" && (method === "GET" || method === "HEAD")) {
          sendJson(response, 200, {
            ok: true,
            status: 200,
            body: { processAlive: true },
          });
          return;
        }

        if (path === "/readyz" && (method === "GET" || method === "HEAD")) {
          const { ready, readiness } =
            await evaluateTransportReadiness(runtimeConfig);
          sendJson(response, ready ? 200 : 503, {
            ok: ready,
            status: ready ? 200 : 503,
            ...(ready
              ? {}
              : {
                  problem: makeProblem(
                    "health/not-ready",
                    "unavailable",
                    "retryable",
                    {
                      dbOpen: readiness.dbOpen,
                      migrationBaseline: readiness.migrationBaseline,
                      t1RecoveryComplete: readiness.t1RecoveryComplete,
                    },
                  ),
                }),
            body: readiness,
          });
          return;
        }

        if (path === "/runtime" && (method === "GET" || method === "HEAD")) {
          if (runtimeConfig.runtimeInfo === undefined) {
            response.writeHead(404).end();
          } else {
            sendJson(response, 200, runtimeConfig.runtimeInfo);
          }
          return;
        }

        if (
          await dispatchSessionEndpoint(
            request,
            response,
            path,
            method,
            runtimeConfig,
            sessionCookieStore,
          )
        ) {
          return;
        }

        applyCookieFallback(request, runtimeConfig, sessionCookieStore);

        if (path === "/model-setup") {
          await handleModelSetupRoute(request, response, method, runtimeConfig);
          return;
        }

        if (isHostConfigPath(path)) {
          await handleHostConfigRequest(
            request,
            response,
            path,
            method,
            runtimeConfig,
          );
          return;
        }

        if (path === "/api/v1" || path.startsWith("/api/v1/")) {
          await handleV1Request(request, response, path, method, runtimeConfig);
          return;
        }

        if (
          isWorkspaceFilesFinOpsRoute(path) ||
          isMcpHooksTerminalRoute(path) ||
          isBatch4PlatformRoute(path) ||
          isWorkspaceInteractionRoute(path)
        ) {
          const principal = await authorizeV1(request, response, runtimeConfig);
          if (principal === null) return;
          for (const segment of path.split("/")) {
            if (safeDecodePathSegment(segment) === null) {
              sendProblem(
                response,
                makeProblem(
                  "transport/invalid-request",
                  "validation",
                  "non-retryable",
                  { detail: "invalid URL percent-encoding" },
                ),
              );
              return;
            }
          }
          if (runtimeConfig.modelSetup?.configured === false) {
            sendProblem(
              response,
              makeProblem(
                "model/configuration-required",
                "unavailable",
                "retryable",
              ),
            );
            return;
          }
          const dispatchMethod = method === "HEAD" ? "GET" : method;
          const legacyAllowed = (() => {
            if (path === "/host-workspace/permission-mode") return ["POST"];
            const successor = resolveLegacySuccessorPath(path);
            return successor !== null
              ? allowedMethodsForKnownV1Path(successor)
              : null;
          })();
          if (
            legacyAllowed !== null &&
            !legacyAllowed.includes(dispatchMethod)
          ) {
            sendMethodNotAllowed(response, legacyAllowed);
            return;
          }
          applyLegacyDeprecationHeaders(response, path);
          if (
            (method === "POST" || method === "PUT" || method === "PATCH") &&
            !isJsonContentTypeAcceptable(request)
          ) {
            sendProblem(
              response,
              unsupportedMediaTypeProblem(
                request.headers["content-type"] ?? "",
              ),
            );
            return;
          }
          const handled = isWorkspaceFilesFinOpsRoute(path)
            ? await handleWorkspaceFilesFinOpsRoute(
                request,
                response,
                path,
                dispatchMethod,
                runtimeConfig,
              )
            : isMcpHooksTerminalRoute(path)
              ? await handleMcpHooksTerminalRoute(
                  request,
                  response,
                  path,
                  dispatchMethod,
                  runtimeConfig,
                )
              : isBatch4PlatformRoute(path)
                ? await handleBatch4PlatformRoute(
                    request,
                    response,
                    path,
                    dispatchMethod,
                    runtimeConfig,
                  )
                : await handleWorkspaceInteractionRoute(
                    request,
                    response,
                    path,
                    dispatchMethod,
                    runtimeConfig,
                  );
          if (!handled) {
            sendMethodNotAllowed(response, legacyAllowed ?? ["GET", "POST"]);
          }
          return;
        }

        if (runtimeConfig.modelSetup?.configured === false && isApiPath(path)) {
          sendProblem(
            response,
            makeProblem(
              "model/configuration-required",
              "unavailable",
              "retryable",
            ),
          );
          return;
        }

        const progressMatch = /^\/conversation-progress\/([^/]+)$/u.exec(path);
        if (progressMatch !== null && method === "GET") {
          const decodedMessageId = safeDecodePathSegment(
            progressMatch[1] ?? "",
          );
          if (
            decodedMessageId === null ||
            decodedMessageId.trim().length === 0
          ) {
            sendProblem(
              response,
              makeProblem(
                "transport/invalid-request",
                "validation",
                "non-retryable",
                { detail: "invalid conversation messageId" },
              ),
            );
            return;
          }
          await streamConversationProgress(
            request,
            response,
            decodedMessageId,
            runtimeConfig,
          );
          return;
        }

        const execProgressMatch =
          /^\/conversation-progress\/executions\/([^/]+)$/u.exec(path);
        if (execProgressMatch !== null && method === "GET") {
          const decodedExecutionId = safeDecodePathSegment(
            execProgressMatch[1] ?? "",
          );
          if (
            decodedExecutionId === null ||
            decodedExecutionId.trim().length === 0
          ) {
            sendProblem(
              response,
              makeProblem(
                "transport/invalid-request",
                "validation",
                "non-retryable",
                { detail: "invalid executionId" },
              ),
            );
            return;
          }
          await streamExecutionProgress(
            request,
            response,
            decodedExecutionId,
            runtimeConfig,
          );
          return;
        }

        if (path === "/projects" && (method === "GET" || method === "HEAD")) {
          await readLocalProjectDirectory(request, response, runtimeConfig);
          return;
        }

        if (
          path === "/project-resources" &&
          (method === "GET" || method === "HEAD")
        ) {
          await readLocalProjectResourceProfiles(
            request,
            response,
            runtimeConfig,
          );
          return;
        }

        if (path === "/project-directories") {
          await handleProjectDirectories(request, response, runtimeConfig);
          return;
        }

        if (path.startsWith("/views/")) {
          await handleViewsRoute(
            request,
            response,
            method,
            path,
            runtimeConfig,
          );
          return;
        }

        if (
          runtimeConfig.staticRoot !== undefined &&
          isStaticCandidate(method, path)
        ) {
          handleStaticRoute(response, runtimeConfig.staticRoot, url, method);
          return;
        }

        let body: unknown;
        if (method !== "GET" && method !== "HEAD") {
          const read = await readStrictJsonBody(
            request,
            response,
            DEFAULT_MAX_BODY_BYTES,
            { requireObject: true },
          );
          if (!read.ok) return;
          body = read.body;
        }
        if (
          method === "POST" &&
          path === "/commands" &&
          runtimeConfig.lifecycleHooksRuntime !== undefined &&
          typeof body === "object" &&
          body !== null &&
          (body as { readonly commandType?: unknown }).commandType ===
            "SubmitHumanMessage"
        ) {
          const cmdBody = body as {
            readonly payload?: {
              readonly rootWorkspaceId?: unknown;
              readonly workspaceId?: unknown;
              readonly content?: unknown;
              readonly text?: unknown;
            };
          };
          const wsId =
            typeof cmdBody.payload?.rootWorkspaceId === "string"
              ? cmdBody.payload.rootWorkspaceId
              : typeof cmdBody.payload?.workspaceId === "string"
                ? cmdBody.payload.workspaceId
                : "";
          if (wsId.length > 0) {
            const hookOutcome = await runtimeConfig.lifecycleHooksRuntime.run({
              payload: {
                event: "UserPromptSubmit",
                workspaceId: wsId,
                ...(typeof cmdBody.payload?.content === "string"
                  ? { promptPreview: cmdBody.payload.content.slice(0, 500) }
                  : typeof cmdBody.payload?.text === "string"
                    ? { promptPreview: cmdBody.payload.text.slice(0, 500) }
                    : {}),
              },
            });
            if (!hookOutcome.allowed) {
              sendProblem(
                response,
                makeProblem(
                  "lifecycle/hook-blocked",
                  "validation",
                  "non-retryable",
                  {
                    hookId: hookOutcome.blockedByHookId ?? "unknown",
                    detail:
                      hookOutcome.feedbackToModel ??
                      "Blocked by UserPromptSubmit lifecycle hook",
                  },
                ),
              );
              return;
            }
          }
        }
        const authorization = request.headers.authorization;
        const shellRequest: HttpTransportRequest = {
          method,
          path,
          ...(authorization !== undefined ? { authorization } : {}),
          body,
        };
        const result = await Effect.runPromise(
          runtimeConfig.http.handle(shellRequest),
        );
        const payload: TransportResponse<unknown> = result;
        sendBytes(
          response,
          payload.status,
          "application/json; charset=utf-8",
          "no-store",
          Buffer.from(JSON.stringify(payload)),
          method === "HEAD",
        );
      })().catch((error) => {
        console.error(
          JSON.stringify({
            event: "http.internal_error",
            requestId: trace.requestId,
            correlationId: trace.clientCorrelationId,
            method: request.method,
            path: request.url,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        if (!response.headersSent) {
          sendJson(response, 500, {
            ok: false,
            status: 500,
            problem: makeProblem(
              "transport/internal-error",
              "internal-error",
              "non-retryable",
            ),
          });
        } else {
          response.end();
        }
      });
    });
  });

  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  server.requestTimeout = 30_000;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
  });
  const sockets = new Set<WebSocket>();
  const allSockets = new Set<WebSocket>();
  const wsAlive = new WeakMap<WebSocket, boolean>();
  attachWebSocketUpgradeHandler(
    server,
    wss,
    sockets,
    runtimeConfig,
    allSockets,
    { ...config.webSocketGuards, wsAlive },
  );

  const pushInvalidations = (frame: InvalidationFrame): void => {
    const payload = JSON.stringify(frame);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) {
        if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
          ws.close(1008, "backpressure limit exceeded");
          ws.terminate();
          continue;
        }
        ws.send(payload);
      }
    }
  };
  fanout.subscribe(pushInvalidations);

  let polling = false;
  const pollOnce = async (): Promise<void> => {
    if (polling) return;
    polling = true;
    try {
      const rows = await runSerializedSqlRead(
        runtimeConfig.sql,
        runtimeConfig.sql.unsafe<{
          readonly watermark: number;
          readonly project_id?: string | null;
        }>(JOURNAL_WATERMARK_WITH_SCOPE_SQL),
      );
      const row = rows[0];
      const watermark = row === undefined ? 0 : Number(row.watermark);
      if (watermark > lastWatermark.value) {
        lastWatermark.value = watermark;
        const scope =
          typeof row?.project_id === "string" && row.project_id.length > 0
            ? { projectId: row.project_id }
            : undefined;
        fanout.publishWatermark(watermark, scope);
      }
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(() => {
    void pollOnce().catch((error) => {
      console.error(
        JSON.stringify({
          event: "transport.watermark_poll_error",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    });
  }, config.pollIntervalMs ?? 300);
  timer.unref();

  const wsPingTimer = setInterval(() => {
    for (const ws of allSockets) {
      if (ws.readyState !== ws.OPEN) continue;
      if (wsAlive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      wsAlive.set(ws, false);
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  wsPingTimer.unref();

  await new Promise<void>((resolveListening, rejectListening) => {
    const onError = (error: Error) => {
      clearInterval(timer);
      clearInterval(wsPingTimer);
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
      clearInterval(wsPingTimer);
      for (const ws of allSockets) {
        ws.terminate();
      }
      allSockets.clear();
      sockets.clear();
      for (const sseRes of sseResponses) {
        if (!sseRes.writableEnded && !sseRes.destroyed) {
          sseRes.end();
        }
      }
      sseResponses.clear();
      sessionCookieStore.clear();
      stopAllSharedBackgroundProcesses();
      await new Promise<void>((resolveClosed) => {
        wss.close(() => {
          resolveClosed();
        });
      });
      server.closeAllConnections();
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

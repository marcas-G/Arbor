import type { IncomingMessage, ServerResponse } from "node:http";
import type { Principal } from "@arbor/domain";
import type {
  ProjectDirectoryService,
  ProjectResourceProfilePortService,
} from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { LOCAL_PRINCIPAL } from "../auth.js";
import type { ConversationProgressHub } from "../conversation-progress.js";
import { makeProblem } from "../errors.js";
import type { HttpShell } from "../http.js";
import {
  SECURITY_RESPONSE_HEADERS,
  sendStandardProblem,
} from "../http-standards.js";
import type { InvalidationFanout } from "../invalidation.js";
import {
  bearerToken,
  isLoopbackListenerHost,
  type V1TransportConfig,
} from "../v1-transport-common.js";
import type { WebSocketShell } from "../websocket.js";
import type { SessionCookieStore } from "./session-cookie.js";
import type { WebSocketGuardOptions } from "./websocket-upgrade.js";

export interface WebTransportConfig extends V1TransportConfig {
  readonly http: HttpShell;
  readonly webSocket: WebSocketShell;
  readonly conversationProgress?: ConversationProgressHub | undefined;
  /** Journal-tail watermark source (SqlClient-backed). */
  readonly sql: SqlClient;
  readonly projectDirectory: ProjectDirectoryService;
  /** Host-owned Profile registry; absent means an empty catalog. */
  readonly projectResourceProfiles?: ProjectResourceProfilePortService;
  /** Vite build output; absent disables static hosting. */
  readonly staticRoot?: string | undefined;
  readonly port?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly webSocketGuards?: WebSocketGuardOptions | undefined;
  readonly sessionCookieStore?: SessionCookieStore | undefined;
}

export interface WebTransportHandle {
  readonly port: number;
  readonly fanout: InvalidationFanout;
  /** Current count of local sockets admitted to the invalidation fanout. */
  readonly webSocketSubscriberCount: () => number;
  /** Force one watermark poll (test hook). */
  readonly pollNow: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export const isApiPath = (path: string): boolean =>
  path === "/auth/exchange" ||
  path === "/auth/logout" ||
  path === "/api/v1" ||
  path.startsWith("/api/v1/") ||
  path === "/model-setup" ||
  path === "/runtime" ||
  path === "/commands" ||
  path === "/projects" ||
  path === "/project-resources" ||
  path === "/project-directories" ||
  path.startsWith("/host-workspace/") ||
  path.startsWith("/host-config/") ||
  path.startsWith("/views/") ||
  path === "/views" ||
  path.startsWith("/conversation-progress/");

/** Every GET/HEAD that is NOT an API path goes to the static face. */
export const isStaticCandidate = (method: string, path: string): boolean =>
  (method === "GET" || method === "HEAD") && !isApiPath(path);

export const sendBytes = (
  response: ServerResponse,
  status: number,
  contentType: string,
  cacheControl: string,
  bytes: Buffer,
  headOnly: boolean,
): void => {
  response.writeHead(status, {
    "content-type": contentType,
    "cache-control": cacheControl,
    ...SECURITY_RESPONSE_HEADERS,
    "content-length": bytes.byteLength,
  });
  response.end(headOnly ? undefined : bytes);
};

/** Local-user authority is safe only on the intended loopback origin. Origin
 * alone is insufficient: a rebinding domain can resolve to the loopback IP.
 * Native clients may omit Origin; browser-supplied opaque/foreign origins fail.
 * Forwarded headers never establish local authority. */
export const acceptsBrowserBoundary = (
  request: IncomingMessage,
  config: WebTransportConfig,
): boolean => {
  const host = request.headers.host;
  if (host === undefined) return false;
  try {
    const target = new URL(`http://${host}`);
    if (
      target.username !== "" ||
      target.password !== "" ||
      target.pathname !== "/" ||
      target.search !== "" ||
      target.hash !== ""
    ) {
      return false;
    }
    if (!config.authenticatorConfigured) {
      if (
        !isLoopbackListenerHost(target.hostname) ||
        Number(target.port || "80") !== request.socket.localPort
      ) {
        return false;
      }
    }
    const origin = request.headers.origin;
    if (origin !== undefined) {
      if (Array.isArray(origin) || origin.trim().length === 0) {
        return false;
      }
      const source = new URL(origin);
      if (
        source.origin !== origin ||
        source.host !== target.host ||
        (source.protocol !== "http:" &&
          !(config.authenticatorConfigured && source.protocol === "https:"))
      ) {
        return false;
      }
    }
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    const method = (request.method ?? "GET").toUpperCase();
    const isMutating =
      method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    const rawFetchSite = request.headers["sec-fetch-site"];
    const fetchSite =
      typeof rawFetchSite === "string"
        ? rawFetchSite.trim().toLowerCase()
        : Array.isArray(rawFetchSite)
          ? "cross-site"
          : undefined;
    if (
      (fetchSite === "cross-site" || fetchSite === "same-site") &&
      (isApiPath(path) || path === "/ws" || isMutating)
    ) {
      return false;
    }
    if (
      !config.authenticatorConfigured &&
      fetchSite === "none" &&
      origin !== undefined
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
};

export const authenticateLocalSensitiveRead = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: WebTransportConfig,
  unsupportedPrincipal: { readonly status: number; readonly code: string },
): Promise<Principal | null> => {
  if (!config.authenticatorConfigured && !isLoopbackListenerHost(config.host)) {
    sendStandardProblem(
      response,
      makeProblem(
        "auth/local-listener-required",
        "unavailable",
        "non-retryable",
      ),
    );
    return null;
  }
  const token = bearerToken(request.headers.authorization);
  const principal = !config.authenticatorConfigured
    ? (LOCAL_PRINCIPAL as Principal)
    : config.authenticator === undefined
      ? null
      : await Effect.runPromise(
          config.authenticator.authenticate(token === null ? null : { token }),
        ).catch(() => null);
  if (principal === null) {
    sendStandardProblem(
      response,
      makeProblem("auth/unauthenticated", "unauthenticated", "non-retryable"),
    );
    return null;
  }
  if (String(principal) !== LOCAL_PRINCIPAL) {
    sendStandardProblem(
      response,
      makeProblem(
        unsupportedPrincipal.code,
        unsupportedPrincipal.status === 403
          ? "forbidden"
          : unsupportedPrincipal.status === 503
            ? "unavailable"
            : "invalid-request",
        "non-retryable",
      ),
    );
    return null;
  }
  return principal;
};

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Principal } from "@arbor/domain";
import { Effect } from "effect";
import { LOCAL_PRINCIPAL, parseAuthorizationHeader } from "../auth.js";
import { makeProblem, unauthenticatedProblem } from "../errors.js";
import { sendMethodNotAllowed } from "../http-standards.js";
import {
  readStrictJsonBody,
  sendJson,
  sendProblem,
} from "../v1-transport-common.js";
import type { WebTransportConfig } from "./boundary.js";

export const SESSION_COOKIE_NAME = "arbor_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_MAX_AGE_SECONDS = 24 * 60 * 60;
const DEFAULT_MAX_SESSIONS = 256;
const SESSION_ID_PATTERN = /^[a-f0-9]{64}$/u;

export interface SessionCookieEntry {
  readonly authorization: string;
  readonly credentialToken: string;
  readonly principal: Principal;
  readonly expiresAt: number;
}

export interface SessionCookieStore {
  readonly issue: (
    authorization: string,
    credentialToken: string,
    principal: Principal,
  ) => string;
  readonly resolve: (
    cookieHeader: string | undefined,
  ) => SessionCookieEntry | null;
  readonly revoke: (cookieHeader: string | undefined) => void;
  readonly clear: () => void;
}

export const parseSessionCookieId = (
  cookieHeader: string | undefined,
): string | null => {
  if (cookieHeader === undefined || cookieHeader.length === 0) return null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${SESSION_COOKIE_NAME}=`)) continue;
    const value = trimmed.slice(SESSION_COOKIE_NAME.length + 1).trim();
    if (SESSION_ID_PATTERN.test(value)) {
      return value;
    }
  }
  return null;
};

export const makeSessionCookieStore = (options?: {
  readonly ttlMs?: number;
  readonly maxSessions?: number;
  readonly now?: () => number;
}): SessionCookieStore => {
  const ttlMs = options?.ttlMs ?? SESSION_TTL_MS;
  const maxSessions = options?.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const now = options?.now ?? Date.now;
  const sessions = new Map<string, SessionCookieEntry>();

  const pruneExpired = (currentTime: number): void => {
    for (const [sid, entry] of sessions.entries()) {
      if (entry.expiresAt <= currentTime) {
        sessions.delete(sid);
      }
    }
  };

  return {
    issue: (authorization, credentialToken, principal) => {
      const currentTime = now();
      pruneExpired(currentTime);
      while (sessions.size >= maxSessions) {
        const oldestKey = sessions.keys().next().value;
        if (oldestKey === undefined) break;
        sessions.delete(oldestKey);
      }
      const sid = randomBytes(32).toString("hex");
      sessions.set(sid, {
        authorization,
        credentialToken,
        principal,
        expiresAt: currentTime + ttlMs,
      });
      return sid;
    },
    resolve: (cookieHeader) => {
      const sid = parseSessionCookieId(cookieHeader);
      if (sid === null) return null;
      const entry = sessions.get(sid);
      if (entry === undefined) return null;
      if (entry.expiresAt <= now()) {
        sessions.delete(sid);
        return null;
      }
      return entry;
    },
    revoke: (cookieHeader) => {
      const sid = parseSessionCookieId(cookieHeader);
      if (sid !== null) {
        sessions.delete(sid);
      }
    },
    clear: () => {
      sessions.clear();
    },
  };
};

const isSecureRequest = (request: IncomingMessage): boolean =>
  (request.socket as { readonly encrypted?: boolean } | undefined)
    ?.encrypted === true || request.headers["x-forwarded-proto"] === "https";

export const formatSessionSetCookieHeader = (
  sid: string,
  request: IncomingMessage,
): string =>
  `${SESSION_COOKIE_NAME}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${isSecureRequest(request) ? "; Secure" : ""}`;

export const formatSessionClearCookieHeader = (
  request: IncomingMessage,
): string =>
  `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isSecureRequest(request) ? "; Secure" : ""}`;

export const shouldFallbackToSessionCookie = (
  authorizationHeader: string | undefined,
): boolean => {
  if (authorizationHeader === undefined) return true;
  const trimmed = authorizationHeader.trim();
  return trimmed.length === 0 || trimmed === "Bearer local";
};

const extractExchangeCredential = (
  body: unknown,
  authorizationHeader: string | undefined,
): {
  readonly authorization: string;
  readonly credentialToken: string;
} | null => {
  const rawBodyToken =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>).token
      : undefined;
  const bodyToken =
    typeof rawBodyToken === "string" ? rawBodyToken.trim() : undefined;
  const rawCandidate =
    bodyToken !== undefined && bodyToken.length > 0
      ? bodyToken
      : authorizationHeader;
  if (rawCandidate === undefined) return null;

  const parsed = parseAuthorizationHeader(rawCandidate);
  if (parsed !== null) {
    return {
      authorization: rawCandidate,
      credentialToken:
        parsed.scheme === "Basic" ? rawCandidate : parsed.credential,
    };
  }

  const trimmed = rawCandidate.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\r") ||
    trimmed.includes("\n") ||
    trimmed === "Basic" ||
    trimmed === "Bearer" ||
    trimmed.startsWith("Basic ") ||
    trimmed.startsWith("Basic\t") ||
    trimmed.startsWith("Bearer ") ||
    trimmed.startsWith("Bearer\t")
  ) {
    return null;
  }
  return {
    authorization: `Bearer ${trimmed}`,
    credentialToken: trimmed,
  };
};

type SessionRouteHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  config: WebTransportConfig,
  sessionStore: SessionCookieStore,
) => Promise<void> | void;

const handleExchangeRequest: SessionRouteHandler = async (
  request,
  response,
  method,
  config,
  sessionStore,
) => {
  if (method !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return;
  }

  let body: unknown;
  const contentType = request.headers["content-type"]?.toLowerCase() ?? "";
  const contentLength = Number.parseInt(
    request.headers["content-length"] ?? "0",
    10,
  );
  if (contentType.includes("application/json") || contentLength > 0) {
    const read = await readStrictJsonBody(request, response, 8192, {
      requireObject: true,
    });
    if (!read.ok) return;
    body = read.body;
  }

  if (!config.authenticatorConfigured) {
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        authenticated: true,
        principal: LOCAL_PRINCIPAL,
        cookieIssued: false,
      },
    });
    return;
  }

  if (config.authenticator === undefined) {
    sendProblem(
      response,
      makeProblem("auth/unavailable", "unavailable", "retryable"),
    );
    return;
  }

  const candidate = extractExchangeCredential(
    body,
    request.headers.authorization,
  );
  const principal =
    candidate === null
      ? null
      : await Effect.runPromise(
          config.authenticator.authenticate({
            token: candidate.credentialToken,
          }),
        ).catch(() => null);
  if (principal === null || candidate === null) {
    sendProblem(response, unauthenticatedProblem());
    return;
  }

  const sid = sessionStore.issue(
    candidate.authorization,
    candidate.credentialToken,
    principal,
  );
  sendJson(
    response,
    200,
    {
      ok: true,
      status: 200,
      body: {
        authenticated: true,
        principal: String(principal),
        cookieIssued: true,
      },
    },
    { "set-cookie": formatSessionSetCookieHeader(sid, request) },
  );
};

const handleEndSessionRequest: SessionRouteHandler = (
  request,
  response,
  method,
  _config,
  sessionStore,
) => {
  if (method !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return;
  }
  sessionStore.revoke(request.headers.cookie);
  sendJson(
    response,
    200,
    {
      ok: true,
      status: 200,
      body: { loggedOut: true },
    },
    { "set-cookie": formatSessionClearCookieHeader(request) },
  );
};

const SESSION_ROUTE_KINDS = new Map<string, "exchange" | "end-session">([
  ["/auth/exchange", "exchange"],
  ["/auth/logout", "end-session"],
]);

export const dispatchSessionEndpoint = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: WebTransportConfig,
  sessionStore: SessionCookieStore,
): Promise<boolean> => {
  const kind = SESSION_ROUTE_KINDS.get(path);
  switch (kind) {
    case "exchange":
      await handleExchangeRequest(
        request,
        response,
        method,
        config,
        sessionStore,
      );
      return true;
    case "end-session":
      handleEndSessionRequest(request, response, method, config, sessionStore);
      return true;
    default:
      return false;
  }
};

export const applyCookieFallback = (
  request: IncomingMessage,
  config: WebTransportConfig,
  sessionStore: SessionCookieStore,
): void => {
  if (
    !config.authenticatorConfigured ||
    !shouldFallbackToSessionCookie(request.headers.authorization)
  ) {
    return;
  }
  const cookieSession = sessionStore.resolve(request.headers.cookie);
  if (cookieSession !== null) {
    request.headers.authorization = cookieSession.authorization;
  }
};

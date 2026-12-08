import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

interface RequestTraceContext {
  readonly requestId: string;
  readonly clientCorrelationId: string | null;
}

const requestTraceStorage = new AsyncLocalStorage<RequestTraceContext>();

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:/-]{1,128}$/u;

export const sanitizeRequestIdHeader = (
  raw: string | ReadonlyArray<string> | undefined,
): string | null => {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return SAFE_REQUEST_ID.test(trimmed) ? trimmed : null;
};

export const resolveRequestTraceContext = (
  request: IncomingMessage,
): RequestTraceContext => {
  const incoming =
    sanitizeRequestIdHeader(request.headers["x-request-id"]) ??
    sanitizeRequestIdHeader(request.headers["x-correlation-id"]);
  return {
    requestId: incoming ?? `req_${randomUUID()}`,
    clientCorrelationId: incoming,
  };
};

export const runWithRequestTrace = <A>(
  request: IncomingMessage,
  response: ServerResponse,
  fn: (trace: RequestTraceContext) => A,
): A => {
  const trace = resolveRequestTraceContext(request);
  if (!response.headersSent && !response.hasHeader("x-request-id")) {
    response.setHeader("x-request-id", trace.requestId);
  }
  return requestTraceStorage.run(trace, () => fn(trace));
};

export const currentRequestId = (): string | null =>
  requestTraceStorage.getStore()?.requestId ?? null;

export const currentClientCorrelationId = (): string | null =>
  requestTraceStorage.getStore()?.clientCorrelationId ?? null;

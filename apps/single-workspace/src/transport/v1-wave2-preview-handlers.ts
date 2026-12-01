import type { IncomingMessage, ServerResponse } from "node:http";
import type { Problem } from "@arbor/api-contracts";
import {
  Principal,
  type Principal as PrincipalType,
  parse,
  WorkspaceId,
} from "@arbor/domain";
import { Effect, Exit, Schema } from "effect";
import { type AuthenticatorService, LOCAL_PRINCIPAL } from "./auth.js";
import {
  failureResponse,
  makeProblem,
  unauthenticatedProblem,
} from "./errors.js";
import {
  PreviewForbiddenError,
  PreviewPortUnavailableError,
  type WorkspacePreviewGateway,
} from "./workspace-preview-gateway.js";

const PreviewPortSchema = Schema.Int.pipe(
  Schema.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(65535),
  ),
);

const WorkspaceIdParamSchema = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1)),
);

export const StartPreviewBodySchema = Schema.Struct({
  workspaceId: WorkspaceIdParamSchema,
  port: PreviewPortSchema,
});

export const StopPreviewBodySchema = Schema.Struct({
  workspaceId: WorkspaceIdParamSchema,
  port: Schema.optional(PreviewPortSchema),
});

export interface Wave2PreviewRouteConfig {
  readonly authenticator?: AuthenticatorService | undefined;
  readonly authenticatorConfigured: boolean;
  readonly host?: string | undefined;
  readonly previewGateway?: WorkspacePreviewGateway | undefined;
}

const MAX_BODY_BYTES = 1024 * 1024;
const PREVIEW_PATH_PATTERN = /^\/api\/v1\/workspaces\/([^/]+)\/preview$/u;

const sendJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
): void => {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": bytes.byteLength,
  });
  response.end(bytes);
};

const sendProblem = (response: ServerResponse, problem: Problem): void => {
  const res = failureResponse(problem);
  sendJson(response, res.status, res);
};

const isLoopbackHost = (host: string | undefined): boolean => {
  const normalized = (host ?? "127.0.0.1")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) {
    return isLoopbackHost(normalized.slice("::ffff:".length));
  }
  const octets = normalized.split(".");
  if (octets.length !== 4 || octets.some((octet) => !/^\d+$/u.test(octet))) {
    return false;
  }
  const first = Number(octets[0]);
  return (
    first === 127 &&
    octets.every((octet) => {
      const value = Number(octet);
      return value >= 0 && value <= 255;
    })
  );
};

const bearerToken = (authorization: string | undefined): string | null => {
  const value = (authorization ?? "").trim();
  let separator = 0;
  while (
    separator < value.length &&
    value.charCodeAt(separator) !== 32 &&
    value.charCodeAt(separator) !== 9
  ) {
    separator += 1;
  }
  if (separator === 0 || separator === value.length) return null;
  const scheme = value.slice(0, separator);
  while (
    separator < value.length &&
    (value.charCodeAt(separator) === 32 || value.charCodeAt(separator) === 9)
  ) {
    separator += 1;
  }
  if (separator === value.length) return null;
  if (scheme === "Basic") return value;
  return scheme === "Bearer" ? value.slice(separator) : null;
};

const readJsonBody = (
  request: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<unknown> =>
  new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes <= maxBytes) chunks.push(chunk);
    });
    request.on("end", () => {
      if (bytes > maxBytes) {
        resolveBody(null);
        return;
      }
      if (chunks.length === 0) {
        resolveBody(undefined);
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolveBody(null);
      }
    });
    request.on("error", () => resolveBody(null));
  });

const safeDecodeSegment = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

const authorizeLocal = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: Wave2PreviewRouteConfig,
): Promise<PrincipalType | null> => {
  if (!config.authenticatorConfigured && !isLoopbackHost(config.host)) {
    sendProblem(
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
    ? parse(Principal)(LOCAL_PRINCIPAL)
    : config.authenticator === undefined
      ? null
      : await Effect.runPromise(
          config.authenticator.authenticate(token === null ? null : { token }),
        ).catch(() => null);
  if (principal === null) {
    sendProblem(response, unauthenticatedProblem());
    return null;
  }
  if (String(principal) !== LOCAL_PRINCIPAL) {
    sendProblem(
      response,
      makeProblem("api/forbidden", "forbidden", "non-retryable"),
    );
    return null;
  }
  return principal;
};

const parseWorkspaceId = (raw: string): WorkspaceId | null => {
  try {
    return parse(WorkspaceId)(raw);
  } catch {
    return null;
  }
};

const decodeBody = <A>(
  schema: Schema.Decoder<A>,
  body: unknown,
):
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly problem: Problem } => {
  const exit = Schema.decodeUnknownExit(schema)(body);
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
  return {
    ok: false,
    problem: makeProblem(
      "transport/invalid-request",
      "validation",
      "non-retryable",
      { detail: String(exit.cause) },
    ),
  };
};

export const handleWave2PreviewRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: Wave2PreviewRouteConfig,
): Promise<boolean> => {
  const match = PREVIEW_PATH_PATTERN.exec(path);
  if (match === null) return false;
  if (method !== "GET" && method !== "POST" && method !== "DELETE") {
    return false;
  }

  const principal = await authorizeLocal(request, response, config);
  if (principal === null) return true;

  const decodedSegment = safeDecodeSegment(match[1] ?? "");
  const workspaceId =
    decodedSegment === null ? null : parseWorkspaceId(decodedSegment);
  if (workspaceId === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return true;
  }

  const gateway = config.previewGateway;
  if (gateway === undefined) {
    sendProblem(
      response,
      makeProblem("preview/port-unavailable", "unavailable", "retryable"),
    );
    return true;
  }

  if (method === "GET") {
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        session: gateway.getPreview(workspaceId),
        sessions: gateway.listPreviews(workspaceId),
      },
    });
    return true;
  }

  const rawBody = await readJsonBody(request);
  if (rawBody === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid or oversized JSON body",
      }),
    );
    return true;
  }

  const baseCandidate =
    rawBody === undefined && method === "DELETE" ? {} : rawBody;
  const candidate =
    typeof baseCandidate === "object" &&
    baseCandidate !== null &&
    !Array.isArray(baseCandidate) &&
    !("workspaceId" in baseCandidate)
      ? { workspaceId, ...(baseCandidate as Record<string, unknown>) }
      : baseCandidate;

  if (method === "POST") {
    const decoded = decodeBody(
      StartPreviewBodySchema as Schema.Decoder<{
        readonly workspaceId: string;
        readonly port: number;
      }>,
      candidate,
    );
    if (!decoded.ok) {
      sendProblem(response, decoded.problem);
      return true;
    }
    try {
      const session = await gateway.startPreview(
        workspaceId,
        decoded.value.port,
      );
      sendJson(response, 200, { ok: true, status: 200, body: session });
    } catch (error) {
      if (error instanceof PreviewForbiddenError) {
        sendProblem(
          response,
          makeProblem("api/forbidden", "forbidden", "non-retryable"),
        );
      } else if (error instanceof PreviewPortUnavailableError) {
        sendProblem(
          response,
          makeProblem("preview/port-unavailable", "unavailable", "retryable"),
        );
      } else {
        sendProblem(
          response,
          makeProblem("preview/port-unavailable", "unavailable", "retryable"),
        );
      }
    }
    return true;
  }

  const decoded = decodeBody(
    StopPreviewBodySchema as Schema.Decoder<{
      readonly workspaceId: string;
      readonly port?: number | undefined;
    }>,
    candidate,
  );
  if (!decoded.ok) {
    sendProblem(response, decoded.problem);
    return true;
  }
  const stopped = await gateway.stopPreview(workspaceId, decoded.value.port);
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: { stopped },
  });
  return true;
};

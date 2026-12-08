import type { IncomingMessage, ServerResponse } from "node:http";
import type { Problem } from "@arbor/api-contracts";
import { parse, WorkspaceId } from "@arbor/domain";
import { Exit, Schema } from "effect";
import type { AuthenticatorService } from "./auth.js";
import { failureResponse, makeProblem } from "./errors.js";
import { readJsonBodyResult, sendStandardJson } from "./http-standards.js";
import { authorizeV1, safeDecodePathSegment } from "./v1-transport-common.js";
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
  enabled: Schema.optional(Schema.Boolean),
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
  sendStandardJson(response, status, body);
};

const sendProblem = (response: ServerResponse, problem: Problem): void => {
  const res = failureResponse(problem);
  sendJson(response, res.status, res);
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
      { detail: "schema validation failed" },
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

  const principal = await authorizeV1(request, response, config);
  if (principal === null) return true;

  const decodedSegment = safeDecodePathSegment(match[1] ?? "");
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

  const bodyRes = await readJsonBodyResult(request, MAX_BODY_BYTES);
  if (!bodyRes.ok) {
    sendProblem(
      response,
      bodyRes.reason === "payload-too-large"
        ? makeProblem(
            "transport/payload-too-large",
            "payload-too-large",
            "non-retryable",
          )
        : makeProblem(
            "transport/invalid-request",
            "validation",
            "non-retryable",
            { detail: "invalid JSON body" },
          ),
    );
    return true;
  }
  const rawBody = bodyRes.body;

  const baseCandidate =
    rawBody === undefined && method === "DELETE" ? {} : rawBody;
  if (
    typeof baseCandidate === "object" &&
    baseCandidate !== null &&
    !Array.isArray(baseCandidate) &&
    "workspaceId" in baseCandidate &&
    baseCandidate.workspaceId !== undefined &&
    baseCandidate.workspaceId !== workspaceId
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "workspaceId in body does not match path",
      }),
    );
    return true;
  }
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
        readonly enabled?: boolean | undefined;
      }>,
      candidate,
    );
    if (!decoded.ok) {
      sendProblem(response, decoded.problem);
      return true;
    }
    if (decoded.value.enabled === false) {
      const stopped = await gateway.stopPreview(
        workspaceId,
        decoded.value.port,
      );
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          stopped,
          session: gateway.getPreview(workspaceId),
          sessions: gateway.listPreviews(workspaceId),
        },
      });
      return true;
    }
    try {
      const session = await gateway.startPreview(
        workspaceId,
        decoded.value.port,
      );
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          ...session,
          session,
          sessions: gateway.listPreviews(workspaceId),
        },
      });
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

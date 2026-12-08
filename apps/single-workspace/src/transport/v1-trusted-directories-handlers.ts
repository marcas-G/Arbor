import type { IncomingMessage, ServerResponse } from "node:http";
import type { Principal } from "@arbor/domain";
import {
  makeTrustedProjectDirectories,
  resolveTrustedProjectDirectoriesPath,
  type TrustedProjectDirectories,
  TrustedProjectDirectoryError,
} from "../settings/trusted-project-directories.js";
import { LOCAL_PRINCIPAL } from "./auth.js";
import { makeProblem } from "./errors.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";

export const TRUSTED_DIRECTORIES_V1_PATH =
  "/api/v1/settings/trusted-directories";

const resolveTrustedDirectoriesStore = (
  config: Pick<
    V1TransportConfig,
    "trustedProjectDirectories" | "trustRegistryPath" | "databaseFile"
  >,
): TrustedProjectDirectories | undefined => {
  if (config.trustedProjectDirectories !== undefined) {
    return config.trustedProjectDirectories;
  }
  const path =
    config.trustRegistryPath ??
    resolveTrustedProjectDirectoriesPath(config.databaseFile);
  if (path === undefined) return undefined;
  return makeTrustedProjectDirectories({ registryPath: path });
};

const readPostActionBody = async (
  request: IncomingMessage,
  response: ServerResponse,
): Promise<{
  readonly path: string;
  readonly action: "trust" | "revoke";
} | null> => {
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return null;
  const body = read.body as
    | { readonly path?: unknown; readonly action?: unknown }
    | undefined;
  if (
    body === undefined ||
    typeof body.path !== "string" ||
    body.path.trim().length === 0
  ) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "path is required",
      }),
    );
    return null;
  }
  const action =
    body.action === undefined || body.action === "trust"
      ? "trust"
      : body.action === "revoke"
        ? "revoke"
        : null;
  if (action === null) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "action must be trust or revoke",
      }),
    );
    return null;
  }
  return { path: body.path, action };
};

const readPathFromJsonBody = async (
  request: IncomingMessage,
  response: ServerResponse,
): Promise<string | null> => {
  const parsed = await readPostActionBody(request, response);
  return parsed?.path ?? null;
};

export const handleTrustedDirectoriesRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  principal: Principal,
  config: V1TransportConfig,
): Promise<boolean> => {
  if (String(principal) !== LOCAL_PRINCIPAL) {
    sendProblem(
      response,
      makeProblem("auth/forbidden", "forbidden", "non-retryable"),
    );
    return true;
  }
  const store = resolveTrustedDirectoriesStore(config);
  if (store === undefined) {
    sendProblem(
      response,
      makeProblem("trust/unavailable", "unavailable", "retryable", {
        detail: "trusted directory registry is unavailable without file DB",
      }),
    );
    return true;
  }

  try {
    if (method === "GET") {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const queryPath = url.searchParams.get("path");
      const trustedRoots = store.list();
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          trustedRoots,
          ...(queryPath !== null && queryPath.trim().length > 0
            ? { path: queryPath, trusted: store.isTrusted(queryPath) }
            : {}),
        },
      });
      return true;
    }

    if (method === "POST") {
      const parsed = await readPostActionBody(request, response);
      if (parsed === null) return true;
      const isRevoke = parsed.action === "revoke";
      const result = isRevoke
        ? store.revoke(parsed.path)
        : store.trust(parsed.path);
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          path: result.path,
          trusted: !isRevoke,
          trustedRoots: result.trustedRoots,
        },
      });
      return true;
    }

    if (method === "DELETE") {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const queryPath = url.searchParams.get("path");
      const targetPath =
        queryPath !== null && queryPath.trim().length > 0
          ? queryPath
          : await readPathFromJsonBody(request, response);
      if (targetPath === null) return true;
      const result = store.revoke(targetPath);
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          path: result.path,
          trusted: false,
          trustedRoots: result.trustedRoots,
        },
      });
      return true;
    }

    return false;
  } catch (error) {
    if (error instanceof TrustedProjectDirectoryError) {
      sendProblem(
        response,
        makeProblem(
          `trust/${error.code}`,
          error.code === "registry-unavailable" ? "unavailable" : "validation",
          error.code === "registry-unavailable" ? "retryable" : "non-retryable",
        ),
      );
      return true;
    }
    throw error;
  }
};

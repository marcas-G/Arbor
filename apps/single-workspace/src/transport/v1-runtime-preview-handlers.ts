import type { IncomingMessage, ServerResponse } from "node:http";
import type { Problem } from "@arbor/api-contracts";
import { Principal, parse, type WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";
import type { RuntimeInfo } from "../runtime/runtime-info.js";
import type { ModelSetup } from "../settings/model-setup.js";
import { LOCAL_PRINCIPAL } from "./auth.js";
import {
  failureResponse,
  makeProblem,
  unauthenticatedProblem,
} from "./errors.js";
import {
  createEnvironmentRecheckService,
  type EnvironmentRecheckDependencies,
  type EnvironmentRecheckResponse,
  type EnvironmentRecheckService,
  type EnvironmentSnapshotResponse,
  type LinuxSandboxProbeResult,
  type SandboxEnvironmentStatus,
} from "./v1-environment-handlers.js";
import {
  handleWave2PreviewRoute,
  StartPreviewBodySchema,
  StopPreviewBodySchema,
  type Wave2PreviewRouteConfig,
} from "./v1-preview-handlers.js";
import {
  createWorkspacePreviewBridgeRegistry,
  makeWorkspacePreviewGateway,
  PreviewForbiddenError,
  PreviewPortUnavailableError,
  type PreviewSessionDto,
  type WorkspacePreviewBridge,
  type WorkspacePreviewBridgeRegistry,
  type WorkspacePreviewGateway,
} from "./workspace-preview-gateway.js";

export {
  createEnvironmentRecheckService,
  createWorkspacePreviewBridgeRegistry,
  type EnvironmentRecheckDependencies,
  type EnvironmentRecheckResponse,
  type EnvironmentRecheckService,
  type EnvironmentSnapshotResponse,
  handleWave2PreviewRoute,
  type LinuxSandboxProbeResult,
  makeWorkspacePreviewGateway,
  PreviewForbiddenError,
  PreviewPortUnavailableError,
  type PreviewSessionDto,
  type SandboxEnvironmentStatus,
  StartPreviewBodySchema,
  StopPreviewBodySchema,
  type Wave2PreviewRouteConfig,
  type WorkspacePreviewBridge,
  type WorkspacePreviewBridgeRegistry,
  type WorkspacePreviewGateway,
};

export interface WorkspacePreviewLifecycle {
  readonly bridgeRegistry: WorkspacePreviewBridgeRegistry;
  readonly previewGateway: WorkspacePreviewGateway;
  readonly destroyWorkspace: (workspaceId: WorkspaceId) => Promise<void>;
  readonly closeAll: () => Promise<void>;
}

export const createWorkspacePreviewLifecycle = (dependencies?: {
  readonly isWorkspaceAuthorized?: (
    workspaceId: WorkspaceId,
  ) => Promise<boolean> | boolean;
  readonly now?: () => string;
}): WorkspacePreviewLifecycle => {
  const bridgeRegistry = createWorkspacePreviewBridgeRegistry();
  const previewGateway = makeWorkspacePreviewGateway({
    bridge: bridgeRegistry,
    ...(dependencies?.isWorkspaceAuthorized !== undefined
      ? { isWorkspaceAuthorized: dependencies.isWorkspaceAuthorized }
      : {}),
    ...(dependencies?.now !== undefined ? { now: dependencies.now } : {}),
  });
  return {
    bridgeRegistry,
    previewGateway,
    destroyWorkspace: async (workspaceId) => {
      await Promise.allSettled([
        previewGateway.destroyWorkspace(workspaceId),
        bridgeRegistry.unregister(workspaceId),
      ]);
    },
    closeAll: async () => {
      await Promise.allSettled([
        previewGateway.closeAll(),
        bridgeRegistry.closeAll(),
      ]);
    },
  };
};

export interface Wave2V1TransportConfig extends Wave2PreviewRouteConfig {
  readonly runtimeInfo?: RuntimeInfo | undefined;
  readonly modelSetup?: ModelSetup | undefined;
  readonly probeEnvironment?:
    | (() => Promise<Readonly<Record<string, unknown>>>)
    | undefined;
  readonly environmentService?: EnvironmentRecheckService | undefined;
  readonly environmentDependencies?: EnvironmentRecheckDependencies | undefined;
  readonly previewLifecycle?: WorkspacePreviewLifecycle | undefined;
}

export const sendJson = (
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

export const sendProblem = (
  response: ServerResponse,
  problem: Problem,
): void => {
  const res = failureResponse(problem);
  sendJson(response, res.status, res);
};

export const bearerToken = (
  authorization: string | undefined,
): string | null => {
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

export const isLoopbackListenerHost = (host: string | undefined): boolean => {
  const normalized = (host ?? "127.0.0.1")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) {
    return isLoopbackListenerHost(normalized.slice("::ffff:".length));
  }
  const octets = normalized.split(".");
  return (
    octets.length === 4 &&
    octets.every((octet) => /^(0|[1-9][0-9]{0,2})$/u.test(octet)) &&
    octets.every((octet) => Number(octet) <= 255) &&
    Number(octets[0]) === 127
  );
};

const authorizeWave2V1 = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: Pick<
    Wave2V1TransportConfig,
    "authenticator" | "authenticatorConfigured" | "host"
  >,
): Promise<Principal | null> => {
  if (!config.authenticatorConfigured && !isLoopbackListenerHost(config.host)) {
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

export interface Wave2V1Handlers {
  readonly environmentService: EnvironmentRecheckService;
  readonly previewGateway?: WorkspacePreviewGateway | undefined;
  readonly getEnvironmentSnapshot: () => Promise<EnvironmentSnapshotResponse>;
  readonly recheckEnvironment: () => Promise<EnvironmentRecheckResponse>;
  readonly handleEnvironmentRecheck: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<void>;
  readonly handleEnvironmentSnapshot: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<void>;
  readonly handlePreviewRoute: (
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    method: string,
  ) => Promise<boolean>;
  readonly handleRoute: (
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    method: string,
  ) => Promise<boolean>;
}

const PREVIEW_PATH_PATTERN = /^\/api\/v1\/workspaces\/[^/]+\/preview$/u;

export const isWave2V1Route = (path: string, method: string): boolean => {
  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod === "POST" && path === "/api/v1/environment/recheck") {
    return true;
  }
  if (normalizedMethod === "GET" && path === "/api/v1/environment") {
    return true;
  }
  return (
    PREVIEW_PATH_PATTERN.test(path) &&
    (normalizedMethod === "GET" ||
      normalizedMethod === "POST" ||
      normalizedMethod === "DELETE")
  );
};

export const createWave2V1Handlers = (
  config: Wave2V1TransportConfig,
): Wave2V1Handlers => {
  const environmentService =
    config.environmentService ??
    createEnvironmentRecheckService(config.environmentDependencies);
  const previewGateway =
    config.previewGateway ?? config.previewLifecycle?.previewGateway;
  const previewConfig: Wave2PreviewRouteConfig = {
    authenticator: config.authenticator,
    authenticatorConfigured: config.authenticatorConfigured,
    host: config.host,
    previewGateway,
  };

  const handleEnvironmentRecheck = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const principal = await authorizeWave2V1(request, response, config);
    if (principal === null) return;
    try {
      const body = await environmentService.recheckEnvironment();
      sendJson(response, 200, { ok: true, status: 200, body });
    } catch {
      sendProblem(
        response,
        makeProblem("environment/recheck-failed", "unavailable", "retryable"),
      );
    }
  };

  const handleEnvironmentSnapshot = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const principal = await authorizeWave2V1(request, response, config);
    if (principal === null) return;
    try {
      const body = await environmentService.getEnvironmentSnapshot();
      sendJson(response, 200, { ok: true, status: 200, body });
    } catch {
      sendProblem(
        response,
        makeProblem("environment/snapshot-failed", "unavailable", "retryable"),
      );
    }
  };

  const handlePreviewRoute = (
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    method: string,
  ): Promise<boolean> =>
    handleWave2PreviewRoute(
      request,
      response,
      path,
      method.toUpperCase(),
      previewConfig,
    );

  const handleRoute = async (
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    method: string,
  ): Promise<boolean> => {
    const normalizedMethod = method.toUpperCase();
    if (normalizedMethod === "POST" && path === "/api/v1/environment/recheck") {
      await handleEnvironmentRecheck(request, response);
      return true;
    }
    if (normalizedMethod === "GET" && path === "/api/v1/environment") {
      await handleEnvironmentSnapshot(request, response);
      return true;
    }
    return handlePreviewRoute(request, response, path, normalizedMethod);
  };

  return {
    environmentService,
    ...(previewGateway !== undefined ? { previewGateway } : {}),
    getEnvironmentSnapshot: environmentService.getEnvironmentSnapshot,
    recheckEnvironment: environmentService.recheckEnvironment,
    handleEnvironmentRecheck,
    handleEnvironmentSnapshot,
    handlePreviewRoute,
    handleRoute,
  };
};

export const handleWave2V1Route = (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: Wave2V1TransportConfig,
): Promise<boolean> =>
  createWave2V1Handlers(config).handleRoute(request, response, path, method);

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Problem } from "@arbor/api-contracts";
import { Principal, parse } from "@arbor/domain";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { MaintenanceService } from "../maintenance/maintenance-service.js";
import type { RuntimeInfo } from "../runtime/runtime-info.js";
import {
  type ExternalServiceSettings,
  makeExternalServiceSettings,
} from "../settings/external-service-settings.js";
import type { ModelSetup } from "../settings/model-setup.js";
import type { HostProjectDirectories } from "../settings/project-directories.js";
import {
  findArborConfigFile,
  processExecutionModeOfConfig,
} from "../settings/provider-config.js";
import { type AuthenticatorService, LOCAL_PRINCIPAL } from "./auth.js";
import {
  failureResponse,
  makeProblem,
  unauthenticatedProblem,
} from "./errors.js";
import type { HttpShell } from "./http.js";
import {
  handleBatch4PlatformRoute,
  isBatch4PlatformRoute,
} from "./v1-batch4-platform-handlers.js";
import {
  handleWave4SettingsRequest,
  isPreSetupWave4SettingsPath,
  isWave4V1Route,
  makeV1Wave4Handlers,
  type V1Wave4Handlers,
} from "./v1-external-service-handlers.js";
import {
  handleWave5V1Request,
  isWave5V1Route,
} from "./v1-maintenance-sealing-handlers.js";
import {
  handleMcpHooksTerminalRoute,
  isMcpHooksTerminalRoute,
} from "./v1-mcp-hooks-terminal-handlers.js";
import {
  handleWave3V1Request,
  isWave3V1Route,
  type WorkDiffProvider,
} from "./v1-permission-diff-handlers.js";
import {
  type EnvironmentRecheckDependencies,
  type EnvironmentRecheckService,
  handleWave2V1Route,
  isWave2V1Route,
  type WorkspacePreviewGateway,
  type WorkspacePreviewLifecycle,
} from "./v1-runtime-preview-handlers.js";
import {
  handleWorkspaceFilesFinOpsRoute,
  isWorkspaceFilesFinOpsRoute,
} from "./v1-workspace-files-handlers.js";
import {
  handleWorkspaceInteractionRoute,
  isWorkspaceInteractionRoute,
} from "./v1-workspace-interactions-handlers.js";

export interface V1TransportConfig {
  readonly authenticator?: AuthenticatorService | undefined;
  readonly authenticatorConfigured: boolean;
  readonly host?: string | undefined;
  readonly runtimeInfo?: RuntimeInfo;
  readonly modelSetup?: ModelSetup | undefined;
  readonly probeEnvironment?: () => Promise<Readonly<Record<string, unknown>>>;
  readonly environmentService?: EnvironmentRecheckService | undefined;
  readonly environmentDependencies?: EnvironmentRecheckDependencies | undefined;
  readonly previewLifecycle?: WorkspacePreviewLifecycle | undefined;
  readonly previewGateway?: WorkspacePreviewGateway | undefined;
  readonly wave4Handlers?: V1Wave4Handlers | undefined;
  readonly externalServiceSettings?: ExternalServiceSettings | undefined;
  readonly workDiffProvider?: WorkDiffProvider | undefined;
  readonly http?: HttpShell | undefined;
  readonly maintenance?: MaintenanceService | undefined;
  readonly databaseFile?: string | undefined;
  readonly blobRoot?: string | undefined;
  readonly sql?: SqlClient | undefined;
  readonly projectDirectories?: HostProjectDirectories | undefined;
  readonly runRecoverySweep?: (() => Promise<void>) | undefined;
}

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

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

const sendProblem = (response: ServerResponse, problem: Problem): void => {
  const res = failureResponse(problem);
  sendJson(response, res.status, res);
};

export const readJsonBody = (
  request: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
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

export const bearerToken = (
  authorization: string | undefined,
): string | null => {
  if (authorization === undefined) return null;

  const separatorIndex = authorization.search(/[ \t]/u);
  if (separatorIndex < 0) return null;
  const scheme = authorization.slice(0, separatorIndex);
  if (scheme !== "Basic" && scheme !== "Bearer") return null;

  let credentialStart = separatorIndex;
  while (
    credentialStart < authorization.length &&
    (authorization[credentialStart] === " " ||
      authorization[credentialStart] === "\t")
  ) {
    credentialStart += 1;
  }
  if (credentialStart === authorization.length) return null;

  const credential = authorization.slice(credentialStart);
  if (
    credential.includes("\r") ||
    credential.includes("\n") ||
    credential.trim().length === 0
  ) {
    return null;
  }
  return scheme === "Basic" ? authorization : credential;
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

export const isPreSetupV1Path = (path: string, method: string): boolean =>
  (method === "GET" &&
    (path === "/api/v1/runtime" ||
      path === "/api/v1/health" ||
      path === "/api/v1/environment" ||
      path === "/api/v1/settings/models")) ||
  isPreSetupWave4SettingsPath(path, method);

const authorizeV1 = async (
  request: IncomingMessage,
  response: ServerResponse,
  config: V1TransportConfig,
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

const sanitizedModelDeployments = (config: V1TransportConfig) => {
  const status = config.modelSetup?.status() ?? {
    configured: false,
    model: null,
  };
  if (config.modelSetup !== undefined && !status.configured) {
    return { configured: false, deployments: [] };
  }
  const hasExplicitConfig =
    process.env.ARBOR_CONFIG !== undefined &&
    process.env.ARBOR_CONFIG.length > 0;
  const loaded =
    config.modelSetup === undefined || hasExplicitConfig
      ? findArborConfigFile()
      : undefined;
  if (loaded?.ok === true) {
    const provider = loaded.config.provider;
    return {
      configured: status.configured,
      deployments: [
        {
          deploymentId: provider.deploymentId,
          modelRef: provider.modelRef,
          ...(provider.endpoint !== undefined
            ? { endpoint: provider.endpoint }
            : {}),
          ...(provider.wireModelName !== undefined
            ? { wireModelName: provider.wireModelName }
            : {}),
          secretConfigured: provider.secret !== undefined,
          isDefault: true,
          ...(provider.reasoning !== undefined
            ? { reasoning: provider.reasoning }
            : {}),
        },
      ],
    };
  }
  if (status.configured) {
    return {
      configured: true,
      deployments: [
        {
          deploymentId: "active-deployment",
          modelRef: status.model ?? "configured-model",
          ...(status.model !== null ? { wireModelName: status.model } : {}),
          secretConfigured: true,
          isDefault: true,
        },
      ],
    };
  }
  return { configured: false, deployments: [] };
};

const safeDecodePathSegment = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

export const handleV1Request = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  config: V1TransportConfig,
): Promise<void> => {
  const principal = await authorizeV1(request, response, config);
  if (principal === null) return;

  if (
    config.modelSetup?.configured === false &&
    !isPreSetupV1Path(path, method)
  ) {
    sendProblem(
      response,
      makeProblem("model/configuration-required", "unavailable", "retryable"),
    );
    return;
  }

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

  if (
    method === "GET" &&
    (path === "/api/v1/runtime" || path === "/api/v1/health")
  ) {
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        runtime: config.runtimeInfo ?? null,
        modelSetup: config.modelSetup?.status() ?? null,
      },
    });
    return;
  }

  if (method === "GET" && path === "/api/v1/environment") {
    if (config.environmentService !== undefined) {
      await handleWave2V1Route(request, response, path, method, config);
      return;
    }
    const hasExplicitConfig =
      process.env.ARBOR_CONFIG !== undefined &&
      process.env.ARBOR_CONFIG.length > 0;
    const modelStatus = config.modelSetup?.status();
    const isUnconfigured =
      config.modelSetup !== undefined &&
      (!config.modelSetup.configured || modelStatus?.configured === false);
    const loaded =
      isUnconfigured && !hasExplicitConfig ? undefined : findArborConfigFile();
    const processExecutionMode =
      loaded?.ok === true
        ? processExecutionModeOfConfig(loaded.config)
        : "Disabled";
    const sandbox =
      config.probeEnvironment !== undefined
        ? await config.probeEnvironment()
        : null;
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        platform: process.platform,
        arch: process.arch,
        processExecutionMode,
        sandbox,
      },
    });
    return;
  }

  if (isWave2V1Route(path, method)) {
    const handled = await handleWave2V1Route(
      request,
      response,
      path,
      method,
      config,
    );
    if (handled) return;
  }

  if (isWave3V1Route(path, method)) {
    const handled = await handleWave3V1Request(
      request,
      response,
      path,
      method,
      config,
    );
    if (handled) return;
  }

  if (isWave4V1Route(path, method)) {
    const hasExplicitWave4 =
      config.wave4Handlers !== undefined ||
      config.externalServiceSettings !== undefined;
    if (
      !hasExplicitWave4 &&
      method === "GET" &&
      path === "/api/v1/settings/models"
    ) {
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: sanitizedModelDeployments(config),
      });
      return;
    }
    const handlers =
      config.wave4Handlers ??
      makeV1Wave4Handlers(
        config.externalServiceSettings ??
          makeExternalServiceSettings({
            ...(config.modelSetup?.configPath !== undefined
              ? { configPath: config.modelSetup.configPath }
              : {}),
            ...(config.modelSetup?.firstRunProcessExecutionMode !== undefined
              ? {
                  firstRunProcessExecutionMode:
                    config.modelSetup.firstRunProcessExecutionMode,
                }
              : {}),
            onConfiguredChange: (configured) => {
              config.modelSetup?.notifyConfiguredChange?.(configured);
            },
          }),
      );
    const handled = await handleWave4SettingsRequest(
      request,
      response,
      path,
      method,
      handlers,
      { isConfigured: () => config.modelSetup?.configured !== false },
    );
    if (handled) return;
  }

  if (isWorkspaceFilesFinOpsRoute(path)) {
    const handled = await handleWorkspaceFilesFinOpsRoute(
      request,
      response,
      path,
      method,
      config,
    );
    if (handled) return;
  }

  if (isMcpHooksTerminalRoute(path)) {
    const handled = await handleMcpHooksTerminalRoute(
      request,
      response,
      path,
      method,
      config,
    );
    if (handled) return;
  }

  if (isBatch4PlatformRoute(path)) {
    const handled = await handleBatch4PlatformRoute(
      request,
      response,
      path,
      method,
      config,
    );
    if (handled) return;
  }

  if (isWorkspaceInteractionRoute(path)) {
    const handled = await handleWorkspaceInteractionRoute(
      request,
      response,
      path,
      method,
      config,
    );
    if (handled) return;
  }

  if (isWave5V1Route(method, path)) {
    await handleWave5V1Request(request, response, path, method, config);
    return;
  }

  sendProblem(
    response,
    makeProblem("transport/not-found", "not-found", "non-retryable", {
      path,
      method,
    }),
  );
};

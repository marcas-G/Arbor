import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CreateBackupInputSchema,
  CreateReplacementWorkInputSchema,
  type Problem,
  RebindProjectDirectoryInputSchema,
  RecoverMissingBlobsInputSchema,
  SetWorkspacePermissionModeRequestSchema,
  StartPreviewInputSchema,
  StopPreviewInputSchema,
  TestModelDeploymentInputSchema,
  UpsertGitHttpsCredentialInputSchema,
  UpsertModelDeploymentInputSchema,
  UpsertWebSearchSettingsInputSchema,
} from "@arbor/api-contracts";
import { Principal, parse } from "@arbor/domain";
import { Effect, Exit, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { MaintenanceService } from "../maintenance-service.js";
import type { ModelSetup } from "../model-setup.js";
import type { HostProjectDirectories } from "../project-directories.js";
import {
  findArborConfigFile,
  processExecutionModeOfConfig,
} from "../provider-config.js";
import type { RuntimeInfo } from "../runtime-info.js";
import { type AuthenticatorService, LOCAL_PRINCIPAL } from "./auth.js";
import {
  failureResponse,
  makeProblem,
  unauthenticatedProblem,
} from "./errors.js";
import { handleWave5V1Request, isWave5V1Route } from "./v1-wave5-handlers.js";

export interface V1TransportConfig {
  readonly authenticator?: AuthenticatorService | undefined;
  readonly authenticatorConfigured: boolean;
  readonly host?: string | undefined;
  readonly runtimeInfo?: RuntimeInfo;
  readonly modelSetup?: ModelSetup | undefined;
  readonly probeEnvironment?: () => Promise<Readonly<Record<string, unknown>>>;
  readonly maintenance?: MaintenanceService | undefined;
  readonly databaseFile?: string | undefined;
  readonly blobRoot?: string | undefined;
  readonly sql?: SqlClient | undefined;
  readonly projectDirectories?: HostProjectDirectories | undefined;
}

const MAX_V1_BODY_BYTES = 1024 * 1024;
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
  method === "GET" &&
  (path === "/api/v1/runtime" ||
    path === "/api/v1/health" ||
    path === "/api/v1/environment" ||
    path === "/api/v1/settings/models");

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

const decodeBody = <A>(
  schema: Schema.Decoder<A>,
  body: unknown,
):
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly problem: Problem } => {
  const exit = Schema.decodeUnknownExit(schema)(body);
  if (Exit.isSuccess(exit)) {
    return { ok: true, value: exit.value };
  }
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

const notImplemented = (
  response: ServerResponse,
  feature: string,
  targetWave: string,
): void => {
  sendProblem(
    response,
    makeProblem(
      "transport/not-implemented",
      "not-implemented",
      "non-retryable",
      {
        feature,
        targetWave,
      },
    ),
  );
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

interface StubSchemaRoute {
  readonly method: string;
  readonly pattern: RegExp;
  readonly feature: string;
  readonly targetWave: string;
  readonly schema?: Schema.Top;
  readonly allowEmptyBody?: boolean;
}

const STUB_ROUTES: ReadonlyArray<StubSchemaRoute> = [
  {
    method: "POST",
    pattern: /^\/api\/v1\/environment\/recheck$/u,
    feature: "environment.recheck",
    targetWave: "Wave 2",
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/workspaces\/[^/]+\/permission-mode$/u,
    feature: "workspace.permissionMode.get",
    targetWave: "Wave 3",
  },
  {
    method: "PUT",
    pattern: /^\/api\/v1\/workspaces\/[^/]+\/permission-mode$/u,
    feature: "workspace.permissionMode.set",
    targetWave: "Wave 3",
    schema: SetWorkspacePermissionModeRequestSchema,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/settings\/models$/u,
    feature: "settings.models.create",
    targetWave: "Wave 4",
    schema: UpsertModelDeploymentInputSchema,
  },
  {
    method: "PUT",
    pattern: /^\/api\/v1\/settings\/models\/[^/]+$/u,
    feature: "settings.models.update",
    targetWave: "Wave 4",
    schema: UpsertModelDeploymentInputSchema,
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/settings\/models\/[^/]+$/u,
    feature: "settings.models.delete",
    targetWave: "Wave 4",
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/settings\/models\/[^/]+\/test$/u,
    feature: "settings.models.test",
    targetWave: "Wave 4",
    schema: TestModelDeploymentInputSchema,
    allowEmptyBody: true,
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/settings\/search$/u,
    feature: "settings.search.get",
    targetWave: "Wave 4",
  },
  {
    method: "PUT",
    pattern: /^\/api\/v1\/settings\/search$/u,
    feature: "settings.search.set",
    targetWave: "Wave 4",
    schema: UpsertWebSearchSettingsInputSchema,
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/settings\/git-credentials$/u,
    feature: "settings.gitCredentials.list",
    targetWave: "Wave 4",
  },
  {
    method: "PUT",
    pattern: /^\/api\/v1\/settings\/git-credentials$/u,
    feature: "settings.gitCredentials.upsert",
    targetWave: "Wave 4",
    schema: UpsertGitHttpsCredentialInputSchema,
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/settings\/git-credentials$/u,
    feature: "settings.gitCredentials.delete",
    targetWave: "Wave 4",
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/settings\/external-services$/u,
    feature: "settings.externalServices.disclosure",
    targetWave: "Wave 4",
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/workspaces\/[^/]+\/preview$/u,
    feature: "workspace.preview.get",
    targetWave: "Wave 2",
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/workspaces\/[^/]+\/preview$/u,
    feature: "workspace.preview.start",
    targetWave: "Wave 2",
    schema: StartPreviewInputSchema,
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/workspaces\/[^/]+\/preview$/u,
    feature: "workspace.preview.stop",
    targetWave: "Wave 2",
    schema: StopPreviewInputSchema,
    allowEmptyBody: true,
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/works\/[^/]+\/diff$/u,
    feature: "work.diff.get",
    targetWave: "Wave 3",
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/works\/[^/]+\/seal$/u,
    feature: "work.seal",
    targetWave: "Wave 5",
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/works\/[^/]+\/replacement$/u,
    feature: "work.replacement.create",
    targetWave: "Wave 5",
    schema: CreateReplacementWorkInputSchema,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/projects\/[^/]+\/rebind$/u,
    feature: "project.rebindDirectory",
    targetWave: "Wave 5",
    schema: RebindProjectDirectoryInputSchema,
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/maintenance\/backups$/u,
    feature: "maintenance.backups.list",
    targetWave: "Wave 5",
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/maintenance\/backups$/u,
    feature: "maintenance.backups.create",
    targetWave: "Wave 5",
    schema: CreateBackupInputSchema,
    allowEmptyBody: true,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/maintenance\/blobs\/scan$/u,
    feature: "maintenance.blobs.scan",
    targetWave: "Wave 5",
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/maintenance\/blobs\/recover$/u,
    feature: "maintenance.blobs.recover",
    targetWave: "Wave 5",
    schema: RecoverMissingBlobsInputSchema,
    allowEmptyBody: true,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/maintenance\/version-check$/u,
    feature: "maintenance.versionCheck",
    targetWave: "Wave 5",
  },
];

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

  if (method === "GET" && path === "/api/v1/settings/models") {
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: sanitizedModelDeployments(config),
    });
    return;
  }

  if (
    isWave5V1Route(method, path) &&
    (config.maintenance !== undefined || config.databaseFile !== undefined)
  ) {
    await handleWave5V1Request(request, response, path, method, config);
    return;
  }

  const matched = STUB_ROUTES.find(
    (route) => route.method === method && route.pattern.test(path),
  );
  if (matched !== undefined) {
    if (matched.schema !== undefined) {
      const rawBody = await readJsonBody(request, MAX_V1_BODY_BYTES);
      if (rawBody === null) {
        sendProblem(
          response,
          makeProblem(
            "transport/invalid-request",
            "validation",
            "non-retryable",
            { detail: "invalid or oversized JSON body" },
          ),
        );
        return;
      }
      const pathWorkspaceMatch =
        /^\/api\/v1\/workspaces\/([^/]+)\/preview$/u.exec(path);
      let candidate =
        rawBody === undefined && matched.allowEmptyBody === true ? {} : rawBody;
      if (
        pathWorkspaceMatch !== null &&
        typeof candidate === "object" &&
        candidate !== null &&
        !Array.isArray(candidate) &&
        !("workspaceId" in candidate)
      ) {
        const decodedWorkspaceId = safeDecodePathSegment(
          pathWorkspaceMatch[1] ?? "",
        );
        if (decodedWorkspaceId === null) {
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
        candidate = {
          workspaceId: decodedWorkspaceId,
          ...(candidate as Record<string, unknown>),
        };
      }
      const decoded = decodeBody(
        matched.schema as Schema.Decoder<unknown>,
        candidate,
      );
      if (!decoded.ok) {
        sendProblem(response, decoded.problem);
        return;
      }
    }
    notImplemented(response, matched.feature, matched.targetWave);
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

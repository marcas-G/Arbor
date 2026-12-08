import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Problem } from "@arbor/api-contracts";
import { Exit, Schema } from "effect";
import {
  type ExternalServiceSettings,
  ExternalServiceSettingsError,
  type V1ExternalServiceDisclosureDto,
  type V1GitHttpsCredentialDto,
  type V1ModelDeploymentDto,
  type V1TestModelDeploymentInput,
  type V1UpsertGitHttpsCredentialInput,
  type V1UpsertModelDeploymentInput,
  type V1UpsertWebSearchSettingsInput,
  type V1WebSearchSettingsDto,
} from "../settings/external-service-settings.js";
import {
  isSafeServiceEndpoint,
  type V1ProbeDeploymentResult,
} from "../settings/provider-adapters-v1.js";
import { failureResponse, makeProblem } from "./errors.js";
import { readJsonBodyResult, sendStandardJson } from "./http-standards.js";
import { currentRequestId, runWithRequestTrace } from "./request-context.js";

const MAX_V1_BODY_BYTES = 1024 * 1024;
const NonEmptyTrimmed = Schema.Trim.pipe(Schema.check(Schema.isMinLength(1)));
const ProjectIdSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^prj_[A-Za-z0-9_-]+$/u)),
);
const SafeEndpointSchema = Schema.Trim.pipe(
  Schema.refine(isSafeServiceEndpoint, {
    message: "Endpoint must be https:// or loopback http://",
  }),
);
const ProtocolFamilySchema = Schema.Literals([
  "openai-responses",
  "anthropic-messages",
  "gemini-generate-content",
]);
const ReasoningSchema = Schema.Struct({
  dialect: Schema.Literals([
    "openai",
    "deepseek",
    "qwen",
    "anthropic",
    "gemini",
  ]),
  effort: Schema.optional(
    Schema.Literals(["none", "low", "medium", "high", "xhigh"]),
  ),
  enabled: Schema.optional(Schema.Boolean),
});

export const UpsertModelDeploymentSchema = Schema.Struct({
  deploymentId: Schema.optional(NonEmptyTrimmed),
  label: Schema.optional(Schema.NullOr(Schema.String)),
  protocolFamily: ProtocolFamilySchema,
  modelRef: NonEmptyTrimmed,
  endpoint: SafeEndpointSchema,
  wireModelName: Schema.optional(NonEmptyTrimmed),
  apiKey: Schema.optional(NonEmptyTrimmed),
  reasoning: Schema.optional(ReasoningSchema),
  setAsDefault: Schema.optional(Schema.Boolean),
});
export const TestModelDeploymentSchema = Schema.Struct({
  deploymentId: Schema.optional(NonEmptyTrimmed),
  protocolFamily: Schema.optional(ProtocolFamilySchema),
  modelRef: Schema.optional(NonEmptyTrimmed),
  endpoint: Schema.optional(SafeEndpointSchema),
  wireModelName: Schema.optional(NonEmptyTrimmed),
  apiKey: Schema.optional(NonEmptyTrimmed),
  reasoning: Schema.optional(ReasoningSchema),
});
export const UpsertWebSearchSettingsSchema = Schema.Struct({
  providerKind: Schema.Literals(["tavily", "brave", "custom-json"]),
  endpoint: Schema.optional(SafeEndpointSchema),
  apiKey: Schema.optional(NonEmptyTrimmed),
  enabled: Schema.Boolean,
});
export const UpsertGitHttpsCredentialSchema = Schema.Struct({
  projectId: ProjectIdSchema,
  host: NonEmptyTrimmed,
  username: Schema.optional(NonEmptyTrimmed),
  token: Schema.optional(NonEmptyTrimmed),
});
export const DeleteGitHttpsCredentialSchema = Schema.Struct({
  projectId: ProjectIdSchema,
  host: NonEmptyTrimmed,
});

export interface V1Wave4Handlers {
  readonly listModels: () => {
    readonly configured: boolean;
    readonly defaultDeploymentId: string | null;
    readonly deployments: ReadonlyArray<V1ModelDeploymentDto>;
  };
  readonly createModel: (
    input: V1UpsertModelDeploymentInput,
  ) => V1ModelDeploymentDto;
  readonly updateModel: (
    deploymentId: string,
    input: V1UpsertModelDeploymentInput,
  ) => V1ModelDeploymentDto;
  readonly deleteModel: (deploymentId: string) => {
    readonly deleted: true;
    readonly deploymentId: string;
    readonly defaultDeploymentId: string | null;
  };
  readonly testModel: (
    deploymentId: string,
    input?: V1TestModelDeploymentInput,
  ) => Promise<V1ProbeDeploymentResult>;
  readonly getSearch: () => V1WebSearchSettingsDto | null;
  readonly upsertSearch: (
    input: V1UpsertWebSearchSettingsInput,
  ) => V1WebSearchSettingsDto;
  readonly deleteSearch: () => { readonly deleted: true };
  readonly listGitCredentials: () => ReadonlyArray<V1GitHttpsCredentialDto>;
  readonly upsertGitCredential: (
    input: V1UpsertGitHttpsCredentialInput,
  ) => V1GitHttpsCredentialDto;
  readonly deleteGitCredential: (input: {
    readonly projectId: string;
    readonly host: string;
  }) => {
    readonly deleted: true;
    readonly projectId: string;
    readonly host: string;
  };
  readonly getExternalServices: () => V1ExternalServiceDisclosureDto;
}

export const makeV1Wave4Handlers = (
  settings: ExternalServiceSettings,
): V1Wave4Handlers => ({
  listModels: () => settings.listModelDeployments(),
  createModel: (input) => settings.createModelDeployment(input),
  updateModel: (id, input) => settings.updateModelDeployment(id, input),
  deleteModel: (id) => settings.deleteModelDeployment(id),
  testModel: (id, input) => settings.testModelDeployment(id, input),
  getSearch: () => settings.getWebSearchSettings(),
  upsertSearch: (input) => settings.upsertWebSearchSettings(input),
  deleteSearch: () => settings.deleteWebSearchSettings(),
  listGitCredentials: () => settings.listGitCredentials(),
  upsertGitCredential: (input) => settings.upsertGitCredential(input),
  deleteGitCredential: (input) => settings.deleteGitCredential(input),
  getExternalServices: () => settings.getExternalServiceDisclosure(),
});

const sendJson = (
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
) => {
  sendStandardJson(res, status, body, extraHeaders);
};
const sendOk = (
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
) => sendJson(res, status, { ok: true, status, body }, extraHeaders);
const sendProblem = (res: ServerResponse, problem: Problem) => {
  const r = failureResponse(problem);
  sendJson(res, r.status, r);
};
const badReq = (res: ServerResponse, detail: string) =>
  sendProblem(
    res,
    makeProblem("transport/invalid-request", "validation", "non-retryable", {
      detail,
    }),
  );

const readStrictJsonBody = async (
  request: IncomingMessage,
  response: ServerResponse,
): Promise<
  { readonly ok: true; readonly body: unknown } | { readonly ok: false }
> => {
  const res = await readJsonBodyResult(request, MAX_V1_BODY_BYTES);
  if (!res.ok) {
    if (res.reason === "payload-too-large") {
      sendProblem(
        response,
        makeProblem(
          "transport/payload-too-large",
          "payload-too-large",
          "non-retryable",
        ),
      );
    } else {
      badReq(response, "invalid JSON body");
    }
    return { ok: false };
  }
  return { ok: true, body: res.body };
};

const readDecoded = async <A>(
  req: IncomingMessage,
  res: ServerResponse,
  schema: Schema.Decoder<A>,
  allowEmpty = false,
): Promise<A | null> => {
  const read = await readStrictJsonBody(req, res);
  if (!read.ok) return null;
  const raw = read.body;
  if (raw === null) {
    badReq(res, "invalid JSON body");
    return null;
  }
  const exit = Schema.decodeUnknownExit(schema)(
    raw === undefined && allowEmpty ? {} : raw,
  );
  if (Exit.isSuccess(exit)) return exit.value;
  badReq(res, "schema validation failed");
  return null;
};

const safeDecodeSegment = (raw: string): string | null => {
  try {
    const trimmed = decodeURIComponent(raw).trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
};

const endpointOriginKey = (raw: string | undefined): string | null => {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
};

const hasFreshApiKey = (apiKey: string | undefined): boolean =>
  typeof apiKey === "string" && apiKey.trim().length > 0;

const apiKeyRequiredOnEndpointChangeProblem = (
  detail = "apiKey is required when changing endpoint",
): Problem =>
  makeProblem(
    "settings/api-key-required-on-endpoint-change",
    "validation",
    "non-retryable",
    { detail },
  );

const problemForSettingsError = (error: unknown, path: string): Problem => {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code ===
      "settings/api-key-required-on-endpoint-change"
  ) {
    const detail =
      "detail" in error && typeof error.detail === "string"
        ? error.detail
        : "message" in error && typeof error.message === "string"
          ? error.message
          : "apiKey is required when changing endpoint";
    return apiKeyRequiredOnEndpointChangeProblem(detail);
  }
  if (error instanceof ExternalServiceSettingsError) {
    if (error.code === "not-found")
      return makeProblem("transport/not-found", "not-found", "non-retryable", {
        path,
      });
    if (error.code === "conflict")
      return makeProblem(
        "transport/invalid-request",
        "stale",
        "non-retryable",
        { detail: error.detail },
      );
    if (error.code === "storage-failed")
      return makeProblem(
        "transport/invalid-request",
        "unavailable",
        "non-retryable",
        { detail: "settings persistence failed" },
      );
    return makeProblem(
      "transport/invalid-request",
      "validation",
      "non-retryable",
      { detail: error.detail },
    );
  }
  return makeProblem("transport/invalid-request", "unavailable", "retryable", {
    detail: "settings operation failed",
  });
};

const MODELS = "/api/v1/settings/models";
const SEARCH = "/api/v1/settings/search";
const GIT = "/api/v1/settings/git-credentials";
const DISCLOSURE = "/api/v1/settings/external-services";

export const isPreSetupWave4SettingsPath = (
  path: string,
  method: string,
): boolean => {
  const m = method.toUpperCase();
  return (
    (m === "GET" &&
      (path === MODELS ||
        /^\/api\/v1\/settings\/models\/[^/]+$/u.test(path))) ||
    (m === "POST" &&
      (path === MODELS ||
        /^\/api\/v1\/settings\/models\/[^/]+\/test$/u.test(path)))
  );
};

export const isWave4V1Route = (path: string, method: string): boolean => {
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  return (
    (path === MODELS && (m === "GET" || m === "POST")) ||
    (/^\/api\/v1\/settings\/models\/[^/]+$/u.test(path) &&
      (m === "GET" || m === "PUT" || m === "DELETE")) ||
    (/^\/api\/v1\/settings\/models\/[^/]+\/test$/u.test(path) &&
      m === "POST") ||
    (path === SEARCH && (m === "GET" || m === "PUT" || m === "DELETE")) ||
    (path === GIT && (m === "GET" || m === "PUT" || m === "DELETE")) ||
    (path === DISCLOSURE && m === "GET")
  );
};

export const handleWave4SettingsRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  handlers: V1Wave4Handlers,
  options?: { readonly isConfigured?: () => boolean },
): Promise<boolean> => {
  const rawMethod = method.toUpperCase();
  const m = rawMethod === "HEAD" ? "GET" : rawMethod;
  if (!isWave4V1Route(path, m)) return false;
  if (
    options?.isConfigured?.() === false &&
    !isPreSetupWave4SettingsPath(path, m)
  ) {
    sendProblem(
      response,
      makeProblem("model/configuration-required", "unavailable", "retryable"),
    );
    return true;
  }
  try {
    if (path === MODELS && m === "GET") {
      sendOk(response, 200, handlers.listModels());
      return true;
    }
    if (path === MODELS && m === "POST") {
      const body = await readDecoded(
        request,
        response,
        UpsertModelDeploymentSchema,
      );
      if (body !== null) {
        const created = handlers.createModel(body);
        sendOk(response, 201, created, {
          location: `/api/v1/settings/models/${encodeURIComponent(created.deploymentId)}`,
        });
      }
      return true;
    }
    const testMatch = /^\/api\/v1\/settings\/models\/([^/]+)\/test$/u.exec(
      path,
    );
    if (testMatch !== null && m === "POST") {
      const id = safeDecodeSegment(testMatch[1] ?? "");
      if (id === null) {
        badReq(response, "invalid deployment id");
        return true;
      }
      const body = await readDecoded(
        request,
        response,
        TestModelDeploymentSchema,
        true,
      );
      if (body === null) return true;
      if (body.deploymentId !== undefined && body.deploymentId !== id) {
        badReq(response, "deploymentId mismatch");
        return true;
      }
      const existing = handlers
        .listModels()
        .deployments.find((d) => d.deploymentId === id);
      if (
        existing?.secretConfigured &&
        body.endpoint !== undefined &&
        endpointOriginKey(existing.endpoint) !==
          endpointOriginKey(body.endpoint) &&
        !hasFreshApiKey(body.apiKey)
      ) {
        sendProblem(
          response,
          apiKeyRequiredOnEndpointChangeProblem(
            "apiKey is required when testing a saved deployment against a different endpoint",
          ),
        );
        return true;
      }
      sendOk(response, 200, await handlers.testModel(id, body));
      return true;
    }
    const itemMatch = /^\/api\/v1\/settings\/models\/([^/]+)$/u.exec(path);
    if (itemMatch !== null && (m === "GET" || m === "PUT" || m === "DELETE")) {
      const id = safeDecodeSegment(itemMatch[1] ?? "");
      if (id === null) {
        badReq(response, "invalid deployment id");
        return true;
      }
      if (m === "GET") {
        const found = handlers
          .listModels()
          .deployments.find((d) => d.deploymentId === id);
        if (found === undefined) {
          sendProblem(
            response,
            makeProblem(
              "settings/model-not-found",
              "not-found",
              "non-retryable",
              {
                deploymentId: id,
              },
            ),
          );
          return true;
        }
        sendOk(response, 200, found);
        return true;
      }
      if (m === "DELETE") {
        sendOk(response, 200, handlers.deleteModel(id));
        return true;
      }
      const body = await readDecoded(
        request,
        response,
        UpsertModelDeploymentSchema,
      );
      if (body === null) return true;
      if (body.deploymentId !== undefined && body.deploymentId !== id) {
        badReq(response, "deploymentId mismatch");
        return true;
      }
      const existing = handlers
        .listModels()
        .deployments.find((d) => d.deploymentId === id);
      if (
        existing?.secretConfigured &&
        endpointOriginKey(existing.endpoint) !==
          endpointOriginKey(body.endpoint) &&
        !hasFreshApiKey(body.apiKey)
      ) {
        sendProblem(
          response,
          apiKeyRequiredOnEndpointChangeProblem(
            "apiKey is required when changing deployment endpoint",
          ),
        );
        return true;
      }
      sendOk(response, 200, handlers.updateModel(id, body));
      return true;
    }
    if (path === SEARCH && m === "GET") {
      sendOk(response, 200, handlers.getSearch());
      return true;
    }
    if (path === SEARCH && m === "PUT") {
      const body = await readDecoded(
        request,
        response,
        UpsertWebSearchSettingsSchema,
      );
      if (body !== null) {
        const existingSearch = handlers.getSearch();
        if (
          existingSearch?.secretConfigured &&
          !hasFreshApiKey(body.apiKey) &&
          (endpointOriginKey(existingSearch.endpoint) !==
            endpointOriginKey(body.endpoint) ||
            (existingSearch.endpoint === undefined &&
              body.endpoint === undefined &&
              existingSearch.providerKind !== body.providerKind))
        ) {
          sendProblem(
            response,
            apiKeyRequiredOnEndpointChangeProblem(
              "apiKey is required when changing search endpoint or provider",
            ),
          );
          return true;
        }
        sendOk(response, 200, handlers.upsertSearch(body));
      }
      return true;
    }
    if (path === SEARCH && m === "DELETE") {
      sendOk(response, 200, handlers.deleteSearch());
      return true;
    }
    if (path === GIT && m === "GET") {
      sendOk(response, 200, { credentials: handlers.listGitCredentials() });
      return true;
    }
    if (path === GIT && m === "PUT") {
      const body = await readDecoded(
        request,
        response,
        UpsertGitHttpsCredentialSchema,
      );
      if (body !== null)
        sendOk(response, 200, handlers.upsertGitCredential(body));
      return true;
    }
    if (path === GIT && m === "DELETE") {
      const url = new URL(request.url ?? path, "http://127.0.0.1");
      const qPid = url.searchParams.get("projectId");
      const qHost = url.searchParams.get("host");
      let rawBody: unknown;
      if (qPid === null || qHost === null) {
        const read = await readStrictJsonBody(request, response);
        if (!read.ok) return true;
        rawBody = read.body;
        if (rawBody === null) {
          badReq(response, "invalid JSON body");
          return true;
        }
      }
      const obj =
        typeof rawBody === "object" &&
        rawBody !== null &&
        !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
      const exit = Schema.decodeUnknownExit(DeleteGitHttpsCredentialSchema)({
        projectId: qPid ?? obj.projectId,
        host: qHost ?? obj.host,
      });
      if (!Exit.isSuccess(exit)) {
        badReq(response, "schema validation failed");
        return true;
      }
      sendOk(response, 200, handlers.deleteGitCredential(exit.value));
      return true;
    }
    if (path === DISCLOSURE && m === "GET") {
      sendOk(response, 200, handlers.getExternalServices());
      return true;
    }
    return false;
  } catch (error) {
    sendProblem(response, problemForSettingsError(error, path));
    return true;
  }
};

export const startWave4SettingsServer = async (
  handlers: V1Wave4Handlers,
  options?: {
    readonly isConfigured?: () => boolean;
    readonly host?: string;
    readonly port?: number;
  },
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> => {
  const server = createServer((req, res) => {
    runWithRequestTrace(req, res, () => {
      void (async () => {
        const url = req.url ?? "/";
        const path = url.split("?")[0] ?? url;
        const method = (req.method ?? "GET").toUpperCase();
        const handled = await handleWave4SettingsRequest(
          req,
          res,
          path,
          method,
          handlers,
          options,
        );
        if (!handled)
          sendProblem(
            res,
            makeProblem("transport/not-found", "not-found", "non-retryable", {
              path,
              method,
            }),
          );
      })().catch((error) => {
        console.error(
          JSON.stringify({
            event: "http.internal_error",
            requestId: currentRequestId(),
            method: req.method,
            path: req.url,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        if (!res.headersSent) {
          sendJson(res, 500, {
            ok: false,
            status: 500,
            problem: makeProblem(
              "transport/internal-error",
              "internal-error",
              "non-retryable",
            ),
          });
        } else {
          res.end();
        }
      });
    });
  });
  await new Promise<void>((resolveListen) =>
    server.listen(
      options?.port ?? 0,
      options?.host ?? "127.0.0.1",
      resolveListen,
    ),
  );
  const addr = server.address();
  if (addr === null || typeof addr === "string")
    throw new Error("Expected TCP listener address");
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
};

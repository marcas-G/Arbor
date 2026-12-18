/**
 * Controlled local host configuration surface client (`TR-WPU-V1`, `P13 01` §2.2).
 *
 * Strictly scoped to canonical v1 settings endpoints (`/api/v1/settings/models`,
 * `/api/v1/settings/search`, `/api/v1/settings/external-services`) with graceful
 * 404 fallback to `GET /model-setup` on older daemon builds.
 * Never echoes or retains plaintext secrets from server payloads.
 */
import type { Problem } from "@arbor/api-contracts";
import {
  BACKEND_MODEL_REF,
  buildSetDefaultPutBody,
  extractErrorCode,
  isSpaHtmlFallback,
  isUnsupportedDaemonRoute,
  type ParsedHostModelDeployment,
  parseDeploymentRecord,
  TO_BACKEND_PROTOCOL,
  unwrapHostConfigBody,
} from "./hostConfigParsing.js";
import {
  classifyModelQualification,
  isModelProtocolFamily,
  type ModelProtocolFamily,
  type ModelQualificationTier,
} from "./modelCatalog.js";
import {
  detectConfigurationRequiredReason,
  notifyModelConfigured,
  recordBootModelName,
  recordModelConfigStatus,
} from "./modelConfigurationEvents.js";

export type HostModelDeployment = ParsedHostModelDeployment;

export type HostModelsSnapshot =
  | {
      readonly ok: true;
      readonly mode: "multi-model";
      readonly activeDeploymentId: string | null;
      readonly deployments: ReadonlyArray<HostModelDeployment>;
    }
  | {
      readonly ok: true;
      readonly mode: "legacy-single-model";
      readonly configured: boolean;
      readonly activeModel: string | null;
      readonly protocol: ModelProtocolFamily | null;
      readonly endpoint: string | null;
      readonly qualification: ModelQualificationTier | null;
      readonly contextWindow?: number | undefined;
    }
  | {
      readonly ok: false;
      readonly code: string;
    };

export type WebsearchProviderId = "tavily" | "brave" | "custom";

export type HostWebsearchSnapshot =
  | {
      readonly ok: true;
      readonly supported: true;
      readonly configured: boolean;
      readonly provider: WebsearchProviderId | null;
      readonly endpoint: string | null;
    }
  | {
      readonly ok: true;
      readonly supported: false;
      readonly configured: false;
      readonly provider: null;
      readonly endpoint: null;
    }
  | {
      readonly ok: false;
      readonly code: string;
    };

export interface HostGitCredentialItem {
  readonly projectId: string;
  readonly host: string;
  readonly username?: string | undefined;
  readonly hasToken?: boolean | undefined;
}

export interface HostExternalServicesSnapshot {
  readonly ok: boolean;
  readonly gitHttpsDomains: ReadonlyArray<string>;
  readonly gitCredentials?: ReadonlyArray<HostGitCredentialItem> | undefined;
}

export interface HostConfigRequestOptions {
  readonly token: string | null;
  readonly signal?: AbortSignal | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
}

export type HostMutationResult =
  | { readonly ok: true; readonly hotSwitched: boolean }
  | { readonly ok: false; readonly code: string };

const authHeaders = (token: string | null): Record<string, string> =>
  token === null ? {} : { Authorization: `Bearer ${token}` };

const escalateIfNeeded = (
  status: number | undefined,
  parsed: unknown,
  onUnauthenticated?: ((problem: Problem) => void) | undefined,
): void => {
  const configReason = detectConfigurationRequiredReason(status, parsed);
  if (configReason !== null) {
    recordModelConfigStatus("unconfigured", configReason);
  }
  if (status === 401 && onUnauthenticated !== undefined) {
    onUnauthenticated({
      code: "host-config/unauthenticated",
      category: "unauthenticated",
      message: "host-config/unauthenticated",
      correlationId: null,
      retryDisposition: "non-retryable",
      safeDetails: {},
    });
  }
};

const fetchLegacyModelSetup = async (
  options: HostConfigRequestOptions,
): Promise<HostModelsSnapshot> => {
  try {
    const response = await fetch("/model-setup", {
      cache: "no-store",
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (response.ok === false) {
      return { ok: false, code: "host-config/unavailable" };
    }
    const parsed: unknown = await response.json();
    escalateIfNeeded(response.status, parsed, options.onUnauthenticated);
    if (typeof parsed !== "object" || parsed === null) {
      return { ok: false, code: "host-config/invalid-response" };
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.configured !== "boolean") {
      return { ok: false, code: "host-config/invalid-response" };
    }
    const activeModel =
      typeof record.model === "string" && record.model.trim() !== ""
        ? record.model.trim()
        : null;
    const protocol = isModelProtocolFamily(record.protocol)
      ? record.protocol
      : null;
    const endpoint =
      typeof record.endpoint === "string" && record.endpoint.trim() !== ""
        ? record.endpoint.trim()
        : null;
    const qualification =
      record.qualification === "Verified" ||
      record.qualification === "Experimental"
        ? record.qualification
        : protocol !== null && endpoint !== null && activeModel !== null
          ? classifyModelQualification(protocol, endpoint, activeModel)
          : null;
    const contextWindow =
      typeof record.contextWindow === "number" &&
      Number.isFinite(record.contextWindow) &&
      record.contextWindow > 0
        ? record.contextWindow
        : undefined;
    if (activeModel !== null) {
      recordBootModelName(activeModel);
    }
    return {
      ok: true,
      mode: "legacy-single-model",
      configured: record.configured,
      activeModel,
      protocol,
      endpoint,
      qualification,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, code: "host-config/fetch-failed" };
  }
};

const fetchWithRestartRetry = async (
  url: string,
  init: RequestInit,
): Promise<Response> => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await fetch(url, init);
    } catch (error) {
      if (
        (error instanceof DOMException && error.name === "AbortError") ||
        init.signal?.aborted ||
        attempt === 2
      ) {
        throw error;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    }
  }
  throw new Error("unreachable");
};

export const fetchHostModelsConfig = async (
  options: HostConfigRequestOptions,
): Promise<HostModelsSnapshot> => {
  let response: Response;
  try {
    response = await fetchWithRestartRetry("/api/v1/settings/models", {
      headers: authHeaders(options.token),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, code: "host-config/fetch-failed" };
  }

  if (isSpaHtmlFallback(response)) {
    return fetchLegacyModelSetup(options);
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { ok: false, code: "host-config/non-json" };
  }

  if (isUnsupportedDaemonRoute(response, parsed)) {
    return fetchLegacyModelSetup(options);
  }

  escalateIfNeeded(response.status, parsed, options.onUnauthenticated);
  if (response.ok === false) {
    return { ok: false, code: "host-config/unavailable" };
  }

  const body = unwrapHostConfigBody(parsed);
  if (body === null || !Array.isArray(body.deployments)) {
    return { ok: false, code: "host-config/invalid-response" };
  }

  const activeDeploymentId =
    typeof body.defaultDeploymentId === "string"
      ? body.defaultDeploymentId
      : typeof body.activeDeploymentId === "string"
        ? body.activeDeploymentId
        : null;
  const deployments: HostModelDeployment[] = [];
  for (const candidate of body.deployments) {
    const parsedItem = parseDeploymentRecord(candidate, activeDeploymentId);
    if (parsedItem !== null) {
      deployments.push(parsedItem);
    }
  }
  return {
    ok: true,
    mode: "multi-model",
    activeDeploymentId,
    deployments,
  };
};

export type HostModelMutationAction =
  | {
      readonly action: "upsert";
      readonly deploymentId?: string | undefined;
      readonly label?: string | undefined;
      readonly protocol: ModelProtocolFamily;
      readonly endpoint: string;
      readonly model: string;
      readonly apiKey?: string | undefined;
      readonly setAsDefault: boolean;
      readonly experimentalConfirmed?: boolean | undefined;
    }
  | {
      readonly action: "set-default";
      readonly deploymentId: string;
      readonly deployment?:
        | Pick<HostModelDeployment, "protocol" | "endpoint" | "model" | "label">
        | undefined;
    }
  | {
      readonly action: "delete";
      readonly deploymentId: string;
    }
  | {
      readonly action: "check";
      readonly deploymentId: string;
    };

export const mutateHostModelsConfig = async (
  payload: HostModelMutationAction,
  options: HostConfigRequestOptions,
): Promise<HostMutationResult> => {
  try {
    let response: Response;
    const jsonHeaders = {
      "content-type": "application/json",
      ...authHeaders(options.token),
    };
    const signalPart =
      options.signal === undefined ? {} : { signal: options.signal };

    if (payload.action === "upsert") {
      const action: HostModelMutationAction = payload;
      const protocolFamily = TO_BACKEND_PROTOCOL[action.protocol];
      const hasId =
        action.deploymentId !== undefined && action.deploymentId.trim() !== "";
      let preservedReasoning: unknown;
      if (hasId) {
        const getRes = await fetch(
          `/api/v1/settings/models/${encodeURIComponent(action.deploymentId as string)}`,
          { headers: authHeaders(options.token), ...signalPart },
        );
        const getParsed: unknown = await getRes.json().catch(() => null);
        escalateIfNeeded(getRes.status, getParsed, options.onUnauthenticated);
        const existing = getRes.ok ? unwrapHostConfigBody(getParsed) : null;
        if (existing !== null && existing.reasoning !== undefined) {
          preservedReasoning = existing.reasoning;
        }
      }
      const trimmedLabel =
        action.label !== undefined ? action.label.trim() : undefined;
      const bodyPayload = {
        protocolFamily,
        modelRef: BACKEND_MODEL_REF[protocolFamily],
        endpoint: action.endpoint,
        wireModelName: action.model,
        ...(trimmedLabel !== undefined
          ? { label: trimmedLabel.length > 0 ? trimmedLabel : null }
          : {}),
        ...(preservedReasoning !== undefined
          ? { reasoning: preservedReasoning }
          : {}),
        ...(action.apiKey !== undefined && action.apiKey.trim() !== ""
          ? { apiKey: action.apiKey }
          : {}),
        setAsDefault: action.setAsDefault,
      };
      response = await fetch(
        hasId
          ? `/api/v1/settings/models/${encodeURIComponent(action.deploymentId as string)}`
          : "/api/v1/settings/models",
        {
          method: hasId ? "PUT" : "POST",
          headers: jsonHeaders,
          body: JSON.stringify(bodyPayload),
          ...signalPart,
        },
      );
    } else if (payload.action === "set-default") {
      const encodedId = encodeURIComponent(payload.deploymentId);
      const getRes = await fetch(`/api/v1/settings/models/${encodedId}`, {
        headers: authHeaders(options.token),
        ...signalPart,
      });
      const getParsed: unknown = await getRes.json().catch(() => null);
      escalateIfNeeded(getRes.status, getParsed, options.onUnauthenticated);
      const existing = getRes.ok ? unwrapHostConfigBody(getParsed) : null;
      const putBody = buildSetDefaultPutBody(existing, payload.deployment);
      if (putBody === null) {
        return {
          ok: false,
          code: extractErrorCode(getParsed) ?? "host-config/mutation-failed",
        };
      }
      response = await fetch(`/api/v1/settings/models/${encodedId}`, {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify(putBody),
        ...signalPart,
      });
    } else if (payload.action === "delete") {
      response = await fetch(
        `/api/v1/settings/models/${encodeURIComponent(payload.deploymentId)}`,
        {
          method: "DELETE",
          headers: authHeaders(options.token),
          ...signalPart,
        },
      );
    } else {
      response = await fetch(
        `/api/v1/settings/models/${encodeURIComponent(payload.deploymentId)}/${"test"}`,
        {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({}),
          ...signalPart,
        },
      );
    }

    const parsed: unknown = await response.json().catch(() => null);
    escalateIfNeeded(response.status, parsed, options.onUnauthenticated);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      if (response.ok !== false && record.ok === true) {
        if (payload.action === "check") {
          const probeBody = unwrapHostConfigBody(parsed);
          if (probeBody !== null && probeBody.ok === false) {
            const problemCode =
              typeof probeBody.problemCode === "string" &&
              probeBody.problemCode.length > 0
                ? `model-setup/${probeBody.problemCode}`
                : "model-setup/connection-failed";
            return { ok: false, code: problemCode };
          }
          return { ok: true, hotSwitched: false };
        }
        if (payload.action === "upsert" || payload.action === "set-default") {
          if (payload.action === "upsert" && payload.setAsDefault) {
            recordBootModelName(payload.model);
          } else if (
            payload.action === "set-default" &&
            payload.deployment?.model !== undefined
          ) {
            recordBootModelName(payload.deployment.model);
          }
          notifyModelConfigured();
        }
        return {
          ok: true,
          hotSwitched: record.hotSwitched !== false,
        };
      }
      const errCode = extractErrorCode(parsed);
      if (errCode !== null) {
        return { ok: false, code: errCode };
      }
    }
    return { ok: false, code: "host-config/mutation-failed" };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, code: "host-config/fetch-failed" };
  }
};

export const fetchHostWebsearchConfig = async (
  options: HostConfigRequestOptions,
): Promise<HostWebsearchSnapshot> => {
  try {
    const response = await fetch("/api/v1/settings/search", {
      headers: authHeaders(options.token),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (isSpaHtmlFallback(response)) {
      return {
        ok: true,
        supported: false,
        configured: false,
        provider: null,
        endpoint: null,
      };
    }
    const parsed: unknown = await response.json().catch(() => null);
    if (isUnsupportedDaemonRoute(response, parsed)) {
      return {
        ok: true,
        supported: false,
        configured: false,
        provider: null,
        endpoint: null,
      };
    }
    escalateIfNeeded(response.status, parsed, options.onUnauthenticated);
    if (response.ok === false) {
      return { ok: false, code: "host-config/websearch-unavailable" };
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>).ok === true &&
      (parsed as Record<string, unknown>).body === null
    ) {
      return {
        ok: true,
        supported: true,
        configured: false,
        provider: null,
        endpoint: null,
      };
    }
    const body = unwrapHostConfigBody(parsed);
    if (body === null) {
      return { ok: false, code: "host-config/websearch-unavailable" };
    }
    if (typeof body.providerKind === "string") {
      const enabled = body.enabled === true;
      const configured = Boolean(enabled && body.secretConfigured === true);
      const provider: WebsearchProviderId | null = !enabled
        ? null
        : body.providerKind === "custom-json"
          ? "custom"
          : body.providerKind === "tavily" || body.providerKind === "brave"
            ? body.providerKind
            : null;
      const endpoint =
        enabled &&
        typeof body.endpoint === "string" &&
        body.endpoint.trim() !== ""
          ? body.endpoint.trim()
          : null;
      return {
        ok: true,
        supported: true,
        configured,
        provider,
        endpoint,
      };
    }
    if (typeof body.configured !== "boolean") {
      return { ok: false, code: "host-config/websearch-unavailable" };
    }
    const provider: WebsearchProviderId | null =
      body.provider === "tavily" ||
      body.provider === "brave" ||
      body.provider === "custom"
        ? body.provider
        : null;
    const endpoint =
      typeof body.endpoint === "string" && body.endpoint.trim() !== ""
        ? body.endpoint.trim()
        : null;
    return {
      ok: true,
      supported: true,
      configured: body.configured,
      provider,
      endpoint,
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, code: "host-config/fetch-failed" };
  }
};

export type HostWebsearchMutation =
  | {
      readonly action: "save";
      readonly provider: WebsearchProviderId;
      readonly endpoint?: string | undefined;
      readonly apiKey: string;
    }
  | {
      readonly action: "clear";
    };

export const mutateHostWebsearchConfig = async (
  payload: HostWebsearchMutation,
  options: HostConfigRequestOptions,
): Promise<HostMutationResult> => {
  try {
    const response =
      payload.action === "save"
        ? await fetch("/api/v1/settings/search", {
            method: "PUT",
            headers: {
              "content-type": "application/json",
              ...authHeaders(options.token),
            },
            body: JSON.stringify({
              providerKind:
                payload.provider === "custom"
                  ? "custom-json"
                  : payload.provider,
              ...(payload.endpoint !== undefined &&
              payload.endpoint.trim() !== ""
                ? { endpoint: payload.endpoint.trim() }
                : {}),
              apiKey: payload.apiKey,
              enabled: true,
            }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          })
        : await fetch("/api/v1/settings/search", {
            method: "DELETE",
            headers: authHeaders(options.token),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
    const parsed: unknown = await response.json().catch(() => null);
    escalateIfNeeded(response.status, parsed, options.onUnauthenticated);
    if (
      response.ok !== false &&
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>).ok === true
    ) {
      return { ok: true, hotSwitched: true };
    }
    const code =
      extractErrorCode(parsed) ?? "host-config/websearch-mutation-failed";
    return { ok: false, code };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, code: "host-config/fetch-failed" };
  }
};

export const fetchHostExternalServices = async (
  options: HostConfigRequestOptions,
): Promise<HostExternalServicesSnapshot> => {
  try {
    const response = await fetch("/api/v1/settings/external-services", {
      headers: authHeaders(options.token),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (isSpaHtmlFallback(response)) {
      return { ok: true, gitHttpsDomains: [] };
    }
    const parsed: unknown = await response.json().catch(() => null);
    if (isUnsupportedDaemonRoute(response, parsed)) {
      return { ok: true, gitHttpsDomains: [] };
    }
    escalateIfNeeded(response.status, parsed, options.onUnauthenticated);
    const body = unwrapHostConfigBody(parsed);
    if (response.ok === false || body === null) {
      return { ok: false, gitHttpsDomains: [] };
    }
    const domains = Array.isArray(body.gitCredentials)
      ? Array.from(
          new Set(
            body.gitCredentials
              .map((entry) =>
                typeof entry === "object" &&
                entry !== null &&
                typeof (entry as Record<string, unknown>).host === "string"
                  ? ((entry as Record<string, unknown>).host as string).trim()
                  : "",
              )
              .filter((host) => host !== ""),
          ),
        )
      : Array.isArray(body.gitHttpsDomains)
        ? body.gitHttpsDomains.filter(
            (entry): entry is string =>
              typeof entry === "string" && entry.trim() !== "",
          )
        : [];
    const gitCredentials: HostGitCredentialItem[] = Array.isArray(
      body.gitCredentials,
    )
      ? body.gitCredentials
          .map((entry): HostGitCredentialItem | null => {
            if (typeof entry !== "object" || entry === null) return null;
            const rec = entry as Record<string, unknown>;
            const host = typeof rec.host === "string" ? rec.host.trim() : "";
            const projectId =
              typeof rec.projectId === "string" ? rec.projectId.trim() : "";
            if (host === "") return null;
            return {
              projectId,
              host,
              ...(typeof rec.username === "string"
                ? { username: rec.username }
                : {}),
              ...(typeof rec.hasToken === "boolean"
                ? { hasToken: rec.hasToken }
                : {}),
            };
          })
          .filter((item): item is HostGitCredentialItem => item !== null)
      : [];
    return { ok: true, gitHttpsDomains: domains, gitCredentials };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, gitHttpsDomains: [] };
  }
};

export const upsertHostGitCredential = async (
  input: {
    readonly projectId: string;
    readonly host: string;
    readonly username?: string;
    readonly token?: string;
  },
  options: HostConfigRequestOptions,
): Promise<HostMutationResult> => {
  try {
    const response = await fetch("/api/v1/settings/git-credentials", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        ...authHeaders(options.token),
      },
      body: JSON.stringify({
        projectId: input.projectId,
        host: input.host.trim(),
        ...(input.username && input.username.trim().length > 0
          ? { username: input.username.trim() }
          : {}),
        ...(input.token && input.token.trim().length > 0
          ? { token: input.token.trim() }
          : {}),
      }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const parsed: unknown = await response.json().catch(() => null);
    escalateIfNeeded(response.status, parsed, options.onUnauthenticated);
    if (
      response.ok &&
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>).ok === true
    ) {
      return { ok: true, hotSwitched: true };
    }
    return {
      ok: false,
      code: extractErrorCode(parsed) ?? "host-config/git-credential-failed",
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, code: "host-config/fetch-failed" };
  }
};

export const deleteHostGitCredential = async (
  input: { readonly projectId: string; readonly host: string },
  options: HostConfigRequestOptions,
): Promise<HostMutationResult> => {
  try {
    const qs = new URLSearchParams({
      projectId: input.projectId,
      host: input.host.trim(),
    });
    const response = await fetch(
      `/api/v1/settings/git-credentials?${qs.toString()}`,
      {
        method: "DELETE",
        headers: authHeaders(options.token),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
    const parsed: unknown = await response.json().catch(() => null);
    escalateIfNeeded(response.status, parsed, options.onUnauthenticated);
    if (
      response.ok &&
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>).ok === true
    ) {
      return { ok: true, hotSwitched: true };
    }
    return {
      ok: false,
      code: extractErrorCode(parsed) ?? "host-config/git-credential-failed",
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, code: "host-config/fetch-failed" };
  }
};

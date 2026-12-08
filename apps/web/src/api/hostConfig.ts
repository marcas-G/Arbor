/**
 * Controlled local host configuration surface client (`TR-WPU-V1`, `P13 01` §2.2).
 *
 * Strictly scoped to host configuration endpoints (`/host-config/models`,
 * `/host-config/websearch`, `/host-config/external-services`) with graceful
 * 404 fallback to `GET /model-setup` on older daemon builds.
 * Never echoes or retains plaintext secrets from server payloads, and uses
 * only `POST` for host configuration updates (`I3/EC-6`).
 */
import type { Problem } from "@arbor/api-contracts";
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

const isSpaHtmlFallback = (response: Response): boolean =>
  response.status === 404 ||
  (response.headers.get("content-type") ?? "")
    .toLowerCase()
    .includes("text/html");

const isUnsupportedDaemonRoute = (
  response: Response,
  parsed: unknown,
): boolean => {
  if (
    response.status !== 400 ||
    typeof parsed !== "object" ||
    parsed === null
  ) {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.ok !== false ||
    typeof record.problem !== "object" ||
    record.problem === null
  ) {
    return false;
  }
  const problem = record.problem as Record<string, unknown>;
  const safeDetails =
    typeof problem.safeDetails === "object" && problem.safeDetails !== null
      ? (problem.safeDetails as Record<string, unknown>)
      : null;
  return (
    problem.code === "transport/invalid-request" &&
    typeof safeDetails?.detail === "string" &&
    safeDetails.detail.startsWith("unsupported route ")
  );
};

export interface HostModelDeployment {
  readonly deploymentId: string;
  readonly label: string | null;
  readonly protocol: ModelProtocolFamily;
  readonly endpoint: string;
  readonly model: string;
  readonly isDefault: boolean;
  readonly qualification: ModelQualificationTier;
  readonly hasConfiguredKey: boolean;
  readonly lastCheckStatus: "ok" | "failed" | "untested";
  readonly contextWindow?: number | undefined;
}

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

export interface HostExternalServicesSnapshot {
  readonly ok: boolean;
  readonly gitHttpsDomains: ReadonlyArray<string>;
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

const unwrapBody = (parsed: unknown): Record<string, unknown> | null => {
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.ok === false) {
    return null;
  }
  if (typeof record.body === "object" && record.body !== null) {
    return record.body as Record<string, unknown>;
  }
  return record;
};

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

const parseDeployment = (
  raw: unknown,
  activeDeploymentId: string | null,
): HostModelDeployment | null => {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  // Explicitly ignore any secret/apiKey/token fields from wire payloads.
  const item = raw as Record<string, unknown>;
  if (
    typeof item.deploymentId !== "string" ||
    typeof item.endpoint !== "string" ||
    typeof item.model !== "string"
  ) {
    return null;
  }
  const protocol: ModelProtocolFamily = isModelProtocolFamily(item.protocol)
    ? item.protocol
    : "openai-responses";
  const qualification: ModelQualificationTier =
    item.qualification === "Verified" || item.qualification === "Experimental"
      ? item.qualification
      : (classifyModelQualification(protocol, item.endpoint, item.model) ??
        "Experimental");
  const isDefault =
    typeof item.isDefault === "boolean"
      ? item.isDefault
      : item.deploymentId === activeDeploymentId;
  const lastCheckStatus =
    item.lastCheckStatus === "ok" || item.lastCheckStatus === "failed"
      ? item.lastCheckStatus
      : "untested";
  const contextWindow =
    typeof item.contextWindow === "number" &&
    Number.isFinite(item.contextWindow) &&
    item.contextWindow > 0
      ? item.contextWindow
      : undefined;

  return {
    deploymentId: item.deploymentId,
    label:
      typeof item.label === "string" && item.label.trim() !== ""
        ? item.label.trim()
        : null,
    protocol,
    endpoint: item.endpoint,
    model: item.model,
    isDefault,
    qualification,
    hasConfiguredKey: item.hasConfiguredKey !== false,
    lastCheckStatus,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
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
    response = await fetchWithRestartRetry("/host-config/models", {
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

  const body = unwrapBody(parsed);
  if (body === null || !Array.isArray(body.deployments)) {
    return { ok: false, code: "host-config/invalid-response" };
  }

  const activeDeploymentId =
    typeof body.activeDeploymentId === "string"
      ? body.activeDeploymentId
      : null;
  const deployments: HostModelDeployment[] = [];
  for (const candidate of body.deployments) {
    const parsedItem = parseDeployment(candidate, activeDeploymentId);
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
    const response = await fetch("/host-config/models", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...authHeaders(options.token),
      },
      body: JSON.stringify(payload),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const parsed: unknown = await response.json().catch(() => null);
    escalateIfNeeded(response.status, parsed, options.onUnauthenticated);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      if (response.ok !== false && record.ok === true) {
        if (payload.action === "upsert" || payload.action === "set-default") {
          if (payload.action === "upsert" && payload.setAsDefault) {
            recordBootModelName(payload.model);
          }
          notifyModelConfigured();
        }
        return {
          ok: true,
          hotSwitched: record.hotSwitched !== false,
        };
      }
      if (typeof record.code === "string") {
        return { ok: false, code: record.code };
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
    const response = await fetch("/host-config/websearch", {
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
    const body = unwrapBody(parsed);
    if (
      response.ok === false ||
      body === null ||
      typeof body.configured !== "boolean"
    ) {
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
    const response = await fetch("/host-config/websearch", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...authHeaders(options.token),
      },
      body: JSON.stringify(payload),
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
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>).code === "string"
        ? String((parsed as Record<string, unknown>).code)
        : "host-config/websearch-mutation-failed";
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
    const response = await fetch("/host-config/external-services", {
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
    const body = unwrapBody(parsed);
    if (response.ok === false || body === null) {
      return { ok: false, gitHttpsDomains: [] };
    }
    const domains = Array.isArray(body.gitHttpsDomains)
      ? body.gitHttpsDomains.filter(
          (entry): entry is string =>
            typeof entry === "string" && entry.trim() !== "",
        )
      : [];
    return { ok: true, gitHttpsDomains: domains };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, gitHttpsDomains: [] };
  }
};

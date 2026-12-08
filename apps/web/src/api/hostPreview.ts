import type { Problem } from "@arbor/api-contracts";
import type { ViewFetchOptions } from "./transport.js";

export interface SandboxPreviewPortEntry {
  readonly internalPort: number;
  readonly protocol?: "http" | "https" | undefined;
  readonly label?: string | undefined;
  readonly enabled: boolean;
  readonly isolatedOriginUrl: string | null;
  readonly hmrSupported?: boolean | undefined;
  readonly stoppedWithExecution?: boolean | undefined;
}

export interface HostPreviewStatusDto {
  readonly endpointMounted: boolean;
  readonly workspaceId: string;
  readonly ports: ReadonlyArray<SandboxPreviewPortEntry>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isProblem = (value: unknown): value is Problem =>
  isRecord(value) &&
  typeof value.code === "string" &&
  typeof value.category === "string" &&
  typeof value.message === "string" &&
  (value.retryDisposition === "retryable" ||
    value.retryDisposition === "non-retryable") &&
  isRecord(value.safeDetails);

const hostProblem = (
  code: string,
  category: Problem["category"] = "unavailable",
  retryDisposition: Problem["retryDisposition"] = "retryable",
): Problem => ({
  code,
  category,
  message: code,
  correlationId: null,
  retryDisposition,
  safeDetails: {},
});

const isSpaHtmlResponse = (response: Response): boolean =>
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
    !isRecord(parsed) ||
    parsed.ok !== false ||
    !isRecord(parsed.problem)
  ) {
    return false;
  }
  const safeDetails = isRecord(parsed.problem.safeDetails)
    ? parsed.problem.safeDetails
    : null;
  return (
    parsed.problem.code === "transport/invalid-request" &&
    typeof safeDetails?.detail === "string" &&
    safeDetails.detail.startsWith("unsupported route ")
  );
};

/**
 * Security guardrail (Q-012): local preview links may ONLY point to an isolated
 * loopback origin (`127.0.0.1`, `localhost`, or `*.localhost`) over HTTP(S).
 * LAN addresses, external hosts, and `javascript:`/`data:` URIs are rejected.
 */
export const sanitizeLoopbackPreviewUrl = (raw: unknown): string | null => {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === "127.0.0.1" ||
      host === "localhost" ||
      host.endsWith(".localhost");
    return isLoopback ? parsed.toString() : null;
  } catch {
    return null;
  }
};

const parsePortEntry = (raw: unknown): SandboxPreviewPortEntry | null => {
  if (!isRecord(raw)) {
    return null;
  }
  const portNum =
    typeof raw.internalPort === "number"
      ? raw.internalPort
      : typeof raw.sandboxPort === "number"
        ? raw.sandboxPort
        : typeof raw.port === "number"
          ? raw.port
          : null;
  if (
    portNum === null ||
    !Number.isInteger(portNum) ||
    portNum < 1 ||
    portNum > 65535
  ) {
    return null;
  }
  const rawUrl =
    typeof raw.isolatedOriginUrl === "string"
      ? raw.isolatedOriginUrl
      : typeof raw.previewUrl === "string"
        ? raw.previewUrl
        : null;
  return {
    internalPort: portNum,
    protocol: raw.protocol === "https" ? "https" : "http",
    ...(typeof raw.label === "string" && raw.label.trim().length > 0
      ? { label: raw.label.trim() }
      : {}),
    enabled: raw.enabled === true || raw.status === "Active",
    isolatedOriginUrl: sanitizeLoopbackPreviewUrl(rawUrl),
    hmrSupported: raw.hmrSupported !== false,
    stoppedWithExecution: raw.stoppedWithExecution === true,
  };
};

export const extractProjectedPreviewPorts = (
  dto: unknown,
): ReadonlyArray<SandboxPreviewPortEntry> => {
  if (!isRecord(dto)) {
    return [];
  }
  const directCandidates = [
    dto.previewPorts,
    dto.sandboxWebServices,
    isRecord(dto.localPreview) ? dto.localPreview.ports : undefined,
  ];
  for (const candidate of directCandidates) {
    if (Array.isArray(candidate)) {
      return candidate
        .map(parsePortEntry)
        .filter((item): item is SandboxPreviewPortEntry => item !== null);
    }
  }
  return [];
};

const extractPortsFromBody = (
  body: Record<string, unknown>,
): ReadonlyArray<SandboxPreviewPortEntry> | null => {
  if (Array.isArray(body.sessions)) {
    return body.sessions
      .map(parsePortEntry)
      .filter((entry): entry is SandboxPreviewPortEntry => entry !== null);
  }
  if (Array.isArray(body.ports)) {
    return body.ports
      .map(parsePortEntry)
      .filter((entry): entry is SandboxPreviewPortEntry => entry !== null);
  }
  if (isRecord(body.session)) {
    const one = parsePortEntry(body.session);
    return one !== null ? [one] : [];
  }
  const direct = parsePortEntry(body);
  return direct !== null ? [direct] : null;
};

const authHeaders = (
  token: string | null,
  jsonBody = false,
): Record<string, string> => ({
  ...(jsonBody ? { "content-type": "application/json" } : {}),
  ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
});

const unwrapEnvelopeBody = (
  parsed: unknown,
  status: number | undefined,
  options: ViewFetchOptions,
  unauthenticatedCode: string,
  invalidResponseCode: string,
):
  | { readonly kind: "body"; readonly body: Record<string, unknown> }
  | { readonly kind: "problem"; readonly problem: Problem } => {
  if (status === 401) {
    const unauth =
      isRecord(parsed) && isProblem(parsed.problem)
        ? parsed.problem
        : hostProblem(unauthenticatedCode, "unauthenticated", "non-retryable");
    options.onUnauthenticated?.(unauth);
    return { kind: "problem", problem: unauth };
  }
  if (isRecord(parsed)) {
    if (parsed.ok === false && isProblem(parsed.problem)) {
      if (parsed.problem.category === "unauthenticated") {
        options.onUnauthenticated?.(parsed.problem);
      }
      return { kind: "problem", problem: parsed.problem };
    }
    if (parsed.ok === true && isRecord(parsed.body)) {
      return { kind: "body", body: parsed.body };
    }
    if (!("ok" in parsed)) {
      return { kind: "body", body: parsed };
    }
  }
  return {
    kind: "problem",
    problem: hostProblem(invalidResponseCode),
  };
};

export const fetchHostPreviewStatus = async (
  _projectId: string,
  workspaceId: string,
  options: ViewFetchOptions,
): Promise<
  | { readonly ok: true; readonly dto: HostPreviewStatusDto }
  | { readonly ok: false; readonly problem: Problem }
> => {
  let response: Response;
  try {
    response = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${"preview"}`,
      {
        headers: authHeaders(options.token),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, problem: hostProblem("host-preview/fetch-failed") };
  }
  if (isSpaHtmlResponse(response) || response.status === 501) {
    return {
      ok: true,
      dto: { endpointMounted: false, workspaceId, ports: [] },
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { ok: false, problem: hostProblem("host-preview/non-json-body") };
  }
  if (isUnsupportedDaemonRoute(response, parsed)) {
    return {
      ok: true,
      dto: { endpointMounted: false, workspaceId, ports: [] },
    };
  }
  const unwrapped = unwrapEnvelopeBody(
    parsed,
    response.status,
    options,
    "host-preview:unauthenticated",
    "host-preview:invalid-response",
  );
  if (unwrapped.kind === "problem") {
    return { ok: false, problem: unwrapped.problem };
  }
  const ports = extractPortsFromBody(unwrapped.body);
  if (ports === null) {
    return {
      ok: true,
      dto: { endpointMounted: false, workspaceId, ports: [] },
    };
  }
  return {
    ok: true,
    dto: { endpointMounted: true, workspaceId, ports },
  };
};

export const toggleHostPreviewPort = async (
  request: {
    readonly projectId: string;
    readonly workspaceId: string;
    readonly internalPort: number;
    readonly enabled: boolean;
  },
  options: ViewFetchOptions,
): Promise<
  | { readonly ok: true; readonly dto: HostPreviewStatusDto }
  | { readonly ok: false; readonly problem: Problem }
> => {
  let response: Response;
  try {
    response = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(request.workspaceId)}/${"preview"}`,
      {
        method: "POST",
        headers: authHeaders(options.token, true),
        body: JSON.stringify({
          workspaceId: request.workspaceId,
          port: request.internalPort,
          enabled: request.enabled,
        }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    return { ok: false, problem: hostProblem("host-preview/toggle-failed") };
  }
  if (response.status === 404 || response.status === 501) {
    return {
      ok: true,
      dto: {
        endpointMounted: false,
        workspaceId: request.workspaceId,
        ports: [],
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { ok: false, problem: hostProblem("host-preview/non-json-body") };
  }
  const unwrapped = unwrapEnvelopeBody(
    parsed,
    response.status,
    options,
    "host-preview:unauthenticated",
    "host-preview:invalid-response",
  );
  if (unwrapped.kind === "problem") {
    return { ok: false, problem: unwrapped.problem };
  }
  return {
    ok: true,
    dto: {
      endpointMounted: true,
      workspaceId: request.workspaceId,
      ports: extractPortsFromBody(unwrapped.body) ?? [],
    },
  };
};

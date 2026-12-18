import {
  classifyModelQualification,
  isModelProtocolFamily,
  type ModelProtocolFamily,
  type ModelQualificationTier,
  PROTOCOL_DEFAULTS,
} from "./modelCatalog.js";

export type BackendProtocolFamily =
  | "openai-responses"
  | "anthropic-messages"
  | "gemini-generate-content";

export interface ParsedHostModelDeployment {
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

export const TO_BACKEND_PROTOCOL: Readonly<
  Record<ModelProtocolFamily, BackendProtocolFamily>
> = {
  "openai-responses": "openai-responses",
  "anthropic-messages": "anthropic-messages",
  "google-gemini": "gemini-generate-content",
};

export const BACKEND_MODEL_REF: Readonly<
  Record<BackendProtocolFamily, string>
> = {
  "openai-responses": "model-openai-responses",
  "anthropic-messages": "model-anthropic",
  "gemini-generate-content": "model-gemini",
};

export const toFrontendProtocol = (
  value: unknown,
): ModelProtocolFamily | null => {
  if (value === "gemini-generate-content") return "google-gemini";
  return isModelProtocolFamily(value) ? value : null;
};

export const toBackendProtocol = (value: unknown): BackendProtocolFamily => {
  if (value === "anthropic-messages") return "anthropic-messages";
  if (value === "gemini-generate-content" || value === "google-gemini") {
    return "gemini-generate-content";
  }
  return "openai-responses";
};

export const extractErrorCode = (parsed: unknown): string | null => {
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.code === "string" && record.code.length > 0) {
    return record.code;
  }
  if (typeof record.problem === "object" && record.problem !== null) {
    const problem = record.problem as Record<string, unknown>;
    if (typeof problem.code === "string" && problem.code.length > 0) {
      return problem.code;
    }
  }
  return null;
};

export const unwrapHostConfigBody = (
  parsed: unknown,
): Record<string, unknown> | null => {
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

export const parseDeploymentRecord = (
  raw: unknown,
  activeDeploymentId: string | null,
): ParsedHostModelDeployment | null => {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  // Explicitly ignore any secret/apiKey/token fields from wire payloads.
  const item = raw as Record<string, unknown>;
  if (typeof item.deploymentId !== "string") {
    return null;
  }
  const protocol: ModelProtocolFamily =
    toFrontendProtocol(item.protocolFamily ?? item.protocol) ??
    "openai-responses";
  const rawModel =
    typeof item.wireModelName === "string" && item.wireModelName.trim() !== ""
      ? item.wireModelName.trim()
      : typeof item.model === "string" && item.model.trim() !== ""
        ? item.model.trim()
        : typeof item.modelRef === "string" && item.modelRef.trim() !== ""
          ? item.modelRef.trim()
          : null;
  if (rawModel === null) {
    return null;
  }
  const endpoint =
    typeof item.endpoint === "string" && item.endpoint.trim() !== ""
      ? item.endpoint.trim()
      : PROTOCOL_DEFAULTS[protocol].endpoint;
  const rawQualification = item.qualificationBadge ?? item.qualification;
  const qualification: ModelQualificationTier =
    rawQualification === "Verified" || rawQualification === "Experimental"
      ? rawQualification
      : (classifyModelQualification(protocol, endpoint, rawModel) ??
        "Experimental");
  const isDefault =
    typeof item.isDefault === "boolean"
      ? item.isDefault
      : item.deploymentId === activeDeploymentId;
  const hasConfiguredKey =
    typeof item.secretConfigured === "boolean"
      ? item.secretConfigured
      : item.hasConfiguredKey !== false;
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
    endpoint,
    model: rawModel,
    isDefault,
    qualification,
    hasConfiguredKey,
    lastCheckStatus,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
};

export const buildSetDefaultPutBody = (
  existing: Record<string, unknown> | null,
  fallback?: Pick<
    ParsedHostModelDeployment,
    "protocol" | "endpoint" | "model" | "label"
  >,
): Record<string, unknown> | null => {
  if (existing !== null) {
    const protocolFamily = toBackendProtocol(
      existing.protocolFamily ?? existing.protocol,
    );
    const endpoint =
      typeof existing.endpoint === "string" && existing.endpoint.trim() !== ""
        ? existing.endpoint.trim()
        : PROTOCOL_DEFAULTS[
            toFrontendProtocol(protocolFamily) ?? "openai-responses"
          ].endpoint;
    const modelRef =
      typeof existing.modelRef === "string" && existing.modelRef.trim() !== ""
        ? existing.modelRef.trim()
        : BACKEND_MODEL_REF[protocolFamily];
    const wireModelName =
      typeof existing.wireModelName === "string" &&
      existing.wireModelName.trim() !== ""
        ? existing.wireModelName.trim()
        : typeof existing.model === "string" && existing.model.trim() !== ""
          ? existing.model.trim()
          : undefined;
    return {
      protocolFamily,
      modelRef,
      endpoint,
      setAsDefault: true,
      ...(wireModelName !== undefined ? { wireModelName } : {}),
      ...(typeof existing.label === "string" || existing.label === null
        ? { label: existing.label }
        : {}),
      ...(existing.reasoning !== undefined
        ? { reasoning: existing.reasoning }
        : {}),
    };
  }
  if (fallback !== undefined) {
    const protocolFamily = TO_BACKEND_PROTOCOL[fallback.protocol];
    return {
      protocolFamily,
      modelRef: BACKEND_MODEL_REF[protocolFamily],
      endpoint: fallback.endpoint,
      wireModelName: fallback.model,
      ...(fallback.label !== null ? { label: fallback.label } : {}),
      setAsDefault: true,
    };
  }
  return null;
};

export const isSpaHtmlFallback = (response: Response): boolean =>
  response.status === 404 ||
  (response.headers?.get?.("content-type") ?? "")
    .toLowerCase()
    .includes("text/html");

export const isUnsupportedDaemonRoute = (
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

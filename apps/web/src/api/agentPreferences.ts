export const MAX_GLOBAL_INSTRUCTIONS_CHARS = 4000;

export type AgentResponseLanguageMode =
  | "follow-ui"
  | "zh-CN"
  | "en"
  | "follow-input";

export type UiLocalePreference = "zh-CN" | "en";

export interface AgentPreferencesDto {
  readonly responseLanguage: AgentResponseLanguageMode;
  readonly uiLocale: UiLocalePreference;
  readonly effectiveLanguage: UiLocalePreference | null;
  readonly globalInstructions: string;
  readonly updatedAt: string;
}

export interface UpsertAgentPreferencesInput {
  readonly responseLanguage?: AgentResponseLanguageMode;
  readonly uiLocale?: UiLocalePreference;
  readonly globalInstructions?: string;
}

export type AgentPreferencesResult =
  | { readonly ok: true; readonly data: AgentPreferencesDto }
  | { readonly ok: false; readonly error: string };

const ENDPOINT = "/api/v1/settings/agent-preferences";

const isAgentResponseLanguageMode = (
  value: unknown,
): value is AgentResponseLanguageMode =>
  value === "follow-ui" ||
  value === "zh-CN" ||
  value === "en" ||
  value === "follow-input";

const isUiLocalePreference = (value: unknown): value is UiLocalePreference =>
  value === "zh-CN" || value === "en";

const parseAgentPreferencesDto = (raw: unknown): AgentPreferencesDto | null => {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  if (
    !isAgentResponseLanguageMode(candidate.responseLanguage) ||
    !isUiLocalePreference(candidate.uiLocale) ||
    (candidate.effectiveLanguage !== null &&
      !isUiLocalePreference(candidate.effectiveLanguage)) ||
    typeof candidate.globalInstructions !== "string" ||
    typeof candidate.updatedAt !== "string"
  ) {
    return null;
  }
  return {
    responseLanguage: candidate.responseLanguage,
    uiLocale: candidate.uiLocale,
    effectiveLanguage: candidate.effectiveLanguage,
    globalInstructions: candidate.globalInstructions,
    updatedAt: candidate.updatedAt,
  };
};

interface EnvelopeShape {
  readonly ok?: boolean;
  readonly status?: number;
  readonly body?: unknown;
  readonly error?: unknown;
  readonly problem?: {
    readonly message?: unknown;
  };
}

const extractErrorMessage = (
  envelope: EnvelopeShape | null,
  status: unknown,
): string => {
  if (
    typeof envelope?.problem?.message === "string" &&
    envelope.problem.message.trim().length > 0
  ) {
    return envelope.problem.message.trim();
  }
  if (typeof envelope?.error === "string" && envelope.error.trim().length > 0) {
    return envelope.error.trim();
  }
  if (typeof status === "number" && Number.isFinite(status)) {
    return `HTTP ${status}`;
  }
  return "Request failed";
};

const parseResponse = async (
  response: Response,
): Promise<AgentPreferencesResult> => {
  let envelope: EnvelopeShape | null = null;
  try {
    if (typeof response.json === "function") {
      const parsed = (await response.json()) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        envelope = parsed as EnvelopeShape;
      }
    }
  } catch {
    envelope = null;
  }

  if (!response.ok) {
    return {
      ok: false,
      error: extractErrorMessage(envelope, response.status),
    };
  }

  if (envelope?.ok !== true) {
    return {
      ok: false,
      error: extractErrorMessage(envelope, response.status),
    };
  }

  const dto = parseAgentPreferencesDto(envelope.body);
  if (dto === null) {
    return { ok: false, error: "Invalid agent preferences response" };
  }

  return { ok: true, data: dto };
};

const buildHeaders = (
  token: string | null | undefined,
  includeJsonContentType: boolean,
): Record<string, string> => ({
  ...(includeJsonContentType ? { "content-type": "application/json" } : {}),
  ...(token !== null && token !== undefined && token.length > 0
    ? { Authorization: `Bearer ${token}` }
    : {}),
});

export async function fetchAgentPreferences(
  token?: string | null,
  signal?: AbortSignal,
): Promise<AgentPreferencesResult> {
  if (typeof fetch !== "function") {
    return { ok: false, error: "Fetch unavailable" };
  }
  try {
    const response = await fetch(ENDPOINT, {
      method: "GET",
      headers: buildHeaders(token, false),
      ...(signal !== undefined ? { signal } : {}),
    });
    return await parseResponse(response);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
}

export async function updateAgentPreferences(
  input: UpsertAgentPreferencesInput,
  token?: string | null,
  signal?: AbortSignal,
): Promise<AgentPreferencesResult> {
  if (typeof fetch !== "function") {
    return { ok: false, error: "Fetch unavailable" };
  }
  try {
    const response = await fetch(ENDPOINT, {
      method: "PUT",
      headers: buildHeaders(token, true),
      body: JSON.stringify(input),
      ...(signal !== undefined ? { signal } : {}),
    });
    return await parseResponse(response);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
}

import type {
  ManagedSkillsResponseDto,
  McpServersResponseDto,
} from "@arbor/api-contracts";

export type SettingsApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly status?: number };

export const authHeaders = (token?: string | null): Record<string, string> => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
};

export const readOnlyHeaders = (
  token?: string | null,
): Record<string, string> =>
  token ? { Authorization: `Bearer ${token}` } : {};

export const extractError = (
  res: Response,
  json: unknown,
  fallback: string,
): string => {
  if (typeof json === "object" && json !== null) {
    const problem = (
      json as {
        readonly problem?: {
          readonly safeDetails?: { readonly detail?: string };
          readonly message?: string;
          readonly code?: string;
        };
      }
    ).problem;
    if (
      typeof problem?.safeDetails?.detail === "string" &&
      problem.safeDetails.detail.trim().length > 0
    ) {
      return problem.safeDetails.detail;
    }
    if (
      typeof problem?.message === "string" &&
      problem.message.trim().length > 0
    ) {
      return problem.message;
    }
    if (typeof problem?.code === "string" && problem.code.trim().length > 0) {
      return problem.code;
    }
  }
  return `${fallback} (HTTP ${res.status})`;
};

export const withWorkspaceQuery = (
  base: string,
  workspaceId?: string,
): string =>
  workspaceId && workspaceId.trim().length > 0
    ? `${base}?workspaceId=${encodeURIComponent(workspaceId.trim())}`
    : base;

export const normalizeMcpBody = (
  body: Partial<McpServersResponseDto>,
): McpServersResponseDto => ({
  servers: Array.isArray(body.servers) ? body.servers : [],
  discoveredTools: Array.isArray(body.discoveredTools)
    ? body.discoveredTools
    : [],
  ...(Array.isArray(body.serverStatuses)
    ? { serverStatuses: body.serverStatuses }
    : {}),
});

export const normalizeSkillsBody = (
  body: Partial<ManagedSkillsResponseDto>,
): ManagedSkillsResponseDto => ({
  skills: Array.isArray(body.skills) ? body.skills : [],
  workspaceTrusted: body.workspaceTrusted === true,
  suppressedWorkspaceSkillCount:
    typeof body.suppressedWorkspaceSkillCount === "number"
      ? body.suppressedWorkspaceSkillCount
      : 0,
  ...(typeof body.workspaceRoot === "string"
    ? { workspaceRoot: body.workspaceRoot }
    : {}),
});

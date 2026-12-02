import type {
  ClarificationListResponse,
  ClarificationRequestDto,
  NotificationSettingsDto,
  ResolvedContextMentionBlock,
  UpsertNotificationSettingsInput,
  WorkspaceContextMention,
  WorkspaceCustomizationsResponse,
  WorkspaceMentionsResponse,
  WorkspaceSessionActionKind,
  WorkspaceSessionActionResponse,
} from "@arbor/api-contracts";

const authHeaders = (token?: string | null): Record<string, string> => ({
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  "content-type": "application/json",
});

const unwrap = async <T>(response: Response): Promise<T | null> => {
  if (!response.ok) return null;
  try {
    const json = (await response.json()) as {
      readonly ok?: boolean;
      readonly body?: T;
    };
    return json.ok === true && json.body !== undefined ? json.body : null;
  } catch {
    return null;
  }
};

export const fetchWorkspaceMentions = async (
  workspaceId: string,
  query: string,
  token?: string | null,
  signal?: AbortSignal,
): Promise<WorkspaceMentionsResponse | null> => {
  const qs = new URLSearchParams({ workspaceId, q: query });
  const response = await fetch(`/host-workspace/mentions?${qs.toString()}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal !== undefined ? { signal } : {}),
  });
  return unwrap<WorkspaceMentionsResponse>(response);
};

export const fetchWorkspaceCustomizations = async (
  workspaceId: string,
  token?: string | null,
  signal?: AbortSignal,
): Promise<WorkspaceCustomizationsResponse | null> => {
  const qs = new URLSearchParams({ workspaceId });
  const response = await fetch(
    `/host-workspace/customizations?${qs.toString()}`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return unwrap<WorkspaceCustomizationsResponse>(response);
};

export const resolveWorkspaceMentionsApi = async (
  workspaceId: string,
  mentions: ReadonlyArray<WorkspaceContextMention>,
  token?: string | null,
): Promise<ReadonlyArray<ResolvedContextMentionBlock>> => {
  const response = await fetch("/host-workspace/resolve-mentions", {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ workspaceId, mentions }),
  });
  const body = await unwrap<{
    readonly blocks: ReadonlyArray<ResolvedContextMentionBlock>;
  }>(response);
  return body?.blocks ?? [];
};

export const switchWorkspacePermissionModeApi = async (
  workspaceId: string,
  permissionMode: "Plan" | "Ask",
  token?: string | null,
): Promise<boolean> => {
  const response = await fetch("/host-workspace/permission-mode", {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ workspaceId, permissionMode }),
  });
  return response.ok;
};

export const runWorkspaceSessionAction = async (
  workspaceId: string,
  action: WorkspaceSessionActionKind,
  focusHint?: string,
  token?: string | null,
): Promise<WorkspaceSessionActionResponse | null> => {
  const response = await fetch("/host-workspace/session-action", {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({
      workspaceId,
      action,
      ...(focusHint !== undefined && focusHint.trim().length > 0
        ? { focusHint: focusHint.trim() }
        : {}),
    }),
  });
  return unwrap<WorkspaceSessionActionResponse>(response);
};

export const fetchWorkspaceClarifications = async (
  workspaceId: string,
  token?: string | null,
  signal?: AbortSignal,
): Promise<ClarificationListResponse | null> => {
  const qs = new URLSearchParams({ workspaceId });
  const response = await fetch(
    `/host-workspace/clarifications?${qs.toString()}`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return unwrap<ClarificationListResponse>(response);
};

export const answerWorkspaceClarification = async (
  workspaceId: string,
  requestId: string,
  answers: Readonly<Record<string, ReadonlyArray<string>>>,
  token?: string | null,
): Promise<ClarificationRequestDto | null> => {
  const response = await fetch("/host-workspace/clarifications/answer", {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ workspaceId, requestId, answers }),
  });
  return unwrap<ClarificationRequestDto>(response);
};

export const fetchNotificationSettings = async (
  token?: string | null,
  signal?: AbortSignal,
): Promise<NotificationSettingsDto | null> => {
  const response = await fetch("/host-config/notifications", {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal !== undefined ? { signal } : {}),
  });
  return unwrap<NotificationSettingsDto>(response);
};

export const saveNotificationSettings = async (
  input: UpsertNotificationSettingsInput,
  token?: string | null,
): Promise<NotificationSettingsDto | null> => {
  const response = await fetch("/host-config/notifications", {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify(input),
  });
  return unwrap<NotificationSettingsDto>(response);
};

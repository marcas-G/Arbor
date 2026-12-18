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

const workspaceUrl = (
  workspaceId: string,
  ...segments: ReadonlyArray<string>
): string => {
  const path = [encodeURIComponent(workspaceId), ...segments].join("/");
  return `/api/v1/workspaces/${path}`;
};

export const fetchWorkspaceMentions = async (
  workspaceId: string,
  query: string,
  token?: string | null,
  signal?: AbortSignal,
): Promise<WorkspaceMentionsResponse | null> => {
  const qs = new URLSearchParams({ q: query });
  const response = await fetch(
    `${workspaceUrl(workspaceId, "mentions")}?${qs.toString()}`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return unwrap<WorkspaceMentionsResponse>(response);
};

export const fetchWorkspaceCustomizations = async (
  workspaceId: string,
  token?: string | null,
  signal?: AbortSignal,
): Promise<WorkspaceCustomizationsResponse | null> => {
  const response = await fetch(workspaceUrl(workspaceId, "customizations"), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal !== undefined ? { signal } : {}),
  });
  return unwrap<WorkspaceCustomizationsResponse>(response);
};

export const resolveWorkspaceMentionsApi = async (
  workspaceId: string,
  mentions: ReadonlyArray<WorkspaceContextMention>,
  token?: string | null,
): Promise<ReadonlyArray<ResolvedContextMentionBlock>> => {
  const response = await fetch(workspaceUrl(workspaceId, "resolve-mentions"), {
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
  permissionMode: "Plan" | "Ask" | "Bypass",
  token?: string | null,
  reason?: string,
): Promise<boolean> => {
  const response = await fetch(workspaceUrl(workspaceId, "permission-mode"), {
    method: "PUT",
    headers: authHeaders(token),
    body: JSON.stringify({
      permissionMode,
      ...(reason !== undefined && reason.trim().length > 0
        ? { reason: reason.trim() }
        : {}),
    }),
  });
  if (!response.ok) return false;
  const parsed = (await response.json().catch(() => null)) as {
    readonly ok?: boolean;
    readonly body?: { readonly resolution?: string };
  } | null;
  if (parsed !== null) {
    if (parsed.ok === false) return false;
    if (
      parsed.body?.resolution !== undefined &&
      parsed.body.resolution !== "Committed"
    ) {
      return false;
    }
  }
  return true;
};

export const runWorkspaceSessionAction = async (
  workspaceId: string,
  action: WorkspaceSessionActionKind,
  focusHint?: string,
  token?: string | null,
): Promise<WorkspaceSessionActionResponse | null> => {
  const response = await fetch(workspaceUrl(workspaceId, "session-action"), {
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
  const response = await fetch(workspaceUrl(workspaceId, "clarifications"), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal !== undefined ? { signal } : {}),
  });
  return unwrap<ClarificationListResponse>(response);
};

export const answerWorkspaceClarification = async (
  workspaceId: string,
  requestId: string,
  answers: Readonly<Record<string, ReadonlyArray<string>>>,
  token?: string | null,
): Promise<ClarificationRequestDto | null> => {
  const response = await fetch(
    workspaceUrl(
      workspaceId,
      "clarifications",
      encodeURIComponent(requestId),
      "answer",
    ),
    {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ workspaceId, requestId, answers }),
    },
  );
  return unwrap<ClarificationRequestDto>(response);
};

export const dismissWorkspaceClarification = async (
  workspaceId: string,
  requestId: string,
  token?: string | null,
): Promise<ClarificationRequestDto | null> => {
  const response = await fetch(
    workspaceUrl(
      workspaceId,
      "clarifications",
      encodeURIComponent(requestId),
      "dismiss",
    ),
    {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ workspaceId, requestId }),
    },
  );
  return unwrap<ClarificationRequestDto>(response);
};

export const fetchNotificationSettings = async (
  token?: string | null,
  signal?: AbortSignal,
): Promise<NotificationSettingsDto | null> => {
  const response = await fetch("/api/v1/settings/notifications", {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal !== undefined ? { signal } : {}),
  });
  return unwrap<NotificationSettingsDto>(response);
};

export const saveNotificationSettingsResult = async (
  input: UpsertNotificationSettingsInput,
  token?: string | null,
): Promise<
  | { readonly ok: true; readonly data: NotificationSettingsDto }
  | { readonly ok: false; readonly error: string; readonly code?: string }
> => {
  try {
    const response = await fetch("/api/v1/settings/notifications", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify(input),
    });
    const json = (await response.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: NotificationSettingsDto;
      readonly problem?: {
        readonly code?: string;
        readonly message?: string;
        readonly safeDetails?: { readonly detail?: string };
      };
    } | null;
    if (!response.ok || json?.ok !== true || json.body === undefined) {
      const code = json?.problem?.code;
      return {
        ok: false,
        ...(code !== undefined ? { code } : {}),
        error:
          json?.problem?.safeDetails?.detail ??
          json?.problem?.message ??
          code ??
          `HTTP ${response.status}`,
      };
    }
    return { ok: true, data: json.body };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const saveNotificationSettings = async (
  input: UpsertNotificationSettingsInput,
  token?: string | null,
): Promise<NotificationSettingsDto | null> => {
  const res = await saveNotificationSettingsResult(input, token);
  return res.ok ? res.data : null;
};

export const testNotificationWebhookResult = async (
  webhookUrl: string | undefined,
  token?: string | null,
): Promise<
  | {
      readonly ok: true;
      readonly sent: boolean;
      readonly status?: number;
      readonly error?: string;
    }
  | { readonly ok: false; readonly error: string }
> => {
  try {
    const response = await fetch("/api/v1/settings/notifications/test", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify(
        webhookUrl && webhookUrl.trim().length > 0
          ? { webhookUrl: webhookUrl.trim() }
          : {},
      ),
    });
    const json = (await response.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly sent: boolean;
        readonly status?: number;
        readonly error?: string;
      };
      readonly problem?: { readonly message?: string; readonly code?: string };
    } | null;
    if (!response.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        error:
          json?.problem?.message ??
          json?.problem?.code ??
          `HTTP ${response.status}`,
      };
    }
    return { ok: true, ...json.body };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

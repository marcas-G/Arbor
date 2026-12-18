import type {
  BlobTextPreviewDto,
  DreamingGuardrailPolicyDto,
  DreamingTriggerResultDto,
  WorkspaceMemoryOverviewDto,
  WorkspaceMemoryTopicDetailDto,
} from "@arbor/api-contracts";

const authHeaders = (
  token?: string | null,
  json = false,
): Record<string, string> => ({
  ...(json ? { "content-type": "application/json" } : {}),
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
});

export const fetchWorkspaceMemoryOverview = async (
  workspaceId: string,
  token?: string | null,
  signal?: AbortSignal,
): Promise<WorkspaceMemoryOverviewDto> => {
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${"memory"}`,
    {
      headers: authHeaders(token),
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  const json = (await res.json()) as {
    readonly ok?: boolean;
    readonly body?: WorkspaceMemoryOverviewDto;
    readonly problem?: { readonly message?: string };
  };
  if (!res.ok || json.ok !== true || json.body === undefined) {
    throw new Error(json.problem?.message ?? `HTTP ${res.status}`);
  }
  return json.body;
};

export const fetchWorkspaceMemoryTopic = async (
  workspaceId: string,
  slug: string,
  token?: string | null,
): Promise<WorkspaceMemoryTopicDetailDto> => {
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${"memory"}/${"topics"}/${encodeURIComponent(slug)}`,
    { headers: authHeaders(token) },
  );
  const json = (await res.json()) as {
    readonly ok?: boolean;
    readonly body?: WorkspaceMemoryTopicDetailDto;
    readonly problem?: { readonly message?: string };
  };
  if (!res.ok || json.ok !== true || json.body === undefined) {
    throw new Error(json.problem?.message ?? `HTTP ${res.status}`);
  }
  return json.body;
};

export const saveWorkspaceMemoryIndex = async (
  workspaceId: string,
  markdown: string,
  token?: string | null,
): Promise<WorkspaceMemoryOverviewDto> => {
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${"memory"}/${"index"}`,
    {
      method: "PUT",
      headers: authHeaders(token, true),
      body: JSON.stringify({ markdown }),
    },
  );
  const json = (await res.json()) as {
    readonly ok?: boolean;
    readonly body?: WorkspaceMemoryOverviewDto;
    readonly problem?: { readonly message?: string };
  };
  if (!res.ok || json.ok !== true || json.body === undefined) {
    throw new Error(json.problem?.message ?? `HTTP ${res.status}`);
  }
  return json.body;
};

export const saveWorkspaceMemoryTopic = async (
  workspaceId: string,
  slug: string,
  markdown: string,
  token?: string | null,
): Promise<void> => {
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${"memory"}/${"topics"}/${encodeURIComponent(slug)}`,
    {
      method: "PUT",
      headers: authHeaders(token, true),
      body: JSON.stringify({ markdown }),
    },
  );
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
};

export const deleteWorkspaceMemoryTopic = async (
  workspaceId: string,
  slug: string,
  token?: string | null,
): Promise<void> => {
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${"memory"}/${"topics"}/${encodeURIComponent(slug)}`,
    {
      method: "DELETE",
      headers: authHeaders(token),
    },
  );
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
};

export const triggerWorkspaceDreaming = async (
  workspaceId: string,
  token?: string | null,
): Promise<DreamingTriggerResultDto> => {
  const res = await fetch(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${"memory"}/${"dream"}`,
    {
      method: "POST",
      headers: authHeaders(token, true),
      body: JSON.stringify({}),
    },
  );
  const json = (await res.json()) as {
    readonly ok?: boolean;
    readonly body?: DreamingTriggerResultDto;
    readonly problem?: { readonly message?: string };
  };
  if (!res.ok || json.ok !== true || json.body === undefined) {
    throw new Error(json.problem?.message ?? `HTTP ${res.status}`);
  }
  return json.body;
};

export const fetchDreamingPolicyResult = async (
  token?: string | null,
): Promise<
  | { readonly ok: true; readonly data: DreamingGuardrailPolicyDto }
  | { readonly ok: false; readonly error: string }
> => {
  try {
    const res = await fetch("/api/v1/settings/dreaming-policy", {
      headers: authHeaders(token),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: { readonly policy: DreamingGuardrailPolicyDto };
      readonly problem?: { readonly message?: string; readonly code?: string };
    } | null;
    if (!res.ok || json?.ok !== true || json.body?.policy === undefined) {
      return {
        ok: false,
        error:
          json?.problem?.message ?? json?.problem?.code ?? `HTTP ${res.status}`,
      };
    }
    return { ok: true, data: json.body.policy };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const fetchDreamingPolicy = async (
  token?: string | null,
): Promise<DreamingGuardrailPolicyDto | null> => {
  const res = await fetchDreamingPolicyResult(token);
  return res.ok ? res.data : null;
};

export const saveDreamingPolicyResult = async (
  patch: Partial<DreamingGuardrailPolicyDto>,
  token?: string | null,
): Promise<
  | { readonly ok: true; readonly data: DreamingGuardrailPolicyDto }
  | { readonly ok: false; readonly error: string }
> => {
  try {
    const res = await fetch("/api/v1/settings/dreaming-policy", {
      method: "PUT",
      headers: authHeaders(token, true),
      body: JSON.stringify(patch),
    });
    const json = (await res.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: { readonly policy: DreamingGuardrailPolicyDto };
      readonly problem?: {
        readonly safeDetails?: { readonly detail?: string };
        readonly message?: string;
        readonly code?: string;
      };
    } | null;
    if (!res.ok || json?.ok !== true || json.body?.policy === undefined) {
      return {
        ok: false,
        error:
          json?.problem?.safeDetails?.detail ??
          json?.problem?.message ??
          json?.problem?.code ??
          `HTTP ${res.status}`,
      };
    }
    return { ok: true, data: json.body.policy };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Network error",
    };
  }
};

export const saveDreamingPolicy = async (
  patch: Partial<DreamingGuardrailPolicyDto>,
  token?: string | null,
): Promise<DreamingGuardrailPolicyDto | null> => {
  const res = await saveDreamingPolicyResult(patch, token);
  return res.ok ? res.data : null;
};

export const fetchBlobTextPreview = async (
  blobId: string,
  token?: string | null,
): Promise<BlobTextPreviewDto> => {
  const res = await fetch(`/api/v1/blobs/${encodeURIComponent(blobId)}`, {
    headers: authHeaders(token),
  });
  const json = (await res.json()) as {
    readonly ok?: boolean;
    readonly body?: BlobTextPreviewDto;
    readonly problem?: { readonly message?: string };
  };
  if (!res.ok || json.ok !== true || json.body === undefined) {
    throw new Error(json.problem?.message ?? `HTTP ${res.status}`);
  }
  return json.body;
};

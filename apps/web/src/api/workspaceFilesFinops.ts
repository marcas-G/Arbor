import type {
  FinOpsBudgetSettingsDto,
  UploadedAttachmentDto,
  UpsertFinOpsBudgetInput,
  WorkspaceFileReadResponse,
  WorkspaceFileTreeResponse,
} from "@arbor/api-contracts";

const headersOf = (
  token?: string | null,
  json = false,
): Record<string, string> => ({
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  ...(json ? { "content-type": "application/json" } : {}),
});

const unwrap = async <T>(response: Response): Promise<T | null> => {
  if (!response.ok) return null;
  try {
    const parsed = (await response.json()) as {
      readonly ok?: boolean;
      readonly body?: T;
    };
    return parsed.ok === true && parsed.body !== undefined ? parsed.body : null;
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

export const uploadWorkspaceAttachment = async (
  input: {
    readonly filename: string;
    readonly mediaType: string;
    readonly base64Data: string;
  },
  token?: string | null,
  workspaceId = "default",
): Promise<UploadedAttachmentDto | null> => {
  try {
    const response = await fetch(
      workspaceUrl(workspaceId, "attachments", "upload"),
      {
        method: "POST",
        headers: headersOf(token, true),
        body: JSON.stringify(input),
      },
    );
    const dto = await unwrap<
      UploadedAttachmentDto & {
        readonly sizeBytes?: number;
        readonly bytes?: number;
      }
    >(response);
    if (
      dto === null ||
      typeof dto.ref !== "string" ||
      dto.ref.length === 0 ||
      typeof dto.filename !== "string"
    ) {
      return null;
    }
    const byteSize =
      typeof dto.byteSize === "number" && Number.isFinite(dto.byteSize)
        ? dto.byteSize
        : typeof dto.sizeBytes === "number" && Number.isFinite(dto.sizeBytes)
          ? dto.sizeBytes
          : typeof dto.bytes === "number" && Number.isFinite(dto.bytes)
            ? dto.bytes
            : 0;
    return {
      ...dto,
      byteSize,
    };
  } catch {
    return null;
  }
};

export const fetchWorkspaceFileTree = async (
  workspaceId: string,
  path = "",
  token?: string | null,
  signal?: AbortSignal,
): Promise<WorkspaceFileTreeResponse | null> => {
  try {
    const qs = new URLSearchParams({ path });
    const response = await fetch(
      `${workspaceUrl(workspaceId, "files", "tree")}?${qs.toString()}`,
      {
        headers: headersOf(token),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    return unwrap<WorkspaceFileTreeResponse>(response);
  } catch {
    return null;
  }
};

export const readWorkspaceFileApi = async (
  workspaceId: string,
  path: string,
  token?: string | null,
  signal?: AbortSignal,
): Promise<WorkspaceFileReadResponse | null> => {
  try {
    const qs = new URLSearchParams({ path });
    const response = await fetch(
      `${workspaceUrl(workspaceId, "files", "read")}?${qs.toString()}`,
      {
        headers: headersOf(token),
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    return unwrap<WorkspaceFileReadResponse>(response);
  } catch {
    return null;
  }
};

export const writeWorkspaceFileApi = async (
  workspaceId: string,
  path: string,
  content: string,
  token?: string | null,
): Promise<boolean> => {
  try {
    const response = await fetch(workspaceUrl(workspaceId, "files", "write"), {
      method: "POST",
      headers: headersOf(token, true),
      body: JSON.stringify({ workspaceId, path, content }),
    });
    return response.ok;
  } catch {
    return false;
  }
};

export const downloadWorkspaceBinary = async (
  url: string,
  fallbackFilename: string,
  token?: string | null,
): Promise<boolean> => {
  try {
    const response = await fetch(url, {
      headers: headersOf(token),
    });
    if (!response.ok) return false;
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = fallbackFilename;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
    return true;
  } catch {
    return false;
  }
};

export const buildWorkspaceFileDownloadUrl = (
  workspaceId: string,
  path: string,
): string => {
  const qs = new URLSearchParams({ path });
  return `${workspaceUrl(workspaceId, "files", "download")}?${qs.toString()}`;
};

export const buildWorkspaceArchiveUrl = (
  workspaceId: string,
  path = "",
): string => {
  const qs = new URLSearchParams({ path });
  return `${workspaceUrl(workspaceId, "files", "archive")}?${qs.toString()}`;
};

export const fetchFinOpsBudgetSettings = async (
  token?: string | null,
  signal?: AbortSignal,
): Promise<FinOpsBudgetSettingsDto | null> => {
  const response = await fetch("/api/v1/settings/finops", {
    headers: headersOf(token),
    ...(signal !== undefined ? { signal } : {}),
  });
  return unwrap<FinOpsBudgetSettingsDto>(response);
};

export const saveFinOpsBudgetSettingsResult = async (
  input: UpsertFinOpsBudgetInput,
  token?: string | null,
): Promise<
  | { readonly ok: true; readonly data: FinOpsBudgetSettingsDto }
  | { readonly ok: false; readonly error: string }
> => {
  try {
    const response = await fetch("/api/v1/settings/finops", {
      method: "POST",
      headers: headersOf(token, true),
      body: JSON.stringify(input),
    });
    const json = (await response.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: FinOpsBudgetSettingsDto;
      readonly problem?: {
        readonly safeDetails?: { readonly detail?: string };
        readonly message?: string;
        readonly code?: string;
      };
    } | null;
    if (!response.ok || json?.ok !== true || json.body === undefined) {
      return {
        ok: false,
        error:
          json?.problem?.safeDetails?.detail ??
          json?.problem?.message ??
          json?.problem?.code ??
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

export const saveFinOpsBudgetSettings = async (
  input: UpsertFinOpsBudgetInput,
  token?: string | null,
): Promise<FinOpsBudgetSettingsDto | null> => {
  const res = await saveFinOpsBudgetSettingsResult(input, token);
  return res.ok ? res.data : null;
};

export interface WorkspaceActivationStatusDto {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly isChildWorkspace: boolean;
  readonly status: string;
  readonly displayPath: string | null;
  readonly existsOnDisk: boolean;
  readonly canCreateMissingDirectory: boolean;
}

export const fetchWorkspaceActivationStatus = async (
  workspaceId: string,
  token?: string | null,
  signal?: AbortSignal,
): Promise<WorkspaceActivationStatusDto | null> => {
  const response = await fetch(
    workspaceUrl(workspaceId, "resources", "activation-status"),
    {
      headers: headersOf(token),
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return unwrap<WorkspaceActivationStatusDto>(response);
};

export const activateWorkspaceResourcesApi = async (
  workspaceId: string,
  createMissingDirectories: boolean,
  token?: string | null,
): Promise<WorkspaceActivationStatusDto | null> => {
  const response = await fetch(
    workspaceUrl(workspaceId, "resources", "activate"),
    {
      method: "POST",
      headers: headersOf(token, true),
      body: JSON.stringify({ workspaceId, createMissingDirectories }),
    },
  );
  return unwrap<WorkspaceActivationStatusDto>(response);
};

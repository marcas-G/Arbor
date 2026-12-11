export interface DismissWorkspaceBlockerResult {
  readonly ok: boolean;
  readonly dismissed: boolean;
}

export const dismissWorkspaceBlocker = async (
  workspaceId: string,
  blockerId: string,
  token?: string | null,
): Promise<DismissWorkspaceBlockerResult> => {
  if (workspaceId.trim().length === 0 || blockerId.trim().length === 0) {
    return { ok: false, dismissed: false };
  }
  try {
    const segments = [
      encodeURIComponent(workspaceId),
      "blockers",
      encodeURIComponent(blockerId),
      "dismiss",
    ];
    const response = await fetch(`/api/v1/workspaces/${segments.join("/")}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: "{}",
    });
    if (!response.ok) {
      return { ok: false, dismissed: false };
    }
    const parsed = (await response.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: { readonly dismissed?: boolean };
    } | null;
    if (parsed?.ok !== true) {
      return { ok: false, dismissed: false };
    }
    return { ok: true, dismissed: parsed.body?.dismissed === true };
  } catch {
    return { ok: false, dismissed: false };
  }
};

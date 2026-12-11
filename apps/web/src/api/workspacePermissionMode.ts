import type { Problem } from "@arbor/api-contracts";
import type { RememberedGrantItem } from "../pages/settings/RememberedRulesPanel.js";

export type WorkspacePermissionModeTier = "Plan" | "Ask" | "Bypass";

export interface WorkspacePermissionModeDto {
  readonly workspaceId: string;
  readonly permissionMode: WorkspacePermissionModeTier;
  readonly effectiveMode: WorkspacePermissionModeTier;
  readonly humanLocked?: boolean;
  readonly revision?: number;
  readonly permissionGrants?: ReadonlyArray<RememberedGrantItem>;
}

const isMode = (value: unknown): value is WorkspacePermissionModeTier =>
  value === "Plan" || value === "Ask" || value === "Bypass";

export async function fetchWorkspacePermissionMode(
  workspaceId: string,
  token: string | null,
  signal?: AbortSignal,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspacePermissionModeDto | null> {
  try {
    const response = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${"permission-mode"}`,
      {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    const json = (await response.json()) as {
      readonly ok?: boolean;
      readonly body?: Record<string, unknown>;
      readonly problem?: Problem;
    };
    if (!response.ok || json.ok !== true || json.body === undefined) {
      if (json.problem?.category === "unauthenticated") {
        onUnauthenticated?.(json.problem);
      }
      return null;
    }
    const body = json.body;
    const permissionMode = isMode(body.permissionMode)
      ? body.permissionMode
      : null;
    const effectiveMode = isMode(body.effectiveMode)
      ? body.effectiveMode
      : permissionMode;
    if (permissionMode === null || effectiveMode === null) {
      return null;
    }
    const rawGrants = Array.isArray(body.permissionGrants)
      ? (body.permissionGrants as ReadonlyArray<RememberedGrantItem>)
      : undefined;
    return {
      workspaceId:
        typeof body.workspaceId === "string" ? body.workspaceId : workspaceId,
      permissionMode,
      effectiveMode,
      ...(typeof body.humanLocked === "boolean"
        ? { humanLocked: body.humanLocked }
        : {}),
      ...(typeof body.revision === "number" ? { revision: body.revision } : {}),
      ...(rawGrants !== undefined ? { permissionGrants: rawGrants } : {}),
    };
  } catch {
    return null;
  }
}

export async function switchWorkspacePermissionMode(
  workspaceId: string,
  permissionMode: WorkspacePermissionModeTier,
  token?: string | null,
): Promise<boolean> {
  try {
    const response = await fetch("/host-workspace/permission-mode", {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify({ workspaceId, permissionMode }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function updateWorkspacePermissionMode(
  workspaceId: string,
  permissionMode: WorkspacePermissionModeTier,
  token: string | null,
  options?: {
    readonly reason?: string | undefined;
    readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  },
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  try {
    const response = await fetch(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/${"permission-mode"}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          permissionMode,
          ...(options?.reason !== undefined && options.reason.trim().length > 0
            ? { reason: options.reason.trim() }
            : {}),
        }),
      },
    );
    const json = (await response.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: {
        readonly resolution?: string;
        readonly rejectionReason?: string;
      };
      readonly problem?: Problem;
    } | null;
    if (json?.problem?.category === "unauthenticated") {
      options?.onUnauthenticated?.(json.problem);
    }
    if (!response.ok || json?.ok === false) {
      return {
        ok: false,
        error: json?.problem?.message ?? json?.problem?.code ?? "update-failed",
      };
    }
    if (
      json?.body?.resolution !== undefined &&
      json.body.resolution !== "Committed"
    ) {
      return {
        ok: false,
        error: json.body.rejectionReason ?? json.body.resolution,
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "network-error" };
  }
}

export type OutcomeUnknownDisposition =
  | "MarkCompleted"
  | "Abandon"
  | "ReExecute";

const authHeaders = (token?: string | null): Record<string, string> => ({
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  "content-type": "application/json",
});

export interface AttentionActionResult<T = Record<string, unknown>> {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: T;
  readonly message?: string;
}

const postProjectAction = async <T>(
  url: string,
  payload: unknown,
  token?: string | null,
): Promise<AttentionActionResult<T>> => {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify(payload),
    });
    const parsed = (await response.json().catch(() => null)) as {
      readonly ok?: boolean;
      readonly body?: T;
      readonly problem?: {
        readonly message?: string;
        readonly detail?: string;
      };
    } | null;
    if (response.ok && parsed?.ok === true) {
      return {
        ok: true,
        status: response.status,
        ...(parsed.body !== undefined ? { body: parsed.body } : {}),
      };
    }
    return {
      ok: false,
      status: response.status,
      ...(typeof parsed?.problem?.message === "string"
        ? { message: parsed.problem.message }
        : typeof parsed?.problem?.detail === "string"
          ? { message: parsed.problem.detail }
          : {}),
    };
  } catch {
    return { ok: false, status: 0 };
  }
};

const projectUrl = (
  projectId: string,
  ...segments: ReadonlyArray<string>
): string => {
  const path = [encodeURIComponent(projectId), ...segments].join("/");
  return `/api/v1/projects/${path}`;
};

export const acknowledgeProjectAttention = (
  projectId: string,
  input: {
    readonly dedupKey: string;
    readonly occurredAt?: string | null;
    readonly workspaceId?: string;
  },
  token?: string | null,
): Promise<AttentionActionResult<{ readonly acknowledged: boolean }>> =>
  postProjectAction(
    projectUrl(projectId, "attention", "acknowledge"),
    input,
    token,
  );

export const abandonOrphanedVerification = (
  projectId: string,
  verificationId: string,
  reason?: string,
  token?: string | null,
): Promise<AttentionActionResult<{ readonly abandoned: boolean }>> =>
  postProjectAction(
    projectUrl(
      projectId,
      "verifications",
      encodeURIComponent(verificationId),
      "abandon",
    ),
    reason !== undefined && reason.trim().length > 0
      ? { reason: reason.trim() }
      : {},
    token,
  );

export const resolveOutcomeUnknownFallback = (
  projectId: string,
  input: {
    readonly executionId: string;
    readonly disposition: OutcomeUnknownDisposition;
    readonly actionId?: string;
    readonly note?: string | null;
  },
  token?: string | null,
): Promise<AttentionActionResult<{ readonly resolved: boolean }>> =>
  postProjectAction(
    projectUrl(projectId, "outcome-unknown", "resolve-fallback"),
    input,
    token,
  );

import type {
  Problem,
  WorkspaceDiffRes,
  WorkspaceMergeToParentRes,
  WorkspaceVerifyRes,
} from "@arbor/api-contracts";

interface ApiEnvelope<T> {
  readonly ok?: boolean;
  readonly status?: number;
  readonly body?: T;
  readonly problem?: Problem;
}

const buildWorkspaceApiUrl = (
  workspaceId: string,
  endpoint: "diff" | "merge-to-parent" | "verify",
): string => {
  const segments = [encodeURIComponent(workspaceId), endpoint];
  return `/api/v1/workspaces/${segments.join("/")}`;
};

const makeAuthHeaders = (
  token: string | null,
  jsonBody = false,
): Record<string, string> => ({
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  ...(jsonBody ? { "content-type": "application/json" } : {}),
});

const parseApiResponse = async <T>(
  response: Response,
  fallbackCodePrefix: string,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<T> => {
  let parsed: ApiEnvelope<T> | null = null;
  try {
    parsed = (await response.json()) as ApiEnvelope<T>;
  } catch {
    parsed = null;
  }
  if (
    response.status === 401 ||
    parsed?.problem?.category === "unauthenticated"
  ) {
    const authProblem: Problem = parsed?.problem ?? {
      code: "auth/unauthenticated",
      category: "unauthenticated",
      message: "auth/unauthenticated",
      correlationId: null,
      retryDisposition: "non-retryable",
      safeDetails: {},
    };
    onUnauthenticated?.(authProblem);
    throw authProblem;
  }
  if (!response.ok || parsed?.ok !== true || parsed.body === undefined) {
    const httpCode = [fallbackCodePrefix, `http-${response.status}`].join("/");
    const errorProblem: Problem = parsed?.problem ?? {
      code: httpCode,
      category: "unavailable",
      message: httpCode,
      correlationId: null,
      retryDisposition: "retryable",
      safeDetails: { status: response.status },
    };
    throw errorProblem;
  }
  return parsed.body;
};

export async function fetchWorkspaceDiff(
  workspaceId: string,
  token: string | null,
  signal?: AbortSignal,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspaceDiffRes> {
  const response = await fetch(buildWorkspaceApiUrl(workspaceId, "diff"), {
    headers: makeAuthHeaders(token),
    ...(signal !== undefined ? { signal } : {}),
  });
  return parseApiResponse<WorkspaceDiffRes>(
    response,
    "workspace-diff",
    onUnauthenticated,
  );
}

export async function mergeWorkspaceToParent(
  workspaceId: string,
  body: { readonly allowOutOfScope?: boolean | undefined },
  token: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspaceMergeToParentRes> {
  const response = await fetch(
    buildWorkspaceApiUrl(workspaceId, "merge-to-parent"),
    {
      method: "POST",
      headers: makeAuthHeaders(token, true),
      body: JSON.stringify(
        body.allowOutOfScope === true ? { allowOutOfScope: true } : {},
      ),
    },
  );
  return parseApiResponse<WorkspaceMergeToParentRes>(
    response,
    "workspace-merge",
    onUnauthenticated,
  );
}

export async function fetchWorkspaceVerification(
  workspaceId: string,
  token: string | null,
  signal?: AbortSignal,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspaceVerifyRes> {
  const response = await fetch(buildWorkspaceApiUrl(workspaceId, "verify"), {
    headers: makeAuthHeaders(token),
    ...(signal !== undefined ? { signal } : {}),
  });
  return parseApiResponse<WorkspaceVerifyRes>(
    response,
    "workspace-verify",
    onUnauthenticated,
  );
}

export async function runWorkspaceVerification(
  workspaceId: string,
  body: {
    readonly mode?: "agent" | "command" | undefined;
    readonly command?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly force?: boolean | undefined;
  },
  token: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspaceVerifyRes> {
  const trimmedCommand = body.command?.trim();
  const payload: {
    readonly mode?: "agent" | "command";
    readonly command?: string;
    readonly timeoutMs?: number;
    readonly force?: boolean;
  } = {
    ...(body.mode !== undefined ? { mode: body.mode } : {}),
    ...(trimmedCommand !== undefined && trimmedCommand.length > 0
      ? { command: trimmedCommand }
      : {}),
    ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
    ...(body.force === true ? { force: true } : {}),
  };
  const response = await fetch(buildWorkspaceApiUrl(workspaceId, "verify"), {
    method: "POST",
    headers: makeAuthHeaders(token, true),
    body: JSON.stringify(payload),
  });
  return parseApiResponse<WorkspaceVerifyRes>(
    response,
    "workspace-verify",
    onUnauthenticated,
  );
}

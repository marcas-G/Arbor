import type {
  CheckpointRestorePreviewDto,
  CheckpointRewindResultDto,
  ConversationBranchDto,
  GitHubPullRequestFeedbackDto,
  GitPullRequestSummaryDto,
  Problem,
  StepCheckpointDto,
  WorkspaceGitCommitResultDto,
  WorkspaceGitStatusDto,
} from "@arbor/api-contracts";

interface ApiEnvelope<T> {
  readonly ok?: boolean;
  readonly status?: number;
  readonly body?: T;
  readonly problem?: Problem;
}

interface WorkspaceCheckpointsListResponse {
  readonly checkpoints: ReadonlyArray<StepCheckpointDto>;
  readonly branches: ReadonlyArray<ConversationBranchDto>;
}

interface WorkspaceCreateCheckpointResponse
  extends WorkspaceCheckpointsListResponse {
  readonly checkpoint: StepCheckpointDto | null;
}

interface WorkspaceRewindResponse extends CheckpointRewindResultDto {
  readonly checkpoints: ReadonlyArray<StepCheckpointDto>;
}

interface WorkspaceGitStatusResponse extends WorkspaceGitStatusDto {
  readonly githubTokenConfigured: boolean;
}

interface WorkspaceGitPrListResponse {
  readonly pullRequests: ReadonlyArray<GitPullRequestSummaryDto>;
  readonly owner?: string;
  readonly repo?: string;
  readonly githubConfigured: boolean;
}

interface WorkspacePrAddressCommentsResponse {
  readonly submitted: true;
  readonly commandId: string;
  readonly messageId: string;
  readonly promptPreview: string;
}

const makeHeaders = (
  token: string | null,
  jsonBody = false,
): Record<string, string> => ({
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  ...(jsonBody ? { "content-type": "application/json" } : {}),
});

const parseEnvelope = async <T>(
  response: Response,
  prefix: string,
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
    const code = [prefix, `http-${response.status}`].join("/");
    const err: Problem = parsed?.problem ?? {
      code,
      category: "unavailable",
      message: code,
      correlationId: null,
      retryDisposition: "retryable",
      safeDetails: { status: response.status },
    };
    throw err;
  }
  return parsed.body;
};

export const problemDetailText = (error: unknown, fallback: string): string => {
  if (typeof error === "object" && error !== null) {
    const p = error as Partial<Problem>;
    const detail = p.safeDetails?.detail;
    if (typeof detail === "string" && detail.trim().length > 0) return detail;
    if (typeof p.message === "string" && p.message.trim().length > 0) {
      return p.message;
    }
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
};

const wsUrl = (workspaceId: string, segments: ReadonlyArray<string>): string =>
  `/api/v1/workspaces/${[encodeURIComponent(workspaceId), ...segments].join("/")}`;

export async function fetchWorkspaceCheckpoints(
  workspaceId: string,
  token: string | null,
  signal?: AbortSignal,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspaceCheckpointsListResponse> {
  const res = await fetch(wsUrl(workspaceId, ["checkpoints"]), {
    headers: makeHeaders(token),
    ...(signal !== undefined ? { signal } : {}),
  });
  return parseEnvelope(res, "workspace-checkpoints", onUnauthenticated);
}

export async function createWorkspaceCheckpoint(
  workspaceId: string,
  label: string,
  token: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspaceCreateCheckpointResponse> {
  const res = await fetch(wsUrl(workspaceId, ["checkpoints"]), {
    method: "POST",
    headers: makeHeaders(token, true),
    body: JSON.stringify({ label }),
  });
  return parseEnvelope(res, "workspace-checkpoints", onUnauthenticated);
}

export async function previewWorkspaceCheckpointRewind(
  workspaceId: string,
  checkpointId: string,
  token: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<CheckpointRestorePreviewDto> {
  const res = await fetch(
    wsUrl(workspaceId, [
      "checkpoints",
      encodeURIComponent(checkpointId),
      "preview",
    ]),
    { headers: makeHeaders(token) },
  );
  return parseEnvelope(res, "workspace-checkpoints", onUnauthenticated);
}

export async function rewindWorkspaceCheckpoint(
  workspaceId: string,
  checkpointId: string,
  token: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspaceRewindResponse> {
  const res = await fetch(
    wsUrl(workspaceId, [
      "checkpoints",
      encodeURIComponent(checkpointId),
      "rewind",
    ]),
    {
      method: "POST",
      headers: makeHeaders(token, true),
      body: JSON.stringify({}),
    },
  );
  return parseEnvelope(res, "workspace-checkpoints", onUnauthenticated);
}

export async function fetchWorkspaceGitStatus(
  workspaceId: string,
  token: string | null,
  signal?: AbortSignal,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspaceGitStatusResponse> {
  const res = await fetch(wsUrl(workspaceId, ["git", "status"]), {
    headers: makeHeaders(token),
    ...(signal !== undefined ? { signal } : {}),
  });
  return parseEnvelope(res, "workspace-git", onUnauthenticated);
}

export async function createWorkspaceGitBranch(
  workspaceId: string,
  branchName: string,
  token: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<{
  readonly branch: string;
  readonly status: WorkspaceGitStatusDto;
}> {
  const res = await fetch(wsUrl(workspaceId, ["git", "branch"]), {
    method: "POST",
    headers: makeHeaders(token, true),
    body: JSON.stringify({ branchName }),
  });
  return parseEnvelope(res, "workspace-git", onUnauthenticated);
}

export async function commitWorkspaceGitChanges(
  workspaceId: string,
  message: string,
  token: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<{
  readonly commit: WorkspaceGitCommitResultDto;
  readonly status: WorkspaceGitStatusDto;
}> {
  const res = await fetch(wsUrl(workspaceId, ["git", "commit"]), {
    method: "POST",
    headers: makeHeaders(token, true),
    body: JSON.stringify({ message, stageAll: true }),
  });
  return parseEnvelope(res, "workspace-git", onUnauthenticated);
}

export async function pushWorkspaceGitBranch(
  workspaceId: string,
  input: { readonly branch?: string; readonly token?: string },
  authToken: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<{
  readonly pushed: true;
  readonly remote: string;
  readonly branch: string;
  readonly output: string;
  readonly status: WorkspaceGitStatusDto;
}> {
  const res = await fetch(wsUrl(workspaceId, ["git", "push"]), {
    method: "POST",
    headers: makeHeaders(authToken, true),
    body: JSON.stringify(input),
  });
  return parseEnvelope(res, "workspace-git", onUnauthenticated);
}

export async function fetchWorkspaceGitPrs(
  workspaceId: string,
  token: string | null,
  signal?: AbortSignal,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspaceGitPrListResponse> {
  const res = await fetch(wsUrl(workspaceId, ["git", "prs"]), {
    headers: makeHeaders(token),
    ...(signal !== undefined ? { signal } : {}),
  });
  return parseEnvelope(res, "workspace-git", onUnauthenticated);
}

export async function createWorkspaceGitPr(
  workspaceId: string,
  input: {
    readonly title: string;
    readonly body: string;
    readonly head?: string;
    readonly base?: string;
    readonly token?: string;
  },
  authToken: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<GitPullRequestSummaryDto> {
  const res = await fetch(wsUrl(workspaceId, ["git", "pr"]), {
    method: "POST",
    headers: makeHeaders(authToken, true),
    body: JSON.stringify(input),
  });
  return parseEnvelope(res, "workspace-git", onUnauthenticated);
}

export async function fetchWorkspaceGitPrFeedback(
  workspaceId: string,
  prNumber: number,
  token: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<GitHubPullRequestFeedbackDto> {
  const res = await fetch(
    wsUrl(workspaceId, ["git", "prs", String(prNumber), "feedback"]),
    {
      headers: makeHeaders(token),
    },
  );
  return parseEnvelope(res, "workspace-git", onUnauthenticated);
}

export async function sendWorkspacePrCommentsToAgent(
  workspaceId: string,
  prNumber: number,
  input: {
    readonly note?: string;
    readonly commentIds?: ReadonlyArray<number>;
  },
  token: string | null,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<WorkspacePrAddressCommentsResponse> {
  const res = await fetch(
    wsUrl(workspaceId, ["git", "prs", String(prNumber), "address-comments"]),
    {
      method: "POST",
      headers: makeHeaders(token, true),
      body: JSON.stringify(input),
    },
  );
  return parseEnvelope(res, "workspace-git", onUnauthenticated);
}

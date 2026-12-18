import type { Problem } from "@arbor/api-contracts";

export interface TrustedDirectoriesStatus {
  readonly trustedRoots: ReadonlyArray<string>;
  readonly path?: string;
  readonly trusted?: boolean;
}

const TRUSTED_DIRECTORIES_PATH = "/api/v1/settings/trusted-directories";

const buildHeaders = (token: string, hasBody: boolean): HeadersInit => ({
  Authorization: `Bearer ${token}`,
  ...(hasBody ? { "content-type": "application/json" } : {}),
});

const parseProblem = (payload: unknown): Problem | undefined => {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("problem" in payload)
  ) {
    return undefined;
  }
  const problem = (payload as { readonly problem?: unknown }).problem;
  return typeof problem === "object" && problem !== null
    ? (problem as Problem)
    : undefined;
};

export async function fetchTrustedDirectories(input: {
  readonly path?: string;
  readonly token: string;
  readonly signal?: AbortSignal;
  readonly onUnauthenticated: (problem: Problem) => void;
}): Promise<TrustedDirectoriesStatus | null> {
  const url =
    input.path !== undefined && input.path.length > 0
      ? `${TRUSTED_DIRECTORIES_PATH}?path=${encodeURIComponent(input.path)}`
      : TRUSTED_DIRECTORIES_PATH;
  const response = await fetch(url, {
    method: "GET",
    headers: buildHeaders(input.token, false),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return null;
  }
  const problem = parseProblem(payload);
  if (response.status === 401 || problem?.category === "unauthenticated") {
    if (problem !== undefined) input.onUnauthenticated(problem);
    return null;
  }
  if (!response.ok || typeof payload !== "object" || payload === null) {
    return null;
  }
  const body = (payload as { readonly body?: unknown }).body;
  if (typeof body !== "object" || body === null) return null;
  return body as TrustedDirectoriesStatus;
}

export async function trustProjectDirectory(input: {
  readonly path: string;
  readonly token: string;
  readonly onUnauthenticated: (problem: Problem) => void;
}): Promise<TrustedDirectoriesStatus> {
  const response = await fetch(TRUSTED_DIRECTORIES_PATH, {
    method: "POST",
    headers: buildHeaders(input.token, true),
    body: JSON.stringify({ path: input.path }),
  });
  let payload: {
    readonly ok?: boolean;
    readonly body?: TrustedDirectoriesStatus;
    readonly problem?: Problem;
  };
  try {
    payload = (await response.json()) as {
      readonly ok?: boolean;
      readonly body?: TrustedDirectoriesStatus;
      readonly problem?: Problem;
    };
  } catch {
    throw new Error(`HTTP ${response.status}`);
  }
  if (
    response.status === 401 ||
    payload.problem?.category === "unauthenticated"
  ) {
    if (payload.problem !== undefined) input.onUnauthenticated(payload.problem);
    throw new Error(payload.problem?.message ?? "Unauthenticated");
  }
  if (!response.ok || payload.ok !== true || payload.body === undefined) {
    throw new Error(
      payload.problem?.message ??
        payload.problem?.code ??
        `HTTP ${response.status}`,
    );
  }
  return payload.body;
}

export async function revokeProjectDirectoryTrust(input: {
  readonly path: string;
  readonly token: string;
  readonly onUnauthenticated: (problem: Problem) => void;
}): Promise<TrustedDirectoriesStatus> {
  const response = await fetch(TRUSTED_DIRECTORIES_PATH, {
    method: "POST",
    headers: buildHeaders(input.token, true),
    body: JSON.stringify({ action: "revoke", path: input.path }),
  });
  let payload: {
    readonly ok?: boolean;
    readonly body?: TrustedDirectoriesStatus;
    readonly problem?: Problem;
  };
  try {
    payload = (await response.json()) as {
      readonly ok?: boolean;
      readonly body?: TrustedDirectoriesStatus;
      readonly problem?: Problem;
    };
  } catch {
    throw new Error(`HTTP ${response.status}`);
  }
  if (
    response.status === 401 ||
    payload.problem?.category === "unauthenticated"
  ) {
    if (payload.problem !== undefined) input.onUnauthenticated(payload.problem);
    throw new Error(payload.problem?.message ?? "Unauthenticated");
  }
  if (!response.ok || payload.ok !== true || payload.body === undefined) {
    throw new Error(
      payload.problem?.message ??
        payload.problem?.code ??
        `HTTP ${response.status}`,
    );
  }
  return payload.body;
}

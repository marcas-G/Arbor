import type { IncomingMessage, ServerResponse } from "node:http";
import type { GitHubPullRequestFeedbackDto } from "@arbor/api-contracts";
import type { Principal } from "@arbor/domain";
import {
  createGitHubPullRequest,
  type GitHubFetch,
} from "../runtime/cron-and-git-pr.js";
import {
  commitWorkspaceChanges,
  createWorkspaceBranch,
  getGitHubPullRequestFeedback,
  getWorkspaceGitStatus,
  listGitHubPullRequests,
  parseGitHubRemote,
  pushWorkspaceBranch,
} from "../runtime/workspace-git-workflow.js";
import { makeProblem } from "./errors.js";
import { sendMethodNotAllowed } from "./http-standards.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  readStrictJsonBody,
  safeDecodePathSegment,
  sendJson,
  sendProblem,
  type V1TransportConfig,
} from "./v1-transport-common.js";
import {
  handleWorkspaceCheckpointsSubroute,
  requireWorkspaceRootOrSendError,
} from "./v1-workspace-checkpoints-handlers.js";
import {
  formatPullRequestFeedbackPrompt,
  submitHumanMessageForPr,
} from "./v1-workspace-pr-feedback-submit.js";

export const isWorkspaceCheckpointOrGitRoute = (path: string): boolean =>
  /^\/api\/v1\/workspaces\/[^/]+\/checkpoints(?:\/[^/]+\/(?:preview|rewind))?$/u.test(
    path,
  ) ||
  /^\/api\/v1\/workspaces\/[^/]+\/git\/(?:status|branch|commit|push|pr|prs(?:\/[0-9]+\/(?:feedback|address-comments))?)$/u.test(
    path,
  );

const resolveGitCredentialForWorkspace = (
  config: V1TransportConfig,
  projectId: string | undefined,
  host: string,
  explicitToken?: string,
): { readonly token: string; readonly username?: string } | undefined => {
  if (explicitToken !== undefined && explicitToken.trim().length > 0) {
    return { token: explicitToken.trim() };
  }
  if (projectId !== undefined && config.externalServiceSettings !== undefined) {
    const saved = config.externalServiceSettings.resolveGitCredential(
      projectId,
      host,
    );
    if (saved !== undefined && saved.token.trim().length > 0) {
      return {
        token: saved.token.trim(),
        ...(saved.username !== undefined ? { username: saved.username } : {}),
      };
    }
  }
  const envToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (envToken !== undefined && envToken.trim().length > 0) {
    return { token: envToken.trim() };
  }
  return undefined;
};

const handleWorkspaceGitSubroute = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string,
  suffix: string,
  method: string,
  principal: Principal,
  config: V1TransportConfig,
  githubFetch?: GitHubFetch,
): Promise<boolean> => {
  const target = await requireWorkspaceRootOrSendError(
    config,
    workspaceId,
    response,
  );
  if (target === null) return true;

  if (suffix === "/git/status") {
    if (method !== "GET") {
      sendMethodNotAllowed(response, ["GET"]);
      return true;
    }
    const status = await getWorkspaceGitStatus(target.root);
    const parsed = parseGitHubRemote(status.remoteUrl);
    const host = parsed?.host ?? "github.com";
    const cred = resolveGitCredentialForWorkspace(
      config,
      target.projectId,
      host,
    );
    sendJson(response, 200, {
      ok: true,
      status: 200,
      body: {
        ...status,
        githubTokenConfigured: cred !== undefined,
      },
    });
    return true;
  }

  if (suffix === "/git/branch") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | { readonly branchName?: string; readonly baseBranch?: string }
      | undefined;
    if (
      typeof body?.branchName !== "string" ||
      body.branchName.trim().length === 0
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "branchName is required",
          },
        ),
      );
      return true;
    }
    try {
      const created = await createWorkspaceBranch(
        target.root,
        body.branchName,
        typeof body.baseBranch === "string" ? body.baseBranch : undefined,
      );
      const status = await getWorkspaceGitStatus(target.root);
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { ...created, status },
      });
    } catch (error) {
      sendProblem(
        response,
        makeProblem("git/branch-failed", "validation", "non-retryable", {
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return true;
  }

  if (suffix === "/git/commit") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          readonly message?: string;
          readonly stageAll?: boolean;
          readonly paths?: ReadonlyArray<string>;
        }
      | undefined;
    if (typeof body?.message !== "string" || body.message.trim().length === 0) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail: "commit message is required",
          },
        ),
      );
      return true;
    }
    try {
      const committed = await commitWorkspaceChanges(target.root, {
        message: body.message,
        ...(typeof body.stageAll === "boolean"
          ? { stageAll: body.stageAll }
          : {}),
        ...(Array.isArray(body.paths)
          ? {
              paths: body.paths.filter(
                (p): p is string => typeof p === "string",
              ),
            }
          : {}),
      });
      const status = await getWorkspaceGitStatus(target.root);
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { commit: committed, status },
      });
    } catch (error) {
      sendProblem(
        response,
        makeProblem("git/commit-failed", "validation", "non-retryable", {
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return true;
  }

  if (suffix === "/git/push") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          readonly remote?: string;
          readonly branch?: string;
          readonly setUpstream?: boolean;
          readonly token?: string;
        }
      | undefined;
    const statusBefore = await getWorkspaceGitStatus(target.root);
    const parsed = parseGitHubRemote(statusBefore.remoteUrl);
    const cred = resolveGitCredentialForWorkspace(
      config,
      target.projectId,
      parsed?.host ?? "github.com",
      typeof body?.token === "string" ? body.token : undefined,
    );
    try {
      const pushed = await pushWorkspaceBranch(target.root, {
        ...(typeof body?.remote === "string" ? { remote: body.remote } : {}),
        ...(typeof body?.branch === "string" ? { branch: body.branch } : {}),
        ...(typeof body?.setUpstream === "boolean"
          ? { setUpstream: body.setUpstream }
          : {}),
        ...(cred !== undefined ? { token: cred.token } : {}),
        ...(cred?.username !== undefined ? { username: cred.username } : {}),
      });
      const status = await getWorkspaceGitStatus(target.root);
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { ...pushed, status },
      });
    } catch (error) {
      sendProblem(
        response,
        makeProblem("git/push-failed", "unavailable", "retryable", {
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return true;
  }

  return handleWorkspaceGitHubPrSubroute(
    request,
    response,
    workspaceId,
    target,
    suffix,
    method,
    principal,
    config,
    githubFetch,
  );
};

const handleWorkspaceGitHubPrSubroute = async (
  request: IncomingMessage,
  response: ServerResponse,
  workspaceId: string,
  target: { readonly root: string; readonly projectId: string | undefined },
  suffix: string,
  method: string,
  principal: Principal,
  config: V1TransportConfig,
  githubFetch?: GitHubFetch,
): Promise<boolean> => {
  const parsedUrl = new URL(request.url ?? suffix, "http://127.0.0.1");
  const status = await getWorkspaceGitStatus(target.root);
  const parsedRemote = parseGitHubRemote(status.remoteUrl);
  const resolveOwnerRepo = (
    bodyOwner?: string,
    bodyRepo?: string,
  ): { readonly owner: string; readonly repo: string } | null => {
    const owner =
      bodyOwner?.trim() ||
      parsedUrl.searchParams.get("owner")?.trim() ||
      parsedRemote?.owner ||
      "";
    const repo =
      bodyRepo?.trim() ||
      parsedUrl.searchParams.get("repo")?.trim() ||
      parsedRemote?.repo ||
      "";
    return owner.length > 0 && repo.length > 0 ? { owner, repo } : null;
  };

  if (suffix === "/git/prs") {
    if (method !== "GET") {
      sendMethodNotAllowed(response, ["GET"]);
      return true;
    }
    const repoInfo = resolveOwnerRepo();
    if (repoInfo === null) {
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: { pullRequests: [], githubConfigured: false },
      });
      return true;
    }
    const cred = resolveGitCredentialForWorkspace(
      config,
      target.projectId,
      parsedRemote?.host ?? "github.com",
    );
    const stateParam = parsedUrl.searchParams.get("state");
    const state =
      stateParam === "closed" || stateParam === "all" ? stateParam : "open";
    try {
      const pullRequests = await listGitHubPullRequests({
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        state,
        ...(cred !== undefined ? { token: cred.token } : {}),
        ...(githubFetch !== undefined ? { fetchImpl: githubFetch } : {}),
      });
      sendJson(response, 200, {
        ok: true,
        status: 200,
        body: {
          pullRequests,
          owner: repoInfo.owner,
          repo: repoInfo.repo,
          githubConfigured: true,
        },
      });
    } catch (error) {
      sendProblem(
        response,
        makeProblem("git/pr-list-failed", "unavailable", "retryable", {
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return true;
  }

  if (suffix === "/git/pr") {
    if (method !== "POST") {
      sendMethodNotAllowed(response, ["POST"]);
      return true;
    }
    const read = await readStrictJsonBody(
      request,
      response,
      DEFAULT_MAX_BODY_BYTES,
      { requireObject: true },
    );
    if (!read.ok) return true;
    const body = read.body as
      | {
          readonly owner?: string;
          readonly repo?: string;
          readonly title?: string;
          readonly body?: string;
          readonly head?: string;
          readonly base?: string;
          readonly token?: string;
        }
      | undefined;
    const repoInfo = resolveOwnerRepo(body?.owner, body?.repo);
    const head = body?.head?.trim() || status.branch || "";
    const base = body?.base?.trim() || status.defaultBaseBranch || "main";
    const title = body?.title?.trim() || "";
    const cred = resolveGitCredentialForWorkspace(
      config,
      target.projectId,
      parsedRemote?.host ?? "github.com",
      typeof body?.token === "string" ? body.token : undefined,
    );
    if (
      repoInfo === null ||
      title.length === 0 ||
      head.length === 0 ||
      base.length === 0 ||
      cred === undefined
    ) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail:
              cred === undefined
                ? "GitHub token is required (configure Git Credentials in Settings or provide a token)"
                : "owner, repo, title, head, and base are required to create a PR",
          },
        ),
      );
      return true;
    }
    try {
      const pr = await createGitHubPullRequest({
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        title,
        body: body?.body ?? "",
        head,
        base,
        token: cred.token,
        ...(githubFetch !== undefined ? { fetchImpl: githubFetch } : {}),
      });
      sendJson(response, 200, { ok: true, status: 200, body: pr });
    } catch (error) {
      sendProblem(
        response,
        makeProblem("git/pr-failed", "unavailable", "retryable", {
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return true;
  }

  const prActionMatch =
    /^\/git\/prs\/([0-9]+)\/(feedback|address-comments)$/u.exec(suffix);
  if (prActionMatch === null) return false;
  const prNumber = Number.parseInt(prActionMatch[1] ?? "0", 10);
  const prAction = prActionMatch[2];
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid pull request number",
      }),
    );
    return true;
  }

  if (prAction === "feedback") {
    if (method !== "GET") {
      sendMethodNotAllowed(response, ["GET"]);
      return true;
    }
    const repoInfo = resolveOwnerRepo();
    if (repoInfo === null) {
      sendProblem(
        response,
        makeProblem(
          "transport/invalid-request",
          "validation",
          "non-retryable",
          {
            detail:
              "GitHub owner and repo could not be resolved from git remote",
          },
        ),
      );
      return true;
    }
    const cred = resolveGitCredentialForWorkspace(
      config,
      target.projectId,
      parsedRemote?.host ?? "github.com",
    );
    try {
      const feedback = await getGitHubPullRequestFeedback({
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        prNumber,
        ...(cred !== undefined ? { token: cred.token } : {}),
        ...(githubFetch !== undefined ? { fetchImpl: githubFetch } : {}),
      });
      sendJson(response, 200, { ok: true, status: 200, body: feedback });
    } catch (error) {
      sendProblem(
        response,
        makeProblem("git/pr-feedback-failed", "unavailable", "retryable", {
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return true;
  }

  if (method !== "POST") {
    sendMethodNotAllowed(response, ["POST"]);
    return true;
  }
  const read = await readStrictJsonBody(
    request,
    response,
    DEFAULT_MAX_BODY_BYTES,
    { requireObject: true },
  );
  if (!read.ok) return true;
  const body = read.body as
    | {
        readonly owner?: string;
        readonly repo?: string;
        readonly token?: string;
        readonly commentIds?: ReadonlyArray<number>;
        readonly note?: string;
      }
    | undefined;
  const repoInfo = resolveOwnerRepo(body?.owner, body?.repo);
  if (repoInfo === null || target.projectId === undefined) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "Workspace projectId and GitHub owner/repo are required",
      }),
    );
    return true;
  }
  const cred = resolveGitCredentialForWorkspace(
    config,
    target.projectId,
    parsedRemote?.host ?? "github.com",
    typeof body?.token === "string" ? body.token : undefined,
  );
  let feedback: GitHubPullRequestFeedbackDto;
  try {
    feedback = await getGitHubPullRequestFeedback({
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      prNumber,
      ...(cred !== undefined ? { token: cred.token } : {}),
      ...(githubFetch !== undefined ? { fetchImpl: githubFetch } : {}),
    });
  } catch (error) {
    sendProblem(
      response,
      makeProblem("git/pr-feedback-failed", "unavailable", "retryable", {
        detail: error instanceof Error ? error.message : String(error),
      }),
    );
    return true;
  }
  const prompt = formatPullRequestFeedbackPrompt(
    feedback,
    repoInfo,
    Array.isArray(body?.commentIds)
      ? body.commentIds.filter((id): id is number => typeof id === "number")
      : undefined,
    typeof body?.note === "string" ? body.note : undefined,
  );
  const submitted = await submitHumanMessageForPr(
    config,
    target.projectId,
    workspaceId,
    principal,
    prompt,
  );
  if (!submitted.ok) {
    sendProblem(
      response,
      makeProblem("git/address-comments-failed", "unavailable", "retryable", {
        detail: submitted.detail,
      }),
    );
    return true;
  }
  sendJson(response, 200, {
    ok: true,
    status: 200,
    body: {
      submitted: true,
      commandId: submitted.commandId,
      messageId: submitted.messageId,
      promptPreview: prompt.slice(0, 400),
    },
  });
  return true;
};

export const handleWorkspaceCheckpointOrGitRoute = async (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  method: string,
  principal: Principal,
  config: V1TransportConfig,
  options?: { readonly githubFetch?: GitHubFetch },
): Promise<boolean> => {
  const match =
    /^\/api\/v1\/workspaces\/([^/]+)(\/(?:checkpoints|git).*)$/u.exec(path);
  if (match === null) return false;
  const workspaceId = safeDecodePathSegment(match[1] ?? "");
  const suffix = match[2] ?? "";
  if (workspaceId === null || workspaceId.length === 0) {
    sendProblem(
      response,
      makeProblem("transport/invalid-request", "validation", "non-retryable", {
        detail: "invalid workspaceId",
      }),
    );
    return true;
  }
  if (suffix.startsWith("/checkpoints")) {
    return handleWorkspaceCheckpointsSubroute(
      request,
      response,
      workspaceId,
      suffix,
      method,
      config,
    );
  }
  if (suffix.startsWith("/git/")) {
    return handleWorkspaceGitSubroute(
      request,
      response,
      workspaceId,
      suffix,
      method,
      principal,
      config,
      options?.githubFetch,
    );
  }
  return false;
};

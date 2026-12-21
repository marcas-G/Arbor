import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type {
  GitHubPullRequestCheckSummaryDto,
  GitHubPullRequestCommentDto,
  GitHubPullRequestFeedbackDto,
  GitPullRequestSummaryDto,
  WorkspaceGitCommitResultDto,
  WorkspaceGitCommitSummaryDto,
  WorkspaceGitFileEntryDto,
  WorkspaceGitStatusDto,
} from "@arbor/api-contracts";
import {
  TrustedLocalProcessPort,
  type TrustedLocalProcessRequest,
} from "@arbor/ports";
import { TrustedLocalProcessPortLive } from "@arbor/sandbox-local";
import { Effect } from "effect";
import type { GitHubFetch } from "./cron-and-git-pr.js";

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 2 * 1024 * 1024;
const VALID_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/u;
const VALID_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

interface ParsedGitHubRemote {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
}

const scrubSecrets = (text: string, secrets: ReadonlyArray<string>): string => {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
};

export const isValidGitBranchName = (name: string): boolean => {
  const trimmed = name.trim();
  if (!VALID_BRANCH_RE.test(trimmed)) return false;
  if (
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@{") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    return false;
  }
  return true;
};

export const parseGitHubRemote = (
  remoteUrl: string | null | undefined,
): ParsedGitHubRemote | null => {
  if (remoteUrl === undefined || remoteUrl === null) return null;
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) return null;

  const sshScp = /^git@([^:]+):([^/]+)\/(.+?)(?:\.git)?$/u.exec(trimmed);
  if (sshScp !== null) {
    const host = (sshScp[1] ?? "").toLowerCase();
    const owner = sshScp[2] ?? "";
    const repo = sshScp[3] ?? "";
    if (host.length > 0 && owner.length > 0 && repo.length > 0) {
      return { host, owner, repo };
    }
  }

  try {
    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase();
    const parts = url.pathname
      .replace(/^\/+/u, "")
      .replace(/\.git$/u, "")
      .split("/")
      .filter((p) => p.length > 0);
    if (parts.length >= 2 && host.length > 0) {
      return {
        host,
        owner: parts[0] ?? "",
        repo: parts[1] ?? "",
      };
    }
  } catch {
    return null;
  }
  return null;
};

const buildGitProcessRequest = (
  cwdRoot: string,
  args: ReadonlyArray<string>,
  extraEnv?: Readonly<Record<string, string>>,
): TrustedLocalProcessRequest => ({
  policy: {
    kind: "TrustedLocalUnconfinedRuntimePolicy",
    executionId: "exe_workspace_git_workflow" as never,
    episodeBinding: {
      _tag: "WorkEpisode",
      workId: "work_workspace_git_workflow" as never,
      targetWorkRevision: 0 as never,
    },
    sandboxHandleId: "sbx_workspace_git_workflow",
    policyRevision: 1,
    profile: "FullAccess",
    providerId: "TrustedLocal",
    providerVersion: "builtin-v1",
    capabilityRevision: "builtin-v1",
    boundary: "TrustedLocal",
    trustedRuntimeIdentity: "TrustedLocal",
    trustedRuntimeVersion: "builtin-v1",
    networkBoundary: "Unconfined",
    policyDigest: "0".repeat(64),
    admittedMounts: [
      { ref: "workspace", rootPath: cwdRoot, access: "ReadWrite" },
    ],
    environmentAllowlist: [
      "PATH",
      "HOME",
      "USER",
      "LANG",
      "LC_ALL",
      "SSH_AUTH_SOCK",
      "GIT_TERMINAL_PROMPT",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_CONFIG_VALUE_0",
    ],
    limits: {
      wallTimeMs: GIT_TIMEOUT_MS,
      stdoutBytes: GIT_MAX_BUFFER,
      stderrBytes: 1024 * 1024,
      processCount: 16,
      memoryBytes: 512 * 1024 * 1024,
      cpuTimeMs: GIT_TIMEOUT_MS,
    },
    auditRefs: ["workspace-git-workflow"],
  },
  handle: {
    handleId: "sbx_workspace_git_workflow",
    rootPath: cwdRoot,
    mounts: [
      {
        ref: "workspace",
        rootPath: cwdRoot,
        region: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "FileTree", path: cwdRoot },
        },
        access: "ReadWrite",
      },
    ],
    writableRegions: [],
  },
  executable: "git",
  args: ["-c", "core.hooksPath=/dev/null", ...args],
  cwd: { mount: "workspace", path: "." },
  timeoutMs: GIT_TIMEOUT_MS,
  ambientEnvironment: {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...(extraEnv ?? {}),
  },
});

const runGit = async (
  cwd: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly secretsToScrub?: ReadonlyArray<string>;
  },
): Promise<{
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}> => {
  const secrets = options?.secretsToScrub ?? [];
  let cwdReal: string;
  try {
    cwdReal = realpathSync(cwd);
  } catch {
    cwdReal = resolve(cwd);
  }
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const port = yield* TrustedLocalProcessPort;
      return yield* port.run(
        buildGitProcessRequest(cwdReal, args, options?.extraEnv),
      );
    }).pipe(Effect.provide(TrustedLocalProcessPortLive)),
  );
  if (outcome._tag === "Completed") {
    return {
      ok: outcome.exitCode === 0 && !outcome.timedOut,
      stdout: scrubSecrets(outcome.stdout, secrets),
      stderr: scrubSecrets(outcome.stderr, secrets),
    };
  }
  return {
    ok: false,
    stdout: "",
    stderr: scrubSecrets(`git rejected (${outcome.failureCode})`, secrets),
  };
};

const parseBranchHeader = (
  headerLine: string,
): {
  readonly branch: string | null;
  readonly ahead: number;
  readonly behind: number;
} => {
  const body = headerLine.replace(/^##\s*/u, "").trim();
  if (body.startsWith("No commits yet on ")) {
    return {
      branch: body.slice("No commits yet on ".length).trim() || null,
      ahead: 0,
      behind: 0,
    };
  }
  if (body.startsWith("HEAD (no branch)")) {
    return { branch: "HEAD", ahead: 0, behind: 0 };
  }
  let ahead = 0;
  let behind = 0;
  const bracketMatch = /\s+\[(.+)\]$/u.exec(body);
  const branchPart =
    bracketMatch !== null ? body.slice(0, bracketMatch.index).trim() : body;
  if (bracketMatch !== null) {
    const info = bracketMatch[1] ?? "";
    const aheadMatch = /ahead (\d+)/u.exec(info);
    const behindMatch = /behind (\d+)/u.exec(info);
    if (aheadMatch !== null) ahead = Number.parseInt(aheadMatch[1] ?? "0", 10);
    if (behindMatch !== null) {
      behind = Number.parseInt(behindMatch[1] ?? "0", 10);
    }
  }
  const [branch] = branchPart.split("...");
  return {
    branch: branch && branch.length > 0 ? branch : null,
    ahead,
    behind,
  };
};

const resolveDefaultBaseBranch = async (
  workspaceRoot: string,
): Promise<string> => {
  const sym = await runGit(workspaceRoot, [
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (sym.ok && sym.stdout.trim().length > 0) {
    return sym.stdout.trim().replace(/^origin\//u, "");
  }
  for (const candidate of ["main", "master"]) {
    const check = await runGit(workspaceRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${candidate}`,
    ]);
    if (check.ok) return candidate;
  }
  return "main";
};

export const getWorkspaceGitStatus = async (
  workspaceRoot: string,
): Promise<WorkspaceGitStatusDto> => {
  const inside = await runGit(workspaceRoot, [
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return {
      isGitRepo: false,
      branch: null,
      defaultBaseBranch: "main",
      headSha: null,
      ahead: 0,
      behind: 0,
      remoteUrl: null,
      owner: null,
      repo: null,
      staged: [],
      unstaged: [],
      untracked: [],
      recentCommits: [],
    };
  }

  const [statusRes, headRes, remoteRes, logRes, defaultBaseBranch] =
    await Promise.all([
      runGit(workspaceRoot, ["status", "--porcelain=v1", "-b"]),
      runGit(workspaceRoot, ["rev-parse", "HEAD"]),
      runGit(workspaceRoot, ["remote", "get-url", "origin"]),
      runGit(workspaceRoot, [
        "log",
        "-n",
        "8",
        "--pretty=format:%H%x1f%s%x1f%aI",
      ]),
      resolveDefaultBaseBranch(workspaceRoot),
    ]);

  const lines = statusRes.stdout.split(/\r?\n/u).filter((l) => l.length > 0);
  const header =
    lines[0]?.startsWith("##") === true
      ? parseBranchHeader(lines[0])
      : { branch: null, ahead: 0, behind: 0 };

  const staged: WorkspaceGitFileEntryDto[] = [];
  const unstaged: WorkspaceGitFileEntryDto[] = [];
  const untracked: string[] = [];

  for (const line of lines.slice(lines[0]?.startsWith("##") ? 1 : 0)) {
    if (line.length < 4) continue;
    const indexStatus = line[0] ?? " ";
    const worktreeStatus = line[1] ?? " ";
    const rawPath = line.slice(3).trim();
    const renamedParts = rawPath.split(" -> ");
    const filePath = renamedParts[renamedParts.length - 1] ?? rawPath;
    if (indexStatus === "?" && worktreeStatus === "?") {
      if (untracked.length < 200) untracked.push(filePath);
      continue;
    }
    const entry: WorkspaceGitFileEntryDto = {
      path: filePath,
      indexStatus,
      worktreeStatus,
    };
    if (indexStatus !== " " && staged.length < 200) staged.push(entry);
    if (worktreeStatus !== " " && unstaged.length < 200) unstaged.push(entry);
  }

  const remoteUrl =
    remoteRes.ok && remoteRes.stdout.trim().length > 0
      ? remoteRes.stdout.trim()
      : null;
  const parsedGh = parseGitHubRemote(remoteUrl);

  const recentCommits: WorkspaceGitCommitSummaryDto[] = logRes.ok
    ? logRes.stdout
        .split(/\r?\n/u)
        .filter((l) => l.trim().length > 0)
        .map((line) => {
          const [sha, subject, authorDate] = line.split("\x1f");
          return {
            sha: sha ?? "",
            subject: subject ?? "",
            authorDate: authorDate ?? "",
          };
        })
        .filter((c) => c.sha.length > 0)
    : [];

  return {
    isGitRepo: true,
    branch: header.branch,
    defaultBaseBranch,
    headSha:
      headRes.ok && headRes.stdout.trim().length > 0
        ? headRes.stdout.trim()
        : null,
    ahead: header.ahead,
    behind: header.behind,
    remoteUrl,
    owner: parsedGh?.owner ?? null,
    repo: parsedGh?.repo ?? null,
    staged,
    unstaged,
    untracked,
    recentCommits,
  };
};

export const createWorkspaceBranch = async (
  workspaceRoot: string,
  branchName: string,
  baseBranch?: string,
): Promise<{ readonly branch: string }> => {
  const cleanName = branchName.trim();
  if (!isValidGitBranchName(cleanName)) {
    throw new Error(`Invalid git branch name: "${branchName}"`);
  }
  const args = ["checkout", "-b", cleanName];
  if (baseBranch !== undefined && baseBranch.trim().length > 0) {
    const cleanBase = baseBranch.trim();
    if (!isValidGitBranchName(cleanBase)) {
      throw new Error(`Invalid base branch name: "${baseBranch}"`);
    }
    args.push(cleanBase);
  }
  const res = await runGit(workspaceRoot, args);
  if (!res.ok) {
    throw new Error(res.stderr.trim() || "Failed to create git branch");
  }
  return { branch: cleanName };
};

export const commitWorkspaceChanges = async (
  workspaceRoot: string,
  input: {
    readonly message: string;
    readonly stageAll?: boolean;
    readonly paths?: ReadonlyArray<string>;
  },
): Promise<WorkspaceGitCommitResultDto> => {
  const message = input.message.trim();
  if (message.length === 0) {
    throw new Error("Commit message is required");
  }
  if (input.paths !== undefined && input.paths.length > 0) {
    const safePaths = input.paths
      .map((p) => p.trim())
      .filter((p) => p.length > 0 && !p.startsWith("-") && !p.includes(".."));
    if (safePaths.length === 0) {
      throw new Error("No valid file paths to stage");
    }
    const addRes = await runGit(workspaceRoot, ["add", "--", ...safePaths]);
    if (!addRes.ok) {
      throw new Error(addRes.stderr.trim() || "Failed to stage selected paths");
    }
  } else if (input.stageAll !== false) {
    const addRes = await runGit(workspaceRoot, ["add", "-A"]);
    if (!addRes.ok) {
      throw new Error(addRes.stderr.trim() || "Failed to stage changes");
    }
  }

  const commitRes = await runGit(workspaceRoot, ["commit", "-m", message]);
  if (!commitRes.ok) {
    throw new Error(
      commitRes.stderr.trim() || commitRes.stdout.trim() || "git commit failed",
    );
  }

  const [shaRes, branchRes] = await Promise.all([
    runGit(workspaceRoot, ["rev-parse", "HEAD"]),
    runGit(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]),
  ]);
  return {
    sha: shaRes.stdout.trim(),
    branch: branchRes.stdout.trim(),
    summary: message.split(/\r?\n/u)[0] ?? message,
  };
};

export const pushWorkspaceBranch = async (
  workspaceRoot: string,
  input: {
    readonly remote?: string;
    readonly branch?: string;
    readonly setUpstream?: boolean;
    readonly token?: string;
    readonly username?: string;
  },
): Promise<{
  readonly pushed: true;
  readonly remote: string;
  readonly branch: string;
  readonly output: string;
}> => {
  const remote = (input.remote ?? "origin").trim();
  if (!VALID_REMOTE_RE.test(remote)) {
    throw new Error(`Invalid git remote name: "${remote}"`);
  }
  let branch = input.branch?.trim();
  if (!branch) {
    const cur = await runGit(workspaceRoot, [
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    if (
      !cur.ok ||
      cur.stdout.trim().length === 0 ||
      cur.stdout.trim() === "HEAD"
    ) {
      throw new Error(
        "Cannot push detached HEAD; create or switch to a branch first",
      );
    }
    branch = cur.stdout.trim();
  }
  if (!isValidGitBranchName(branch)) {
    throw new Error(`Invalid git branch name: "${branch}"`);
  }

  const extraEnv: Record<string, string> = {};
  const secretsToScrub: string[] = [];
  if (input.token !== undefined && input.token.trim().length > 0) {
    const token = input.token.trim();
    const remoteUrlRes = await runGit(workspaceRoot, [
      "remote",
      "get-url",
      remote,
    ]);
    const remoteUrl = remoteUrlRes.stdout.trim();
    if (remoteUrl.startsWith("https://")) {
      try {
        const parsed = new URL(remoteUrl);
        const user = input.username?.trim() || "x-access-token";
        const encoded = Buffer.from(`${user}:${token}`, "utf8").toString(
          "base64",
        );
        extraEnv.GIT_CONFIG_COUNT = "1";
        extraEnv.GIT_CONFIG_KEY_0 = `http.https://${parsed.host}/.extraHeader`;
        extraEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${encoded}`;
        secretsToScrub.push(token, encoded);
      } catch {
        // Non-URL remote falls back to native git credential / SSH config.
      }
    }
  }

  const args = ["push"];
  if (input.setUpstream !== false) {
    args.push("--set-upstream");
  }
  args.push(remote, branch);

  const res = await runGit(workspaceRoot, args, {
    extraEnv,
    secretsToScrub,
  });
  if (!res.ok) {
    throw new Error(
      res.stderr.trim() || res.stdout.trim() || "git push failed",
    );
  }
  return {
    pushed: true,
    remote,
    branch,
    output: (res.stderr || res.stdout).trim(),
  };
};

const githubHeaders = (token?: string): Record<string, string> => ({
  accept: "application/vnd.github+json",
  "user-agent": "arbor-agent",
  ...(token !== undefined && token.trim().length > 0
    ? { authorization: `Bearer ${token.trim()}` }
    : {}),
});

const defaultGitHubFetch: GitHubFetch = (url, init) =>
  fetch(url, init) as ReturnType<GitHubFetch>;

export const listGitHubPullRequests = async (input: {
  readonly owner: string;
  readonly repo: string;
  readonly token?: string;
  readonly state?: "open" | "closed" | "all";
  readonly head?: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: GitHubFetch;
}): Promise<ReadonlyArray<GitPullRequestSummaryDto>> => {
  const fetchFn = input.fetchImpl ?? defaultGitHubFetch;
  const apiBase = (input.apiBaseUrl ?? "https://api.github.com").replace(
    /\/+$/u,
    "",
  );
  const query = new URLSearchParams({
    state: input.state ?? "open",
    per_page: "20",
  });
  if (input.head !== undefined && input.head.trim().length > 0) {
    query.set("head", input.head.trim());
  }
  const url = `${apiBase}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls?${query.toString()}`;
  const res = await fetchFn(url, {
    method: "GET",
    headers: githubHeaders(input.token),
  });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(
      `GitHub PR list failed (${res.status}): ${raw.slice(0, 240)}`,
    );
  }
  const parsed = JSON.parse(raw) as ReadonlyArray<{
    readonly number: number;
    readonly title: string;
    readonly state: string;
    readonly html_url: string;
    readonly head?: { readonly ref?: string; readonly sha?: string };
    readonly base?: { readonly ref?: string };
    readonly updated_at?: string;
  }>;
  return parsed.map((pr) => ({
    number: pr.number,
    title: pr.title,
    state: pr.state,
    htmlUrl: pr.html_url,
    headBranch: pr.head?.ref ?? "",
    baseBranch: pr.base?.ref ?? "",
    ...(pr.head?.sha !== undefined ? { headSha: pr.head.sha } : {}),
    ...(pr.updated_at !== undefined ? { updatedAt: pr.updated_at } : {}),
  }));
};

const summarizeCheckRuns = (
  runs: ReadonlyArray<{
    readonly name: string;
    readonly status: string;
    readonly conclusion?: string | null;
    readonly html_url?: string | null;
  }>,
): GitHubPullRequestCheckSummaryDto => {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  const checks = runs.map((run) => {
    const conclusion = run.conclusion ?? null;
    if (run.status !== "completed" || conclusion === null) {
      pending += 1;
    } else if (
      conclusion === "success" ||
      conclusion === "neutral" ||
      conclusion === "skipped"
    ) {
      passed += 1;
    } else {
      failed += 1;
    }
    return {
      name: run.name,
      status: run.status,
      conclusion,
      ...(typeof run.html_url === "string" ? { detailsUrl: run.html_url } : {}),
    };
  });
  return {
    total: checks.length,
    passed,
    failed,
    pending,
    checks,
  };
};

export const getGitHubPullRequestFeedback = async (input: {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly token?: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: GitHubFetch;
}): Promise<GitHubPullRequestFeedbackDto> => {
  const fetchFn = input.fetchImpl ?? defaultGitHubFetch;
  const apiBase = (input.apiBaseUrl ?? "https://api.github.com").replace(
    /\/+$/u,
    "",
  );
  const repoBase = `${apiBase}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
  const headers = githubHeaders(input.token);

  const prRes = await fetchFn(`${repoBase}/pulls/${input.prNumber}`, {
    method: "GET",
    headers,
  });
  const prRaw = await prRes.text();
  if (!prRes.ok) {
    throw new Error(
      `GitHub PR lookup failed (${prRes.status}): ${prRaw.slice(0, 240)}`,
    );
  }
  const prData = JSON.parse(prRaw) as {
    readonly number: number;
    readonly head?: { readonly sha?: string };
  };

  const [issueCommentsRes, reviewCommentsRes, reviewsRes, checksRes] =
    await Promise.all([
      fetchFn(`${repoBase}/issues/${input.prNumber}/comments?per_page=50`, {
        method: "GET",
        headers,
      }),
      fetchFn(`${repoBase}/pulls/${input.prNumber}/comments?per_page=50`, {
        method: "GET",
        headers,
      }),
      fetchFn(`${repoBase}/pulls/${input.prNumber}/reviews?per_page=30`, {
        method: "GET",
        headers,
      }),
      prData.head?.sha
        ? fetchFn(
            `${repoBase}/commits/${encodeURIComponent(prData.head.sha)}/check-runs?per_page=50`,
            { method: "GET", headers },
          )
        : Promise.resolve(null),
    ]);

  const comments: GitHubPullRequestCommentDto[] = [];
  if (issueCommentsRes.ok) {
    const list = JSON.parse(await issueCommentsRes.text()) as ReadonlyArray<{
      readonly id: number;
      readonly user?: { readonly login?: string };
      readonly body?: string;
      readonly created_at?: string;
      readonly html_url?: string;
    }>;
    for (const c of list) {
      if (!c.body || c.body.trim().length === 0) continue;
      comments.push({
        id: c.id,
        kind: "issue_comment",
        author: c.user?.login ?? "unknown",
        body: c.body,
        createdAt: c.created_at ?? "",
        ...(c.html_url !== undefined ? { htmlUrl: c.html_url } : {}),
      });
    }
  }
  if (reviewCommentsRes.ok) {
    const list = JSON.parse(await reviewCommentsRes.text()) as ReadonlyArray<{
      readonly id: number;
      readonly user?: { readonly login?: string };
      readonly body?: string;
      readonly path?: string;
      readonly line?: number | null;
      readonly original_line?: number | null;
      readonly created_at?: string;
      readonly html_url?: string;
    }>;
    for (const c of list) {
      if (!c.body || c.body.trim().length === 0) continue;
      const lineNum = c.line ?? c.original_line ?? undefined;
      comments.push({
        id: c.id,
        kind: "review_comment",
        author: c.user?.login ?? "unknown",
        body: c.body,
        ...(c.path !== undefined ? { path: c.path } : {}),
        ...(typeof lineNum === "number" ? { line: lineNum } : {}),
        createdAt: c.created_at ?? "",
        ...(c.html_url !== undefined ? { htmlUrl: c.html_url } : {}),
      });
    }
  }
  if (reviewsRes.ok) {
    const list = JSON.parse(await reviewsRes.text()) as ReadonlyArray<{
      readonly id: number;
      readonly user?: { readonly login?: string };
      readonly body?: string;
      readonly state?: string;
      readonly submitted_at?: string;
      readonly html_url?: string;
    }>;
    for (const r of list) {
      if (!r.body || r.body.trim().length === 0) continue;
      comments.push({
        id: r.id,
        kind: "review",
        author: r.user?.login ?? "unknown",
        body: r.body,
        ...(r.state !== undefined ? { state: r.state } : {}),
        createdAt: r.submitted_at ?? "",
        ...(r.html_url !== undefined ? { htmlUrl: r.html_url } : {}),
      });
    }
  }
  comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  let runs: ReadonlyArray<{
    readonly name: string;
    readonly status: string;
    readonly conclusion?: string | null;
    readonly html_url?: string | null;
  }> = [];
  if (checksRes?.ok) {
    const parsed = JSON.parse(await checksRes.text()) as {
      readonly check_runs?: typeof runs;
    };
    runs = parsed.check_runs ?? [];
  }

  return {
    pullNumber: prData.number,
    comments,
    checks: summarizeCheckRuns(runs),
  };
};

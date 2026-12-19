import type { GitHubPullRequestFeedbackDto } from "@arbor/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  commitWorkspaceGitChanges,
  createWorkspaceGitBranch,
  createWorkspaceGitPr,
  fetchWorkspaceGitPrFeedback,
  fetchWorkspaceGitPrs,
  fetchWorkspaceGitStatus,
  problemDetailText,
  pushWorkspaceGitBranch,
  sendWorkspacePrCommentsToAgent,
} from "../api/workspaceCheckpointsGit.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { Input } from "../components/ui/input.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { useSession } from "../session/SessionContext.js";

export function WorkspaceGitPrPanel({
  workspaceId,
  token,
  disabled = false,
}: {
  readonly workspaceId: string;
  readonly token: string | null;
  readonly disabled?: boolean | undefined;
}) {
  const { t } = useI18n();
  const { reportUnauthenticated } = useSession();
  const queryClient = useQueryClient();

  const [newBranch, setNewBranch] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prBase, setPrBase] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly tone: "ok" | "error";
    readonly text: string;
  } | null>(null);
  const [activePrNumber, setActivePrNumber] = useState<number | null>(null);
  const [prFeedback, setPrFeedback] =
    useState<GitHubPullRequestFeedbackDto | null>(null);
  const [loadingPrFeedback, setLoadingPrFeedback] = useState(false);

  const statusQuery = useQuery({
    queryKey: ["workspace-git-status", workspaceId],
    queryFn: ({ signal }) =>
      fetchWorkspaceGitStatus(
        workspaceId,
        token,
        signal,
        reportUnauthenticated,
      ),
    staleTime: 5_000,
  });

  const prsQuery = useQuery({
    queryKey: ["workspace-git-prs", workspaceId],
    enabled: Boolean(
      statusQuery.data?.isGitRepo &&
        statusQuery.data.owner &&
        statusQuery.data.repo,
    ),
    queryFn: ({ signal }) =>
      fetchWorkspaceGitPrs(workspaceId, token, signal, reportUnauthenticated),
    staleTime: 15_000,
  });

  const refreshGit = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ["workspace-git-status", workspaceId],
      }),
      queryClient.invalidateQueries({
        queryKey: ["workspace-git-prs", workspaceId],
      }),
      queryClient.invalidateQueries({
        queryKey: ["workspace-diff", workspaceId],
      }),
    ]);
  };

  const handleCreateBranch = async (): Promise<void> => {
    if (newBranch.trim().length === 0) return;
    setBusyAction("branch");
    setFeedback(null);
    try {
      const res = await createWorkspaceGitBranch(
        workspaceId,
        newBranch.trim(),
        token,
        reportUnauthenticated,
      );
      setNewBranch("");
      setFeedback({
        tone: "ok",
        text: t("studio.gitBranchCreatedNotice", { branch: res.branch }),
      });
      await refreshGit();
    } catch (error) {
      setFeedback({
        tone: "error",
        text: problemDetailText(error, t("studio.gitActionFailed")),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCommit = async (): Promise<void> => {
    if (commitMessage.trim().length === 0) return;
    setBusyAction("commit");
    setFeedback(null);
    try {
      const res = await commitWorkspaceGitChanges(
        workspaceId,
        commitMessage.trim(),
        token,
        reportUnauthenticated,
      );
      setCommitMessage("");
      setFeedback({
        tone: "ok",
        text: t("studio.gitCommittedNotice", {
          sha: res.commit.sha.slice(0, 8),
        }),
      });
      await refreshGit();
    } catch (error) {
      setFeedback({
        tone: "error",
        text: problemDetailText(error, t("studio.gitActionFailed")),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handlePush = async (): Promise<void> => {
    setBusyAction("push");
    setFeedback(null);
    try {
      const res = await pushWorkspaceGitBranch(
        workspaceId,
        {},
        token,
        reportUnauthenticated,
      );
      setFeedback({
        tone: "ok",
        text: t("studio.gitPushedNotice", {
          remote: res.remote,
          branch: res.branch,
        }),
      });
      await refreshGit();
    } catch (error) {
      setFeedback({
        tone: "error",
        text: problemDetailText(error, t("studio.gitActionFailed")),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreatePr = async (): Promise<void> => {
    if (prTitle.trim().length === 0) return;
    setBusyAction("pr");
    setFeedback(null);
    try {
      const pr = await createWorkspaceGitPr(
        workspaceId,
        {
          title: prTitle.trim(),
          body: prBody.trim(),
          ...(prBase.trim().length > 0 ? { base: prBase.trim() } : {}),
        },
        token,
        reportUnauthenticated,
      );
      setPrTitle("");
      setPrBody("");
      setFeedback({
        tone: "ok",
        text: t("studio.gitPrCreatedNotice", { number: pr.number }),
      });
      await refreshGit();
    } catch (error) {
      setFeedback({
        tone: "error",
        text: problemDetailText(error, t("studio.gitActionFailed")),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleLoadPrFeedback = async (prNumber: number): Promise<void> => {
    if (activePrNumber === prNumber && prFeedback !== null) {
      setActivePrNumber(null);
      setPrFeedback(null);
      return;
    }
    setActivePrNumber(prNumber);
    setLoadingPrFeedback(true);
    setFeedback(null);
    try {
      const data = await fetchWorkspaceGitPrFeedback(
        workspaceId,
        prNumber,
        token,
        reportUnauthenticated,
      );
      setPrFeedback(data);
    } catch (error) {
      setFeedback({
        tone: "error",
        text: problemDetailText(error, t("studio.gitActionFailed")),
      });
    } finally {
      setLoadingPrFeedback(false);
    }
  };

  const handleSendFeedbackToAgent = async (prNumber: number): Promise<void> => {
    setBusyAction(`address:${prNumber}`);
    setFeedback(null);
    try {
      await sendWorkspacePrCommentsToAgent(
        workspaceId,
        prNumber,
        {},
        token,
        reportUnauthenticated,
      );
      setFeedback({
        tone: "ok",
        text: t("studio.gitPrSentToAgentNotice", { number: prNumber }),
      });
      void queryClient.invalidateQueries({ queryKey: ["view"] });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: problemDetailText(error, t("studio.gitActionFailed")),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const status = statusQuery.data;
  const totalChanges =
    status !== undefined
      ? status.staged.length + status.unstaged.length + status.untracked.length
      : 0;

  if (statusQuery.isPending) {
    return (
      <p className="text-caption text-muted-foreground">
        {t("studio.gitLoading")}
      </p>
    );
  }

  if (status === undefined || !status.isGitRepo) {
    return <Empty>{t("studio.gitNotRepo")}</Empty>;
  }

  const prs = prsQuery.data?.pullRequests ?? [];

  return (
    <div className="flex flex-col gap-3" data-testid="workspace-git-pr-panel">
      <div className="rounded-md border border-solid border-border/70 bg-card p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <strong className="truncate font-mono text-small font-semibold text-foreground">
              {status.branch ?? "HEAD"}
            </strong>
            <Badge tone={totalChanges === 0 ? "leaf" : "attention"}>
              {totalChanges === 0
                ? t("studio.gitCleanBadge")
                : t("studio.gitDirtyCount", { count: totalChanges })}
            </Badge>
            {status.ahead > 0 ? (
              <Badge tone="sky">↑{status.ahead}</Badge>
            ) : null}
            {status.behind > 0 ? (
              <Badge tone="attention">↓{status.behind}</Badge>
            ) : null}
          </div>
          <Button
            variant="quiet"
            onClick={() => void refreshGit()}
            disabled={statusQuery.isFetching}
          >
            {t("studio.gitRefresh")}
          </Button>
        </div>

        {status.owner && status.repo ? (
          <p className="mb-2.5 text-caption text-muted-foreground">
            GitHub: {status.owner}/{status.repo} ·{" "}
            {status.githubTokenConfigured
              ? t("studio.gitTokenReady")
              : t("studio.gitTokenMissing")}
          </p>
        ) : null}

        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Input
              value={newBranch}
              onChange={(event) => setNewBranch(event.target.value)}
              placeholder={t("studio.gitBranchPlaceholder")}
              disabled={disabled || busyAction !== null}
              className="h-8 min-w-0 flex-1 font-mono text-xs"
            />
            <Button
              variant="secondary"
              className="shrink-0 whitespace-nowrap"
              disabled={
                disabled || busyAction !== null || newBranch.trim().length === 0
              }
              onClick={() => void handleCreateBranch()}
            >
              {t("studio.gitCreateBranchAction")}
            </Button>
          </div>

          <div className="flex items-center gap-2">
            <Input
              value={commitMessage}
              onChange={(event) => setCommitMessage(event.target.value)}
              placeholder={t("studio.gitCommitPlaceholder")}
              disabled={disabled || busyAction !== null || totalChanges === 0}
              className="h-8 min-w-0 flex-1 text-xs"
            />
            <Button
              variant="primary"
              className="shrink-0 whitespace-nowrap"
              disabled={
                disabled ||
                busyAction !== null ||
                totalChanges === 0 ||
                commitMessage.trim().length === 0
              }
              onClick={() => void handleCommit()}
            >
              {busyAction === "commit"
                ? t("studio.gitCommitting")
                : t("studio.gitCommitAction")}
            </Button>
            <Button
              variant="secondary"
              className="shrink-0 whitespace-nowrap"
              disabled={disabled || busyAction !== null}
              onClick={() => void handlePush()}
            >
              {busyAction === "push"
                ? t("studio.gitPushing")
                : t("studio.gitPushAction")}
            </Button>
          </div>
        </div>
      </div>

      {feedback !== null ? (
        <div
          className={
            feedback.tone === "ok"
              ? "rounded-md border border-solid border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-caption text-foreground"
              : "rounded-md border border-solid border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
          }
        >
          {feedback.text}
        </div>
      ) : null}

      {status.owner && status.repo ? (
        <div className="rounded-md border border-solid border-border/70 bg-card p-3">
          <strong className="mb-2 block text-small font-semibold text-foreground">
            {t("studio.gitCreatePrHeading")}
          </strong>
          <div className="flex flex-col gap-2">
            <Input
              value={prTitle}
              onChange={(event) => setPrTitle(event.target.value)}
              placeholder={t("studio.gitPrTitlePlaceholder")}
              disabled={disabled || busyAction !== null}
              className="h-8 text-xs"
            />
            <textarea
              value={prBody}
              onChange={(event) => setPrBody(event.target.value)}
              placeholder={t("studio.gitPrBodyPlaceholder")}
              disabled={disabled || busyAction !== null}
              rows={2}
              className="w-full rounded-md border border-solid border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            />
            <div className="flex items-center justify-between gap-2">
              <Input
                value={prBase}
                onChange={(event) => setPrBase(event.target.value)}
                placeholder={`${t("studio.gitPrBaseLabel")}: ${status.defaultBaseBranch}`}
                disabled={disabled || busyAction !== null}
                className="h-8 max-w-44 font-mono text-xs"
              />
              <Button
                variant="primary"
                disabled={
                  disabled || busyAction !== null || prTitle.trim().length === 0
                }
                onClick={() => void handleCreatePr()}
              >
                {busyAction === "pr"
                  ? t("studio.gitPrCreating")
                  : t("studio.gitPrCreateAction")}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {status.owner && status.repo ? (
        <div className="rounded-md border border-solid border-border/70 bg-card p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <strong className="text-small font-semibold text-foreground">
              {t("studio.gitOpenPrsHeading")}
            </strong>
            <Badge tone="muted">{prs.length}</Badge>
          </div>
          {prsQuery.isPending ? (
            <p className="text-caption text-muted-foreground">
              {t("studio.gitPrsLoading")}
            </p>
          ) : prs.length === 0 ? (
            <p className="text-caption text-muted-foreground">
              {t("studio.gitPrsEmpty")}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {prs.map((pr) => (
                <li
                  key={pr.number}
                  className="rounded border border-solid border-border/60 bg-background/60 p-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <a
                        href={pr.htmlUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="block truncate text-small font-medium text-primary hover:underline"
                      >
                        #{pr.number} {pr.title}
                      </a>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {pr.headBranch} → {pr.baseBranch}
                      </span>
                    </div>
                    <Button
                      variant="secondary"
                      onClick={() => void handleLoadPrFeedback(pr.number)}
                    >
                      {activePrNumber === pr.number
                        ? t("studio.gitHideFeedback")
                        : t("studio.gitViewFeedback")}
                    </Button>
                  </div>

                  {activePrNumber === pr.number ? (
                    <div className="mt-2 border-0 border-t border-solid border-border/60 pt-2">
                      {loadingPrFeedback ? (
                        <p className="text-caption text-muted-foreground">
                          {t("studio.gitFeedbackLoading")}
                        </p>
                      ) : prFeedback !== null ? (
                        <div className="flex flex-col gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 text-caption">
                            <Badge
                              tone={
                                prFeedback.checks.failed > 0
                                  ? "danger"
                                  : prFeedback.checks.pending > 0
                                    ? "attention"
                                    : "leaf"
                              }
                            >
                              CI: {prFeedback.checks.passed}/
                              {prFeedback.checks.total}
                              {prFeedback.checks.failed > 0
                                ? ` (${prFeedback.checks.failed} failed)`
                                : ""}
                            </Badge>
                            <Badge tone="muted">
                              {t("studio.gitCommentsCount", {
                                count: prFeedback.comments.length,
                              })}
                            </Badge>
                          </div>
                          {prFeedback.comments.length > 0 ? (
                            <ul className="flex max-h-40 flex-col gap-1.5 overflow-y-auto text-caption">
                              {prFeedback.comments.slice(0, 12).map((c) => (
                                <li
                                  key={`${c.kind}:${c.id}`}
                                  className="rounded bg-muted/40 p-1.5"
                                >
                                  <div className="font-medium text-foreground">
                                    @{c.author}
                                    {c.path ? ` · ${c.path}` : ""}
                                    {c.line ? `:${c.line}` : ""}
                                  </div>
                                  <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">
                                    {c.body.slice(0, 280)}
                                  </p>
                                </li>
                              ))}
                            </ul>
                          ) : null}
                          <div className="flex justify-end">
                            <Button
                              variant="primary"
                              disabled={
                                disabled ||
                                busyAction === `address:${pr.number}`
                              }
                              onClick={() =>
                                void handleSendFeedbackToAgent(pr.number)
                              }
                            >
                              {busyAction === `address:${pr.number}`
                                ? t("studio.gitSendingToAgent")
                                : t("studio.gitSendCommentsToAgent")}
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

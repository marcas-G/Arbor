import type { Problem, WorkspaceMergeToParentRes } from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { problemFromUnknown } from "../api/transport.js";
import { mergeWorkspaceToParent } from "../api/workspaceDiffVerify.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import { MonoText } from "../components/MonoText.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { useSession } from "../session/SessionContext.js";
import { MergeStagingPanel } from "../views/MergeStagingPanel.js";

export function WorkspaceMergeToParentCard({
  workspaceId,
  parentWorkspaceName,
  changedFileCount,
  disabled = false,
}: {
  readonly workspaceId: string;
  readonly parentWorkspaceName?: string | undefined;
  readonly changedFileCount?: number | undefined;
  readonly disabled?: boolean | undefined;
}) {
  const { t } = useI18n();
  const { token, reportUnauthenticated } = useSession();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<WorkspaceMergeToParentRes | null>(null);
  const [error, setError] = useState<Problem | null>(null);
  const [stagingNonce, setStagingNonce] = useState(0);

  const runMerge = async (allowOutOfScope: boolean): Promise<void> => {
    if (busy || disabled || token === null) return;
    setBusy(true);
    setError(null);
    try {
      const outcome = await mergeWorkspaceToParent(
        workspaceId,
        { allowOutOfScope },
        token,
        reportUnauthenticated,
      );
      setResult(outcome);
      if (outcome.status === "Staged") {
        setStagingNonce((prev) => prev + 1);
      }
      if (outcome.status === "Merged" || outcome.status === "Staged") {
        void queryClient.invalidateQueries({ queryKey: ["workspace-diff"] });
        void queryClient.invalidateQueries({ queryKey: ["view"] });
      }
    } catch (caught) {
      setError(problemFromUnknown(caught));
    } finally {
      setBusy(false);
    }
  };

  const isConfirmedClean =
    changedFileCount === 0 && result === null && error === null;

  if (isConfirmedClean) {
    return (
      <div
        data-testid="workspace-merge-to-parent-card"
        className="flex flex-col gap-2"
      >
        <div className="flex items-center gap-1.5 rounded-md border border-solid border-border/55 bg-surface-subtle/50 px-2.5 py-1.5 text-caption text-muted-foreground">
          <Icon name="check" size={12} className="shrink-0 text-subtle" />
          <span>{t("studio.mergeToParentNoChanges")}</span>
        </div>
        <MergeStagingPanel
          key={`${workspaceId}:${String(stagingNonce)}`}
          workspaceId={workspaceId}
        />
      </div>
    );
  }

  const summaryLine =
    typeof changedFileCount === "number" && changedFileCount > 0
      ? parentWorkspaceName !== undefined && parentWorkspaceName.length > 0
        ? t("studio.mergeToParentTargetSummary", {
            count: changedFileCount,
            parent: parentWorkspaceName,
          })
        : t("studio.mergeToParentTargetSummaryGeneric", {
            count: changedFileCount,
          })
      : t("studio.mergeToParentHint");

  return (
    <section
      aria-label={t("studio.mergeToParentHeading")}
      data-testid="workspace-merge-to-parent-card"
      className="flex flex-col gap-2.5 rounded-md border border-solid border-border/65 bg-card p-3 text-caption shadow-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1 font-sans text-caption text-muted-foreground">
          {summaryLine}
        </span>
        <Button
          type="button"
          variant="primary"
          disabled={disabled || busy || token === null}
          loading={busy}
          onClick={() => void runMerge(false)}
          className="shrink-0"
        >
          <Icon name="diff" size={12} />
          <span>
            {busy
              ? t("studio.mergeToParentRunning")
              : t("studio.mergeToParentAction")}
          </span>
        </Button>
      </div>

      {error !== null ? (
        <ProblemCard problem={error} onRetry={() => void runMerge(false)} />
      ) : null}

      {result !== null ? (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-sm border border-solid border-border/60 bg-surface-subtle/70 p-2.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              tone={
                result.status === "Merged"
                  ? "leaf"
                  : result.status === "Empty"
                    ? "muted"
                    : "attention"
              }
            >
              {result.status === "Merged"
                ? t("studio.mergeToParentBadgeMerged")
                : result.status === "Empty"
                  ? t("studio.mergeToParentBadgeEmpty")
                  : result.status === "OutOfScope"
                    ? t("studio.mergeToParentBadgeOutOfScope")
                    : t("studio.mergeToParentBadgeStaged")}
            </Badge>
            <span className="text-caption text-foreground">
              {result.status === "Merged"
                ? t("studio.mergeToParentMerged", {
                    count: result.changedPaths.length,
                  })
                : result.status === "Empty"
                  ? t("studio.mergeToParentEmpty")
                  : result.status === "OutOfScope"
                    ? t("studio.mergeToParentOutOfScope", {
                        count: result.outOfScopePaths.length,
                      })
                    : t("studio.mergeToParentStaged", {
                        count: result.stagedConflictPaths.length,
                      })}
            </span>
          </div>

          {result.status === "OutOfScope" ? (
            <div className="flex flex-col gap-2">
              {result.outOfScopePaths.length > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {result.outOfScopePaths.map((filePath) => (
                    <li key={filePath}>
                      <MonoText>{filePath}</MonoText>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="primary"
                  disabled={disabled || busy}
                  loading={busy}
                  onClick={() => void runMerge(true)}
                >
                  {t("studio.mergeToParentConfirmOutOfScope")}
                </Button>
              </div>
            </div>
          ) : null}

          {result.status === "Merged" && result.changedPaths.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {result.changedPaths.slice(0, 10).map((filePath) => (
                <li key={filePath}>
                  <MonoText>{filePath}</MonoText>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <MergeStagingPanel
        key={`${workspaceId}:${String(stagingNonce)}`}
        workspaceId={workspaceId}
      />
    </section>
  );
}

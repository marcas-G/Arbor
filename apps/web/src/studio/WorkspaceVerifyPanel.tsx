import type { Problem, WorkspaceVerifyRes } from "@arbor/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { problemFromUnknown } from "../api/transport.js";
import {
  fetchWorkspaceVerification,
  runWorkspaceVerification,
} from "../api/workspaceDiffVerify.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { Icon } from "../components/Icon.js";
import { MonoText } from "../components/MonoText.js";
import {
  resolveEnumLabel,
  VERIFICATION_VERDICT_MAP,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { useSession } from "../session/SessionContext.js";
import type { Tone } from "../tokens.js";
import { TimeText } from "../views/shared.js";

const verdictTone = (status: WorkspaceVerifyRes["status"]): Tone => {
  switch (status) {
    case "Pass":
      return "leaf";
    case "Fail":
      return "danger";
    default:
      return "muted";
  }
};

export function WorkspaceVerifyPanel({
  workspaceId,
  disabled = false,
}: {
  readonly workspaceId: string;
  readonly disabled?: boolean | undefined;
}) {
  const { t } = useI18n();
  const { token, reportUnauthenticated } = useSession();
  const queryClient = useQueryClient();
  const [command, setCommand] = useState("");
  const [running, setRunning] = useState(false);
  const [lastRunResult, setLastRunResult] = useState<WorkspaceVerifyRes | null>(
    null,
  );
  const [runError, setRunError] = useState<Problem | null>(null);

  const verifyQuery = useQuery<WorkspaceVerifyRes>({
    queryKey: ["workspace-verify", workspaceId],
    enabled: token !== null,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: ({ signal }) =>
      fetchWorkspaceVerification(
        workspaceId,
        token,
        signal,
        reportUnauthenticated,
      ),
  });

  const executeVerify = async (): Promise<void> => {
    if (running || disabled || token === null) return;
    setRunning(true);
    setRunError(null);
    try {
      const trimmed = command.trim();
      const result = await runWorkspaceVerification(
        workspaceId,
        trimmed.length > 0 ? { command: trimmed } : {},
        token,
        reportUnauthenticated,
      );
      setLastRunResult(result);
      void queryClient.invalidateQueries({
        queryKey: ["workspace-verify", workspaceId],
      });
    } catch (caught) {
      setRunError(problemFromUnknown(caught));
    } finally {
      setRunning(false);
    }
  };

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    void executeVerify();
  };

  const report = lastRunResult ?? verifyQuery.data;
  const verdictLabel =
    report === undefined
      ? null
      : resolveEnumLabel(VERIFICATION_VERDICT_MAP, report.status, t).label;

  return (
    <section
      aria-label={t("studio.workspaceVerifyHeading")}
      data-testid="workspace-verify-panel"
      className="flex flex-col gap-3 rounded-md border border-solid border-border/65 bg-card p-3 text-caption shadow-card"
    >
      <div className="flex flex-col gap-0.5">
        <strong className="font-sans text-small font-semibold text-foreground">
          {t("studio.workspaceVerifyHeading")}
        </strong>
        <span className="text-caption text-muted-foreground">
          {t("studio.workspaceVerifyHint")}
        </span>
      </div>

      <form
        onSubmit={handleSubmit}
        className="flex flex-wrap items-center gap-2"
      >
        <input
          type="text"
          aria-label={t("studio.workspaceVerifyCommandLabel")}
          placeholder={t("studio.workspaceVerifyCommandPlaceholder")}
          value={command}
          disabled={disabled || running}
          onChange={(event) => setCommand(event.target.value)}
          className="min-w-40 flex-1 rounded-md border border-solid border-border/75 bg-background px-2.5 py-1.5 font-mono text-caption text-foreground placeholder:font-sans placeholder:text-subtle focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        />
        <Button
          type="submit"
          variant="primary"
          disabled={disabled || running || token === null}
          loading={running}
          className="shrink-0"
        >
          <Icon name="shield" size={12} />
          <span>
            {running
              ? t("studio.workspaceVerifyRunning")
              : t("studio.workspaceVerifyRun")}
          </span>
        </Button>
      </form>

      {runError !== null ? (
        <ProblemCard problem={runError} onRetry={() => void executeVerify()} />
      ) : null}

      {verifyQuery.isPending ? (
        <Empty>{t("views.loading")}</Empty>
      ) : verifyQuery.isError ? (
        <ProblemCard
          problem={problemFromUnknown(verifyQuery.error)}
          onRetry={() => void verifyQuery.refetch()}
        />
      ) : report !== undefined ? (
        <div
          data-testid="workspace-verify-result"
          className="flex flex-col gap-2 rounded-sm border border-solid border-border/60 bg-surface-subtle/60 p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={verdictTone(report.status)}>{verdictLabel}</Badge>
              <Badge tone="muted">
                {t("studio.workspaceVerifyChangedFiles", {
                  count: report.changedPaths.length,
                })}
              </Badge>
              {report.exitCode !== null ? (
                <Badge tone={report.exitCode === 0 ? "leaf" : "danger"}>
                  {t("devtoolsOps.diffReview.exitCodeBadge", {
                    code: report.exitCode,
                  })}
                </Badge>
              ) : null}
            </div>
            {report.checkedAt !== null ? (
              <TimeText
                at={report.checkedAt}
                className="font-mono text-caption text-subtle tabular-nums"
              />
            ) : null}
          </div>

          {report.command !== null ? (
            <div className="flex items-center gap-1.5">
              <MonoText>{report.command}</MonoText>
            </div>
          ) : null}

          <p className="m-0 text-small leading-relaxed text-foreground">
            {report.summary}
          </p>

          {report.changedPaths.length > 0 ? (
            <ul className="m-0 flex list-none flex-wrap gap-1 p-0">
              {report.changedPaths.slice(0, 12).map((filePath) => (
                <li key={filePath}>
                  <MonoText>{filePath}</MonoText>
                </li>
              ))}
            </ul>
          ) : null}

          {report.output.trim().length > 0 ? (
            <details className="flex flex-col gap-1">
              <summary className="cursor-pointer select-none font-sans text-caption font-medium text-primary hover:underline">
                {t("studio.workspaceVerifyOutputToggle")}
              </summary>
              <pre className="arbor-thin-scroll m-0 mt-1.5 max-h-56 overflow-auto rounded-sm border border-solid border-border bg-card p-2 font-mono text-caption whitespace-pre-wrap text-foreground">
                {report.output}
              </pre>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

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
import { MarkdownContent } from "../components/MarkdownContent.js";
import { MonoText } from "../components/MonoText.js";
import { SegmentedControl } from "../components/SegmentedControl.js";
import {
  resolveEnumLabel,
  VERIFICATION_VERDICT_MAP,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { useSession } from "../session/SessionContext.js";
import type { Tone } from "../tokens.js";
import { TimeText } from "../views/shared.js";

const QUICK_VERIFY_COMMANDS = [
  "pnpm typecheck",
  "pnpm lint",
  "pnpm test",
] as const;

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

function localizeVerifySummary(
  report: WorkspaceVerifyRes,
  t: TranslateFn,
): string {
  const changedCount = Array.isArray(report.changedPaths)
    ? report.changedPaths.length
    : 0;
  const code =
    typeof report.summaryCode === "string"
      ? report.summaryCode.toLowerCase()
      : undefined;
  if (code) {
    if (code === "running") {
      return t("studio.workspaceVerifySummaryRunning");
    }
    if (
      code === "verify.none" ||
      code === "verify.not_run" ||
      code === "notrun"
    ) {
      return t("studio.workspaceVerifySummaryNone");
    }
    if (code === "verify.pass" || code === "verify.snapshot_pass") {
      return report.command !== null && report.command !== undefined
        ? t("studio.workspaceVerifySummaryCommandPass", {
            count: changedCount,
          })
        : changedCount === 0
          ? t("studio.workspaceVerifySummarySnapshotPassClean")
          : t("studio.workspaceVerifySummarySnapshotPassChanged", {
              count: changedCount,
            });
    }
    if (code === "verify.fail" || code === "verify.command_failed") {
      return t("studio.workspaceVerifySummaryCommandFail", {
        code: report.exitCode ?? -1,
      });
    }
    if (code === "verify.timeout") {
      return t("studio.workspaceVerifySummaryCommandTimeout");
    }
    if (code === "verify.sandbox_unavailable") {
      return t("studio.workspaceVerifySummarySandboxUnavailable");
    }
    if (code === "verify.concurrent_change") {
      return t("studio.workspaceVerifySummarySnapshotConcurrent");
    }
    if (code === "verify.prep_failed") {
      return t("studio.workspaceVerifySummaryPrepFailed");
    }
  }

  const raw = typeof report.summary === "string" ? report.summary.trim() : "";
  if (
    raw === "" ||
    raw === "No verification has been run for this workspace yet."
  ) {
    return t("studio.workspaceVerifySummaryNone");
  }
  if (raw.startsWith("Isolated temporary-copy snapshot check passed (clean")) {
    return t("studio.workspaceVerifySummarySnapshotPassClean");
  }
  if (raw.startsWith("Isolated temporary-copy snapshot check passed")) {
    return t("studio.workspaceVerifySummarySnapshotPassChanged", {
      count: changedCount,
    });
  }
  if (raw.startsWith("Workspace files changed concurrently")) {
    return t("studio.workspaceVerifySummarySnapshotConcurrent");
  }
  if (
    raw.includes("sandbox tuple unavailable") ||
    raw.includes("sandbox command runner is unavailable") ||
    raw.includes("sandbox verification runner unavailable")
  ) {
    return t("studio.workspaceVerifySummarySandboxUnavailable");
  }
  if (raw.startsWith("Verification command timed out")) {
    return t("studio.workspaceVerifySummaryCommandTimeout");
  }
  if (
    raw.startsWith("Verification command passed in isolated temporary copy")
  ) {
    return t("studio.workspaceVerifySummaryCommandPass", {
      count: changedCount,
    });
  }
  if (raw.startsWith("Verification command failed with exit code")) {
    return t("studio.workspaceVerifySummaryCommandFail", {
      code: report.exitCode ?? -1,
    });
  }
  if (raw.startsWith("Isolated temporary-copy preparation failed")) {
    return t("studio.workspaceVerifySummaryPrepFailed");
  }
  return raw;
}

function localizeTriggerKind(
  triggerKind: WorkspaceVerifyRes["triggerKind"],
  t: TranslateFn,
): string | null {
  switch (triggerKind) {
    case "DeliveryGate":
      return t("studio.workspaceVerifyTriggerDeliveryGate");
    case "WorkCompletion":
      return t("studio.workspaceVerifyTriggerWorkCompletion");
    case "HumanManual":
      return t("studio.workspaceVerifyTriggerHumanManual");
    default:
      return null;
  }
}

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
  const [mode, setMode] = useState<"agent" | "command">("agent");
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
    refetchInterval: (query) =>
      query.state.data?.state === "Open" ? 2_500 : false,
    queryFn: ({ signal }) =>
      fetchWorkspaceVerification(
        workspaceId,
        token,
        signal,
        reportUnauthenticated,
      ),
  });

  const executeVerify = async (commandOverride?: string): Promise<void> => {
    if (running || disabled || token === null) return;
    setRunning(true);
    setRunError(null);
    try {
      const trimmed = (commandOverride ?? command).trim();
      const effectiveMode: "agent" | "command" =
        mode === "command" || trimmed.length > 0 ? "command" : "agent";
      const result = await runWorkspaceVerification(
        workspaceId,
        effectiveMode === "command" && trimmed.length > 0
          ? { mode: "command", command: trimmed }
          : { mode: "agent", force: true },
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

  const report =
    verifyQuery.data !== undefined &&
    (lastRunResult === null ||
      verifyQuery.data.verificationId !== lastRunResult.verificationId ||
      verifyQuery.data.state === "Concluded")
      ? verifyQuery.data
      : (lastRunResult ?? verifyQuery.data);
  const isOpenRunning = report?.state === "Open";
  const reportChangedPaths = Array.isArray(report?.changedPaths)
    ? report.changedPaths
    : [];
  const reportOutput = typeof report?.output === "string" ? report.output : "";
  const reportCriteria = Array.isArray(report?.criteriaResults)
    ? report.criteriaResults
    : [];
  const reportHistory = Array.isArray(report?.history) ? report.history : [];
  const triggerLabel = localizeTriggerKind(report?.triggerKind, t);
  const verdictLabel =
    report === undefined
      ? null
      : isOpenRunning
        ? t("studio.workspaceVerifyRunning")
        : resolveEnumLabel(
            VERIFICATION_VERDICT_MAP,
            report.status ?? "Unknown",
            t,
          ).label;
  const localizedSummary =
    report === undefined ? null : localizeVerifySummary(report, t);

  const canRun =
    !disabled &&
    !running &&
    !isOpenRunning &&
    token !== null &&
    (mode === "agent" || command.trim().length > 0);

  const handleReworkFromFailures = (): void => {
    if (report === undefined) return;
    const failedLines = reportCriteria
      .filter((c) => c.verdict !== "Pass")
      .map((c) => `- [${c.verdict}] ${c.criterionId}: ${c.requirement}`);
    const excerpt =
      reportOutput.trim().length > 1500
        ? `${reportOutput.trim().slice(0, 1500)}\n...[truncated]`
        : reportOutput.trim();
    const prompt = [
      t("studio.workspaceVerifyReworkPromptPrefix", {
        id: report.verificationId ?? workspaceId,
      }),
      ...(localizedSummary !== null ? [localizedSummary] : []),
      ...(failedLines.length > 0 ? [failedLines.join("\n")] : []),
      ...(excerpt.length > 0 ? [`\`\`\`\n${excerpt}\n\`\`\``] : []),
    ].join("\n\n");
    window.dispatchEvent(
      new CustomEvent("arbor:composer-prefill", {
        detail: { workspaceId, text: prompt, append: false },
      }),
    );
  };

  return (
    <section
      aria-label={t("studio.workspaceVerifyHeading")}
      data-testid="workspace-verify-panel"
      className="flex flex-col gap-3 rounded-md border border-solid border-border/65 bg-card p-3 text-caption shadow-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="font-sans text-small font-semibold text-foreground">
          {t("studio.workspaceVerifyHeading")}
        </strong>
        <SegmentedControl<"agent" | "command">
          ariaLabel={t("studio.workspaceVerifyModeAria")}
          size="sm"
          value={mode}
          onChange={setMode}
          options={[
            { value: "agent", label: t("studio.workspaceVerifyModeAgent") },
            { value: "command", label: t("studio.workspaceVerifyModeCommand") },
          ]}
        />
      </div>

      <span className="text-caption text-muted-foreground">
        {mode === "agent"
          ? t("studio.workspaceVerifyAgentHint")
          : t("studio.workspaceVerifyCommandHint")}
      </span>

      <form onSubmit={handleSubmit} className="flex flex-col gap-2">
        {mode === "command" ? (
          <input
            type="text"
            aria-label={t("studio.workspaceVerifyCommandLabel")}
            placeholder={t("studio.workspaceVerifyCommandPlaceholder")}
            value={command}
            disabled={disabled || running}
            onChange={(event) => setCommand(event.target.value)}
            className="w-full min-w-0 rounded-md border border-solid border-border/75 bg-background px-2.5 py-1.5 font-mono text-caption text-foreground placeholder:font-sans placeholder:text-subtle focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          />
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          {mode === "command" ? (
            <fieldset
              className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
              aria-label={t("studio.workspaceVerifyQuickCommands")}
            >
              {QUICK_VERIFY_COMMANDS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={disabled || running}
                  onClick={() => setCommand(preset)}
                  className="arbor-ui-ease cursor-pointer rounded-sm border border-solid border-border/70 bg-surface-subtle/70 px-1.5 py-0.5 font-mono text-caption text-muted-foreground hover:border-border-strong hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {preset}
                </button>
              ))}
            </fieldset>
          ) : (
            <span />
          )}

          <Button
            type="submit"
            variant="primary"
            disabled={!canRun}
            loading={running}
            className="shrink-0"
          >
            <Icon name="shield" size={12} />
            <span>
              {running
                ? t("studio.workspaceVerifyRunning")
                : mode === "agent"
                  ? t("studio.workspaceVerifyRunAgent")
                  : t("studio.workspaceVerifyRunCommand")}
            </span>
          </Button>
        </div>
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
              <Badge
                tone={isOpenRunning ? "muted" : verdictTone(report.status)}
              >
                {verdictLabel}
              </Badge>
              {triggerLabel !== null ? (
                <Badge tone="muted">{triggerLabel}</Badge>
              ) : null}
              <Badge tone="muted">
                {t("studio.workspaceVerifyChangedFiles", {
                  count: reportChangedPaths.length,
                })}
              </Badge>
              {typeof report.exitCode === "number" ? (
                <Badge tone={report.exitCode === 0 ? "leaf" : "danger"}>
                  {t("devtoolsOps.diffReview.exitCodeBadge", {
                    code: report.exitCode,
                  })}
                </Badge>
              ) : null}
            </div>
            {typeof report.checkedAt === "string" &&
            report.checkedAt.length > 0 ? (
              <TimeText
                at={report.checkedAt}
                className="font-mono text-caption text-subtle tabular-nums"
              />
            ) : null}
          </div>

          {typeof report.command === "string" && report.command.length > 0 ? (
            <div className="flex items-center gap-1.5">
              <MonoText>{report.command}</MonoText>
            </div>
          ) : null}

          {localizedSummary !== null ? (
            <MarkdownContent
              content={localizedSummary}
              className="text-small leading-relaxed [&_ol]:my-1 [&_p]:my-1 [&_ul]:my-1"
            />
          ) : null}

          {reportChangedPaths.length > 0 ? (
            <ul className="m-0 flex list-none flex-wrap gap-1 p-0">
              {reportChangedPaths.slice(0, 12).map((filePath) => (
                <li key={filePath}>
                  <MonoText>{filePath}</MonoText>
                </li>
              ))}
            </ul>
          ) : null}

          {reportCriteria.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="font-sans text-caption font-medium text-muted-foreground">
                {t("studio.workspaceVerifyCriteriaHeading")}
              </span>
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {reportCriteria.map((criterion) => (
                  <li
                    key={criterion.criterionId}
                    className="flex items-start gap-1.5 rounded-sm bg-card/70 px-2 py-1 text-caption"
                  >
                    <Badge tone={verdictTone(criterion.verdict)}>
                      {
                        resolveEnumLabel(
                          VERIFICATION_VERDICT_MAP,
                          criterion.verdict,
                          t,
                        ).label
                      }
                    </Badge>
                    <span className="min-w-0 flex-1 text-foreground">
                      {criterion.requirement}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {!disabled && !isOpenRunning && report.status === "Fail" ? (
            <div className="flex justify-end">
              <Button
                type="button"
                variant="secondary"
                onClick={handleReworkFromFailures}
              >
                <Icon name="refresh" size={11} />
                <span>{t("studio.workspaceVerifyReworkCta")}</span>
              </Button>
            </div>
          ) : null}

          {reportOutput.trim().length > 0 ? (
            <details className="flex flex-col gap-1">
              <summary className="cursor-pointer select-none font-sans text-caption font-medium text-primary hover:underline">
                {t("studio.workspaceVerifyOutputToggle")}
              </summary>
              <pre className="arbor-thin-scroll m-0 mt-1.5 max-h-56 overflow-auto rounded-sm border border-solid border-border bg-card p-2 font-mono text-caption whitespace-pre-wrap text-foreground">
                {reportOutput}
              </pre>
            </details>
          ) : null}

          {reportHistory.length > 1 ? (
            <details className="flex flex-col gap-1">
              <summary className="cursor-pointer select-none font-sans text-caption font-medium text-muted-foreground hover:text-foreground">
                {t("studio.workspaceVerifyHistoryHeading", {
                  count: reportHistory.length,
                })}
              </summary>
              <ul className="m-0 mt-1 flex list-none flex-col gap-1 p-0">
                {reportHistory.map((item) => (
                  <li
                    key={item.verificationId}
                    className="flex flex-wrap items-center justify-between gap-1.5 rounded-sm bg-card/60 px-2 py-1 text-caption"
                  >
                    <div className="flex items-center gap-1.5">
                      <Badge
                        tone={
                          item.state === "Open"
                            ? "muted"
                            : verdictTone(item.verdict ?? "Unknown")
                        }
                      >
                        {item.state === "Open"
                          ? t("studio.workspaceVerifyRunning")
                          : resolveEnumLabel(
                              VERIFICATION_VERDICT_MAP,
                              item.verdict ?? "Unknown",
                              t,
                            ).label}
                      </Badge>
                      <span className="text-muted-foreground">
                        {localizeTriggerKind(item.triggerKind, t) ??
                          item.triggerKind}
                      </span>
                    </div>
                    {item.updatedAt.length > 0 ? (
                      <TimeText
                        at={item.updatedAt}
                        className="font-mono text-caption text-subtle tabular-nums"
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

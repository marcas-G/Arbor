/**
 * F3.2 — Multi-File Diff & Independent Verifier Co-Located Review Panel.
 *
 * Mounted in `WorkPage.tsx` and `AcceptWorkOutcomeForm.tsx` so human acceptance
 * reviews both the changed file tree / Unified-Split syntax-highlighted diff
 * AND what Independent Verification actually executed (criteria, test commands,
 * exit codes, evidence refs, and log excerpt).
 */
import type {
  Problem,
  VerificationRes,
  WorkDetailRes,
  WorkDiffRes,
} from "@arbor/api-contracts";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { type ReactNode, useContext, useMemo, useState } from "react";
import { fetchWorkspaceDiff } from "../api/workspaceDiffVerify.js";
import { Badge } from "../components/Badge.js";
import { Card } from "../components/Card.js";
import { Empty } from "../components/Empty.js";
import { MonoText } from "../components/MonoText.js";
import { SegmentedControl } from "../components/SegmentedControl.js";
import {
  resolveEnumLabel,
  VERIFICATION_VERDICT_MAP,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { SessionContext } from "../session/SessionContext.js";
import { statusTone, type Tone } from "../tokens.js";
import { DiffFileViewer } from "./DiffFileViewer.js";
import {
  computeDiffFiles,
  type DiffFileStatus,
  type DiffViewMode,
  extractProjectedDiffFiles,
  extractProjectedVerifierSummary,
  type ProjectedChangedFile,
  type ProjectedCommandRun,
  type ProjectedVerifierSummary,
} from "./diffModel.js";
import {
  type DiffCommentTarget,
  InlineDiffCommentsPanel,
} from "./InlineDiffCommentsPanel.js";
import { MergeStagingPanel } from "./MergeStagingPanel.js";
import { EnumBadge } from "./shared.js";
import { VerificationView } from "./VerificationView.js";

export type {
  DiffFileStatus,
  DiffViewMode,
  ProjectedChangedFile,
  ProjectedCommandRun,
  ProjectedVerifierSummary,
};

const statusBadgeMeta = (
  status: DiffFileStatus,
  t: TranslateFn,
): { readonly label: string; readonly tone: Tone } => {
  switch (status) {
    case "Added":
      return { label: t("devtoolsOps.diffReview.statusAdded"), tone: "leaf" };
    case "Deleted":
      return {
        label: t("devtoolsOps.diffReview.statusDeleted"),
        tone: "danger",
      };
    case "Renamed":
      return {
        label: t("devtoolsOps.diffReview.statusRenamed"),
        tone: "attention",
      };
    default:
      return { label: t("devtoolsOps.diffReview.statusModified"), tone: "sky" };
  }
};

function VerifierExecutionDetails({
  summary,
  compact = false,
}: {
  readonly summary: ProjectedVerifierSummary | null;
  readonly compact?: boolean | undefined;
}) {
  const { t } = useI18n();
  if (summary === null) {
    return compact ? null : (
      <p className="m-0 text-caption text-muted-foreground">
        {t("devtoolsOps.diffReview.noExecutedCommands")}
      </p>
    );
  }
  const combinedLog =
    summary.logExcerpt ??
    summary.commands
      .map((cmd) => cmd.logExcerpt)
      .filter((item): item is string => typeof item === "string")
      .join("\n\n");
  if (compact && summary.commands.length === 0 && combinedLog.trim() === "") {
    return null;
  }

  return (
    <div className="flex flex-col gap-ui-2 border-t border-solid border-border pt-ui-2">
      <span className="font-sans text-caption font-semibold text-muted-foreground">
        {t("devtoolsOps.diffReview.executedCommandsLabel")}
      </span>
      {summary.commands.length === 0 ? (
        <p className="m-0 text-caption text-muted-foreground">
          {t("devtoolsOps.diffReview.noExecutedCommands")}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-ui-2 p-0">
          {summary.commands.map((cmd, idx) => (
            <li
              key={`${String(idx)}-${cmd.command}`}
              className="flex flex-col gap-ui-1 rounded-sm border border-solid border-border bg-surface-subtle p-ui-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <MonoText>{cmd.command}</MonoText>
                <div className="flex items-center gap-1.5">
                  {cmd.durationMs === undefined ? null : (
                    <span className="font-mono text-caption tabular-nums text-muted-foreground">
                      {t("devtoolsOps.diffReview.durationMs", {
                        ms: cmd.durationMs,
                      })}
                    </span>
                  )}
                  <Badge
                    tone={
                      cmd.exitCode === 0
                        ? "leaf"
                        : cmd.exitCode === null
                          ? "muted"
                          : "danger"
                    }
                  >
                    {cmd.exitCode === null
                      ? t("devtoolsOps.diffReview.exitCodeUnknown")
                      : t("devtoolsOps.diffReview.exitCodeBadge", {
                          code: cmd.exitCode,
                        })}
                  </Badge>
                </div>
              </div>
              {cmd.cwd === undefined ? null : (
                <span className="text-caption text-muted-foreground">
                  {t("devtoolsOps.diffReview.workingDirLabel", {
                    cwd: cmd.cwd,
                  })}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {combinedLog.trim().length > 0 ? (
        <details className="flex flex-col gap-ui-1">
          <summary className="min-h-6 cursor-pointer rounded-xs py-1 font-sans text-small font-semibold text-primary focus-visible:outline-2 focus-visible:outline-ring">
            {t("devtoolsOps.diffReview.logExcerptSummary")}
          </summary>
          <pre className="m-0 max-h-64 overflow-auto rounded-sm border border-solid border-border bg-surface-subtle p-ui-2 font-mono text-caption text-foreground">
            {combinedLog}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

export interface WorkDiffReviewPanelProps {
  readonly workspaceId?: string | undefined;
  readonly work?: WorkDetailRes | undefined;
  readonly verification?: VerificationRes | undefined;
  readonly verificationPending?: boolean | undefined;
  readonly verificationError?: Problem | null | undefined;
  readonly onRetryVerification?: (() => void) | undefined;
  readonly diffFiles?: ReadonlyArray<ProjectedChangedFile> | undefined;
  readonly verifierSummary?: ProjectedVerifierSummary | undefined;
  readonly compact?: boolean | undefined;
  readonly hideVerifierColumn?: boolean | undefined;
  readonly onSendToChat?:
    | ((formattedGuidance: string) => Promise<boolean> | boolean | undefined)
    | undefined;
  readonly sendingToChat?: boolean | undefined;
  readonly sentNotice?: string | null | undefined;
  readonly sendFeedback?: ReactNode | undefined;
}

async function fetchWorkDiffFiles(
  workId: string,
  token: string | null,
  signal?: AbortSignal,
  onUnauthenticated?: (problem: Problem) => void,
): Promise<ReadonlyArray<ProjectedChangedFile>> {
  const response = await fetch(
    `/api/v1/works/${encodeURIComponent(workId)}/${"diff"}`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  let parsed: {
    readonly ok?: boolean;
    readonly problem?: Problem;
    readonly body?: WorkDiffRes;
  } | null = null;
  try {
    parsed = (await response.json()) as {
      readonly ok?: boolean;
      readonly problem?: Problem;
      readonly body?: WorkDiffRes;
    };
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
  if (
    !response.ok ||
    parsed?.ok !== true ||
    !Array.isArray(parsed.body?.files)
  ) {
    const errorProblem: Problem = parsed?.problem ?? {
      code: `work-diff/http-${response.status}`,
      category: "unavailable",
      message: `work-diff/http-${response.status}`,
      correlationId: null,
      retryDisposition: "retryable",
      safeDetails: { status: response.status },
    };
    throw errorProblem;
  }
  return parsed.body.files.map((entry) => ({
    path: entry.path,
    ...(entry.previousPath !== undefined
      ? { oldPath: entry.previousPath }
      : {}),
    status: entry.status,
    ...(entry.unifiedDiff.length > 0 ? { patch: entry.unifiedDiff } : {}),
  }));
}

const problemFromUnknown = (error: unknown): Problem => {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    "category" in error &&
    "retryDisposition" in error
  ) {
    return error as Problem;
  }
  return {
    code: "work-diff/load-failed",
    category: "unavailable",
    message: error instanceof Error ? error.message : "work-diff/load-failed",
    correlationId: null,
    retryDisposition: "retryable",
    safeDetails: {},
  };
};

function WorkDiffQueryLoader({
  workId,
  revision,
  token,
  onUnauthenticated,
  children,
}: {
  readonly workId: string;
  readonly revision: number;
  readonly token: string | null;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly children: (state: {
    readonly files: ReadonlyArray<ProjectedChangedFile>;
    readonly pending: boolean;
    readonly error: Problem | null;
    readonly onRetry: () => void;
  }) => React.ReactNode;
}) {
  const diffQuery = useQuery({
    queryKey: ["work-diff", workId, revision],
    enabled: token !== null,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
      fetchWorkDiffFiles(workId, token, signal, onUnauthenticated),
  });
  return (
    <>
      {children({
        files: diffQuery.data ?? [],
        pending: diffQuery.isPending,
        error: diffQuery.isError ? problemFromUnknown(diffQuery.error) : null,
        onRetry: () => {
          void diffQuery.refetch();
        },
      })}
    </>
  );
}

function WorkspaceDiffQueryLoader({
  workspaceId,
  token,
  onUnauthenticated,
  children,
}: {
  readonly workspaceId: string;
  readonly token: string | null;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly children: (state: {
    readonly files: ReadonlyArray<ProjectedChangedFile>;
    readonly pending: boolean;
    readonly error: Problem | null;
    readonly onRetry: () => void;
  }) => React.ReactNode;
}) {
  const diffQuery = useQuery({
    queryKey: ["workspace-diff", workspaceId],
    enabled: token !== null,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
      fetchWorkspaceDiff(workspaceId, token, signal, onUnauthenticated).then(
        (res): ReadonlyArray<ProjectedChangedFile> =>
          res.files.map((entry) => ({
            path: entry.path,
            ...(entry.previousPath !== undefined
              ? { oldPath: entry.previousPath }
              : {}),
            status: entry.status,
            ...(entry.unifiedDiff.length > 0
              ? { patch: entry.unifiedDiff }
              : {}),
          })),
      ),
  });
  return (
    <>
      {children({
        files: diffQuery.data ?? [],
        pending: diffQuery.isPending,
        error: diffQuery.isError ? problemFromUnknown(diffQuery.error) : null,
        onRetry: () => {
          void diffQuery.refetch();
        },
      })}
    </>
  );
}

function WorkDiffReviewContent({
  workspaceId,
  work,
  verification,
  verificationPending = false,
  verificationError = null,
  onRetryVerification,
  resolvedRawFiles,
  diffPending = false,
  diffError = null,
  onRetryDiff,
  verifierSummary,
  compact = false,
  hideVerifierColumn = false,
  onSendToChat,
  sendingToChat = false,
  sentNotice,
  sendFeedback,
}: WorkDiffReviewPanelProps & {
  readonly resolvedRawFiles: ReadonlyArray<ProjectedChangedFile>;
  readonly diffPending?: boolean | undefined;
  readonly diffError?: Problem | null | undefined;
  readonly onRetryDiff?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<DiffViewMode>("unified");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [commentTarget, setCommentTarget] = useState<DiffCommentTarget | null>(
    null,
  );

  const computedFiles = useMemo(
    () => computeDiffFiles(resolvedRawFiles),
    [resolvedRawFiles],
  );
  const resolvedVerifierSummary = useMemo(
    () =>
      verifierSummary ?? extractProjectedVerifierSummary(verification, work),
    [verifierSummary, verification, work],
  );

  const activeFile =
    computedFiles.find((item) => item.path === selectedPath) ??
    computedFiles[0] ??
    null;

  const totalAdded = computedFiles.reduce((sum, f) => sum + f.addedLines, 0);
  const totalRemoved = computedFiles.reduce(
    (sum, f) => sum + f.removedLines,
    0,
  );

  const compactVerdict =
    verification?.verdict == null
      ? null
      : resolveEnumLabel(VERIFICATION_VERDICT_MAP, verification.verdict, t);

  const diffColumn = (
    <div className="flex min-w-0 flex-col gap-ui-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="font-sans text-small font-semibold text-foreground">
            {t("devtoolsOps.diffReview.changedFilesHeading")}
          </strong>
          {computedFiles.length > 0 ? (
            <span className="font-mono text-caption tabular-nums text-muted-foreground">
              {t("devtoolsOps.diffReview.filesSummary", {
                count: computedFiles.length,
                added: totalAdded,
                removed: totalRemoved,
              })}
            </span>
          ) : null}
        </div>
        {computedFiles.length > 0 ? (
          <SegmentedControl
            ariaLabel={t("devtoolsOps.diffReview.modeGroupAria")}
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              {
                value: "unified",
                label: t("devtoolsOps.diffReview.modeUnified"),
              },
              {
                value: "split",
                label: t("devtoolsOps.diffReview.modeSplit"),
              },
            ]}
          />
        ) : null}
      </div>

      {diffPending && computedFiles.length === 0 ? (
        <Empty>{t("views.loading")}</Empty>
      ) : diffError !== null &&
        diffError !== undefined &&
        computedFiles.length === 0 ? (
        <ProblemCard problem={diffError} onRetry={onRetryDiff} />
      ) : computedFiles.length === 0 ? (
        <Empty>{t("devtoolsOps.diffReview.noProjectedDiff")}</Empty>
      ) : (
        <div
          className={cn(
            "grid gap-ui-3",
            compact
              ? "grid-cols-1"
              : "grid-cols-[minmax(13rem,17rem)_minmax(0,1fr)] max-[64rem]:grid-cols-1",
          )}
        >
          {compact && computedFiles.length <= 1 ? null : (
            <nav
              aria-label={t("devtoolsOps.diffReview.changedFilesNavAria")}
              className={cn(
                "flex flex-col gap-ui-1 rounded-md border border-solid border-border",
                compact
                  ? "bg-card p-1.5 shadow-card"
                  : "bg-surface-subtle p-ui-2",
              )}
            >
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {computedFiles.map((file) => {
                  const badge = statusBadgeMeta(file.status, t);
                  const isSelected = activeFile?.path === file.path;
                  return (
                    <li key={file.path}>
                      <button
                        type="button"
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => setSelectedPath(file.path)}
                        className={cn(
                          "w-full cursor-pointer rounded-sm border border-solid text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                          compact
                            ? "flex min-h-8 items-center justify-between gap-2 px-2 py-1"
                            : "flex min-h-[var(--arbor-row-height)] flex-col gap-1 px-ui-2 py-ui-1",
                          isSelected
                            ? "border-primary/45 bg-accent text-foreground"
                            : "border-transparent bg-transparent text-foreground hover:border-border hover:bg-surface-subtle",
                        )}
                      >
                        {compact ? (
                          <>
                            <span className="flex min-w-0 items-center gap-1.5">
                              <Badge tone={badge.tone}>{badge.label}</Badge>
                              <span className="truncate font-mono text-caption font-medium">
                                {file.path}
                              </span>
                            </span>
                            <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-caption tabular-nums">
                              <span className="text-accent-foreground">
                                +{file.addedLines}
                              </span>
                              <span className="text-destructive">
                                -{file.removedLines}
                              </span>
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="truncate font-mono text-caption font-medium">
                              {file.path}
                            </span>
                            <span className="flex flex-wrap items-center justify-between gap-1">
                              <Badge tone={badge.tone}>{badge.label}</Badge>
                              <span className="inline-flex items-center gap-1.5 font-mono text-caption tabular-nums">
                                <span className="text-accent-foreground">
                                  +{file.addedLines}
                                </span>
                                <span className="text-destructive">
                                  -{file.removedLines}
                                </span>
                              </span>
                            </span>
                          </>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </nav>
          )}

          {activeFile === null ? null : (
            <DiffFileViewer
              file={activeFile}
              mode={mode}
              onSelectLineForComment={(filePath, lineNumber) =>
                setCommentTarget((prev) => ({
                  filePath,
                  lineNumber,
                  nonce: (prev?.nonce ?? 0) + 1,
                }))
              }
            />
          )}
        </div>
      )}
    </div>
  );

  const verifierColumn = (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-ui-3",
        compact
          ? "border-0 border-t border-solid border-border/60 pt-3"
          : "border-0 border-l border-solid border-border/60 pl-ui-4 max-[80rem]:border-t max-[80rem]:border-l-0 max-[80rem]:pt-ui-3 max-[80rem]:pl-0",
      )}
    >
      <strong className="font-sans text-small font-semibold text-foreground">
        {t("devtoolsOps.diffReview.verifierCardTitle")}
      </strong>
      {verificationPending ? (
        <Empty>{t("views.loading")}</Empty>
      ) : verificationError !== null && verificationError !== undefined ? (
        <ProblemCard
          problem={verificationError}
          onRetry={onRetryVerification}
        />
      ) : verification === undefined ? (
        <Empty>{t("devtoolsOps.diffReview.verifierNoData")}</Empty>
      ) : compact ? (
        <div className="flex flex-col gap-ui-2">
          <div className="flex flex-wrap items-center gap-ui-2">
            <span className="text-caption text-muted-foreground">
              {t("views.verification.overallResult")}
            </span>
            {compactVerdict === null ? (
              <Badge tone="attention">
                {t("views.verification.noConclusion")}
              </Badge>
            ) : (
              <EnumBadge
                label={compactVerdict.label}
                raw={compactVerdict.raw}
                known={compactVerdict.known}
                tone={
                  compactVerdict.known
                    ? statusTone(compactVerdict.raw)
                    : "muted"
                }
              />
            )}
          </div>
          <VerifierExecutionDetails summary={resolvedVerifierSummary} compact />
        </div>
      ) : (
        <>
          <VerificationView view={verification} />
          <VerifierExecutionDetails summary={resolvedVerifierSummary} />
        </>
      )}
    </div>
  );

  const gridContent = (
    <div className="flex flex-col gap-ui-3">
      <div
        className={cn(
          "grid gap-ui-4",
          compact || hideVerifierColumn
            ? "grid-cols-1"
            : "grid-cols-[minmax(0,1.65fr)_minmax(18rem,1fr)] max-[80rem]:grid-cols-1",
        )}
      >
        {diffColumn}
        {hideVerifierColumn ? null : verifierColumn}
      </div>
      {workspaceId === undefined &&
        work?.lifecycle === "Open" &&
        verification?.acceptance === null && (
          <MergeStagingPanel workspaceId={work.workspaceId} />
        )}
      <InlineDiffCommentsPanel
        filePaths={computedFiles.map((file) => file.path)}
        selectedTarget={commentTarget}
        canSendToChat={onSendToChat !== undefined}
        sendingToChat={sendingToChat}
        sentNotice={sentNotice}
        sendFeedback={sendFeedback}
        onSendToChat={onSendToChat}
      />
    </div>
  );

  if (compact) {
    return (
      <section
        aria-label={t("devtoolsOps.diffReview.sectionTitle")}
        className="flex flex-col gap-ui-3"
      >
        {gridContent}
      </section>
    );
  }

  return (
    <Card title={t("devtoolsOps.diffReview.sectionTitle")}>{gridContent}</Card>
  );
}

export function WorkDiffReviewPanel(props: WorkDiffReviewPanelProps) {
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const projectedFiles = useMemo(
    () =>
      props.diffFiles ??
      extractProjectedDiffFiles(props.work, props.verification),
    [props.diffFiles, props.work, props.verification],
  );

  if (
    props.diffFiles === undefined &&
    projectedFiles.length === 0 &&
    session !== null &&
    queryClient !== undefined
  ) {
    if (props.workspaceId !== undefined) {
      return (
        <WorkspaceDiffQueryLoader
          workspaceId={props.workspaceId}
          token={session.token}
          onUnauthenticated={session.reportUnauthenticated}
        >
          {({ files, pending, error, onRetry }) => (
            <WorkDiffReviewContent
              {...props}
              resolvedRawFiles={files}
              diffPending={pending}
              diffError={error}
              onRetryDiff={onRetry}
            />
          )}
        </WorkspaceDiffQueryLoader>
      );
    }
    if (props.work?.workId !== undefined) {
      return (
        <WorkDiffQueryLoader
          workId={props.work.workId}
          revision={props.work.revision}
          token={session.token}
          onUnauthenticated={session.reportUnauthenticated}
        >
          {({ files, pending, error, onRetry }) => (
            <WorkDiffReviewContent
              {...props}
              resolvedRawFiles={files}
              diffPending={pending}
              diffError={error}
              onRetryDiff={onRetry}
            />
          )}
        </WorkDiffQueryLoader>
      );
    }
  }

  return <WorkDiffReviewContent {...props} resolvedRawFiles={projectedFiles} />;
}

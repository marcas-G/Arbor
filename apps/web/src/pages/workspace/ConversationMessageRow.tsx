import type { ConversationResponseStatus } from "@arbor/api-contracts";
import { useEffect, useRef, useState } from "react";
import {
  readBootModelName,
  requestModelSetupDialog,
} from "../../api/modelConfigurationEvents.js";
import { navigate, navigateToStudio, parseRoute } from "../../api/router.js";
import { FormFeedback } from "../../commands/forms/FormFeedback.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { ArborLogo } from "../../components/ArborLogo.js";
import { Badge } from "../../components/Badge.js";
import { Icon } from "../../components/Icon.js";
import { MarkdownContent } from "../../components/MarkdownContent.js";
import { InlineToolActivityCard } from "../../conversation/InlineToolActivityCard.js";
import type { ConversationMessage } from "../../conversation/useConversation.js";
import { useConversationProgress } from "../../conversation/useConversationProgress.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { useStudio } from "../../studio/StudioContext.js";
import { TimeText } from "../../views/shared.js";
import { HumanTurnCard } from "./HumanTurnCard.js";

function useEnterChildWorkspace(
  projectId: string | undefined,
): ((childWorkspaceId: string) => void) | undefined {
  const studio = useStudio();
  if (!studio.hasProvider && projectId === undefined) {
    return undefined;
  }
  return (childWorkspaceId: string): void => {
    const currentRoute =
      typeof window !== "undefined"
        ? parseRoute(window.location.pathname)
        : null;
    const resolvedProjectId = projectId ?? currentRoute?.projectId;
    if (
      currentRoute !== null &&
      currentRoute.name !== "workbench" &&
      resolvedProjectId !== undefined
    ) {
      if (studio.hasProvider) {
        studio.setInspectedWorkspaceId(childWorkspaceId);
        studio.setStreamWorkspaceId(childWorkspaceId);
        studio.setStudioMode("stream");
      }
      navigateToStudio(resolvedProjectId, {
        stream: childWorkspaceId,
        mode: "stream",
      });
      return;
    }
    if (studio.hasProvider) {
      studio.setInspectedWorkspaceId(childWorkspaceId);
      studio.setStreamWorkspaceId(childWorkspaceId);
      if (studio.studioMode !== "stream" && studio.studioMode !== "split") {
        studio.setStudioMode("stream");
      }
    } else if (resolvedProjectId !== undefined) {
      navigateToStudio(resolvedProjectId, {
        stream: childWorkspaceId,
        mode: "stream",
      });
    }
  };
}

/** The browser displays one server-authoritative longitudinal engineering timeline. */
export function MessageRow({
  projectId,
  message,
  workspaceId,
  canInteract,
}: {
  readonly projectId?: string | undefined;
  readonly message: ConversationMessage;
  readonly workspaceId: string;
  readonly canInteract: boolean;
}) {
  const { t } = useI18n();
  const studio = useStudio();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const copyTextToClipboard = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
      }, 1600);
    } catch {
      // Clipboard may be unavailable in non-secure contexts
    }
  };

  const enterChildWorkspace = useEnterChildWorkspace(projectId);

  if (message.role === "human") {
    return (
      <HumanTurnCard
        message={message}
        workspaceId={workspaceId}
        canInteract={canInteract}
        copied={copied}
        onCopy={(text) => void copyTextToClipboard(text)}
      />
    );
  }

  const quoteExcerpt = (): void => {
    const firstNonEmpty =
      message.body
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? message.body.trim();
    const snippet =
      firstNonEmpty.length > 140
        ? `${firstNonEmpty.slice(0, 140)}…`
        : firstNonEmpty;
    window.dispatchEvent(
      new CustomEvent("arbor:composer-prefill", {
        detail: {
          workspaceId,
          text: `> ${snippet}\n\n`,
          append: true,
        },
      }),
    );
  };

  const openVerificationInspector = (): void => {
    window.dispatchEvent(
      new CustomEvent("arbor:inspector-tab", {
        detail: { workspaceId, tab: "verify" },
      }),
    );
    const currentRoute =
      typeof window !== "undefined"
        ? parseRoute(window.location.pathname)
        : null;
    if (currentRoute !== null && currentRoute.name !== "workbench") {
      navigate({
        name: "workspace",
        projectId: projectId ?? currentRoute.projectId,
        workspaceId,
        tab: "verification",
      });
      return;
    }
    studio.setInspectedWorkspaceId(workspaceId);
    studio.setInspectorTab("verify");
    if (studio.studioMode === "inbox") {
      studio.setStudioMode("stream");
    }
    studio.setInspectorOpen(true);
  };

  return (
    <article
      className="group/turn my-5 flex w-full min-w-0 flex-col gap-2.5 px-0.5 text-foreground"
      data-phase="authoritative"
    >
      <header className="flex flex-wrap items-center gap-2 font-sans text-small">
        <span className="inline-flex items-center gap-2 font-semibold text-muted-foreground">
          <span
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-foreground text-background"
            aria-hidden="true"
          >
            <ArborLogo size={12} />
          </span>
          {t("views.transcript.arbor")}
        </span>
        {message.verificationVerdict !== undefined ? (
          <button
            type="button"
            data-testid="delivery-verification-badge"
            onClick={openVerificationInspector}
            className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Badge
              tone={
                message.verificationVerdict === "Pass"
                  ? "leaf"
                  : message.verificationVerdict === "Fail"
                    ? "danger"
                    : "muted"
              }
            >
              <Icon name="shield" size={10} />
              <span>
                {message.verificationVerdict === "Pass"
                  ? t("studio.deliveryVerifyPass")
                  : message.verificationVerdict === "Fail"
                    ? t("studio.deliveryVerifyFail")
                    : t("studio.deliveryVerifyUnknown")}
              </span>
            </Badge>
          </button>
        ) : null}
        {(message.verificationReworkCount ?? 0) > 0 ? (
          <Badge tone="muted">
            {t("studio.deliveryVerifyReworkRound", {
              count: message.verificationReworkCount ?? 0,
            })}
          </Badge>
        ) : null}
        <TimeText
          at={message.occurredAt}
          className="font-mono text-caption text-subtle tabular-nums opacity-0 transition-opacity group-hover/turn:opacity-100 group-focus-within/turn:opacity-100"
        />
      </header>
      {message.trace !== undefined ? (
        <InlineToolActivityCard
          reasoningSummaries={
            message.trace.reasoningText ? [message.trace.reasoningText] : []
          }
          toolEvents={message.trace.toolCalls}
          steps={message.trace.steps}
          hasReasoning={message.trace.hasReasoning}
          reasoningDurationMs={message.trace.reasoningDurationMs}
          onEnterChildWorkspace={enterChildWorkspace}
        />
      ) : null}
      <div className="min-w-0 pl-0.5 wrap-break-word">
        <MarkdownContent content={message.body} />
      </div>
      <footer className="-mt-1 flex items-center gap-1.5 pl-0.5 opacity-0 transition-opacity group-hover/turn:opacity-100 group-focus-within/turn:opacity-100">
        <button
          type="button"
          title={copied ? t("studio.msgCopied") : t("studio.msgCopy")}
          aria-label={copied ? t("studio.msgCopied") : t("studio.msgCopy")}
          onClick={() => void copyTextToClipboard(message.body)}
          className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 font-sans text-caption text-subtle hover:bg-surface-subtle hover:text-foreground"
        >
          <Icon name={copied ? "check" : "copy"} size={11} />
          <span>{copied ? t("studio.msgCopied") : t("studio.msgCopy")}</span>
        </button>
        {canInteract ? (
          <button
            type="button"
            title={t("studio.msgQuoteReply")}
            aria-label={t("studio.msgQuoteReply")}
            onClick={quoteExcerpt}
            className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 font-sans text-caption text-subtle hover:bg-surface-subtle hover:text-foreground"
          >
            <Icon name="quote" size={11} />
            <span>{t("studio.msgQuoteReply")}</span>
          </button>
        ) : null}
      </footer>
    </article>
  );
}

const GENERIC_MODEL_SLOT_LABELS: Readonly<Record<string, string>> = {
  "model-openai": "OpenAI Compatible",
  "model-openai-responses": "OpenAI Responses",
  "model-anthropic": "Anthropic",
  "model-gemini": "Google Gemini",
};

function formatDiagnosticModelName(modelRef: string): string {
  if (Object.hasOwn(GENERIC_MODEL_SLOT_LABELS, modelRef)) {
    return (
      readBootModelName() ?? GENERIC_MODEL_SLOT_LABELS[modelRef] ?? modelRef
    );
  }
  return modelRef;
}

function formatTimeoutPhaseCode(
  timeoutPhase: string | undefined,
  t: ReturnType<typeof useI18n>["t"],
): string | undefined {
  if (timeoutPhase === undefined) return undefined;
  switch (timeoutPhase) {
    case "ConnectTimeout":
      return t("studio.timeoutConnect");
    case "FirstEventTimeout":
      return t("studio.timeoutFirstByte");
    case "StreamIdleTimeout":
      return t("studio.timeoutStreamIdle");
    case "TurnDeadline":
      return t("studio.timeoutTurnDeadline");
    default:
      return undefined;
  }
}

function formatShortRetryTime(iso: string, locale: string): string | null {
  const millis = Date.parse(iso);
  if (!Number.isFinite(millis)) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date(millis));
  } catch {
    return new Date(millis).toISOString().slice(11, 19);
  }
}

function deriveResponseFailurePresentation(
  status: Exclude<
    ConversationResponseStatus,
    { readonly state: "Answered" | "Running" | "Queued" }
  >,
  t: ReturnType<typeof useI18n>["t"],
  locale: string,
): {
  readonly summary: string;
  readonly isRetryScheduled: boolean;
  readonly needsModelSettings: boolean;
  readonly detailItems: ReadonlyArray<string>;
} {
  if (status.state === "Cancelled") {
    return {
      summary:
        status.reason === "ProjectClosed"
          ? t("studio.responseErrProjectClosed")
          : t("studio.responseErrStopped"),
      isRetryScheduled: false,
      needsModelSettings: false,
      detailItems: [],
    };
  }

  const diag = status.diagnostic;
  const effectiveSafeDiag = diag?.safeDiagnostic ?? status.safeDiagnostic;
  const code = (effectiveSafeDiag ?? "").toLowerCase();
  const kind = diag?.providerErrorKind;
  const httpStatus = diag?.httpStatus;
  const timeoutPhase = diag?.timeoutPhase;

  let baseSummary: string;
  let needsModelSettings = false;

  if (status.state === "RetryScheduled") {
    const retryReasonLower = status.safeReason.toLowerCase();
    const isRateLimit =
      kind === "RateLimited" ||
      code.includes("rate_limit") ||
      retryReasonLower.includes("rate_limit") ||
      httpStatus === 429;
    baseSummary = isRateLimit
      ? t("studio.responseErrRetryRateLimit")
      : t("studio.responseErrRetryScheduled");
  } else if (
    kind === "AuthenticationFailed" ||
    status.reason === "AuthenticationFailed" ||
    code.includes("api_key") ||
    code.includes("authentication") ||
    httpStatus === 401
  ) {
    baseSummary = t("studio.responseErrAuth");
    needsModelSettings = true;
  } else if (
    kind === "AuthorizationFailed" ||
    code.includes("permission") ||
    httpStatus === 403
  ) {
    baseSummary = t("studio.responseErrForbidden");
    needsModelSettings = true;
  } else if (kind === "QuotaExceeded" || code.includes("quota")) {
    baseSummary = t("studio.responseErrQuota");
    needsModelSettings = true;
  } else if (
    kind === "RateLimited" ||
    code.includes("rate_limit") ||
    httpStatus === 429
  ) {
    baseSummary = t("studio.responseErrRateLimit");
  } else if (
    kind === "ContextLimitExceeded" ||
    status.reason === "ContextBlocked" ||
    code.includes("context_")
  ) {
    baseSummary = t("studio.responseErrContextLimit");
  } else if (
    code === "model_not_found" ||
    code === "not_found" ||
    code === "not_found_error" ||
    httpStatus === 404
  ) {
    baseSummary = t("studio.responseErrModelNotFound");
    needsModelSettings = true;
  } else if (
    kind === "RequestRejected" ||
    status.reason === "RequestRejected" ||
    httpStatus === 400 ||
    httpStatus === 413 ||
    httpStatus === 422
  ) {
    baseSummary = t("studio.responseErrRequestRejected");
  } else if (
    kind === "TransportFailed" ||
    /^(econn|enotfound|ehostunreach|enetunreach|eai_again|err_tls|cert_|fetch-transport)/i.test(
      code,
    )
  ) {
    baseSummary = t("studio.responseErrTransport");
  } else if (
    kind === "StreamInterrupted" ||
    code.includes("stream_interrupted")
  ) {
    baseSummary = t("studio.responseErrStreamInterrupted");
  } else if (timeoutPhase !== undefined || code === "etimedout") {
    baseSummary = t("studio.responseErrTimeout");
  } else if (
    kind === "ProtocolViolation" ||
    status.reason === "DeterministicModelFailure"
  ) {
    baseSummary = t("studio.responseErrInvalidOutput");
  } else if (status.reason === "ReconciliationRequired") {
    baseSummary = t("studio.responseErrReconcile");
  } else if (
    kind === "ProviderUnavailable" ||
    status.reason === "RetryBudgetExhausted" ||
    (httpStatus !== undefined && httpStatus >= 500)
  ) {
    baseSummary = t("studio.responseErrUnavailable");
  } else {
    baseSummary = t("studio.responseErrGeneric");
  }

  const summary =
    httpStatus !== undefined
      ? `${baseSummary} (HTTP ${httpStatus})`
      : baseSummary;

  const detailItems: string[] = [];
  if (diag?.modelRef) {
    detailItems.push(
      t("studio.responseDiagModel", {
        model: formatDiagnosticModelName(diag.modelRef),
      }),
    );
  }
  if (httpStatus !== undefined) {
    detailItems.push(`HTTP ${httpStatus}`);
  }
  const redundantHttpCode =
    (httpStatus !== undefined && code === `http-${httpStatus}`) ||
    code === "server_error" ||
    code === "api_error";
  const rawCauseCode =
    effectiveSafeDiag && !redundantHttpCode
      ? effectiveSafeDiag
      : (formatTimeoutPhaseCode(timeoutPhase, t) ??
        (status.state === "RetryScheduled" &&
        status.safeReason.length > 0 &&
        !/^[A-Z][A-Za-z]+$/.test(status.safeReason)
          ? status.safeReason
          : undefined));
  if (rawCauseCode !== undefined) {
    detailItems.push(t("studio.responseDiagCode", { code: rawCauseCode }));
  }
  if (diag?.providerAttempts !== undefined && diag.providerAttempts > 0) {
    detailItems.push(
      t("studio.responseDiagAttempts", { count: diag.providerAttempts }),
    );
  }
  if (status.state === "RetryScheduled" && status.nextEligibleAt.length > 0) {
    const formattedTime = formatShortRetryTime(status.nextEligibleAt, locale);
    if (formattedTime !== null) {
      detailItems.push(
        t("studio.responseDiagNextRetry", { time: formattedTime }),
      );
    }
  }

  return {
    summary,
    isRetryScheduled: status.state === "RetryScheduled",
    needsModelSettings,
    detailItems,
  };
}

export function ResponseStatusPanel({
  message,
  projectId,
  isRoot,
  actor,
  token,
  onResumed,
  onLiveContentGrow,
}: {
  readonly message: ConversationMessage;
  readonly projectId: string;
  readonly isRoot: boolean;
  readonly actor: string;
  readonly token: string | undefined;
  readonly onResumed: () => void;
  readonly onLiveContentGrow?: (() => void) | undefined;
}) {
  const { locale, t } = useI18n();
  const enterChildWorkspace = useEnterChildWorkspace(projectId);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const status = message.responseStatus;
  const progress = useConversationProgress(
    message.messageId,
    status?.state === "Running",
  );
  const liveGrowthKey = `${progress?.stage ?? ""}:${String(progress?.text.length ?? 0)}:${String(progress?.toolEvents.length ?? 0)}:${String(progress?.reasoningSummaries.length ?? 0)}`;

  useEffect(() => {
    if (status?.state !== "Running" && status?.state !== "Queued") return;
    if (liveGrowthKey.length > 0) {
      onLiveContentGrow?.();
    }
  }, [liveGrowthKey, onLiveContentGrow, status?.state]);
  const {
    state: resumeState,
    isLocked: resumeLocked,
    submit: submitResume,
    retryPending: retryResume,
    abandonAndUnlock: abandonResume,
  } = useCommandSubmission({
    actor,
    token,
    onSubmitted: onResumed,
  });

  if (message.messageId === undefined || status === undefined) return null;
  if (status.state === "Answered") return null;

  if (status.state === "Running" || status.state === "Queued") {
    const isVerifying = status.state === "Running" && status.verifying === true;
    const reworkCount =
      status.state === "Running" ? (status.verificationReworkCount ?? 0) : 0;
    const hasActivity =
      progress?.hasReasoning === true ||
      progress?.stage === "thinking" ||
      (progress?.toolEvents.length ?? 0) > 0 ||
      (progress?.reasoningSummaries.length ?? 0) > 0;
    const hasText = Boolean(progress?.text);
    const hasError = progress?.stage === "error";
    return (
      <div
        className="mb-3 flex flex-col gap-2 px-0.5 py-1 text-caption text-muted-foreground"
        role="status"
        aria-label={
          isVerifying
            ? t("studio.deliveryVerifyRunning")
            : t("views.currentWork.running")
        }
      >
        {isVerifying ? (
          <span
            data-testid="delivery-verification-running"
            className="inline-flex items-center gap-2 px-0.5 py-1 text-caption text-muted-foreground"
          >
            <span
              className="size-1.5 rounded-full bg-primary motion-safe:animate-pulse"
              aria-hidden="true"
            />
            <Icon name="shield" size={12} className="text-primary" />
            <span>{t("studio.deliveryVerifyRunning")}</span>
            {reworkCount > 0 ? (
              <Badge tone="muted">
                {t("studio.deliveryVerifyReworkRound", { count: reworkCount })}
              </Badge>
            ) : null}
          </span>
        ) : !hasText && !hasActivity && !hasError ? (
          <span className="inline-flex items-center gap-2 px-0.5 py-1 text-caption text-muted-foreground">
            <span
              className="size-1.5 rounded-full bg-accent-foreground/80 motion-safe:animate-pulse"
              aria-hidden="true"
            />
            <span>
              {status.state === "Queued"
                ? t("views.conversationTab.queued")
                : t("studio.toolActivityThinkingLive")}
            </span>
            {reworkCount > 0 ? (
              <Badge tone="muted">
                {t("studio.deliveryVerifyReworkRound", { count: reworkCount })}
              </Badge>
            ) : null}
          </span>
        ) : null}
        {hasError ? (
          <span className="text-destructive">
            {t("views.conversationTab.stageError")}
          </span>
        ) : null}
        {progress !== null && hasActivity ? (
          <InlineToolActivityCard
            reasoningSummaries={progress.reasoningSummaries}
            toolEvents={progress.toolEvents}
            steps={progress.steps}
            hasReasoning={progress.hasReasoning}
            isThinkingLive={progress.stage === "thinking" && !hasText}
            onEnterChildWorkspace={enterChildWorkspace}
          />
        ) : null}
        {progress?.text ? (
          <div
            className="min-w-0 pl-0.5 text-foreground wrap-break-word"
            aria-live="polite"
          >
            <MarkdownContent content={progress.text} />
          </div>
        ) : null}
      </div>
    );
  }

  if (status.state === "Cancelled" && status.reason === "HumanCancelled") {
    return null;
  }

  const messageId = message.messageId;
  const presentation = deriveResponseFailurePresentation(status, t, locale);
  const canResumeInline =
    isRoot && status.state === "NeedsAttention" && status.canResume;
  const canCancelInline = isRoot && status.state === "NeedsAttention";
  const isResuming = resumeState.phase === "submitting";
  const hasDetails = presentation.detailItems.length > 0;

  return (
    <div
      className="-mt-2 mb-3 flex flex-col items-start gap-1 px-1 text-caption text-muted-foreground"
      role={presentation.isRetryScheduled ? "status" : "alert"}
    >
      {(status.state === "NeedsAttention" ||
        status.state === "RetryScheduled") &&
      status.safeDiagnostic !== undefined ? (
        <span data-testid="conversation-safe-diagnostic" className="sr-only">
          {status.safeDiagnostic}
        </span>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <Icon
          name={presentation.isRetryScheduled ? "refresh" : "attention"}
          size={12}
          className={cn(
            "shrink-0",
            presentation.isRetryScheduled
              ? "text-muted-foreground"
              : "text-destructive/85",
          )}
        />
        <span>{presentation.summary}</span>
        {canResumeInline ? (
          <>
            <span aria-hidden="true" className="text-subtle">
              ·
            </span>
            <button
              type="button"
              disabled={resumeLocked || isResuming}
              onClick={() => {
                if (resumeLocked || isResuming) return;
                void submitResume("ResumeConversationResponse", projectId, {
                  messageId,
                  expectedJobRevision: status.revision,
                });
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption font-medium text-muted-foreground hover:bg-surface-subtle hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Icon name="refresh" size={11} />
              <span>
                {isResuming
                  ? t("studio.responseRetrying")
                  : t("studio.responseRetry")}
              </span>
            </button>
          </>
        ) : null}
        {canCancelInline ? (
          <>
            <span aria-hidden="true" className="text-subtle">
              ·
            </span>
            <button
              type="button"
              disabled={resumeLocked || isResuming}
              onClick={() => {
                if (resumeLocked || isResuming) return;
                void submitResume("CancelConversationResponse", projectId, {
                  messageId,
                  expectedJobRevision: status.revision,
                });
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption font-medium text-muted-foreground hover:bg-surface-subtle hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span>
                {isResuming
                  ? t("studio.responseCancelling")
                  : t("studio.responseCancel")}
              </span>
            </button>
          </>
        ) : null}
        {isRoot && presentation.needsModelSettings ? (
          <>
            <span aria-hidden="true" className="text-subtle">
              ·
            </span>
            <button
              type="button"
              onClick={() => requestModelSetupDialog()}
              className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption font-medium text-muted-foreground hover:bg-surface-subtle hover:text-foreground"
            >
              <Icon name="settings" size={11} />
              <span>{t("studio.responseOpenModelSettings")}</span>
            </button>
          </>
        ) : null}
        {hasDetails ? (
          <>
            <span aria-hidden="true" className="text-subtle">
              ·
            </span>
            <button
              type="button"
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((prev) => !prev)}
              className="inline-flex cursor-pointer items-center gap-0.5 rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption text-subtle select-none hover:bg-surface-subtle hover:text-muted-foreground"
            >
              <Icon
                name="chevron"
                size={11}
                className={cn(
                  "shrink-0 transition-transform",
                  detailsOpen ? "rotate-90" : "",
                )}
              />
              <span>{t("studio.responseDetailsToggle")}</span>
            </button>
          </>
        ) : null}
      </div>
      {hasDetails && detailsOpen ? (
        <code className="block max-w-full rounded-md border border-solid border-border/65 bg-surface-subtle px-2.5 py-1 font-mono text-caption text-muted-foreground">
          {presentation.detailItems.join(" · ")}
        </code>
      ) : null}
      {resumeState.problem !== null ||
      resumeState.rejection !== null ||
      resumeState.abandonedNotice !== null ? (
        <FormFeedback
          state={resumeState}
          onRetry={() => {
            void retryResume();
          }}
          onAbandon={() => {
            abandonResume(onResumed);
          }}
        />
      ) : null}
    </div>
  );
}

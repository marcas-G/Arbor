import type { ConversationResponseStatus } from "@arbor/api-contracts";
import { useEffect, useRef, useState } from "react";
import {
  readBootModelName,
  requestModelSetupDialog,
} from "../../api/modelConfigurationEvents.js";
import { FormFeedback } from "../../commands/forms/FormFeedback.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { Badge } from "../../components/Badge.js";
import { Icon } from "../../components/Icon.js";
import { MarkdownContent } from "../../components/MarkdownContent.js";
import { InlineToolActivityCard } from "../../conversation/InlineToolActivityCard.js";
import type { ConversationMessage } from "../../conversation/useConversation.js";
import { useConversationProgress } from "../../conversation/useConversationProgress.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { TimeText } from "../../views/shared.js";

interface ParsedHumanAttachment {
  readonly filename: string;
  readonly mediaType: string;
}

interface ParsedHumanContextBlock {
  readonly label: string;
  readonly content: string;
}

function parseHumanMessageBody(raw: string): {
  readonly attachments: ReadonlyArray<ParsedHumanAttachment>;
  readonly contextBlocks: ReadonlyArray<ParsedHumanContextBlock>;
  readonly promptText: string;
} {
  let rest = raw;
  const attachments: ParsedHumanAttachment[] = [];
  const attachmentLineRe =
    /^\[Attachment ([^\n()]+?) \(([^,\n)]+),\s*([^\n)]+)\)\]\r?\n?/u;
  while (true) {
    const match = attachmentLineRe.exec(rest);
    if (match === null) break;
    attachments.push({
      filename: (match[1] ?? "").trim(),
      mediaType: (match[2] ?? "").trim(),
    });
    rest = rest.slice(match[0].length);
  }
  if (attachments.length > 0) {
    rest = rest.replace(/^\r?\n/u, "");
  }

  const contextBlocks: ParsedHumanContextBlock[] = [];
  if (rest.startsWith("[Context ")) {
    const segments = rest.split(/\n\[Context /u);
    const lastSeg = segments[segments.length - 1] ?? "";
    const lastBreak = lastSeg.lastIndexOf("\n\n");
    if (lastBreak > 0) {
      const trailingPrompt = lastSeg.slice(lastBreak + 2);
      const contextPortion = rest.slice(
        0,
        rest.length - trailingPrompt.length - 2,
      );
      const rawBlocks = contextPortion.split(/\n\n(?=\[Context )/u);
      for (const block of rawBlocks) {
        const headerMatch = /^\[Context ([^\]]+)\]\r?\n([\s\S]*)$/u.exec(block);
        if (headerMatch !== null) {
          contextBlocks.push({
            label: (headerMatch[1] ?? "").trim(),
            content: (headerMatch[2] ?? "").trim(),
          });
        }
      }
      if (contextBlocks.length > 0 && trailingPrompt.trim().length > 0) {
        rest = trailingPrompt;
      }
    }
  }

  return {
    attachments,
    contextBlocks,
    promptText: rest,
  };
}

const LONG_PROMPT_CHAR_THRESHOLD = 640;
const LONG_PROMPT_LINE_THRESHOLD = 10;

/** The browser displays one server-authoritative longitudinal engineering timeline. */
export function MessageRow({
  message,
  workspaceId,
  canInteract,
}: {
  readonly message: ConversationMessage;
  readonly workspaceId: string;
  readonly canInteract: boolean;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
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

  const isHuman = message.role === "human";
  if (isHuman) {
    const parsed = parseHumanMessageBody(message.body);
    const lineCount = parsed.promptText.split(/\r?\n/u).length;
    const isLongPrompt =
      parsed.promptText.length > LONG_PROMPT_CHAR_THRESHOLD ||
      lineCount > LONG_PROMPT_LINE_THRESHOLD;
    const isParentOrigin = message.senderKind === "ParentWorkspace";
    const parentBadgeText =
      message.senderLabel !== undefined && message.senderLabel.trim().length > 0
        ? t("studio.parentWorkspaceBadge", {
            name: message.senderLabel.trim(),
          })
        : t("studio.parentWorkspaceBadgeFallback");

    return (
      <article
        className="group/turn my-3 flex w-full min-w-0 flex-col items-start gap-1 text-foreground"
        data-phase="authoritative"
        data-sender-kind={message.senderKind ?? "Human"}
      >
        {isParentOrigin ? (
          <header className="flex flex-wrap items-center gap-1.5 px-0.5">
            <Badge tone="sky">{parentBadgeText}</Badge>
          </header>
        ) : null}
        {parsed.attachments.length > 0 || parsed.contextBlocks.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 px-0.5">
            {parsed.attachments.map((att, idx) => (
              <span
                key={`att-${String(idx)}-${att.filename}`}
                className="inline-flex items-center gap-1 rounded-md border border-solid border-border/75 bg-card px-2 py-0.5 font-sans text-caption text-muted-foreground"
              >
                <Icon
                  name={
                    att.mediaType.startsWith("image/") ? "image" : "paperclip"
                  }
                  size={11}
                  className="shrink-0 text-subtle"
                />
                <span className="max-w-48 truncate">{att.filename}</span>
              </span>
            ))}
            {parsed.contextBlocks.map((ctx) => (
              <span
                key={`ctx-${ctx.label}`}
                className="inline-flex items-center gap-1 rounded-md border border-solid border-border/75 bg-card px-2 py-0.5 font-mono text-caption text-muted-foreground"
              >
                {ctx.label}
              </span>
            ))}
          </div>
        ) : null}

        <div
          className={cn(
            "w-fit max-w-[92%] min-w-0 rounded-xl px-4 py-2.5 text-body leading-[1.6] text-foreground wrap-anywhere",
            isParentOrigin
              ? "border border-solid border-[color-mix(in_srgb,var(--arbor-sky)_35%,transparent)] bg-[color-mix(in_srgb,var(--arbor-sky)_8%,var(--arbor-surface))]"
              : "bg-surface-subtle",
          )}
        >
          <div
            className={cn(
              "whitespace-pre-wrap",
              isLongPrompt && !promptExpanded ? "line-clamp-8" : "",
            )}
          >
            {parsed.promptText}
          </div>
          {isLongPrompt ? (
            <button
              type="button"
              onClick={() => setPromptExpanded((prev) => !prev)}
              className="mt-1.5 inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-caption font-medium text-muted-foreground hover:text-foreground"
            >
              <Icon
                name={promptExpanded ? "chevron-up" : "chevron-down"}
                size={12}
              />
              <span>
                {promptExpanded
                  ? t("studio.msgShowLess")
                  : t("studio.msgShowMore")}
              </span>
            </button>
          ) : null}
          {parsed.contextBlocks.length > 0 ? (
            <details className="mt-1.5 text-caption text-muted-foreground">
              <summary className="cursor-pointer select-none hover:text-foreground">
                {t("studio.msgContextInspect", {
                  count: parsed.contextBlocks.length,
                })}
              </summary>
              <pre className="arbor-thin-scroll mt-1 max-h-40 overflow-auto rounded-md border border-solid border-border/65 bg-card px-2.5 py-1.5 font-mono text-caption whitespace-pre-wrap text-muted-foreground">
                {parsed.contextBlocks
                  .map((c) => `# ${c.label}\n${c.content}`)
                  .join("\n\n")}
              </pre>
            </details>
          ) : null}
        </div>

        <div className="flex items-center gap-2 px-1 opacity-0 transition-opacity group-hover/turn:opacity-100 group-focus-within/turn:opacity-100">
          <TimeText
            at={message.occurredAt}
            className="font-mono text-caption text-subtle tabular-nums"
          />
          <button
            type="button"
            title={copied ? t("studio.msgCopied") : t("studio.msgCopy")}
            aria-label={copied ? t("studio.msgCopied") : t("studio.msgCopy")}
            onClick={() => void copyTextToClipboard(parsed.promptText)}
            className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption text-subtle hover:bg-surface-subtle hover:text-foreground"
          >
            <Icon name={copied ? "check" : "copy"} size={11} />
            <span>{copied ? t("studio.msgCopied") : t("studio.msgCopy")}</span>
          </button>
          {canInteract && !isParentOrigin ? (
            <button
              type="button"
              title={t("studio.msgEditPrompt")}
              aria-label={t("studio.msgEditPrompt")}
              onClick={() => {
                window.dispatchEvent(
                  new CustomEvent("arbor:composer-prefill", {
                    detail: { workspaceId, text: parsed.promptText },
                  }),
                );
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption text-subtle hover:bg-surface-subtle hover:text-foreground"
            >
              <Icon name="edit" size={11} />
              <span>{t("studio.msgEditPrompt")}</span>
            </button>
          ) : null}
        </div>
      </article>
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

  return (
    <article
      className="group/turn my-4 flex w-full min-w-0 flex-col gap-2 px-0.5 text-foreground"
      data-phase="authoritative"
    >
      <header className="flex flex-wrap items-center gap-2 font-sans text-small">
        <span className="inline-flex items-center gap-2 font-semibold text-muted-foreground">
          <span
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-accent text-accent-foreground"
            aria-hidden="true"
          >
            <Icon name="leaf" size={11} />
          </span>
          {t("views.transcript.arbor")}
        </span>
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
          hasReasoning={message.trace.hasReasoning}
          reasoningDurationMs={message.trace.reasoningDurationMs}
        />
      ) : null}
      <div className="min-w-0 pl-0.5 text-body leading-[1.7] wrap-anywhere">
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
  locale: string,
): string | undefined {
  if (timeoutPhase === undefined) return undefined;
  const isEn = locale === "en";
  switch (timeoutPhase) {
    case "ConnectTimeout":
      return isEn ? "Connection timeout" : "连接超时";
    case "FirstEventTimeout":
      return isEn ? "First-byte timeout" : "首包超时";
    case "StreamIdleTimeout":
      return isEn ? "Stream idle timeout" : "流空闲超时";
    case "TurnDeadline":
      return isEn ? "Turn deadline exceeded" : "单轮总时限超出";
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
      : (formatTimeoutPhaseCode(timeoutPhase, locale) ??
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
}: {
  readonly message: ConversationMessage;
  readonly projectId: string;
  readonly isRoot: boolean;
  readonly actor: string;
  readonly token: string | undefined;
  readonly onResumed: () => void;
}) {
  const { locale, t } = useI18n();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const status = message.responseStatus;
  const progress = useConversationProgress(
    message.messageId,
    status?.state === "Running",
  );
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
        aria-label={t("views.currentWork.running")}
      >
        {!hasText && !hasActivity && !hasError ? (
          <span
            className="inline-flex items-center gap-1 px-0.5 py-1"
            aria-hidden="true"
          >
            <span className="size-1.5 rounded-full bg-accent-foreground/75 motion-safe:animate-pulse" />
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
            hasReasoning={progress.hasReasoning}
            isThinkingLive={progress.stage === "thinking" && !hasText}
          />
        ) : null}
        {progress?.text ? (
          <div
            className="min-w-0 pl-0.5 text-body leading-[1.7] text-foreground wrap-anywhere"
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

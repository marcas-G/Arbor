import { FormFeedback } from "../../commands/forms/FormFeedback.js";
import { StopExecutionForm } from "../../commands/forms/StopExecutionForm.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { Button } from "../../components/Button.js";
import { Icon } from "../../components/Icon.js";
import type { ConversationMessage } from "../../conversation/useConversation.js";
import { useConversationProgress } from "../../conversation/useConversationProgress.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import { TimeText } from "../../views/shared.js";

export function ConversationResponseStatus({
  message,
  projectId,
  actor,
  token,
  onChanged,
}: {
  readonly message: ConversationMessage;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onChanged: () => void;
}) {
  const { t } = useI18n();
  const { state, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted: onChanged,
    });
  const status = message.responseStatus;
  const progress = useConversationProgress(
    message.messageId,
    status?.state === "Running",
  );
  if (message.messageId === undefined || status === undefined) return null;
  if (status.state === "Answered") return null;
  if (status.state === "Running") {
    const stageLabel =
      progress === null
        ? t("views.conversationTab.stageConnecting")
        : progress.stage === "connecting"
          ? t("views.conversationTab.stageConnectingLive")
          : progress.stage === "tool"
            ? t("views.conversationTab.stageTool")
            : progress.stage === "retrying"
              ? t("views.conversationTab.stageRetrying")
              : progress.stage === "answering"
                ? t("views.conversationTab.stageAnswering")
                : progress.stage === "done"
                  ? t("views.conversationTab.stageDone")
                  : progress.stage === "error"
                    ? t("views.conversationTab.stageError")
                    : t("views.conversationTab.stageAnalyzing");
    const toolNames = progress?.toolNames ?? [];
    const hasProcessDetails = toolNames.length > 0 || progress?.text;
    const processLabel =
      toolNames.length > 0
        ? t("views.conversationTab.viewProcess", {
            count: toolNames.length,
          })
        : t("views.conversationTab.viewProgress");
    return (
      <div
        className="mb-2 grid gap-1.5 border-0 border-l-2 border-solid border-l-attention px-ui-3 py-ui-1.5 text-caption text-muted-foreground [&_strong]:text-foreground"
        role="status"
      >
        <div className="flex flex-wrap items-center gap-2 font-mono">
          <span
            className="size-1.5 rounded-full bg-attention motion-safe:animate-pulse"
            aria-hidden="true"
          />
          <strong>
            {t("views.conversationTab.attemptStatus", {
              attempt: status.attemptNo + 1,
            })}
          </strong>
          <span aria-hidden="true">·</span>
          <span
            className={
              progress?.stage === "error"
                ? "text-destructive"
                : "text-muted-foreground"
            }
          >
            {stageLabel}
          </span>
        </div>
        {hasProcessDetails ? (
          <details className="text-muted-foreground [&_summary]:cursor-pointer [&_summary]:select-none [&_summary]:text-accent-foreground [&_summary]:underline-offset-2 [&_summary:hover]:underline">
            <summary>{processLabel}</summary>
            <div className="mt-1.5 grid gap-1.5">
              {toolNames.map((toolName) => (
                <span
                  className="inline-flex items-center gap-1.5 font-mono"
                  key={toolName}
                >
                  <Icon name="spark" size={12} className="text-branch" />
                  {t("views.conversationTab.toolCallPrefix", { toolName })}
                </span>
              ))}
              {progress?.text ? (
                <span
                  className="max-h-40 overflow-auto whitespace-pre-wrap border-0 border-l-2 border-solid border-accent-foreground bg-background px-2.5 py-1.5 font-mono text-caption text-foreground"
                  aria-live="polite"
                >
                  {progress.text}
                </span>
              ) : null}
            </div>
          </details>
        ) : null}
        <div className="flex items-center">
          <StopExecutionForm
            triggerVariant="quiet"
            actor={actor}
            token={token}
            projectId={projectId}
            executionId={status.executionId}
            onSubmitted={onChanged}
          />
        </div>
      </div>
    );
  }
  const locked = state.phase === "submitting" || state.phase === "retry-locked";
  const chooseAction = (
    commandType: "CancelConversationResponse" | "ResumeConversationResponse",
  ) => {
    if (locked) return;
    void submit(commandType, projectId, {
      messageId: message.messageId as string,
      expectedJobRevision: status.revision,
    });
  };
  const attentionReason =
    status.state === "NeedsAttention" ? status.reason : undefined;
  const attentionCopy =
    attentionReason === undefined
      ? undefined
      : presentAttentionReason(attentionReason, t);
  const cancelledCopy =
    status.state === "Cancelled"
      ? presentCancelledReason(status.reason, t)
      : null;
  return (
    <div
      className="mb-2 grid gap-1.5 border-0 border-l-2 border-solid border-l-attention px-ui-3 py-ui-1.5 text-caption text-muted-foreground [&_strong]:text-foreground"
      role="status"
    >
      <strong>
        {status.state === "Queued"
          ? t("views.conversationTab.queued")
          : status.state === "RetryScheduled"
            ? t("views.conversationTab.retryScheduled")
            : status.state === "NeedsAttention"
              ? attentionCopy?.title
              : cancelledCopy?.title}
      </strong>
      {status.state === "RetryScheduled" ? (
        <span>
          {t("views.conversationTab.retryAtPrefix")}{" "}
          <TimeText at={status.nextEligibleAt} />
        </span>
      ) : null}
      {attentionCopy === undefined ? null : (
        <>
          <span>{attentionCopy.description}</span>
          <details className="text-muted-foreground [&_summary]:cursor-pointer [&_code]:mt-1 [&_code]:block [&_code]:font-mono">
            <summary>{t("views.technicalDetails")}</summary>
            <code>{attentionReason}</code>
          </details>
        </>
      )}
      {status.state === "RetryScheduled" ? (
        <span>{status.safeReason}</span>
      ) : null}
      {cancelledCopy === null ? null : (
        <>
          <span>{cancelledCopy.description}</span>
          {cancelledCopy.known ? null : (
            <details className="text-muted-foreground [&_summary]:cursor-pointer [&_code]:mt-1 [&_code]:block [&_code]:font-mono">
              <summary>{t("views.technicalDetails")}</summary>
              <code>{status.state === "Cancelled" ? status.reason : ""}</code>
            </details>
          )}
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {status.state === "NeedsAttention" ? (
          <Button
            disabled={locked}
            onClick={() => chooseAction("ResumeConversationResponse")}
          >
            <Icon name="refresh" size={15} />
            {t("views.conversationTab.resume")}
          </Button>
        ) : null}
        {status.state === "Queued" ||
        status.state === "RetryScheduled" ||
        status.state === "NeedsAttention" ? (
          <Button
            variant="quiet"
            disabled={locked}
            onClick={() => chooseAction("CancelConversationResponse")}
          >
            <Icon name="close" size={15} />
            {t("views.conversationTab.cancel")}
          </Button>
        ) : null}
      </div>
      <FormFeedback
        state={state}
        onRetry={() => {
          void retryPending();
        }}
        onAbandon={() => {
          abandonAndUnlock(onChanged);
        }}
      />
    </div>
  );
}

const presentAttentionReason = (
  reason: string,
  t: TranslateFn,
): { readonly title: string; readonly description: string } => {
  switch (reason) {
    case "DeterministicModelFailure":
      return {
        title: t("views.conversationTab.reasons.deterministicFailure"),
        description: t(
          "views.conversationTab.reasons.deterministicFailureDesc",
        ),
      };
    case "AuthenticationFailed":
      return {
        title: t("views.conversationTab.reasons.authFailed"),
        description: t("views.conversationTab.reasons.authFailedDesc"),
      };
    case "RequestRejected":
      return {
        title: t("views.conversationTab.reasons.requestRejected"),
        description: t("views.conversationTab.reasons.requestRejectedDesc"),
      };
    case "ContextBlocked":
      return {
        title: t("views.conversationTab.reasons.contextBlocked"),
        description: t("views.conversationTab.reasons.contextBlockedDesc"),
      };
    case "ReconciliationRequired":
      return {
        title: t("views.conversationTab.reasons.reconciliationRequired"),
        description: t(
          "views.conversationTab.reasons.reconciliationRequiredDesc",
        ),
      };
    case "RetryBudgetExhausted":
      return {
        title: t("views.conversationTab.reasons.retryBudgetExhausted"),
        description: t(
          "views.conversationTab.reasons.retryBudgetExhaustedDesc",
        ),
      };
    default:
      return {
        title: t("views.conversationTab.reasons.defaultTitle"),
        description: t("views.conversationTab.reasons.defaultDesc"),
      };
  }
};

const presentCancelledReason = (
  reason: string,
  t: TranslateFn,
): {
  readonly title: string;
  readonly description: string;
  readonly known: boolean;
} => {
  switch (reason) {
    case "HumanCancelled":
      return {
        title: t("views.conversationTab.cancelled.humanCancelledTitle"),
        description: t("views.conversationTab.cancelled.humanCancelledDesc"),
        known: true,
      };
    case "ProjectClosed":
      return {
        title: t("views.conversationTab.cancelled.projectClosedTitle"),
        description: t("views.conversationTab.cancelled.projectClosedDesc"),
        known: true,
      };
    case "ControlledStop":
      return {
        title: t("views.conversationTab.cancelled.controlledStopTitle"),
        description: t("views.conversationTab.cancelled.controlledStopDesc"),
        known: true,
      };
    default:
      return {
        title: t("views.conversationTab.cancelled.defaultTitle"),
        description: t("views.conversationTab.cancelled.defaultDesc"),
        known: false,
      };
  }
};

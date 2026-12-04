import type { ClarificationRequestDto } from "@arbor/api-contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import { Virtuoso } from "react-virtuoso";
import { useViewQuery } from "../../api/useViewQuery.js";
import { fetchWorkspaceClarifications } from "../../api/workspaceInteractions.js";
import { FormFeedback } from "../../commands/forms/FormFeedback.js";
import { StopExecutionForm } from "../../commands/forms/StopExecutionForm.js";
import { SubmitHumanMessageForm } from "../../commands/forms/SubmitHumanMessageForm.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
import { MarkdownContent } from "../../components/MarkdownContent.js";
import { ClarificationCard } from "../../conversation/ClarificationCard.js";
import { InlineApprovalCard } from "../../conversation/InlineApprovalCard.js";
import { InlineToolActivityCard } from "../../conversation/InlineToolActivityCard.js";
import { useAttentionNotifications } from "../../conversation/useAttentionNotifications.js";
import {
  type ConversationMessage,
  useConversation,
} from "../../conversation/useConversation.js";
import { useConversationProgress } from "../../conversation/useConversationProgress.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import { cn } from "../../lib/utils.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { useSession } from "../../session/SessionContext.js";
import { TimeText } from "../../views/shared.js";
import { WorkspaceFileBrowser } from "../../views/WorkspaceFileBrowser.js";
import { WorkspaceTerminalPanel } from "../../views/WorkspaceTerminalPanel.js";
import { presentResponsibilityTree } from "../tree/treePresentation.js";

interface ConversationVirtuosoContext {
  readonly olderFetching: boolean;
  readonly loadingOlderLabel: string;
}

function ConversationListHeader({
  context,
}: {
  readonly context?: ConversationVirtuosoContext | undefined;
}) {
  return (
    <div className="pt-1">
      {context?.olderFetching ? (
        <p className="m-0 py-1.5 text-center font-mono text-caption text-muted-foreground">
          {context.loadingOlderLabel}
        </p>
      ) : null}
    </div>
  );
}

function ConversationListFooter() {
  return <div className="pb-1" aria-hidden="true" />;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(media.matches);
    const onChange = (event: MediaQueryListEvent): void => {
      setReduced(event.matches);
    };
    media.addEventListener("change", onChange);
    return () => {
      media.removeEventListener("change", onChange);
    };
  }, []);

  return reduced;
}

/** The browser displays one server-authoritative longitudinal engineering timeline. */
function MessageRow({ message }: { readonly message: ConversationMessage }) {
  const { t } = useI18n();
  const isHuman = message.role === "human";
  return (
    <article
      className={cn(
        "flex w-full min-w-0 flex-col gap-1.5 py-ui-3 text-foreground",
        isHuman
          ? "border-0 border-l-2 border-solid border-l-border-strong pl-ui-3"
          : "pl-0",
      )}
      data-phase="authoritative"
    >
      <header className="flex flex-wrap items-center gap-2 font-mono text-caption">
        {isHuman ? (
          <span className="font-semibold text-foreground">
            {t("views.transcript.you")}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-semibold text-primary">
            <span
              className="size-1.5 shrink-0 rounded-full bg-accent-foreground"
              aria-hidden="true"
            />
            {t("views.transcript.arbor")}
          </span>
        )}
        <span className="text-border-strong" aria-hidden="true">
          ·
        </span>
        <TimeText
          at={message.occurredAt}
          className="font-mono text-caption text-subtle tabular-nums"
        />
      </header>
      <div className="min-w-0 text-body leading-[1.6] wrap-anywhere">
        {message.role === "assistant" ? (
          <MarkdownContent content={message.body} />
        ) : (
          <span className="whitespace-pre-wrap">{message.body}</span>
        )}
      </div>
    </article>
  );
}

function ResponseStatusPanel({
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
    return (
      <div
        className="mb-3 grid gap-2 rounded-sm border border-solid border-border border-l-2 border-l-primary bg-surface-subtle/60 px-3.5 py-2.5 text-caption text-muted-foreground [&_strong]:text-foreground"
        role="status"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 font-mono">
            <span
              className="size-1.5 shrink-0 rounded-full bg-accent-foreground motion-safe:animate-pulse"
              aria-hidden="true"
            />
            <strong>
              {t("views.conversationTab.attemptStatus", {
                attempt: status.attemptNo + 1,
              })}
            </strong>
            <span className="text-border-strong" aria-hidden="true">
              ·
            </span>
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
          <div className="[&_.arbor-button]:min-h-6 [&_.arbor-button]:h-6 [&_.arbor-button]:px-2 [&_.arbor-button]:py-0 [&_.arbor-button]:text-caption">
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
        {progress?.toolNames.map((toolName) => (
          <span
            className="inline-flex items-center gap-1.5 font-mono text-muted-foreground"
            key={toolName}
          >
            <span
              className="size-1.5 rounded-full bg-accent-foreground motion-safe:animate-pulse"
              aria-hidden="true"
            />
            {t("views.conversationTab.toolCallPrefix", { toolName })}
          </span>
        ))}
        {progress !== null ? (
          <InlineToolActivityCard
            reasoningSummaries={progress.reasoningSummaries}
            toolEvents={progress.toolEvents}
          />
        ) : null}
        {progress?.text ? (
          <div
            className="max-h-64 overflow-auto rounded-sm border border-solid border-border/80 bg-card px-3 py-2 text-body text-foreground"
            aria-live="polite"
          >
            <MarkdownContent content={progress.text} />
          </div>
        ) : null}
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
      className="mb-2 grid gap-1.5 border-0 border-l-2 border-solid border-l-attention bg-[color-mix(in_srgb,var(--arbor-attention)_6%,transparent)] px-ui-3 py-ui-2 text-caption text-muted-foreground [&_strong]:text-foreground"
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
          {status.state === "NeedsAttention" &&
          status.safeDiagnostic !== undefined ? (
            <code
              className="block rounded-xs bg-surface-subtle/80 px-2 py-1 font-mono text-caption text-foreground break-words"
              data-testid="conversation-safe-diagnostic"
            >
              {status.safeDiagnostic}
            </code>
          ) : null}
          <details className="text-muted-foreground [&_summary]:cursor-pointer [&_code]:mt-1 [&_code]:block [&_code]:font-mono">
            <summary>{t("views.technicalDetails")}</summary>
            <code>{attentionReason}</code>
          </details>
        </>
      )}
      {status.state === "RetryScheduled" ? (
        <>
          <span>{status.safeReason}</span>
          {status.safeDiagnostic !== undefined ? (
            <code
              className="block rounded-xs bg-surface-subtle/80 px-2 py-1 font-mono text-caption text-foreground break-words"
              data-testid="conversation-safe-diagnostic"
            >
              {status.safeDiagnostic}
            </code>
          ) : null}
        </>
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

export function ConversationTab({
  projectId,
  workspaceId,
  onOpenSteer,
  flush = false,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly onOpenSteer?: (() => void) | undefined;
  readonly flush?: boolean | undefined;
}) {
  const { t } = useI18n();
  const { actor, token } = useSession();
  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as never,
  });
  const presented =
    tree.data === undefined
      ? undefined
      : presentResponsibilityTree(tree.data.nodes);
  const isRoot = presented?.root.workspaceId === workspaceId;
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const pinnedWorkspaceRef = useRef<string | null>(null);
  const [atBottomByWorkspace, setAtBottomByWorkspace] = useState<{
    readonly workspaceId: string;
    readonly atBottom: boolean;
  }>({ workspaceId, atBottom: true });
  const atBottom =
    atBottomByWorkspace.workspaceId === workspaceId
      ? atBottomByWorkspace.atBottom
      : true;
  const prefersReducedMotion = usePrefersReducedMotion();
  const conversation = useConversation(workspaceId);

  useEffect(() => {
    if (
      conversation.messages.length === 0 ||
      pinnedWorkspaceRef.current === workspaceId
    ) {
      return;
    }
    pinnedWorkspaceRef.current = workspaceId;
    queueMicrotask(() => {
      virtuosoRef.current?.scrollToIndex({
        index: conversation.messages.length - 1,
        align: "end",
        behavior: "auto",
      });
    });
  }, [conversation.messages.length, workspaceId]);

  const virtuosoComponents = useMemo(
    () => ({
      Header: ConversationListHeader,
      Footer: ConversationListFooter,
    }),
    [],
  );

  const virtuosoContext = useMemo<ConversationVirtuosoContext>(
    () => ({
      olderFetching: conversation.olderFetching,
      loadingOlderLabel: t("views.conversationTab.loadingOlder"),
    }),
    [conversation.olderFetching, t],
  );

  const answeredMessageIds = new Set(
    conversation.messages.flatMap((message) =>
      message.role === "assistant" && message.messageId !== undefined
        ? [message.messageId]
        : [],
    ),
  );
  const isResponseRunning = conversation.messages.some(
    (message) =>
      message.role === "human" &&
      message.messageId !== undefined &&
      !answeredMessageIds.has(message.messageId) &&
      message.responseStatus?.state === "Running",
  );
  const [clarifications, setClarifications] = useState<
    ReadonlyArray<ClarificationRequestDto>
  >([]);
  useEffect(() => {
    const controller = new AbortController();
    void fetchWorkspaceClarifications(workspaceId, token, controller.signal)
      .then((res) => {
        setClarifications(
          (res?.requests ?? []).filter((req) => req.status === "Pending"),
        );
      })
      .catch(() => {
        setClarifications([]);
      });
    return () => controller.abort();
  }, [workspaceId, token]);

  useAttentionNotifications({
    pendingCount: clarifications.length,
    tabBadgeEnabled: true,
    browserNotificationsEnabled: false,
  });

  const [showFileBrowser, setShowFileBrowser] = useState(false);
  const [showTerminal, setShowTerminal] = useState(false);

  const exportTranscript = (format: "md" | "json"): void => {
    const content =
      format === "json"
        ? JSON.stringify(conversation.messages, null, 2)
        : conversation.messages
            .map(
              (m) =>
                `### ${m.role === "human" ? "You" : "Arbor"} (${m.occurredAt})\n\n${m.body}\n`,
            )
            .join("\n---\n\n");
    const blob = new Blob([content], {
      type: format === "json" ? "application/json" : "text/markdown",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `arbor-conversation-${workspaceId}.${format}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col",
        flush
          ? ""
          : "rounded-md border border-solid border-border bg-card overflow-hidden",
      )}
    >
      <div className="flex flex-wrap items-center justify-end gap-1.5 border-0 border-b border-solid border-border/60 bg-surface-subtle/40 px-ui-3 py-1 font-mono text-caption">
        <button
          type="button"
          onClick={() => setShowFileBrowser((prev) => !prev)}
          className="cursor-pointer rounded border border-solid border-border bg-card px-2 py-0.5 text-caption text-foreground hover:bg-accent"
        >
          {showFileBrowser
            ? "隐藏文件浏览 / Hide Files"
            : "📁 文件浏览 / Files"}
        </button>
        <button
          type="button"
          onClick={() => setShowTerminal((prev) => !prev)}
          className="cursor-pointer rounded border border-solid border-border bg-card px-2 py-0.5 text-caption text-foreground hover:bg-accent"
        >
          {showTerminal
            ? "隐藏终端 / Hide Terminal"
            : "⌘ 终端 & 索引 / Terminal"}
        </button>
        {conversation.messages.length > 0 ? (
          <>
            <button
              type="button"
              onClick={() => exportTranscript("md")}
              className="cursor-pointer rounded border border-solid border-border bg-card px-2 py-0.5 text-caption text-foreground hover:bg-accent"
            >
              导出 MD
            </button>
            <button
              type="button"
              onClick={() => exportTranscript("json")}
              className="cursor-pointer rounded border border-solid border-border bg-card px-2 py-0.5 text-caption text-foreground hover:bg-accent"
            >
              导出 JSON
            </button>
          </>
        ) : null}
      </div>
      {showFileBrowser ? (
        <div className="border-0 border-b border-solid border-border p-ui-3">
          <WorkspaceFileBrowser workspaceId={workspaceId} token={token} />
        </div>
      ) : null}
      {showTerminal ? (
        <div className="border-0 border-b border-solid border-border p-ui-3">
          <WorkspaceTerminalPanel workspaceId={workspaceId} token={token} />
        </div>
      ) : null}
      {isRoot ? (
        <p className="sr-only">{t("views.conversationTab.mainLabel")}</p>
      ) : null}
      {conversation.loadingHistory && conversation.messages.length === 0 ? (
        <div className="flex-1 p-ui-4">
          <Empty>{t("views.loading")}</Empty>
        </div>
      ) : conversation.historyError !== null &&
        conversation.messages.length === 0 ? (
        <div className="flex-1 p-ui-4">
          <ProblemCard
            problem={conversation.historyError as never}
            onRetry={conversation.retryHistory}
          />
        </div>
      ) : conversation.messages.length === 0 ? (
        <div className="flex-1 p-ui-4">
          <Empty>{t("views.conversationTab.empty")}</Empty>
        </div>
      ) : (
        <div className="relative flex min-h-60 flex-1 flex-col max-[48rem]:min-h-48">
          <Virtuoso
            ref={virtuosoRef}
            className="min-h-0 flex-1 overflow-x-hidden overscroll-contain"
            style={{ overflowX: "hidden" }}
            data={conversation.messages}
            context={virtuosoContext}
            computeItemKey={(_, message) => message.key}
            initialTopMostItemIndex={Math.max(
              0,
              conversation.messages.length - 1,
            )}
            followOutput={prefersReducedMotion ? "auto" : "smooth"}
            atBottomStateChange={(next) =>
              setAtBottomByWorkspace({ workspaceId, atBottom: next })
            }
            increaseViewportBy={{ top: 600, bottom: 600 }}
            startReached={() => {
              conversation.loadOlder?.();
            }}
            components={virtuosoComponents}
            itemContent={(_, message) => (
              <div className="border-0 border-b border-solid border-border/70 px-ui-4 last:border-b-0">
                <MessageRow message={message} />
                {message.role === "human" &&
                message.messageId !== undefined &&
                !answeredMessageIds.has(message.messageId) ? (
                  <ResponseStatusPanel
                    message={message}
                    projectId={projectId}
                    actor={actor ?? ""}
                    token={token ?? undefined}
                    onChanged={conversation.retryHistory}
                  />
                ) : null}
              </div>
            )}
          />
          {!atBottom ? (
            <Button
              variant="quiet"
              type="button"
              className="absolute right-3 bottom-3 z-10 min-h-8 min-w-8 rounded-sm border border-solid border-border bg-card/95 p-0 text-foreground shadow-float backdrop-blur-xs hover:bg-accent"
              aria-label={t("views.conversationTab.scrollToBottom")}
              title={t("views.conversationTab.scrollToBottom")}
              onClick={() => {
                virtuosoRef.current?.scrollToIndex({
                  index: conversation.messages.length - 1,
                  align: "end",
                  behavior: prefersReducedMotion ? "auto" : "smooth",
                });
              }}
            >
              <Icon name="arrow-down" size={15} />
            </Button>
          ) : null}
        </div>
      )}
      <div className="px-ui-4 empty:hidden">
        <InlineApprovalCard projectId={projectId} workspaceId={workspaceId} />
        {clarifications.map((req) => (
          <ClarificationCard
            key={req.requestId}
            request={req}
            token={token}
            onAnswered={(updated) => {
              setClarifications((prev) =>
                prev.filter((item) => item.requestId !== updated.requestId),
              );
              conversation.retryHistory();
            }}
          />
        ))}
      </div>
      {isRoot ? (
        <div className="mt-auto bg-card px-ui-4 pt-2 pb-3">
          <SubmitHumanMessageForm
            actor={actor ?? ""}
            token={token ?? undefined}
            projectId={projectId}
            targetWorkspaceId={workspaceId}
            isResponseRunning={isResponseRunning}
          />
        </div>
      ) : presented !== undefined ? (
        <div
          role="status"
          className="mt-auto flex flex-wrap items-center justify-between gap-2 border-0 border-t border-solid border-border bg-surface-subtle px-ui-4 py-ui-2 text-small text-muted-foreground"
        >
          <span>{t("views.conversationTab.childReadOnlyBanner")}</span>
          {onOpenSteer === undefined ? null : (
            <Button variant="quiet" onClick={onOpenSteer}>
              {t("views.conversationTab.openSteer")}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

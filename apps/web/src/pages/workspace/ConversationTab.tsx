import type {
  ClarificationRequestDto,
  ToolProposalDetails,
} from "@arbor/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Virtuoso } from "react-virtuoso";
import { useViewQuery } from "../../api/useViewQuery.js";
import { fetchWorkspaceClarifications } from "../../api/workspaceInteractions.js";
import { FormFeedback } from "../../commands/forms/FormFeedback.js";
import {
  type ComposerStopAction,
  SubmitHumanMessageForm,
} from "../../commands/forms/SubmitHumanMessageForm.js";
import { useCommandSubmission } from "../../commands/useCommandSubmission.js";
import { ArborLogo } from "../../components/ArborLogo.js";
import { Button } from "../../components/Button.js";
import { Icon } from "../../components/Icon.js";
import { ClarificationCard } from "../../conversation/ClarificationCard.js";
import { InlineApprovalCard } from "../../conversation/InlineApprovalCard.js";
import { resolveProposalDetailsFromTool } from "../../conversation/ToolCallDetailView.js";
import {
  type ConversationMessage,
  useConversation,
} from "../../conversation/useConversation.js";
import { ErrorBoundary } from "../../ErrorBoundary.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import {
  parseControlApprovalEntryKey,
  parseExecutableApprovalEntry,
  parseGovernanceEntryKey,
} from "../../queue/governance-target.js";
import { useSession } from "../../session/SessionContext.js";
import { presentResponsibilityTree } from "../tree/treePresentation.js";
import { MessageRow, ResponseStatusPanel } from "./ConversationMessageRow.js";
import { useConversationAutoScroll } from "./useConversationAutoScroll.js";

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
    <div className="pt-3">
      {context?.olderFetching ? (
        <p className="m-0 py-1.5 text-center font-mono text-caption text-muted-foreground">
          {context.loadingOlderLabel}
        </p>
      ) : null}
    </div>
  );
}

function ConversationListFooter() {
  return <div className="pb-6" aria-hidden="true" />;
}

export function ConversationTab({
  projectId,
  workspaceId,
  dockLeadingToolbar,
  dockTrailingToolbar,
  onOpenTranscript,
  childExtraControls,
  optimisticInteractive = false,
  flush = false,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly dockLeadingToolbar?: ReactNode | undefined;
  readonly dockTrailingToolbar?: ReactNode | undefined;
  readonly onOpenTranscript?: (() => void) | undefined;
  readonly childExtraControls?: ReactNode | undefined;
  readonly optimisticInteractive?: boolean | undefined;
  readonly flush?: boolean | undefined;
}) {
  const { t } = useI18n();
  const { actor, token } = useSession();
  const queryClient = useQueryClient();
  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as never,
  });
  const presented =
    tree.data === undefined
      ? undefined
      : presentResponsibilityTree(tree.data.nodes);
  const activeWorkspaceNode = Array.isArray(tree.data?.nodes)
    ? tree.data.nodes.find((node) => node.workspaceId === workspaceId)
    : undefined;
  const isRoot =
    presented != null
      ? presented.root.workspaceId === workspaceId
      : optimisticInteractive;
  const isRetired = activeWorkspaceNode?.status === "retired";
  const canInteract =
    (activeWorkspaceNode !== undefined ||
      (optimisticInteractive && tree.isPending)) &&
    !isRetired;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [pendingCollapsedOverrideByWorkspace, setPendingCollapsedOverride] =
    useState<{
      readonly workspaceId: string;
      readonly collapsed: boolean;
    } | null>(null);
  const conversation = useConversation(workspaceId);
  const inboxQuery = useViewQuery("inbox-view", {
    workspaceId: workspaceId as never,
  });

  const childWelcomeDetail = useViewQuery(
    "workspace-detail",
    !isRoot &&
      activeWorkspaceNode !== undefined &&
      !conversation.loadingHistory &&
      conversation.messages.length === 0
      ? { workspaceId: workspaceId as never }
      : null,
  );
  const childWelcomePurpose =
    activeWorkspaceNode?.responsibilitySummary ??
    childWelcomeDetail.data?.responsibility?.purpose;
  const childAllowedWriteGlobs =
    childWelcomeDetail.data?.responsibilityScope?.allowedWriteGlobs ??
    childWelcomeDetail.data?.responsibility?.includes ??
    [];

  const proposalDetailsByKey = useMemo(() => {
    const map = new Map<string, ToolProposalDetails>();
    for (const msg of conversation.messages) {
      for (const tool of msg.trace?.toolCalls ?? []) {
        const details = resolveProposalDetailsFromTool(tool);
        if (details === undefined) continue;
        if (details.proposalId) {
          map.set(details.proposalId, details);
        }
        if (details.workspaceName) {
          map.set(`name:${details.workspaceName}`, details);
        }
      }
    }
    return map;
  }, [conversation.messages]);

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const displayedMessages = useMemo(() => {
    if (!searchOpen || normalizedSearch.length === 0) {
      return conversation.messages;
    }
    return conversation.messages.filter((msg) =>
      msg.body.toLowerCase().includes(normalizedSearch),
    );
  }, [conversation.messages, normalizedSearch, searchOpen]);

  const hasSearchableMessages = conversation.messages.length > 0;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        !hasSearchableMessages ||
        !(event.metaKey || event.ctrlKey) ||
        !event.shiftKey ||
        event.altKey ||
        event.key.toLowerCase() !== "f"
      ) {
        return;
      }
      if (
        typeof document !== "undefined" &&
        document.querySelector('[role="dialog"]') !== null
      ) {
        return;
      }
      event.preventDefault();
      setSearchOpen(true);
      queueMicrotask(() => searchInputRef.current?.focus());
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasSearchableMessages]);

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

  const activeStopMessage = useMemo(() => {
    for (let i = conversation.messages.length - 1; i >= 0; i -= 1) {
      const message = conversation.messages[i];
      if (
        message?.role === "human" &&
        message.messageId !== undefined &&
        !answeredMessageIds.has(message.messageId) &&
        message.responseStatus !== undefined &&
        (message.responseStatus.state === "Running" ||
          message.responseStatus.state === "Queued")
      ) {
        return {
          messageId: message.messageId,
          status: message.responseStatus,
        };
      }
    }
    return null;
  }, [answeredMessageIds, conversation.messages]);

  const isResponseRunning = activeStopMessage?.status.state === "Running";

  const clarificationsQuery = useQuery<ReadonlyArray<ClarificationRequestDto>>({
    queryKey: ["workspace-clarifications", workspaceId],
    enabled: token !== null,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: ({ signal }) =>
      fetchWorkspaceClarifications(workspaceId, token, signal)
        .then((res) =>
          (res?.requests ?? []).filter((req) => req.status === "Pending"),
        )
        .catch(() => []),
  });
  const clarifications = clarificationsQuery.data ?? [];

  const pendingInboxCount = useMemo(() => {
    const rawEntries = inboxQuery.data?.unconsumed;
    if (!Array.isArray(rawEntries)) return 0;
    let count = 0;
    for (const entry of rawEntries) {
      if (
        parseExecutableApprovalEntry(
          entry.entryKey,
          entry.kind,
          entry.target,
        ) !== null ||
        parseControlApprovalEntryKey(entry.entryKey, entry.kind) !== null ||
        parseGovernanceEntryKey(entry.entryKey, entry.kind) !== null
      ) {
        count += 1;
      }
    }
    return count;
  }, [inboxQuery.data]);
  const totalPendingCount = pendingInboxCount + clarifications.length;
  const {
    virtuosoRef,
    containerRef,
    scrollerRef,
    atBottom,
    scrollToBottom,
    pinToBottom,
    followLiveGrowth,
    onTotalListHeightChanged,
    followOutput,
    onAtBottomStateChange,
  } = useConversationAutoScroll({
    workspaceId,
    messageCount: displayedMessages.length,
    totalPendingCount,
  });
  const singleClarification =
    pendingInboxCount === 0 && clarifications.length === 1
      ? clarifications[0]
      : undefined;
  const defaultPendingCollapsed =
    pendingInboxCount === 0 &&
    clarifications.length > 0 &&
    conversation.messages.length > 0;
  const effectivePendingCollapsed =
    pendingCollapsedOverrideByWorkspace?.workspaceId === workspaceId
      ? pendingCollapsedOverrideByWorkspace.collapsed
      : defaultPendingCollapsed;
  const togglePendingCollapsed = (): void => {
    setPendingCollapsedOverride({
      workspaceId,
      collapsed: !effectivePendingCollapsed,
    });
  };

  const conversationCharCount = useMemo(
    () =>
      conversation.messages.reduce(
        (sum, message) => sum + message.body.length,
        0,
      ),
    [conversation.messages],
  );

  const {
    state: stopState,
    isLocked: stopLocked,
    submit: submitStop,
    retryPending: retryStop,
    abandonAndUnlock: abandonStop,
  } = useCommandSubmission({
    actor: actor ?? "",
    token: token ?? undefined,
    onSubmitted: conversation.retryHistory,
  });

  const exportConversationMarkdown = (): void => {
    const humanHeading = t("studio.exportHumanHeading");
    const headingFor = (m: ConversationMessage): string => {
      if (m.role !== "human") return "Arbor";
      if (m.senderKind === "ParentWorkspace") {
        const label = m.senderLabel?.trim();
        return label
          ? t("studio.exportParentHeadingNamed", { name: label })
          : t("studio.exportParentHeading");
      }
      return humanHeading;
    };
    const md = conversation.messages
      .map((m) => `### ${headingFor(m)} (${m.occurredAt})\n\n${m.body}\n`)
      .join("\n---\n\n");
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `arbor-conversation-${workspaceId}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const composerStopAction: ComposerStopAction | undefined =
    activeStopMessage === null
      ? undefined
      : {
          label: t("studio.termStop"),
          title: t("views.conversationTab.cancel"),
          srLabel:
            activeStopMessage.status.state === "Running"
              ? t("governance.forms.stopTitle")
              : undefined,
          disabled: stopLocked,
          busy: stopState.phase === "submitting",
          onStop: () => {
            if (stopLocked) return;
            if (activeStopMessage.status.state === "Running") {
              void submitStop("StopExecution", projectId, {
                executionId: activeStopMessage.status.executionId,
              });
              return;
            }
            void submitStop("CancelConversationResponse", projectId, {
              messageId: activeStopMessage.messageId,
              expectedJobRevision: activeStopMessage.status.revision,
            });
          },
          feedback:
            stopState.problem !== null ||
            stopState.rejection !== null ||
            stopState.abandonedNotice !== null ? (
              <FormFeedback
                state={stopState}
                onRetry={() => void retryStop()}
                onAbandon={() => abandonStop(conversation.retryHistory)}
              />
            ) : undefined,
        };

  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col",
        flush ? "" : "rounded-md border border-solid border-border bg-card",
      )}
    >
      {isRoot ? (
        <p className="sr-only">{t("views.conversationTab.mainLabel")}</p>
      ) : null}
      {searchOpen && conversation.messages.length > 0 ? (
        <div className="border-0 border-b border-solid border-border/65 bg-background px-ui-4 py-1.5 sm:px-6">
          <div className="mx-auto flex w-full max-w-[64rem] items-center gap-2">
            <Icon
              name="command"
              size={13}
              className="shrink-0 text-muted-foreground"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              placeholder={t("studio.chatSearchPlaceholder")}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setSearchOpen(false);
                  setSearchQuery("");
                }
              }}
              className="min-w-0 flex-1 border-0 bg-transparent px-1 py-0.5 font-sans text-small text-foreground placeholder:text-subtle focus-visible:outline-none"
            />
            {normalizedSearch.length > 0 ? (
              <span className="shrink-0 font-sans text-caption text-subtle tabular-nums">
                {displayedMessages.length > 0
                  ? t("studio.chatSearchMatches", {
                      count: displayedMessages.length,
                    })
                  : t("studio.chatSearchNoMatch")}
              </span>
            ) : null}
            <button
              type="button"
              title={t("studio.chatSearchClose")}
              aria-label={t("studio.chatSearchClose")}
              onClick={() => {
                setSearchOpen(false);
                setSearchQuery("");
              }}
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded border-0 bg-transparent text-subtle hover:bg-surface-subtle hover:text-foreground"
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        </div>
      ) : null}
      {conversation.loadingHistory && conversation.messages.length === 0 ? (
        <div
          className="flex flex-1 flex-col justify-end px-ui-4 py-6 sm:px-6"
          role="status"
          aria-busy="true"
          data-testid="conversation-loading-skeleton"
        >
          <div className="mx-auto flex w-full max-w-[64rem] flex-col gap-4">
            <div className="h-10 w-2/5 rounded-xl bg-surface-subtle/80 motion-safe:animate-pulse" />
            <div className="flex flex-col gap-2">
              <div className="h-4 w-24 rounded bg-surface-subtle/80 motion-safe:animate-pulse" />
              <div className="h-16 w-4/5 rounded-xl bg-surface-subtle/70 motion-safe:animate-pulse" />
            </div>
            <span className="sr-only">{t("views.loading")}</span>
          </div>
        </div>
      ) : conversation.historyError !== null &&
        (conversation.historyError as { readonly code?: string }).code !==
          "model/configuration-required" &&
        conversation.messages.length === 0 ? (
        <div className="flex-1 p-ui-4">
          <ProblemCard
            problem={conversation.historyError as never}
            onRetry={conversation.retryHistory}
          />
        </div>
      ) : conversation.messages.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-ui-4 py-10 sm:px-6">
          <div className="mx-auto flex w-full max-w-[64rem] flex-col items-start gap-4">
            <div className="flex items-center gap-2.5">
              <span
                aria-hidden="true"
                className="inline-flex size-8 items-center justify-center rounded-lg bg-foreground text-background shadow-card"
              >
                <ArborLogo size={17} />
              </span>
              {activeWorkspaceNode !== undefined ? (
                <strong className="font-sans text-title font-semibold tracking-tight text-foreground">
                  {activeWorkspaceNode.name}
                </strong>
              ) : null}
            </div>
            <p className="m-0 max-w-[68ch] text-body leading-relaxed text-muted-foreground">
              {!isRoot && childWelcomePurpose
                ? childWelcomePurpose
                : t("studio.streamEmptyHint")}
            </p>
            {!isRoot && childAllowedWriteGlobs.length > 0 ? (
              <div
                data-testid="child-welcome-write-scope"
                className="flex flex-col gap-1.5 rounded-lg border border-solid border-border/65 bg-card/80 px-3 py-2 text-caption"
              >
                <span className="font-medium text-subtle">
                  {t("studio.childWelcomeScopeLabel")}
                </span>
                <div className="flex flex-wrap gap-1">
                  {childAllowedWriteGlobs.map((glob) => (
                    <code
                      key={glob}
                      className="rounded-xs border border-solid border-border/70 bg-surface-subtle px-1.5 py-0.5 font-mono text-caption text-foreground"
                    >
                      {glob}
                    </code>
                  ))}
                </div>
              </div>
            ) : null}
            {canInteract ? (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {(isRoot
                  ? [
                      t("studio.composerStarterStructure"),
                      t("studio.composerStarterRisks"),
                      t("studio.composerStarterPlan"),
                    ]
                  : [
                      t("studio.childStarterBoundary"),
                      t("studio.childStarterFirstWork"),
                      t("studio.childStarterInspect"),
                    ]
                ).map((promptText) => (
                  <button
                    key={promptText}
                    type="button"
                    onClick={() => {
                      window.dispatchEvent(
                        new CustomEvent("arbor:composer-prefill", {
                          detail: { workspaceId, text: promptText },
                        }),
                      );
                    }}
                    className="arbor-ui-ease cursor-pointer rounded-lg border border-solid border-border/75 bg-card px-3 py-1.5 font-sans text-small text-muted-foreground hover:border-border-strong hover:bg-surface-subtle hover:text-foreground"
                  >
                    {promptText}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : searchOpen &&
        normalizedSearch.length > 0 &&
        displayedMessages.length === 0 ? (
        <div
          className="flex min-h-24 flex-1 flex-col items-center justify-center gap-3 px-ui-4 py-10 text-center sm:px-6"
          data-testid="conversation-search-empty"
        >
          <p className="m-0 font-sans text-small text-muted-foreground">
            {t("studio.chatSearchNoMatch")}
          </p>
          <Button
            type="button"
            variant="quiet"
            onClick={() => {
              setSearchQuery("");
              setSearchOpen(false);
            }}
          >
            {t("studio.chatSearchClose")}
          </Button>
        </div>
      ) : (
        <div
          ref={containerRef}
          className="relative flex min-h-24 flex-1 flex-col"
        >
          <Virtuoso
            key={workspaceId}
            ref={virtuosoRef}
            scrollerRef={scrollerRef}
            className="min-h-0 flex-1 overflow-x-hidden overscroll-contain"
            style={{ overflowX: "hidden" }}
            data={displayedMessages}
            context={virtuosoContext}
            computeItemKey={(_, message) => message.key}
            initialTopMostItemIndex={{
              index: Math.max(0, displayedMessages.length - 1),
              align: "end",
            }}
            alignToBottom
            atBottomThreshold={112}
            followOutput={followOutput}
            atBottomStateChange={onAtBottomStateChange}
            totalListHeightChanged={onTotalListHeightChanged}
            increaseViewportBy={{ top: 600, bottom: 600 }}
            startReached={() => {
              conversation.loadOlder?.();
            }}
            components={virtuosoComponents}
            itemContent={(_, message) => (
              <div className="px-ui-4 sm:px-6">
                <div className="mx-auto w-full max-w-[64rem]">
                  <ErrorBoundary variant="inline" resetKey={message.key}>
                    <MessageRow
                      projectId={projectId}
                      message={message}
                      workspaceId={workspaceId}
                      canInteract={canInteract}
                    />
                    {message.role === "human" &&
                    message.messageId !== undefined &&
                    !answeredMessageIds.has(message.messageId) ? (
                      <ResponseStatusPanel
                        message={message}
                        projectId={projectId}
                        isRoot={canInteract}
                        actor={actor ?? ""}
                        token={token ?? undefined}
                        onResumed={conversation.retryHistory}
                        onLiveContentGrow={followLiveGrowth}
                      />
                    ) : null}
                  </ErrorBoundary>
                </div>
              </div>
            )}
          />
          {!atBottom ? (
            <div className="pointer-events-none absolute right-0 bottom-2 left-0 z-10 px-ui-4 sm:px-6">
              <div className="mx-auto flex w-full max-w-[64rem] justify-center">
                <Button
                  variant="quiet"
                  type="button"
                  className="pointer-events-auto min-h-8 min-w-8 rounded-full border border-solid border-border/75 bg-card/95 p-0 text-foreground shadow-float backdrop-blur-xs hover:bg-accent"
                  aria-label={t("views.conversationTab.scrollToBottom")}
                  title={t("views.conversationTab.scrollToBottom")}
                  onClick={scrollToBottom}
                >
                  <Icon name="arrow-down" size={15} />
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}
      {singleClarification !== undefined ? (
        <div className="arbor-thin-scroll mx-auto max-h-[min(36vh,24rem)] w-full max-w-[64rem] shrink-0 overflow-y-auto border-0 border-t border-solid border-border/45 px-ui-4 pt-2 pb-1 sm:px-6">
          <ClarificationCard
            key={singleClarification.requestId}
            request={singleClarification}
            projectId={projectId}
            actor={actor ?? undefined}
            token={token}
            collapsible
            collapsed={effectivePendingCollapsed}
            onToggleCollapsed={togglePendingCollapsed}
            toggleTestId="conversation-pending-toggle"
            onAnswered={() => {
              setPendingCollapsedOverride(null);
              void queryClient.invalidateQueries({
                queryKey: ["workspace-clarifications", workspaceId],
              });
              conversation.retryHistory();
            }}
          />
        </div>
      ) : totalPendingCount > 0 ? (
        <>
          <button
            type="button"
            data-testid="conversation-pending-toggle"
            aria-expanded={!effectivePendingCollapsed}
            onClick={togglePendingCollapsed}
            className="arbor-ui-ease w-full shrink-0 cursor-pointer border-0 border-y border-solid border-attention/25 bg-[color-mix(in_srgb,var(--arbor-attention)_10%,var(--arbor-paper))] text-left hover:bg-[color-mix(in_srgb,var(--arbor-attention)_16%,var(--arbor-paper))] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
          >
            <span className="mx-auto flex w-full max-w-[64rem] items-center justify-between gap-3 px-ui-4 py-1.5 sm:px-6">
              <span className="flex min-w-0 items-center gap-2 font-sans text-caption font-medium text-foreground">
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full bg-attention"
                />
                <span className="truncate tabular-nums">
                  {t("studio.conversationPendingItems", {
                    count: totalPendingCount,
                  })}
                </span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-solid border-border-strong/50 bg-card px-2.5 py-0.5 font-sans text-caption font-medium text-foreground shadow-xs">
                <span>
                  {effectivePendingCollapsed
                    ? t("studio.conversationPendingExpand")
                    : t("studio.conversationPendingCollapse")}
                </span>
                <Icon
                  name={
                    effectivePendingCollapsed ? "chevron-up" : "chevron-down"
                  }
                  size={12}
                  className="shrink-0"
                />
              </span>
            </span>
          </button>
          {!effectivePendingCollapsed ? (
            <div className="arbor-thin-scroll mx-auto max-h-[min(44vh,28rem)] w-full max-w-[64rem] shrink-0 overflow-y-auto px-ui-4 pt-1.5 pb-1 empty:hidden sm:px-6">
              <InlineApprovalCard
                projectId={projectId}
                workspaceId={workspaceId}
                proposalDetailsByKey={proposalDetailsByKey}
              />
              {clarifications.map((req) => (
                <ClarificationCard
                  key={req.requestId}
                  request={req}
                  projectId={projectId}
                  actor={actor ?? undefined}
                  token={token}
                  collapsible
                  onAnswered={() => {
                    if (pendingInboxCount === 0 && clarifications.length <= 1) {
                      setPendingCollapsedOverride(null);
                    }
                    void queryClient.invalidateQueries({
                      queryKey: ["workspace-clarifications", workspaceId],
                    });
                    conversation.retryHistory();
                  }}
                />
              ))}
            </div>
          ) : null}
        </>
      ) : null}
      {canInteract ? (
        <div className="mt-auto px-ui-4 pt-2 pb-5 sm:px-6">
          <div className="mx-auto flex w-full max-w-[64rem] flex-col gap-2">
            <SubmitHumanMessageForm
              key={workspaceId}
              actor={actor ?? ""}
              token={token ?? undefined}
              projectId={projectId}
              targetWorkspaceId={workspaceId}
              isResponseRunning={isResponseRunning}
              conversationCharCount={conversationCharCount}
              leadingToolbar={dockLeadingToolbar}
              trailingToolbar={dockTrailingToolbar}
              onOpenTranscript={onOpenTranscript}
              onExportMarkdown={
                conversation.messages.length > 0
                  ? exportConversationMarkdown
                  : undefined
              }
              onOpenSearch={
                conversation.messages.length > 0
                  ? () => {
                      setSearchOpen(true);
                      queueMicrotask(() => searchInputRef.current?.focus());
                    }
                  : undefined
              }
              stopAction={composerStopAction}
              onMessageSubmitted={pinToBottom}
            />
          </div>
        </div>
      ) : presented !== undefined && isRetired ? (
        <div className="mt-auto px-ui-4 pt-2 pb-4 sm:px-6">
          <div
            role="status"
            className="mx-auto flex w-full max-w-[64rem] flex-wrap items-center justify-between gap-3 rounded-xl border border-solid border-border/70 bg-card px-4 py-2.5 text-small text-muted-foreground shadow-card"
          >
            <span>{t("studio.workspaceRetiredReadOnly")}</span>
            {childExtraControls}
          </div>
        </div>
      ) : null}
    </div>
  );
}

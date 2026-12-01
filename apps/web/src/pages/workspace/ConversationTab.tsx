import { useEffect, useMemo, useRef, useState } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import { Virtuoso } from "react-virtuoso";
import { useViewQuery } from "../../api/useViewQuery.js";
import { SubmitHumanMessageForm } from "../../commands/forms/SubmitHumanMessageForm.js";
import { ArborMark } from "../../components/ArborMark.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
import { InlineApprovalCard } from "../../conversation/InlineApprovalCard.js";
import { useConversation } from "../../conversation/useConversation.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { useSession } from "../../session/SessionContext.js";
import { presentResponsibilityTree } from "../tree/treePresentation.js";
import { ConversationContextBar } from "./ConversationContextBar.js";
import { ConversationMessageRow } from "./ConversationMessageRow.js";
import { ConversationResponseStatus } from "./ConversationResponseStatus.js";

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

  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col",
        flush
          ? ""
          : "rounded-md border border-solid border-border bg-card overflow-hidden",
      )}
    >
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
        <div
          role="status"
          className="flex min-h-48 flex-1 flex-col items-center justify-center gap-ui-3 px-ui-5 py-ui-5 text-center"
        >
          <ArborMark className="size-10 text-branch" />
          {isRoot ? (
            <h3 className="m-0 text-title font-semibold tracking-tight">
              {t("views.conversationTab.startTitle")}
            </h3>
          ) : null}
          <p className="m-0 text-body font-medium text-muted-foreground">
            {t("views.conversationTab.empty")}
          </p>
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
              <div className="mx-auto w-full max-w-[880px] px-4 py-2">
                <ConversationMessageRow message={message} />
                {message.role === "human" &&
                message.messageId !== undefined &&
                !answeredMessageIds.has(message.messageId) ? (
                  <ConversationResponseStatus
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
      </div>
      {isRoot ? (
        <div className="mx-auto mb-3 mt-auto w-[calc(100%-1.5rem)] max-w-[880px] rounded-lg border border-solid border-border bg-card px-3 py-2 shadow-card transition-colors focus-within:border-primary [&_.arbor-field-label]:sr-only">
          <ConversationContextBar
            projectId={projectId}
            workspaceId={workspaceId}
          />
          <SubmitHumanMessageForm
            actor={actor ?? ""}
            token={token ?? undefined}
            projectId={projectId}
            targetWorkspaceId={workspaceId}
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
              <Icon name="edit" size={15} />
              {t("views.conversationTab.openSteer")}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

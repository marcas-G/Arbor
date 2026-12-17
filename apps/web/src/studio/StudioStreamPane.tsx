import type {
  TranscriptRes,
  TreeViewNode,
  ViewRequestMap,
} from "@arbor/api-contracts";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  fetchHostModelsConfig,
  type HostModelsSnapshot,
} from "../api/hostConfig.js";
import { subscribeModelConfigured } from "../api/modelConfigurationEvents.js";
import { fetchView, problemFromUnknown } from "../api/transport.js";
import { useViewQuery } from "../api/useViewQuery.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { Icon } from "../components/Icon.js";
import { PermissionModeSwitch } from "../components/PermissionModeSwitch.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { presentResponsibilityTree } from "../pages/tree/treePresentation.js";
import { ConversationTab } from "../pages/workspace/ConversationTab.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { useSession } from "../session/SessionContext.js";
import { TranscriptView } from "../views/TranscriptView.js";
import { StudioModelSwitcher } from "./StudioModelSwitcher.js";
import { deriveWorkspaceDotState, StudioStatusDot } from "./StudioStatusDot.js";

type ProjectId = ViewRequestMap["responsibility-tree"]["projectId"];

/**
 * Resolves the full ancestor chain `[root, ..., directParent, target]` for a
 * workspace node using server-projected `parentWorkspaceId` links.
 */
export function computeWorkspaceAncestorChain(
  nodes: ReadonlyArray<TreeViewNode>,
  target: TreeViewNode,
): ReadonlyArray<TreeViewNode> {
  const byId = new Map<string, TreeViewNode>(
    nodes.map((node) => [String(node.workspaceId), node] as const),
  );
  const chain: TreeViewNode[] = [target];
  const visited = new Set<string>([String(target.workspaceId)]);
  let current: TreeViewNode | undefined = target;
  while (current?.parentWorkspaceId != null) {
    const parentId = String(current.parentWorkspaceId);
    if (visited.has(parentId)) break;
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (parent === undefined) break;
    chain.push(parent);
    current = parent;
  }
  chain.reverse();
  return chain;
}

export function StudioStreamPane({
  projectId,
  hiddenOnMobile,
  streamWorkspaceId,
  knownRootWorkspaceId,
  showSplitHeader = false,
  onSelectWorkspace,
  onExitChildStream,
  onOpenModelSettings,
}: {
  readonly projectId: string;
  readonly hiddenOnMobile: boolean;
  readonly streamWorkspaceId: string | null;
  readonly knownRootWorkspaceId?: string | undefined;
  readonly showSplitHeader?: boolean | undefined;
  readonly onSelectWorkspace?: ((workspaceId: string) => void) | undefined;
  readonly onExitChildStream: () => void;
  readonly onOpenModelSettings?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { token, reportUnauthenticated } = useSession();
  const [subModeState, setSubModeState] = useState<{
    readonly workspaceId: string | null;
    readonly mode: "chat" | "transcript";
  }>({ workspaceId: null, mode: "chat" });

  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as ProjectId,
  });
  const treeNodes = Array.isArray(tree.data?.nodes) ? tree.data.nodes : [];
  const presented =
    tree.data === undefined ? undefined : presentResponsibilityTree(treeNodes);

  const rootWorkspace = presented?.root;
  const matchedStreamNode =
    streamWorkspaceId !== null
      ? treeNodes.find((n) => n.workspaceId === streamWorkspaceId)
      : undefined;
  const waitingForStreamNode =
    streamWorkspaceId !== null &&
    matchedStreamNode === undefined &&
    tree.isFetching;
  const activeNode = waitingForStreamNode
    ? undefined
    : (matchedStreamNode ?? rootWorkspace);
  const earlyChatWorkspaceId =
    activeNode?.workspaceId ??
    (tree.isPending
      ? (streamWorkspaceId ?? knownRootWorkspaceId ?? null)
      : null);
  const subMode: "chat" | "transcript" =
    subModeState.workspaceId === earlyChatWorkspaceId
      ? subModeState.mode
      : "chat";
  const setSubMode = (mode: "chat" | "transcript"): void => {
    setSubModeState({ workspaceId: earlyChatWorkspaceId, mode });
  };

  useEffect(() => {
    const onPrefill = (event: Event): void => {
      const detail = (
        event as CustomEvent<{
          readonly workspaceId?: string;
          readonly text?: string;
        }>
      ).detail;
      if (detail === undefined || typeof detail.text !== "string") return;
      if (detail.workspaceId !== undefined) {
        const target = treeNodes.find(
          (node) => node.workspaceId === detail.workspaceId,
        );
        if (target?.status === "retired") return;
      } else if (activeNode?.status === "retired") {
        return;
      }
      setSubModeState({ workspaceId: null, mode: "chat" });
    };
    window.addEventListener("arbor:composer-prefill", onPrefill);
    return () =>
      window.removeEventListener("arbor:composer-prefill", onPrefill);
  }, [activeNode?.status, treeNodes]);
  const isChildStream =
    activeNode !== undefined &&
    rootWorkspace !== undefined &&
    activeNode.workspaceId !== rootWorkspace.workspaceId;
  const ancestorChain =
    isChildStream && activeNode !== undefined
      ? computeWorkspaceAncestorChain(treeNodes, activeNode)
      : [];

  const transcriptQuery = useInfiniteQuery({
    queryKey: [
      "view",
      "transcript",
      { workspaceId: activeNode?.workspaceId, conversationOnly: false },
    ],
    enabled:
      subMode === "transcript" && activeNode !== undefined && token !== null,
    initialPageParam: undefined as string | undefined,
    maxPages: 10,
    queryFn: async ({ pageParam, signal }): Promise<TranscriptRes> => {
      const outcome = await fetchView(
        "transcript",
        {
          workspaceId: activeNode?.workspaceId as never,
          conversationOnly: false,
          limit: 30,
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        { token, signal, onUnauthenticated: reportUnauthenticated },
      );
      if (!outcome.ok) throw outcome.problem;
      return outcome.dto;
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });

  const transcriptEntries =
    transcriptQuery.data?.pages.flatMap((p) => p.entries) ?? [];

  const hostModelsQuery = useQuery<HostModelsSnapshot>({
    queryKey: ["host-config", "models", token],
    queryFn: ({ signal }) =>
      fetchHostModelsConfig({
        token,
        signal,
        onUnauthenticated: reportUnauthenticated,
      }),
    enabled: token !== null && onOpenModelSettings !== undefined,
    staleTime: 60_000,
    retry: false,
  });
  const cachedHostModels = hostModelsQuery.data;

  const queryClient = useQueryClient();
  useEffect(() => {
    return subscribeModelConfigured(() => {
      void queryClient.invalidateQueries({
        queryKey: ["host-config", "models"],
      });
    });
  }, [queryClient]);

  const showContextualHeader =
    showSplitHeader ||
    (isChildStream && activeNode !== undefined) ||
    subMode === "transcript";

  const activeIsExecuting = Boolean(
    activeNode?.isExecuting || activeNode?.currentWork?.activeExecution != null,
  );

  return (
    <section
      className={`flex min-h-0 min-w-0 flex-1 flex-col bg-background max-[64rem]:min-h-60 max-[48rem]:min-h-[20rem] ${hiddenOnMobile ? "max-[48rem]:hidden" : ""}`}
      aria-label={t("views.workbench.chatTitle")}
    >
      <h2 className="sr-only">{t("views.workbench.chatTitle")}</h2>
      {showContextualHeader ? (
        <header className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/60 bg-background px-ui-4 py-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {isChildStream && activeNode !== undefined ? (
              <>
                <span className="sr-only">
                  {t("studio.streamViewingChild", { name: activeNode.name })}
                </span>
                <nav
                  aria-label={t("studio.streamBreadcrumbAria")}
                  data-testid="stream-ancestor-breadcrumb"
                  className="flex min-w-0 flex-wrap items-center gap-1 font-sans text-caption"
                >
                  {ancestorChain.map((crumb, idx) => {
                    const isLast = idx === ancestorChain.length - 1;
                    return (
                      <span
                        key={crumb.workspaceId}
                        className="inline-flex min-w-0 items-center gap-1"
                      >
                        {idx > 0 ? (
                          <span
                            aria-hidden="true"
                            className="select-none text-subtle"
                          >
                            ›
                          </span>
                        ) : null}
                        {isLast ? (
                          <span
                            aria-current="page"
                            className="max-w-[16rem] truncate font-medium text-foreground"
                          >
                            {crumb.name}
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              if (crumb.parentWorkspaceId === null) {
                                onExitChildStream();
                              } else if (onSelectWorkspace !== undefined) {
                                onSelectWorkspace(crumb.workspaceId);
                              } else {
                                onExitChildStream();
                              }
                            }}
                            className="arbor-ui-ease max-w-[12rem] cursor-pointer truncate rounded border-0 bg-transparent px-1 py-0.5 font-sans text-caption text-muted-foreground hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            {crumb.name}
                          </button>
                        )}
                      </span>
                    );
                  })}
                </nav>
                <Button
                  variant="quiet"
                  className="min-h-6 h-6 px-2 py-0 text-caption"
                  onClick={onExitChildStream}
                >
                  {t("studio.streamBackToRoot")}
                </Button>
              </>
            ) : subMode === "transcript" ? (
              <span className="font-sans text-caption font-medium text-muted-foreground">
                {t("studio.streamTranscript")}
              </span>
            ) : activeNode !== undefined ? (
              <span className="inline-flex min-w-0 items-center gap-1.5 font-sans text-caption font-medium text-foreground">
                <StudioStatusDot
                  state={deriveWorkspaceDotState({
                    status: activeNode.status,
                    currentWorkStatus: activeNode.currentWork?.status,
                    activeExecutionPresent: activeIsExecuting,
                    waitingExternal: Boolean(activeNode.waitingExternal),
                    actionRequired: 0,
                    attention: 0,
                  })}
                />
                <span className="truncate">{activeNode.name}</span>
              </span>
            ) : (
              <span className="font-sans text-caption font-medium text-muted-foreground">
                {t("studio.streamChat")}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {subMode === "transcript" ? (
              <Button
                variant="quiet"
                className="min-h-6 h-6 px-2 py-0 text-caption"
                onClick={() => setSubMode("chat")}
              >
                {t("studio.streamChat")}
              </Button>
            ) : isChildStream || showSplitHeader ? (
              <Button
                variant="quiet"
                className="min-h-6 h-6 px-2 py-0 text-caption"
                onClick={() => setSubMode("transcript")}
              >
                <Icon name="activity" size={12} />
                <span>{t("studio.streamTranscript")}</span>
              </Button>
            ) : null}
          </div>
        </header>
      ) : null}

      {(tree.isPending && earlyChatWorkspaceId === null) ||
      (waitingForStreamNode && earlyChatWorkspaceId === null) ? (
        <div className="p-ui-3">
          <Empty>{t("views.workbench.preparingChat")}</Empty>
        </div>
      ) : tree.isError ? (
        <div className="p-ui-3">
          <ProblemCard
            problem={problemFromUnknown(tree.error)}
            onRetry={() => {
              void tree.refetch();
            }}
          />
        </div>
      ) : earlyChatWorkspaceId === null ||
        (!tree.isPending &&
          (presented === null ||
            presented === undefined ||
            activeNode === undefined)) ? (
        <div className="p-ui-3">
          <Empty>{t("views.workbench.chatUnavailable")}</Empty>
        </div>
      ) : subMode === "transcript" && activeNode !== undefined ? (
        <div className="arbor-thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-ui-4 py-ui-3 sm:px-6">
          <div className="mx-auto flex w-full max-w-[64rem] flex-col gap-3">
            {transcriptQuery.isPending ? (
              <Empty>{t("views.loading")}</Empty>
            ) : transcriptQuery.isError ? (
              <ProblemCard
                problem={problemFromUnknown(transcriptQuery.error)}
                onRetry={() => void transcriptQuery.refetch()}
              />
            ) : (
              <ErrorBoundary
                variant="inline"
                resetKey={`transcript:${activeNode.workspaceId}`}
              >
                <TranscriptView
                  res={{
                    entries: transcriptEntries,
                    ...(transcriptQuery.hasNextPage
                      ? { nextCursor: "more" }
                      : {}),
                  }}
                  isLoadingMore={transcriptQuery.isFetchingNextPage}
                  onLoadMore={() => {
                    if (transcriptQuery.hasNextPage) {
                      void transcriptQuery.fetchNextPage();
                    }
                  }}
                />
              </ErrorBoundary>
            )}
          </div>
        </div>
      ) : (
        <ErrorBoundary
          variant="inline"
          resetKey={`chat:${earlyChatWorkspaceId}`}
        >
          <ConversationTab
            key={earlyChatWorkspaceId}
            projectId={projectId}
            workspaceId={earlyChatWorkspaceId}
            optimisticInteractive={activeNode === undefined && tree.isPending}
            flush
            dockLeadingToolbar={
              onOpenModelSettings !== undefined ? (
                <StudioModelSwitcher
                  token={token}
                  hostModels={cachedHostModels}
                  loading={hostModelsQuery.isPending}
                  onUnauthenticated={reportUnauthenticated}
                  onOpenModelSettings={onOpenModelSettings}
                />
              ) : undefined
            }
            dockTrailingToolbar={
              <PermissionModeSwitch
                projectId={projectId}
                workspaceId={earlyChatWorkspaceId}
                disabled={activeNode?.status === "retired"}
                variant="dropdown"
              />
            }
            onOpenTranscript={() => setSubMode("transcript")}
            childExtraControls={
              <button
                type="button"
                onClick={() => setSubMode("transcript")}
                title={t("studio.streamTranscript")}
                className="arbor-ui-ease inline-flex min-h-7 cursor-pointer items-center gap-1 rounded-lg border-0 bg-transparent px-2.5 py-0.5 font-sans text-small text-subtle hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <Icon name="activity" size={12} className="shrink-0" />
                <span>{t("studio.streamTranscript")}</span>
              </button>
            }
          />
        </ErrorBoundary>
      )}
    </section>
  );
}

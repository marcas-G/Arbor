import type { ViewRequestMap } from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import type { Route } from "../../api/router.js";
import { navigate } from "../../api/router.js";
import {
  type ProjectDirectoryEntry,
  problemFromUnknown,
  type ViewOutcome,
} from "../../api/transport.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
import { Sheet } from "../../components/Sheet.js";
import { useCompactLayout } from "../../components/useCompactLayout.js";
import { buildConversationTranscriptQueryOptions } from "../../conversation/useConversation.js";
import { ErrorBoundary } from "../../ErrorBoundary.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { cn } from "../../lib/utils.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { useSession } from "../../session/SessionContext.js";
import {
  type StudioInspectorTab,
  useStudio,
} from "../../studio/StudioContext.js";
import { StudioInspector } from "../../studio/StudioInspector.js";
import { StudioStreamPane } from "../../studio/StudioStreamPane.js";
import { StudioTopologyCanvas } from "../../studio/StudioTopologyCanvas.js";
import { StudioTriageInbox } from "../../studio/StudioTriageInbox.js";
import { StudioWorkspacePane } from "../../studio/StudioWorkspacePane.js";
import {
  BOILERPLATE_ACTIVATION_SUMMARY,
  ChildWorkspaceActivationBar,
  InlineWorkspaceActivateButton,
} from "../../studio/WorkspaceActivationActionBar.js";
import { writeLastProjectId } from "../bootstrap/lastProjectPreference.js";
import { presentResponsibilityTree } from "../tree/treePresentation.js";
import {
  MAX_TREE_BASIS,
  MIN_TREE_BASIS,
  useStudioInspectorWidthPreference,
  useWorkbenchLayoutPreference,
} from "./layoutPreference.js";
import {
  useWorkbenchComposerPrefill,
  useWorkbenchInspectorTab,
  useWorkbenchSplitResize,
} from "./useWorkbenchInteractions.js";

type ProjectId = ViewRequestMap["responsibility-tree"]["projectId"];
type AttentionProjectId = ViewRequestMap["attention"]["projectId"];

export {
  DEFAULT_WORKBENCH_LAYOUT,
  parseWorkbenchLayout,
  WORKBENCH_LAYOUT_KEY,
  type WorkbenchLayoutPreference,
  type WorkbenchPaneOrder,
} from "./layoutPreference.js";

export function RootWorkbenchPage({
  route,
}: {
  readonly route: Extract<Route, { readonly name: "workbench" }>;
}) {
  const { t } = useI18n();
  const studio = useStudio();
  const session = useSession();
  const queryClient = useQueryClient();
  const compact = useCompactLayout();
  const mobileViewport = useCompactLayout(768);
  const [layout, setLayout] = useWorkbenchLayoutPreference();
  const [inspectorBasis, setInspectorBasis] =
    useStudioInspectorWidthPreference();
  const [mobilePane, setMobilePane] = useState<"tree" | "conversation">(
    "conversation",
  );
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const [localStreamId, setLocalStreamId] = useState<string | null>(null);
  const [localInspectorOpen, setLocalInspectorOpen] = useState(false);
  const [localInspectorTab, setLocalInspectorTab] =
    useState<StudioInspectorTab>("diff");

  const layoutRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    writeLastProjectId(route.projectId);
  }, [route.projectId]);

  const cachedDirectory = queryClient.getQueryData<
    ViewOutcome<{ readonly projects: ReadonlyArray<ProjectDirectoryEntry> }>
  >(["project-directory"]);
  const cachedProject =
    cachedDirectory?.ok === true
      ? cachedDirectory.dto.projects.find(
          (project) => project.projectId === route.projectId,
        )
      : undefined;
  const knownRootWorkspaceId =
    cachedProject?.lifecycle === "Open"
      ? cachedProject.rootWorkspaceId
      : undefined;

  const projectTree = useViewQuery("responsibility-tree", {
    projectId: route.projectId as ProjectId,
  });
  const attention = useViewQuery("attention", {
    projectId: route.projectId as AttentionProjectId,
  });
  const attentionRows = Array.isArray(attention.data?.rows)
    ? attention.data.rows
    : [];
  const pendingActivationRows = attentionRows.filter(
    (row) => row.source === "WorkspaceResourceActivationPending",
  );
  const treeNodes = Array.isArray(projectTree.data?.nodes)
    ? projectTree.data.nodes
    : [];
  const projectTreePresented =
    projectTree.data === undefined
      ? undefined
      : presentResponsibilityTree(treeNodes);
  const rootInboxWorkspaceId = projectTreePresented?.root.workspaceId;
  useViewQuery(
    "inbox-view",
    rootInboxWorkspaceId !== undefined
      ? { workspaceId: rootInboxWorkspaceId }
      : null,
  );

  const selectedWorkspaceId = studio.hasProvider
    ? studio.inspectedWorkspaceId
    : localSelectedId;
  const activeStreamWorkspaceId = studio.hasProvider
    ? studio.streamWorkspaceId
    : localStreamId;

  useEffect(() => {
    const earlyWorkspaceId = activeStreamWorkspaceId ?? knownRootWorkspaceId;
    if (earlyWorkspaceId === undefined || session.token === null) return;
    void queryClient.prefetchInfiniteQuery(
      buildConversationTranscriptQueryOptions(
        earlyWorkspaceId,
        session.token,
        session.reportUnauthenticated,
      ),
    );
  }, [
    activeStreamWorkspaceId,
    knownRootWorkspaceId,
    queryClient,
    session.reportUnauthenticated,
    session.token,
  ]);
  const effectiveInspectorOpen = studio.hasProvider
    ? studio.inspectorOpen
    : localInspectorOpen;
  const effectiveStudioMode = !studio.hasProvider
    ? "split"
    : mobileViewport && studio.studioMode === "split"
      ? "stream"
      : studio.studioMode;

  const selectWorkspace = (id: string): void => {
    if (studio.hasProvider) {
      if (studio.studioMode === "split") {
        studio.setStreamWorkspaceId(id);
      } else {
        studio.setInspectedWorkspaceId(id);
      }
    } else {
      setLocalSelectedId(id);
    }
  };

  const diveWorkspace = (id: string): void => {
    if (studio.hasProvider) {
      studio.setInspectedWorkspaceId(id);
      studio.setStreamWorkspaceId(id);
      if (studio.studioMode !== "stream" && studio.studioMode !== "split") {
        studio.setStudioMode("stream");
      }
    } else {
      setLocalSelectedId(id);
      setLocalStreamId(id);
    }
    setMobilePane("conversation");
  };

  const openInspector = (): void => {
    if (studio.hasProvider) studio.setInspectorOpen(true);
    else setLocalInspectorOpen(true);
  };

  const closeInspector = (): void => {
    if (studio.hasProvider) studio.setInspectorOpen(false);
    else setLocalInspectorOpen(false);
  };

  const toggleInspector = (): void => {
    if (studio.hasProvider) studio.toggleInspector();
    else setLocalInspectorOpen((prev) => !prev);
  };

  const targetInspectedWorkspaceId =
    selectedWorkspaceId ?? activeStreamWorkspaceId;
  const inspectedNode =
    treeNodes.find((n) => n.workspaceId === targetInspectedWorkspaceId) ??
    projectTreePresented?.root;

  const projectOverview =
    projectTree.data === undefined ||
    projectTreePresented === undefined ||
    projectTreePresented === null
      ? undefined
      : {
          rootName: projectTreePresented.root.name,
          workspaceCount: treeNodes.length,
          runningCount: treeNodes.filter((node) =>
            Boolean(
              node.isExecuting || node.currentWork?.activeExecution != null,
            ),
          ).length,
          attention: projectTreePresented.root.subtreeAttention.attention,
          actionRequired:
            projectTreePresented.root.subtreeAttention.actionRequired,
        };

  const { setTreeBasis, startResize, swapPanes, resetTreeBasis } =
    useWorkbenchSplitResize(layoutRef, layout, setLayout);

  const workspacePane = (
    <ErrorBoundary key="tree" variant="inline" resetKey={route.projectId}>
      <StudioWorkspacePane
        projectId={route.projectId}
        hiddenOnMobile={mobilePane !== "tree"}
        selectedId={
          selectedWorkspaceId ??
          activeStreamWorkspaceId ??
          projectTreePresented?.root.workspaceId ??
          null
        }
        inspectorOpen={effectiveInspectorOpen}
        onSelectWorkspace={selectWorkspace}
        onDiveWorkspace={diveWorkspace}
        onOpenInspector={openInspector}
        onToggleInspector={toggleInspector}
      />
    </ErrorBoundary>
  );

  const layoutStyle = {
    "--workbench-tree-basis": `${String(layout.treeBasis)}%`,
  } as CSSProperties;

  const isSplitMode = effectiveStudioMode === "split";
  const hasInspectorSurface = effectiveStudioMode !== "inbox";
  const inspectorInSheet = hasInspectorSurface && compact;

  useWorkbenchComposerPrefill({
    treeNodes,
    effectiveStudioMode,
    activeStreamWorkspaceId,
    inspectorInSheet,
    effectiveInspectorOpen,
    diveWorkspace,
    closeInspector,
  });

  useWorkbenchInspectorTab({
    treeNodes,
    onOpenInspectorTab: ({ workspaceId, tab }) => {
      if (workspaceId !== undefined) {
        if (studio.hasProvider) studio.setInspectedWorkspaceId(workspaceId);
        else setLocalSelectedId(workspaceId);
      }
      if (tab !== undefined) {
        if (studio.hasProvider) studio.setInspectorTab(tab);
        else setLocalInspectorTab(tab);
      }
      if (studio.hasProvider && studio.studioMode === "inbox") {
        studio.setStudioMode("stream");
      }
      openInspector();
    },
  });

  const unifiedStreamOrSplitSurface = (
    <div
      ref={layoutRef}
      className={cn(
        "group/workbench grid min-h-0 flex-1 items-stretch overflow-hidden bg-background",
        isSplitMode
          ? "grid-cols-[minmax(0,var(--workbench-tree-basis))_1px_minmax(0,1fr)] data-[order=conversation-first]:grid-cols-[minmax(0,1fr)_1px_minmax(0,var(--workbench-tree-basis))] max-[64rem]:grid-cols-1 max-[64rem]:overflow-visible max-[64rem]:data-[order=conversation-first]:grid-cols-1"
          : "grid-cols-1",
      )}
      style={isSplitMode ? layoutStyle : undefined}
      data-testid={isSplitMode ? "workbench-layout" : undefined}
      data-order={isSplitMode ? layout.order : undefined}
      data-tree-basis={isSplitMode ? layout.treeBasis : undefined}
      data-mobile-pane={isSplitMode ? mobilePane : undefined}
    >
      {isSplitMode ? (
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-col",
            layout.order === "tree-first" ? "order-1" : "order-3",
          )}
        >
          {workspacePane}
        </div>
      ) : null}
      {isSplitMode ? (
        <hr
          aria-orientation="vertical"
          aria-label={t("views.workbench.resizeAriaLabel")}
          aria-valuemin={MIN_TREE_BASIS}
          aria-valuemax={MAX_TREE_BASIS}
          aria-valuenow={layout.treeBasis}
          tabIndex={0}
          className="relative z-10 order-2 m-0 w-full cursor-col-resize touch-none border-0 bg-border transition-colors before:absolute before:inset-y-0 before:-right-1.5 before:-left-1.5 before:content-[''] hover:bg-primary focus-visible:bg-primary focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring max-[64rem]:hidden"
          onPointerDown={startResize}
          onDoubleClick={resetTreeBasis}
          onKeyDown={(event) => {
            const delta = layout.order === "tree-first" ? 2 : -2;
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              setTreeBasis(layout.treeBasis - delta);
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              setTreeBasis(layout.treeBasis + delta);
            } else if (event.key === "Home") {
              event.preventDefault();
              setTreeBasis(MIN_TREE_BASIS);
            } else if (event.key === "End") {
              event.preventDefault();
              setTreeBasis(MAX_TREE_BASIS);
            }
          }}
        />
      ) : null}
      <div
        key="stable-stream-slot"
        className={cn(
          "flex min-h-0 min-w-0 flex-col",
          isSplitMode
            ? layout.order === "tree-first"
              ? "order-3"
              : "order-1"
            : "order-1",
        )}
      >
        <ErrorBoundary
          variant="inline"
          resetKey={`stream:${route.projectId}:${activeStreamWorkspaceId ?? ""}`}
        >
          <StudioStreamPane
            projectId={route.projectId}
            hiddenOnMobile={isSplitMode ? mobilePane !== "conversation" : false}
            streamWorkspaceId={activeStreamWorkspaceId}
            knownRootWorkspaceId={knownRootWorkspaceId}
            showSplitHeader={isSplitMode}
            onSelectWorkspace={(targetWsId) => {
              if (targetWsId === projectTreePresented?.root.workspaceId) {
                if (studio.hasProvider) studio.setStreamWorkspaceId(null);
                else {
                  setLocalSelectedId(null);
                  setLocalStreamId(null);
                }
                return;
              }
              diveWorkspace(targetWsId);
            }}
            onExitChildStream={() => {
              if (studio.hasProvider) studio.setStreamWorkspaceId(null);
              else {
                setLocalSelectedId(null);
                setLocalStreamId(null);
              }
            }}
            onOpenModelSettings={() => studio.setSettingsModalOpen(true)}
          />
        </ErrorBoundary>
      </div>
    </div>
  );

  const showStandaloneHeader = !studio.hasProvider;
  const hasPendingActivation = pendingActivationRows.length > 0;
  const activationActionRequiredCount = pendingActivationRows.filter(
    (row) => row.severity === "ActionRequired",
  ).length;
  const activationAttentionCount = pendingActivationRows.filter(
    (row) => row.severity === "Attention",
  ).length;
  const stripActionRequired = Math.max(
    0,
    (projectOverview?.actionRequired ?? 0) -
      (hasPendingActivation ? activationActionRequiredCount : 0),
  );
  const stripAttention = Math.max(
    0,
    (projectOverview?.attention ?? 0) -
      (hasPendingActivation ? activationAttentionCount : 0),
  );
  const showStudioAlertStrip =
    studio.hasProvider &&
    effectiveStudioMode !== "inbox" &&
    projectOverview !== undefined &&
    (stripAttention > 0 || stripActionRequired > 0);

  return (
    <div
      data-studio-workbench-surface="true"
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      {showStandaloneHeader ? (
        <header className="flex min-h-[28px] flex-wrap items-center justify-between gap-x-ui-4 gap-y-1 border-0 border-b border-solid border-border/55 bg-rail/45 px-ui-3 py-0.5 [&_h1]:m-0 [&_h1]:text-caption [&_h1]:font-medium [&_h1]:text-subtle">
          <div className="flex min-w-0 flex-wrap items-center gap-x-ui-2 gap-y-1">
            <h1>{t("views.workbench.title")}</h1>
            {projectOverview === undefined ? null : (
              <section
                className="flex min-w-0 flex-wrap items-center gap-x-ui-2 gap-y-1"
                aria-label={t("views.workbench.overviewAriaLabel")}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5 border-0 border-l border-solid border-border/80 pl-ui-2 text-caption text-subtle">
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-accent-foreground"
                    aria-hidden="true"
                  />
                  <strong className="truncate font-medium text-foreground">
                    {t("views.workbench.mainWorkspace", {
                      name: projectOverview.rootName,
                    })}
                  </strong>
                </span>
                <dl className="m-0 flex flex-wrap items-center gap-x-2.5 gap-y-1 border-0 border-l border-solid border-border/80 pl-ui-2 font-mono text-caption tabular-nums [&>div]:inline-flex [&>div]:items-baseline [&>div]:gap-1 [&_dt]:font-sans [&_dt]:text-caption [&_dt]:text-subtle [&_dd]:m-0 [&_dd]:font-medium [&_dd]:text-muted-foreground">
                  <div>
                    <dt>{t("views.workbench.workspaceCount")}</dt>
                    <dd>{projectOverview.workspaceCount}</dd>
                  </div>
                  <div>
                    <dt>{t("views.workbench.runningCount")}</dt>
                    <dd>{projectOverview.runningCount}</dd>
                  </div>
                  <div>
                    <dt>{t("views.workbench.attentionCount")}</dt>
                    <dd>
                      <button
                        type="button"
                        className="cursor-pointer border-0 bg-transparent p-0 font-mono text-caption font-medium text-muted-foreground underline-offset-2 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        aria-label={`${t("views.workbench.attentionCount")} ${String(projectOverview.attention)}`}
                        onClick={() => {
                          navigate({
                            name: "attention",
                            projectId: route.projectId,
                          });
                        }}
                      >
                        {projectOverview.attention}
                      </button>
                    </dd>
                  </div>
                  <div>
                    <dt>{t("views.workbench.actionRequiredCount")}</dt>
                    <dd>
                      <button
                        type="button"
                        className="cursor-pointer border-0 bg-transparent p-0 font-mono text-caption font-medium text-muted-foreground underline-offset-2 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        aria-label={`${t("views.workbench.actionRequiredCount")} ${String(projectOverview.actionRequired)}`}
                        onClick={() => {
                          navigate({
                            name: "queue",
                            projectId: route.projectId,
                          });
                        }}
                      >
                        {projectOverview.actionRequired}
                      </button>
                    </dd>
                  </div>
                </dl>
              </section>
            )}
          </div>

          {effectiveStudioMode === "split" ? (
            <div className="flex items-center gap-0.5 max-[48rem]:hidden [&_.arbor-button]:min-h-6 [&_.arbor-button]:h-6 [&_.arbor-button]:w-6 [&_.arbor-button]:px-0 [&_.arbor-button]:py-0 [&_.arbor-button]:text-subtle hover:[&_.arbor-button]:text-foreground">
              <span className="sr-only">
                {t("views.workbench.layoutLabel")}
              </span>
              <Button
                variant="quiet"
                aria-label={t("views.workbench.swapPanes")}
                title={t("views.workbench.swapPanes")}
                onClick={swapPanes}
              >
                <Icon name="swap" size={13} />
              </Button>
              <Button
                variant="quiet"
                aria-label={t("views.workbench.resetSplit")}
                title={t("views.workbench.resetSplit")}
                onClick={resetTreeBasis}
              >
                <Icon name="reset" size={13} />
              </Button>
            </div>
          ) : null}
        </header>
      ) : showStudioAlertStrip ? (
        <button
          type="button"
          onClick={() => studio.setStudioMode("inbox")}
          data-testid="studio-attention-banner"
          className="flex min-h-7 w-full cursor-pointer flex-wrap items-center gap-3 border-0 border-b border-solid border-border/60 bg-[color-mix(in_srgb,var(--arbor-attention)_7%,var(--arbor-paper))] px-ui-4 py-1 text-left font-sans text-caption transition-colors hover:bg-[color-mix(in_srgb,var(--arbor-attention)_12%,var(--arbor-paper))] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
        >
          {stripActionRequired > 0 ? (
            <span className="font-medium text-attention">
              {t("views.workspace.actionRequiredBadge", {
                count: stripActionRequired,
              })}
            </span>
          ) : null}
          {stripAttention > 0 ? (
            <span className="text-muted-foreground">
              {t("views.workspace.attentionBadge", {
                count: stripAttention,
              })}
            </span>
          ) : null}
        </button>
      ) : null}

      {attention.isError ? (
        <section
          className="flex flex-col gap-2 border-0 border-b border-l-2 border-solid border-border border-l-attention bg-surface-subtle px-ui-4 py-ui-2"
          aria-label={t("views.attentionPage.title")}
        >
          <p className="m-0 text-small text-foreground" role="status">
            {t("views.attentionPage.loadActivationWarning")}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="quiet"
              onClick={() => {
                navigate({ name: "attention", projectId: route.projectId });
              }}
            >
              {t("views.workbench.openAttention")}
            </Button>
            <Button
              variant="quiet"
              onClick={() => {
                void attention.refetch();
              }}
            >
              {t("views.workbench.refreshStatus")}
            </Button>
          </div>
          <ProblemCard
            problem={problemFromUnknown(attention.error)}
            onRetry={() => {
              void attention.refetch();
            }}
          />
        </section>
      ) : hasPendingActivation && effectiveStudioMode !== "inbox" ? (
        pendingActivationRows.map((row) => {
          const targetNode = treeNodes.find(
            (n) => n.workspaceId === row.targetWorkspaceId,
          );
          if (
            targetNode !== undefined &&
            targetNode.parentWorkspaceId != null
          ) {
            return (
              <ChildWorkspaceActivationBar
                key={row.dedupKey}
                workspaceId={row.targetWorkspaceId}
                workspaceName={targetNode.name}
                onRefresh={() => {
                  void attention.refetch();
                  void projectTree.refetch();
                }}
              />
            );
          }
          return (
            <section
              key={row.dedupKey}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-0 border-b border-solid border-border/65 bg-surface-subtle/75 px-ui-4 py-1 text-caption"
              aria-label={t("views.attentionPage.title")}
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                <p
                  className="m-0 text-caption text-muted-foreground"
                  role="status"
                >
                  {t("views.attentionPage.activationPendingBanner")}
                </p>
                {row.summaryRef !== BOILERPLATE_ACTIVATION_SUMMARY ? (
                  <details className="text-caption text-subtle">
                    <summary className="cursor-pointer select-none hover:text-muted-foreground">
                      {t("studio.responseDetailsToggle")}
                    </summary>
                    <span className="mt-0.5 block font-mono text-caption text-muted-foreground">
                      {row.summaryRef}
                    </span>
                  </details>
                ) : (
                  <span className="sr-only">{row.summaryRef}</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <InlineWorkspaceActivateButton
                  workspaceId={row.targetWorkspaceId}
                  onActivated={() => {
                    void attention.refetch();
                    void projectTree.refetch();
                  }}
                />
                <Button
                  variant="quiet"
                  className="min-h-6 h-6 px-2 py-0 text-caption"
                  onClick={() => {
                    navigate({ name: "attention", projectId: route.projectId });
                  }}
                >
                  {t("views.workbench.openAttention")}
                </Button>
                <Button
                  variant="quiet"
                  className="min-h-6 h-6 px-2 py-0 text-caption"
                  onClick={() => {
                    void attention.refetch();
                  }}
                >
                  {t("views.workbench.refreshStatus")}
                </Button>
              </div>
            </section>
          );
        })
      ) : null}

      {effectiveStudioMode === "split" ? (
        <fieldset
          className="m-0 hidden min-w-0 gap-1 border-0 border-b border-solid border-border bg-rail-raised p-1.5 max-[48rem]:flex"
          aria-label={t("views.workbench.mobilePaneAriaLabel")}
        >
          <button
            type="button"
            aria-pressed={mobilePane === "tree"}
            className={
              mobilePane === "tree"
                ? "arbor-ui-ease min-h-8 flex-1 rounded-sm border-0 bg-popover font-sans text-caption font-medium text-foreground shadow-card"
                : "arbor-ui-ease min-h-8 flex-1 rounded-sm border-0 bg-transparent font-sans text-caption text-subtle"
            }
            onClick={() => setMobilePane("tree")}
          >
            {t("views.workbench.treeTitle")}
          </button>
          <button
            type="button"
            aria-pressed={mobilePane === "conversation"}
            className={
              mobilePane === "conversation"
                ? "arbor-ui-ease min-h-8 flex-1 rounded-sm border-0 bg-popover font-sans text-caption font-medium text-foreground shadow-card"
                : "arbor-ui-ease min-h-8 flex-1 rounded-sm border-0 bg-transparent font-sans text-caption text-subtle"
            }
            onClick={() => setMobilePane("conversation")}
          >
            {t("views.workbench.chatTitle")}
          </button>
        </fieldset>
      ) : null}

      {effectiveStudioMode === "inbox" ? (
        <StudioTriageInbox
          projectId={route.projectId}
          workspaces={treeNodes}
          onDiveWorkspace={diveWorkspace}
          onBackToStream={
            studio.hasProvider
              ? () => studio.setStudioMode("stream")
              : undefined
          }
        />
      ) : (
        <Group
          orientation="horizontal"
          className="min-h-0 flex-1"
          onLayoutChanged={(nextLayout, meta) => {
            if (!meta.isUserInteraction) return;
            const pct = nextLayout["studio-inspector-panel"];
            if (typeof pct === "number" && Number.isFinite(pct)) {
              setInspectorBasis(pct);
            }
          }}
        >
          <Panel
            id="studio-primary-surface"
            defaultSize={
              effectiveInspectorOpen && !inspectorInSheet
                ? `${String(100 - inspectorBasis)}%`
                : "100%"
            }
            minSize={320}
            className="flex min-h-0 flex-col"
          >
            {effectiveStudioMode === "graph" ? (
              projectTree.isPending ? (
                <div className="p-ui-4">
                  <Empty>{t("views.workbench.loadingWorkspaces")}</Empty>
                </div>
              ) : projectTree.isError ? (
                <div className="p-ui-4">
                  <ProblemCard
                    problem={problemFromUnknown(projectTree.error)}
                    onRetry={() => void projectTree.refetch()}
                  />
                </div>
              ) : (
                <StudioTopologyCanvas
                  nodes={treeNodes}
                  attentionRows={attentionRows}
                  selectedWorkspaceId={
                    selectedWorkspaceId ??
                    activeStreamWorkspaceId ??
                    projectTreePresented?.root.workspaceId ??
                    null
                  }
                  onSelectWorkspace={selectWorkspace}
                  onDiveWorkspace={diveWorkspace}
                  className="h-full"
                />
              )
            ) : (
              unifiedStreamOrSplitSurface
            )}
          </Panel>
          {effectiveInspectorOpen && !inspectorInSheet ? (
            <>
              <Separator className="relative z-10 w-1 cursor-col-resize bg-transparent transition-colors hover:bg-primary/30 focus-visible:bg-primary focus-visible:outline-none" />
              <Panel
                id="studio-inspector-panel"
                defaultSize={`${String(inspectorBasis)}%`}
                minSize={300}
                maxSize={520}
              >
                <StudioInspector
                  projectId={route.projectId}
                  node={inspectedNode}
                  nodes={treeNodes}
                  controlledTab={
                    !studio.hasProvider ? localInspectorTab : undefined
                  }
                  onTabChange={
                    !studio.hasProvider ? setLocalInspectorTab : undefined
                  }
                  onClose={closeInspector}
                />
              </Panel>
            </>
          ) : null}
        </Group>
      )}

      {inspectorInSheet ? (
        <Sheet
          open={effectiveInspectorOpen}
          title={t("studio.inspectorLabel")}
          mobileFullscreen={compact}
          flushBody
          inspectorSheet
          onClose={closeInspector}
        >
          <StudioInspector
            projectId={route.projectId}
            node={inspectedNode}
            nodes={treeNodes}
            controlledTab={!studio.hasProvider ? localInspectorTab : undefined}
            onTabChange={!studio.hasProvider ? setLocalInspectorTab : undefined}
            onClose={closeInspector}
            inSheet
          />
        </Sheet>
      ) : null}
    </div>
  );
}

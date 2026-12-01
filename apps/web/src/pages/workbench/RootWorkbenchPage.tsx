import type { ViewRequestMap } from "@arbor/api-contracts";
import {
  type CSSProperties,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import type { Route } from "../../api/router.js";
import { navigate } from "../../api/router.js";
import { problemFromUnknown } from "../../api/transport.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
import { StatusBadge } from "../../components/StatusBadge.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { LocalPreviewCard } from "../../views/LocalPreviewCard.js";
import { presentResponsibilityTree } from "../tree/treePresentation.js";
import { ConversationTab } from "../workspace/ConversationTab.js";
import {
  clampWorkbenchTreeBasis,
  DEFAULT_WORKBENCH_LAYOUT,
  MAX_TREE_BASIS,
  MIN_TREE_BASIS,
  useWorkbenchLayoutPreference,
} from "./layoutPreference.js";

type ProjectId = ViewRequestMap["responsibility-tree"]["projectId"];
type AttentionProjectId = ViewRequestMap["attention"]["projectId"];

export {
  DEFAULT_WORKBENCH_LAYOUT,
  parseWorkbenchLayout,
  WORKBENCH_LAYOUT_KEY,
  type WorkbenchLayoutPreference,
  type WorkbenchPaneOrder,
} from "./layoutPreference.js";

function TreePane({
  projectId,
  hiddenOnMobile,
}: {
  readonly projectId: string;
  readonly hiddenOnMobile: boolean;
}) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as ProjectId,
  });
  const presented =
    tree.data === undefined
      ? undefined
      : presentResponsibilityTree(tree.data.nodes);
  const selected = tree.data?.nodes.find(
    (node) => node.workspaceId === selectedId,
  );
  return (
    <section
      className={`flex min-h-[30rem] min-w-0 flex-col bg-rail max-[64rem]:min-h-60 max-[64rem]:border-0 max-[64rem]:border-b max-[64rem]:border-solid max-[64rem]:border-border max-[48rem]:min-h-[20rem] ${hiddenOnMobile ? "max-[48rem]:hidden" : ""}`}
      aria-labelledby="workbench-tree-title"
    >
      <header className="flex min-h-12 items-center justify-between gap-2 border-0 border-b border-solid border-border bg-card px-ui-4 py-ui-2 [&_h2]:m-0 [&_h2]:text-body [&_h2]:font-semibold [&_h2]:tracking-tight [&_.arbor-button]:min-h-7 [&_.arbor-button]:px-2 [&_.arbor-button]:py-0 [&_.arbor-button]:text-caption">
        <h2 id="workbench-tree-title">{t("views.workbench.treeTitle")}</h2>
        <Button
          variant="quiet"
          onClick={() => {
            navigate({ name: "tree", projectId });
          }}
        >
          <Icon name="arrow-up-right" size={14} />
          {t("views.workbench.viewFullTree")}
        </Button>
      </header>
      {tree.isPending ? (
        <Empty
          variant="loading"
          className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
        >
          {t("views.workbench.loadingWorkspaces")}
        </Empty>
      ) : tree.isError ? (
        <div className="p-ui-3">
          <ProblemCard
            problem={problemFromUnknown(tree.error)}
            onRetry={() => {
              void tree.refetch();
            }}
          />
        </div>
      ) : presented === null || presented === undefined ? (
        <Empty
          variant="panel"
          className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
        >
          {t("views.workbench.treeUnavailable")}
        </Empty>
      ) : (
        <>
          <ul
            className="m-0 flex list-none flex-col divide-y divide-border p-0"
            aria-label={t("views.workbench.treeTitle")}
          >
            {tree.data.nodes.map((node) => {
              const depth =
                presented.depths.get(node.workspaceId as string) ?? 0;
              return (
                <li key={node.workspaceId}>
                  <button
                    type="button"
                    className="relative flex w-full cursor-pointer flex-col gap-1 border-0 border-l-2 border-solid border-l-transparent bg-transparent py-2 pr-ui-3 pl-[calc(var(--arbor-space-3)+(var(--workbench-tree-depth,0)*var(--arbor-space-4)))] text-left font-sans text-foreground transition-colors hover:bg-surface-subtle aria-pressed:border-l-primary aria-pressed:bg-accent"
                    aria-pressed={node.workspaceId === selectedId}
                    style={
                      {
                        "--workbench-tree-depth": String(depth),
                      } as CSSProperties
                    }
                    onClick={() => {
                      setSelectedId(node.workspaceId);
                    }}
                  >
                    <span className="flex flex-wrap items-center justify-between gap-1 text-small [&>span:first-child]:font-medium">
                      <span className="inline-flex min-w-0 items-center gap-ui-2">
                        <Icon
                          name="folder"
                          size={15}
                          className="shrink-0 text-branch"
                        />
                        {node.name}
                      </span>
                      <StatusBadge label={node.status} />
                    </span>
                    {node.currentWork === undefined ? null : (
                      <span className="line-clamp-2 text-caption leading-[1.45] text-muted-foreground">
                        {node.currentWork.objective}
                      </span>
                    )}
                    {node.subtreeAttention.attention === 0 &&
                    node.subtreeAttention.actionRequired === 0 ? null : (
                      <span className="flex flex-wrap items-center gap-1">
                        {node.subtreeAttention.attention === 0 ? null : (
                          <Badge tone="attention">
                            {t("views.workspace.attentionBadge", {
                              count: node.subtreeAttention.attention,
                            })}
                          </Badge>
                        )}
                        {node.subtreeAttention.actionRequired === 0 ? null : (
                          <Badge tone="danger">
                            {t("views.workspace.actionRequiredBadge", {
                              count: node.subtreeAttention.actionRequired,
                            })}
                          </Badge>
                        )}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          {selected === undefined ? (
            <p className="m-0 mt-auto border-0 border-t border-solid border-border bg-surface-subtle px-ui-3 py-2.5 text-caption text-muted-foreground">
              {t("views.workbench.selectWorkspaceHint")}
            </p>
          ) : (
            <div className="mt-auto flex flex-col gap-1.5 border-0 border-t border-solid border-border bg-card px-ui-3 py-2.5 text-small text-muted-foreground">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong className="font-semibold text-foreground">
                  {selected.name}
                </strong>
                <Button
                  variant="quiet"
                  onClick={() => {
                    navigate({
                      name: "workspace",
                      projectId,
                      workspaceId: selected.workspaceId,
                      tab: "overview",
                    });
                  }}
                >
                  <Icon name="arrow-up-right" size={14} />
                  {t("views.workbench.viewWork")}
                </Button>
              </div>
              <span className="text-caption">
                {selected.currentWork?.objective ??
                  t("views.workbench.noCurrentWork")}
              </span>
              <LocalPreviewCard
                projectId={projectId}
                workspaceId={selected.workspaceId}
                workspaceName={selected.name}
                activeExecutionPresent={
                  selected.currentWork?.activeExecution != null
                }
                projectedSource={selected}
                compact
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}

function ConversationPane({
  projectId,
  hiddenOnMobile,
}: {
  readonly projectId: string;
  readonly hiddenOnMobile: boolean;
}) {
  const { t } = useI18n();
  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as ProjectId,
  });
  const presented =
    tree.data === undefined
      ? undefined
      : presentResponsibilityTree(tree.data.nodes);
  return (
    <section
      className={`flex min-h-[30rem] min-w-0 flex-col bg-card max-[64rem]:min-h-60 max-[48rem]:min-h-[20rem] ${hiddenOnMobile ? "max-[48rem]:hidden" : ""}`}
      aria-labelledby="workbench-conversation-title"
    >
      <header className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border bg-card px-ui-4 py-ui-2 [&_h2]:m-0 [&_h2]:text-body [&_h2]:font-semibold [&_h2]:tracking-tight">
        <h2 id="workbench-conversation-title">
          {t("views.workbench.chatTitle")}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-sm border-0 bg-surface-subtle px-1.5 py-0.5 font-mono text-caption font-medium text-accent-foreground before:size-1.5 before:rounded-full before:bg-accent-foreground before:content-['']">
            {t("views.workbench.mainConversation")}
          </span>
        </div>
      </header>
      {tree.isPending ? (
        <Empty
          variant="loading"
          className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
        >
          {t("views.workbench.preparingChat")}
        </Empty>
      ) : tree.isError ? (
        <div className="p-ui-3">
          <ProblemCard
            problem={problemFromUnknown(tree.error)}
            onRetry={() => {
              void tree.refetch();
            }}
          />
        </div>
      ) : presented === null || presented === undefined ? (
        <Empty
          variant="panel"
          className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
        >
          {t("views.workbench.chatUnavailable")}
        </Empty>
      ) : (
        <ConversationTab
          projectId={projectId}
          workspaceId={presented.root.workspaceId}
          flush
        />
      )}
    </section>
  );
}

/**
 * D6 product landing: tree and conversation are server views; layout remains
 * a local presentation preference only.
 */
export function RootWorkbenchPage({
  route,
}: {
  readonly route: Extract<Route, { readonly name: "workbench" }>;
}) {
  const { t } = useI18n();
  const [layout, setLayout] = useWorkbenchLayoutPreference();
  const [mobilePane, setMobilePane] = useState<"tree" | "conversation">(
    "conversation",
  );
  const layoutRef = useRef<HTMLDivElement>(null);
  const stopResizeRef = useRef<(() => void) | null>(null);
  const projectTree = useViewQuery("responsibility-tree", {
    projectId: route.projectId as ProjectId,
  });
  const attention = useViewQuery("attention", {
    projectId: route.projectId as AttentionProjectId,
  });
  const attentionRows = Array.isArray(attention.data?.rows)
    ? attention.data.rows
    : [];
  const pendingActivationRow = attentionRows.find(
    (row) => row.source === "WorkspaceResourceActivationPending",
  );
  const projectTreePresented =
    projectTree.data === undefined
      ? undefined
      : presentResponsibilityTree(projectTree.data.nodes);
  const projectOverview =
    projectTree.data === undefined ||
    projectTreePresented === undefined ||
    projectTreePresented === null
      ? undefined
      : {
          rootName: projectTreePresented.root.name,
          workspaceCount: projectTree.data.nodes.length,
          runningCount: projectTree.data.nodes.filter(
            (node) => node.currentWork?.activeExecution != null,
          ).length,
          attention: projectTreePresented.root.subtreeAttention.attention,
          actionRequired:
            projectTreePresented.root.subtreeAttention.actionRequired,
        };

  useEffect(
    () => () => {
      stopResizeRef.current?.();
    },
    [],
  );

  const setTreeBasis = (value: number): void => {
    setLayout((previous) => ({
      ...previous,
      treeBasis: clampWorkbenchTreeBasis(value),
    }));
  };

  const startResize = (event: PointerEvent<HTMLHRElement>): void => {
    const bounds = layoutRef.current?.getBoundingClientRect();
    if (bounds === undefined || bounds.width <= 0) {
      return;
    }
    stopResizeRef.current?.();
    const divider = event.currentTarget;
    divider.setPointerCapture?.(event.pointerId);
    const resize = (move: globalThis.PointerEvent): void => {
      const fromLeft = ((move.clientX - bounds.left) / bounds.width) * 100;
      setTreeBasis(layout.order === "tree-first" ? fromLeft : 100 - fromLeft);
    };
    const stop = (): void => {
      document.removeEventListener("pointermove", resize);
      document.removeEventListener("pointerup", stop);
      document.removeEventListener("pointercancel", stop);
      divider.removeEventListener("lostpointercapture", stop);
      if (stopResizeRef.current === stop) {
        stopResizeRef.current = null;
      }
    };
    document.addEventListener("pointermove", resize);
    document.addEventListener("pointerup", stop);
    document.addEventListener("pointercancel", stop);
    divider.addEventListener("lostpointercapture", stop);
    stopResizeRef.current = stop;
  };

  const swapPanes = (): void => {
    setLayout((previous) => ({
      ...previous,
      order:
        previous.order === "tree-first" ? "conversation-first" : "tree-first",
    }));
  };

  const resetTreeBasis = (): void => {
    setTreeBasis(DEFAULT_WORKBENCH_LAYOUT.treeBasis);
  };

  const orderLabel =
    layout.order === "tree-first"
      ? t("views.workbench.orderTreeFirst")
      : t("views.workbench.orderConversationFirst");
  const leadingPaneIcon =
    layout.order === "tree-first" ? "folder-tree" : "conversation";
  const trailingPaneIcon =
    layout.order === "tree-first" ? "conversation" : "folder-tree";

  const panes =
    layout.order === "tree-first"
      ? [
          <TreePane
            key="tree"
            projectId={route.projectId}
            hiddenOnMobile={mobilePane !== "tree"}
          />,
          <ConversationPane
            key="conversation"
            projectId={route.projectId}
            hiddenOnMobile={mobilePane !== "conversation"}
          />,
        ]
      : [
          <ConversationPane
            key="conversation"
            projectId={route.projectId}
            hiddenOnMobile={mobilePane !== "conversation"}
          />,
          <TreePane
            key="tree"
            projectId={route.projectId}
            hiddenOnMobile={mobilePane !== "tree"}
          />,
        ];
  const layoutStyle = {
    "--workbench-tree-basis": `${String(layout.treeBasis)}%`,
  } as CSSProperties;

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-[100rem] min-w-0 flex-1 flex-col gap-2 rounded-md bg-card px-2 pt-3 pb-2 xl:px-3 max-[64rem]:px-ui-3 max-[48rem]:gap-ui-2">
      <header className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 px-2">
        <div className="min-w-0">
          <p className="m-0 text-caption font-medium tracking-[0.08em] text-muted-foreground uppercase">
            {t("views.workbench.eyebrow")}
          </p>
          <h1 className="m-0 text-display font-semibold leading-tight tracking-tight">
            {t("views.workbench.title")}
          </h1>
          {projectOverview === undefined ? null : (
            <p className="mt-1 text-small text-muted-foreground">
              {t("views.workbench.mainWorkspace", {
                name: projectOverview.rootName,
              })}
            </p>
          )}
        </div>
        {projectOverview === undefined ? null : (
          <dl
            aria-label={t("views.workbench.overviewAriaLabel")}
            className="m-0 flex flex-wrap items-center gap-x-4 gap-y-1 max-[48rem]:grid max-[48rem]:w-full max-[48rem]:grid-cols-2 max-[48rem]:gap-x-4 max-[48rem]:gap-y-2 [&>div]:flex [&>div]:items-baseline [&>div]:gap-1.5 max-[48rem]:[&>div]:border-l-2 max-[48rem]:[&>div]:border-border max-[48rem]:[&>div]:pl-2 [&_dt]:text-caption [&_dt]:text-muted-foreground [&_dd]:m-0 [&_dd]:font-mono [&_dd]:text-small [&_dd]:font-medium [&_dd]:tabular-nums"
          >
            <div>
              <dt className="inline-flex items-center gap-1">
                <Icon name="folder-tree" size={13} />
                {t("views.workbench.workspaceCount")}
              </dt>
              <dd>{projectOverview.workspaceCount}</dd>
            </div>
            <div>
              <dt className="inline-flex items-center gap-1">
                <Icon name="activity" size={13} />
                {t("views.workbench.runningCount")}
              </dt>
              <dd>{projectOverview.runningCount}</dd>
            </div>
            {(
              [
                [
                  "attention",
                  "views.workbench.attentionCount",
                  projectOverview.attention,
                  "attention",
                ],
                [
                  "queue",
                  "views.workbench.actionRequiredCount",
                  projectOverview.actionRequired,
                  "queue",
                ],
              ] as const
            ).map(([name, label, count, icon]) => (
              <div key={name}>
                <dt className="inline-flex items-center gap-1">
                  <Icon name={icon} size={13} />
                  {t(label)}
                </dt>
                <dd>
                  <button
                    type="button"
                    aria-label={`${t(label)} ${String(count)}`}
                    className="inline-flex cursor-pointer items-baseline gap-1 border-0 bg-transparent p-0 text-accent-foreground hover:underline"
                    onClick={() =>
                      navigate({ name, projectId: route.projectId })
                    }
                  >
                    {count}
                    <Icon name="arrow-up-right" size={12} />
                  </button>
                </dd>
              </div>
            ))}
          </dl>
        )}
      </header>
      <div
        className="flex items-center justify-end px-2 max-[48rem]:hidden"
        role="toolbar"
        aria-label={t("views.workbench.layoutLabel")}
      >
        <div className="inline-flex items-center gap-0.5 rounded-md border border-solid border-border bg-surface-subtle p-0.5">
          <span
            className="inline-flex h-7 items-center gap-1 rounded-sm px-1.5 text-muted-foreground"
            role="img"
            aria-label={orderLabel}
            title={orderLabel}
          >
            <Icon name={leadingPaneIcon} size={14} />
            <Icon name="chevron" size={10} className="text-border-strong" />
            <Icon name={trailingPaneIcon} size={14} />
          </span>
          <Button
            variant="quiet"
            onClick={swapPanes}
            aria-label={t("views.workbench.swapPanes")}
            title={t("views.workbench.swapPanes")}
            className="size-7 min-h-7 p-0 text-muted-foreground hover:bg-card hover:text-foreground"
          >
            <Icon name="arrow-left-right" size={15} />
          </Button>
          <Button
            variant="quiet"
            onClick={resetTreeBasis}
            aria-label={t("views.workbench.resetSplit")}
            title={t("views.workbench.resetSplit")}
            className="size-7 min-h-7 p-0 text-muted-foreground hover:bg-card hover:text-foreground"
          >
            <Icon name="reset" size={15} />
          </Button>
        </div>
      </div>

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
              <Icon name="arrow-up-right" size={14} />
              {t("views.workbench.openAttention")}
            </Button>
            <Button
              variant="quiet"
              onClick={() => {
                void attention.refetch();
              }}
            >
              <Icon name="refresh" size={14} />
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
      ) : pendingActivationRow !== undefined ? (
        <section
          className="flex flex-col gap-1.5 border-0 border-b border-l-2 border-solid border-border border-l-attention bg-surface-subtle px-ui-4 py-ui-2"
          aria-label={t("views.attentionPage.title")}
        >
          <p className="m-0 text-small text-foreground" role="status">
            {t("views.attentionPage.activationPendingBanner")}
          </p>
          <p className="m-0 text-caption text-muted-foreground">
            {pendingActivationRow.summaryRef}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="quiet"
              onClick={() => {
                navigate({ name: "attention", projectId: route.projectId });
              }}
            >
              <Icon name="arrow-up-right" size={14} />
              {t("views.workbench.openAttention")}
            </Button>
            <Button
              variant="quiet"
              onClick={() => {
                void attention.refetch();
              }}
            >
              <Icon name="refresh" size={14} />
              {t("views.workbench.refreshStatus")}
            </Button>
          </div>
        </section>
      ) : null}

      <fieldset
        className="m-0 hidden min-w-0 gap-1.5 border-0 border-b border-solid border-border bg-background px-ui-3 py-1.5 max-[48rem]:flex"
        aria-label={t("views.workbench.mobilePaneAriaLabel")}
      >
        <button
          type="button"
          aria-pressed={mobilePane === "tree"}
          className={
            mobilePane === "tree"
              ? "inline-flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-sm border border-solid border-primary bg-accent font-sans text-caption font-semibold text-accent-foreground"
              : "inline-flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-sm border border-solid border-border bg-card font-sans text-caption font-medium text-muted-foreground"
          }
          onClick={() => setMobilePane("tree")}
        >
          <Icon name="folder-tree" size={14} />
          {t("views.workbench.treeTitle")}
        </button>
        <button
          type="button"
          aria-pressed={mobilePane === "conversation"}
          className={
            mobilePane === "conversation"
              ? "inline-flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-sm border border-solid border-primary bg-accent font-sans text-caption font-semibold text-accent-foreground"
              : "inline-flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-sm border border-solid border-border bg-card font-sans text-caption font-medium text-muted-foreground"
          }
          onClick={() => setMobilePane("conversation")}
        >
          <Icon name="conversation" size={14} />
          {t("views.workbench.chatTitle")}
        </button>
      </fieldset>

      <div
        ref={layoutRef}
        className="group/workbench grid min-h-0 flex-1 grid-cols-[minmax(0,var(--workbench-tree-basis))_1px_minmax(0,1fr)] items-stretch overflow-hidden rounded-lg border border-solid border-border bg-card data-[order=conversation-first]:grid-cols-[minmax(0,1fr)_1px_minmax(0,var(--workbench-tree-basis))] max-[64rem]:grid-cols-1 max-[64rem]:overflow-visible max-[64rem]:data-[order=conversation-first]:grid-cols-1"
        style={layoutStyle}
        data-testid="workbench-layout"
        data-order={layout.order}
        data-tree-basis={layout.treeBasis}
        data-mobile-pane={mobilePane}
      >
        {panes[0]}
        <hr
          aria-orientation="vertical"
          aria-label={t("views.workbench.resizeAriaLabel")}
          aria-valuemin={MIN_TREE_BASIS}
          aria-valuemax={MAX_TREE_BASIS}
          aria-valuenow={layout.treeBasis}
          tabIndex={0}
          className="relative z-10 m-0 w-full cursor-col-resize touch-none border-0 bg-border transition-colors before:absolute before:inset-y-0 before:-right-1.5 before:-left-1.5 before:content-[''] hover:bg-primary focus-visible:bg-primary focus-visible:outline-none max-[64rem]:hidden"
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
        {panes[1]}
      </div>
    </div>
  );
}

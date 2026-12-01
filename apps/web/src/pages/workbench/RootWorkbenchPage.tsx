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
import { PermissionModeSwitch } from "../../components/PermissionModeSwitch.js";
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
      className={`flex min-h-[30rem] min-w-0 flex-col bg-background max-[64rem]:min-h-60 max-[64rem]:border-0 max-[64rem]:border-b max-[64rem]:border-solid max-[64rem]:border-border max-[48rem]:min-h-[20rem] ${hiddenOnMobile ? "max-[48rem]:hidden" : ""}`}
      aria-labelledby="workbench-tree-title"
    >
      <header className="flex min-h-8 items-center justify-between gap-2 border-0 border-b border-solid border-border/70 px-ui-3 py-1 [&_h2]:m-0 [&_h2]:text-caption [&_h2]:font-semibold [&_h2]:text-muted-foreground [&_.arbor-button]:min-h-6 [&_.arbor-button]:h-6 [&_.arbor-button]:px-2 [&_.arbor-button]:py-0 [&_.arbor-button]:text-caption">
        <h2 id="workbench-tree-title">{t("views.workbench.treeTitle")}</h2>
        <Button
          variant="quiet"
          onClick={() => {
            navigate({ name: "tree", projectId });
          }}
        >
          {t("views.workbench.viewFullTree")}
        </Button>
      </header>
      {tree.isPending ? (
        <div className="p-ui-3">
          <Empty>{t("views.workbench.loadingWorkspaces")}</Empty>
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
      ) : presented === null || presented === undefined ? (
        <div className="p-ui-3">
          <Empty>{t("views.workbench.treeUnavailable")}</Empty>
        </div>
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
                    <span className="flex flex-wrap items-center justify-between gap-1 text-small">
                      <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
                        <Icon
                          name={
                            node.workspaceId === selectedId
                              ? "folder-open"
                              : "folder"
                          }
                          size={14}
                          className="shrink-0 text-muted-foreground"
                        />
                        <span className="truncate">{node.name}</span>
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
      <header className="flex min-h-8 flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/70 px-ui-4 py-1 [&_h2]:m-0 [&_h2]:text-caption [&_h2]:font-semibold [&_h2]:text-muted-foreground">
        <h2 id="workbench-conversation-title">
          {t("views.workbench.chatTitle")}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {presented === null || presented === undefined ? null : (
            <PermissionModeSwitch
              projectId={projectId}
              workspaceId={presented.root.workspaceId}
            />
          )}
        </div>
      </header>
      {tree.isPending ? (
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
      ) : presented === null || presented === undefined ? (
        <div className="p-ui-3">
          <Empty>{t("views.workbench.chatUnavailable")}</Empty>
        </div>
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
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-card">
      <header className="flex min-h-[32px] flex-wrap items-center justify-between gap-x-ui-4 gap-y-1 border-0 border-b border-solid border-border bg-surface-subtle/60 px-ui-3 py-1 [&_h1]:m-0 [&_h1]:text-small [&_h1]:font-semibold [&_h1]:tracking-tight">
        <div className="flex min-w-0 flex-wrap items-center gap-x-ui-3 gap-y-1">
          <h1>{t("views.workbench.title")}</h1>
          {projectOverview === undefined ? null : (
            <section
              className="flex min-w-0 flex-wrap items-center gap-x-ui-3 gap-y-1"
              aria-label={t("views.workbench.overviewAriaLabel")}
            >
              <span className="inline-flex min-w-0 items-center gap-1.5 border-0 border-l border-solid border-border pl-ui-3 text-caption text-muted-foreground">
                <span
                  className="size-1.5 shrink-0 rounded-full bg-accent-foreground"
                  aria-hidden="true"
                />
                <strong className="truncate font-semibold text-foreground">
                  {t("views.workbench.mainWorkspace", {
                    name: projectOverview.rootName,
                  })}
                </strong>
              </span>
              <dl className="m-0 flex flex-wrap items-center gap-x-ui-3 gap-y-1 border-0 border-l border-solid border-border pl-ui-3 font-mono text-caption tabular-nums [&>div]:inline-flex [&>div]:items-baseline [&>div]:gap-1 [&_dt]:font-sans [&_dt]:text-caption [&_dt]:text-muted-foreground [&_dd]:m-0 [&_dd]:font-semibold [&_dd]:text-foreground">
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
                      className="cursor-pointer border-0 bg-transparent p-0 font-mono text-caption font-semibold text-foreground underline-offset-2 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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
                      className="cursor-pointer border-0 bg-transparent p-0 font-mono text-caption font-semibold text-foreground underline-offset-2 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                      aria-label={`${t("views.workbench.actionRequiredCount")} ${String(projectOverview.actionRequired)}`}
                      onClick={() => {
                        navigate({ name: "queue", projectId: route.projectId });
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
        <div className="flex items-center gap-0.5 max-[48rem]:hidden [&_.arbor-button]:min-h-6 [&_.arbor-button]:h-6 [&_.arbor-button]:w-6 [&_.arbor-button]:px-0 [&_.arbor-button]:py-0 [&_.arbor-button]:text-muted-foreground hover:[&_.arbor-button]:text-foreground">
          <span className="sr-only">{t("views.workbench.layoutLabel")}</span>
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
      </header>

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
              ? "min-h-8 flex-1 rounded-sm border border-solid border-primary bg-accent font-sans text-caption font-semibold text-primary"
              : "min-h-8 flex-1 rounded-sm border border-solid border-border bg-card font-sans text-caption font-medium text-muted-foreground"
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
              ? "min-h-8 flex-1 rounded-sm border border-solid border-primary bg-accent font-sans text-caption font-semibold text-primary"
              : "min-h-8 flex-1 rounded-sm border border-solid border-border bg-card font-sans text-caption font-medium text-muted-foreground"
          }
          onClick={() => setMobilePane("conversation")}
        >
          {t("views.workbench.chatTitle")}
        </button>
      </fieldset>

      <div
        ref={layoutRef}
        className="group/workbench grid min-h-0 flex-1 grid-cols-[minmax(0,var(--workbench-tree-basis))_1px_minmax(0,1fr)] items-stretch overflow-hidden bg-card data-[order=conversation-first]:grid-cols-[minmax(0,1fr)_1px_minmax(0,var(--workbench-tree-basis))] max-[64rem]:grid-cols-1 max-[64rem]:overflow-visible max-[64rem]:data-[order=conversation-first]:grid-cols-1"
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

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
      className={`flex min-h-[32rem] min-w-0 flex-col gap-3 p-5 max-[80rem]:p-3 max-[64rem]:min-h-64 max-[48rem]:min-h-[22rem] border-0 border-r border-solid border-border bg-background/45 group-data-[order=conversation-first]/workbench:border-r-0 group-data-[order=conversation-first]/workbench:border-l max-[64rem]:border-r-0 max-[64rem]:border-b max-[64rem]:group-data-[order=conversation-first]/workbench:border-l-0 ${hiddenOnMobile ? "max-[48rem]:hidden" : ""}`}
      aria-labelledby="workbench-tree-title"
    >
      <header className="flex min-h-11 items-center justify-between gap-2 border-0 border-b border-solid border-border pb-3 [&_h2]:m-0 [&_h2]:text-title [&_h2]:font-bold [&_h2]:tracking-tight">
        <div className="flex items-center gap-2">
          <span className="grid size-[34px] place-items-center rounded-sm border border-solid border-border bg-card text-primary">
            <Icon name="tree" size={18} />
          </span>
          <div>
            <p className="m-0 mb-0.5 text-caption font-bold tracking-[0.08em] text-primary uppercase">
              {t("views.workbench.treeEyebrow")}
            </p>
            <h2 id="workbench-tree-title">{t("views.workbench.treeTitle")}</h2>
          </div>
        </div>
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
        <Empty>{t("views.workbench.loadingWorkspaces")}</Empty>
      ) : tree.isError ? (
        <ProblemCard
          problem={problemFromUnknown(tree.error)}
          onRetry={() => {
            void tree.refetch();
          }}
        />
      ) : presented === null || presented === undefined ? (
        <Empty>{t("views.workbench.treeUnavailable")}</Empty>
      ) : (
        <>
          <ul
            className="m-0 flex list-none flex-col gap-2 p-0"
            aria-label={t("views.workbench.treeTitle")}
          >
            {tree.data.nodes.map((node) => {
              const depth =
                presented.depths.get(node.workspaceId as string) ?? 0;
              return (
                <li key={node.workspaceId}>
                  <button
                    type="button"
                    className="relative ms-[calc(var(--workbench-tree-depth,0)*var(--arbor-space-4))] flex w-[calc(100%-(var(--workbench-tree-depth,0)*var(--arbor-space-4)))] cursor-pointer flex-col gap-1 rounded-md border border-solid border-border bg-card p-3 text-left font-sans text-foreground transition hover:-translate-y-px hover:border-border-strong hover:shadow-card aria-pressed:border-primary/45 aria-pressed:bg-accent aria-pressed:shadow-[inset_3px_0_0_var(--arbor-leaf)]"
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
                    <span className="flex flex-wrap items-center justify-between gap-1 [&>span:first-child]:font-semibold">
                      <span>{node.name}</span>
                      <StatusBadge label={node.status} />
                    </span>
                    {node.currentWork === undefined ? null : (
                      <span className="line-clamp-2 text-small leading-[1.45] text-muted-foreground">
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
            <p className="mt-auto flex flex-col gap-2 rounded-md border border-solid border-border bg-card p-3 text-small text-muted-foreground">
              {t("views.workbench.selectWorkspaceHint")}
            </p>
          ) : (
            <div className="mt-auto flex flex-col gap-2 rounded-md border border-solid border-border bg-card p-3 text-small text-muted-foreground">
              <strong>{selected.name}</strong>
              <span>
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
      className={`flex min-h-[32rem] min-w-0 flex-col gap-3 p-5 max-[80rem]:p-3 max-[64rem]:min-h-64 max-[48rem]:min-h-[22rem] bg-card ${hiddenOnMobile ? "max-[48rem]:hidden" : ""}`}
      aria-labelledby="workbench-conversation-title"
    >
      <header className="flex min-h-11 items-center justify-between gap-2 border-0 border-b border-solid border-border pb-3 [&_h2]:m-0 [&_h2]:text-title [&_h2]:font-bold [&_h2]:tracking-tight">
        <div className="flex items-center gap-2">
          <span className="grid size-[34px] place-items-center rounded-sm border border-solid border-border bg-card text-primary">
            <Icon name="conversation" size={18} />
          </span>
          <div>
            <p className="m-0 mb-0.5 text-caption font-bold tracking-[0.08em] text-primary uppercase">
              {t("views.workbench.chatEyebrow")}
            </p>
            <h2 id="workbench-conversation-title">
              {t("views.workbench.chatTitle")}
            </h2>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {presented === null || presented === undefined ? null : (
            <PermissionModeSwitch
              projectId={projectId}
              workspaceId={presented.root.workspaceId}
            />
          )}
          <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-solid border-primary/20 bg-accent px-2 py-1 text-caption font-semibold text-primary before:size-1.5 before:rounded-full before:bg-accent-foreground before:content-['']">
            {t("views.workbench.mainConversation")}
          </span>
        </div>
      </header>
      {tree.isPending ? (
        <Empty>{t("views.workbench.preparingChat")}</Empty>
      ) : tree.isError ? (
        <ProblemCard
          problem={problemFromUnknown(tree.error)}
          onRetry={() => {
            void tree.refetch();
          }}
        />
      ) : presented === null || presented === undefined ? (
        <Empty>{t("views.workbench.chatUnavailable")}</Empty>
      ) : (
        <ConversationTab
          projectId={projectId}
          workspaceId={presented.root.workspaceId}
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
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <header className="flex items-center justify-between gap-ui-5 pt-2 pb-3 max-[80rem]:flex-col max-[80rem]:items-start max-[80rem]:gap-3 [&_h1]:m-0 [&_h1]:text-display [&_h1]:font-bold [&_h1]:tracking-tight">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid size-[42px] shrink-0 place-items-center rounded-md border border-solid border-primary/20 bg-accent text-primary max-[48rem]:hidden">
            <Icon name="workbench" size={21} />
          </span>
          <div>
            <p className="m-0 mb-0.5 text-caption font-bold tracking-[0.08em] text-primary uppercase">
              {t("views.workbench.eyebrow")}
            </p>
            <h1>{t("views.workbench.title")}</h1>
            <p className="m-0 mt-1 max-w-[40rem] text-small text-muted-foreground">
              {t("views.workbench.subtitle")}
            </p>
          </div>
        </div>
        {projectOverview === undefined ? null : (
          <section
            className="flex min-w-0 items-center gap-5 rounded-md border border-solid border-border bg-card px-3 py-2 shadow-card max-[80rem]:w-full max-[64rem]:flex-col max-[64rem]:items-stretch"
            aria-label={t("views.workbench.overviewAriaLabel")}
          >
            <div className="grid min-w-36 grid-cols-[auto_1fr] items-center gap-x-2 gap-y-px text-caption text-muted-foreground [&_strong]:col-start-2 [&_strong]:truncate [&_strong]:text-small [&_strong]:font-semibold [&_strong]:text-foreground">
              <span className="row-start-1 size-2 rounded-full border-2 border-solid border-card bg-accent-foreground shadow-[0_0_0_3px_var(--arbor-leaf-pale)]" />
              <strong>
                {t("views.workbench.mainWorkspace", {
                  name: projectOverview.rootName,
                })}
              </strong>
            </div>
            <dl className="m-0 grid flex-1 grid-cols-4 gap-3 border-0 border-l border-solid border-border pl-5 max-[64rem]:border-t max-[64rem]:border-l-0 max-[64rem]:pt-3 max-[64rem]:pl-0 max-[48rem]:grid-cols-2 [&>div]:min-w-0 [&_dt]:truncate [&_dt]:text-caption [&_dt]:text-muted-foreground [&_dd]:m-0 [&_dd]:mt-0.5 [&_dd]:text-title [&_dd]:font-bold">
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
                    className="cursor-pointer border-0 bg-transparent p-0 font-sans text-title font-bold text-foreground underline-offset-2 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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
                    className="cursor-pointer border-0 bg-transparent p-0 font-sans text-title font-bold text-foreground underline-offset-2 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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
      </header>

      {attention.isError ? (
        <section
          className="flex flex-col gap-2 rounded-md border border-solid border-border border-l-[3px] border-l-attention bg-card p-3 shadow-card"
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
          className="flex flex-col gap-2 rounded-md border border-solid border-border border-l-[3px] border-l-attention bg-card p-3 shadow-card"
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
        className="m-0 hidden min-w-0 gap-2 border-0 p-0 max-[48rem]:flex"
        aria-label={t("views.workbench.mobilePaneAriaLabel")}
      >
        <button
          type="button"
          aria-pressed={mobilePane === "tree"}
          className={
            mobilePane === "tree"
              ? "min-h-[var(--arbor-row-height)] flex-1 rounded-sm border border-solid border-primary bg-accent font-sans text-small font-semibold text-primary"
              : "min-h-[var(--arbor-row-height)] flex-1 rounded-sm border border-solid border-border bg-card font-sans text-small font-semibold text-muted-foreground"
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
              ? "min-h-[var(--arbor-row-height)] flex-1 rounded-sm border border-solid border-primary bg-accent font-sans text-small font-semibold text-primary"
              : "min-h-[var(--arbor-row-height)] flex-1 rounded-sm border border-solid border-border bg-card font-sans text-small font-semibold text-muted-foreground"
          }
          onClick={() => setMobilePane("conversation")}
        >
          {t("views.workbench.chatTitle")}
        </button>
      </fieldset>

      <div className="flex min-h-9 items-center justify-between gap-3 max-[48rem]:hidden">
        <span className="text-caption font-semibold text-muted-foreground">
          {t("views.workbench.layoutLabel")}
        </span>
        <div className="flex gap-1 [&_.arbor-button]:min-h-8 [&_.arbor-button]:py-0 [&_.arbor-button]:text-caption [&_.arbor-button]:text-muted-foreground">
          <Button variant="quiet" onClick={swapPanes}>
            {t("views.workbench.swapPanes")}
          </Button>
          <Button variant="quiet" onClick={resetTreeBasis}>
            {t("views.workbench.resetSplit")}
          </Button>
        </div>
      </div>

      <div
        ref={layoutRef}
        className="group/workbench grid min-h-0 flex-1 grid-cols-[minmax(0,var(--workbench-tree-basis))_6px_minmax(0,1fr)] items-stretch overflow-hidden rounded-lg border border-solid border-border bg-card shadow-card data-[order=conversation-first]:grid-cols-[minmax(0,1fr)_6px_minmax(0,var(--workbench-tree-basis))] max-[64rem]:grid-cols-1 max-[64rem]:overflow-visible max-[64rem]:data-[order=conversation-first]:grid-cols-1"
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
          className="relative z-10 m-0 w-full cursor-col-resize touch-none border-0 bg-background after:absolute after:top-1/2 after:left-1/2 after:h-[var(--arbor-space-5)] after:w-[3px] after:-translate-1/2 after:rounded-full after:bg-border-strong after:content-[''] hover:after:bg-accent-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-[64rem]:hidden"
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

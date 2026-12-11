import type { TreeViewNode, ViewRequestMap } from "@arbor/api-contracts";
import { type CSSProperties, useState } from "react";
import { extractProjectedPreviewPorts } from "../api/hostDevtools.js";
import { navigate } from "../api/router.js";
import { problemFromUnknown } from "../api/transport.js";
import { useViewQuery } from "../api/useViewQuery.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { SegmentedControl } from "../components/SegmentedControl.js";
import { resolveEnumLabel, WORKSPACE_STATUS_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { presentResponsibilityTree } from "../pages/tree/treePresentation.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { LocalPreviewCard } from "../views/LocalPreviewCard.js";
import { deriveWorkspaceDotState, StudioStatusDot } from "./StudioStatusDot.js";
import { StudioTopologyCanvas } from "./StudioTopologyCanvas.js";

type ProjectId = ViewRequestMap["responsibility-tree"]["projectId"];

export function StudioWorkspacePane({
  projectId,
  hiddenOnMobile,
  selectedId,
  onSelectWorkspace,
  onDiveWorkspace,
  onOpenInspector,
}: {
  readonly projectId: string;
  readonly hiddenOnMobile: boolean;
  readonly selectedId: string | null;
  readonly onSelectWorkspace: (workspaceId: string) => void;
  readonly onDiveWorkspace: (workspaceId: string) => void;
  readonly onOpenInspector: () => void;
}) {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<"graph" | "list">("graph");
  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as ProjectId,
  });
  const presented =
    tree.data === undefined
      ? undefined
      : presentResponsibilityTree(tree.data.nodes);
  const selected: TreeViewNode | undefined = tree.data?.nodes.find(
    (node) => node.workspaceId === selectedId,
  );

  return (
    <section
      className={`flex min-h-0 min-w-0 flex-1 flex-col bg-background max-[64rem]:min-h-60 max-[64rem]:border-0 max-[64rem]:border-b max-[64rem]:border-solid max-[64rem]:border-border max-[48rem]:min-h-[20rem] ${hiddenOnMobile ? "max-[48rem]:hidden" : ""}`}
      aria-labelledby="workbench-tree-title"
    >
      <header className="flex min-h-10 flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/60 bg-background px-ui-3 py-1">
        <div className="flex items-center gap-2">
          <h2
            id="workbench-tree-title"
            className="m-0 font-sans text-caption font-semibold text-muted-foreground"
          >
            {t("views.workbench.treeTitle")}
          </h2>
          <SegmentedControl
            ariaLabel={t("views.workbench.treeTitle")}
            size="sm"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: "graph", label: t("studio.graphViewCanvas") },
              { value: "list", label: t("studio.graphViewList") },
            ]}
          />
        </div>
        <Button
          variant="quiet"
          className="min-h-6 h-6 px-2 py-0 text-caption"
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
          {viewMode === "graph" ? (
            <StudioTopologyCanvas
              nodes={tree.data.nodes}
              selectedWorkspaceId={selectedId}
              onSelectWorkspace={onSelectWorkspace}
              onDiveWorkspace={onDiveWorkspace}
              compactToolbar
            />
          ) : (
            <ul
              className="arbor-thin-scroll m-0 flex flex-1 list-none flex-col gap-0.5 overflow-y-auto p-1.5"
              aria-label={t("views.workbench.treeTitle")}
            >
              {tree.data.nodes.map((node) => {
                const depth =
                  presented.depths.get(node.workspaceId as string) ?? 0;
                const isExecuting = Boolean(
                  node.isExecuting || node.currentWork?.activeExecution != null,
                );
                const dotState = deriveWorkspaceDotState({
                  status: node.status,
                  currentWorkStatus: node.currentWork?.status,
                  activeExecutionPresent: isExecuting,
                  actionRequired: node.subtreeAttention.actionRequired,
                  attention: node.subtreeAttention.attention,
                });
                const isSelected = node.workspaceId === selectedId;
                return (
                  <li key={node.workspaceId} className="relative">
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      style={
                        {
                          paddingLeft: `calc(var(--arbor-space-3) + (${String(depth)} * 14px))`,
                        } as CSSProperties
                      }
                      onClick={() => onSelectWorkspace(node.workspaceId)}
                      onDoubleClick={() => onDiveWorkspace(node.workspaceId)}
                      className="arbor-ui-ease flex w-full cursor-pointer flex-col gap-1 rounded-sm border-0 bg-transparent py-2 pr-ui-3 text-left font-sans text-foreground hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-pressed:bg-popover aria-pressed:shadow-card"
                    >
                      <span className="flex flex-wrap items-center justify-between gap-2 text-small">
                        <span className="inline-flex min-w-0 items-center gap-2 font-medium">
                          <StudioStatusDot state={dotState} />
                          <span className="truncate">{node.name}</span>
                        </span>
                        <span className="shrink-0 font-sans text-caption text-subtle">
                          {isExecuting
                            ? t("studio.railRunning")
                            : resolveEnumLabel(
                                WORKSPACE_STATUS_MAP,
                                node.status,
                                t,
                              ).label}
                        </span>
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
          )}

          {selected === undefined ? null : (
            <div className="mt-auto flex flex-col gap-1 border-0 border-t border-solid border-border/60 bg-rail/40 px-ui-3 py-2.5 text-small text-muted-foreground">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong className="font-medium text-foreground">
                  {selected.name}
                </strong>
                <div className="flex items-center gap-1">
                  <Button
                    variant="quiet"
                    className="min-h-6 h-6 px-2 py-0 text-caption"
                    onClick={onOpenInspector}
                  >
                    {t("studio.openChangesAndVerify")}
                  </Button>
                  <Button
                    variant="quiet"
                    className="min-h-6 h-6 px-2 py-0 text-caption"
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
              </div>
              <span className="line-clamp-1 text-caption">
                {selected.currentWork?.objective ??
                  (selected.isExecuting ||
                  selected.currentWork?.activeExecution != null
                    ? t("studio.workspaceExecutingHint")
                    : selected.status === "idle"
                      ? t("studio.workspaceReadyStatus")
                      : resolveEnumLabel(
                          WORKSPACE_STATUS_MAP,
                          selected.status,
                          t,
                        ).label)}
              </span>
              {extractProjectedPreviewPorts(selected).length > 0 ? (
                <LocalPreviewCard
                  projectId={projectId}
                  workspaceId={selected.workspaceId}
                  workspaceName={selected.name}
                  activeExecutionPresent={Boolean(
                    selected.isExecuting ||
                      selected.currentWork?.activeExecution != null,
                  )}
                  projectedSource={selected}
                  compact
                />
              ) : null}
            </div>
          )}
        </>
      )}
    </section>
  );
}

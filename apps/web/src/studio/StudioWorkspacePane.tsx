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
import {
  computeDirectAttentionMap,
  formatCompactTokens,
} from "./workspaceAttention.js";

type ProjectId = ViewRequestMap["responsibility-tree"]["projectId"];
type AttentionProjectId = ViewRequestMap["attention"]["projectId"];

export function StudioWorkspacePane({
  projectId,
  hiddenOnMobile,
  selectedId,
  inspectorOpen = false,
  onSelectWorkspace,
  onDiveWorkspace,
  onOpenInspector,
  onToggleInspector,
}: {
  readonly projectId: string;
  readonly hiddenOnMobile: boolean;
  readonly selectedId: string | null;
  readonly inspectorOpen?: boolean | undefined;
  readonly onSelectWorkspace: (workspaceId: string) => void;
  readonly onDiveWorkspace: (workspaceId: string) => void;
  readonly onOpenInspector: () => void;
  readonly onToggleInspector?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<"graph" | "list">("graph");
  const tree = useViewQuery("responsibility-tree", {
    projectId: projectId as ProjectId,
  });
  const attention = useViewQuery("attention", {
    projectId: projectId as AttentionProjectId,
  });
  const treeNodes = Array.isArray(tree.data?.nodes) ? tree.data.nodes : [];
  const attentionRows = Array.isArray(attention.data?.rows)
    ? attention.data.rows
    : undefined;
  const presented =
    tree.data === undefined ? undefined : presentResponsibilityTree(treeNodes);
  const directAttentionMap =
    tree.data === undefined
      ? null
      : computeDirectAttentionMap(treeNodes, attentionRows);
  const selected: TreeViewNode | undefined = treeNodes.find(
    (node) => node.workspaceId === selectedId,
  );

  return (
    <section
      className={`flex min-h-0 min-w-0 flex-1 flex-col bg-background max-[64rem]:min-h-60 max-[64rem]:border-0 max-[64rem]:border-b max-[64rem]:border-solid max-[64rem]:border-border max-[48rem]:min-h-[20rem] ${hiddenOnMobile ? "max-[48rem]:hidden" : ""}`}
      aria-labelledby="workbench-tree-title"
    >
      <header className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/60 bg-background px-ui-3 py-1">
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
              nodes={treeNodes}
              attentionRows={attentionRows}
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
              {treeNodes.map((node) => {
                const depth =
                  presented.depths.get(node.workspaceId as string) ?? 0;
                const isExecuting = Boolean(
                  node.isExecuting || node.currentWork?.activeExecution != null,
                );
                const directAttn = directAttentionMap?.get(
                  String(node.workspaceId),
                );
                const directActionRequired =
                  directAttn?.directActionRequired ??
                  node.subtreeAttention.actionRequired;
                const directAttention =
                  directAttn?.directAttention ??
                  node.subtreeAttention.attention;
                const childOnlyActionRequired =
                  directActionRequired === 0
                    ? (directAttn?.childActionRequired ?? 0)
                    : 0;
                const dotState = deriveWorkspaceDotState({
                  status: node.status,
                  currentWorkStatus: node.currentWork?.status,
                  activeExecutionPresent: isExecuting,
                  waitingExternal: Boolean(node.waitingExternal),
                  actionRequired: directActionRequired,
                  attention: directAttention,
                });
                const isSelected = node.workspaceId === selectedId;
                const summaryText =
                  node.responsibilitySummary ?? node.currentWork?.objective;
                const tokens = node.usageSummary?.tokens ?? 0;
                const statusLabel = isExecuting
                  ? t("studio.railRunning")
                  : node.waitingExternal === true
                    ? t("studio.waitingExternalStatus")
                    : node.status === "retired"
                      ? resolveEnumLabel(WORKSPACE_STATUS_MAP, "retired", t)
                          .label
                      : t("studio.workspaceReadyStatus");
                return (
                  <li key={node.workspaceId} className="relative">
                    <div
                      className="group/wsitem flex items-stretch gap-1 rounded-sm hover:bg-surface-subtle"
                      style={
                        {
                          paddingLeft: `calc(var(--arbor-space-2) + (${String(depth)} * 14px))`,
                        } as CSSProperties
                      }
                    >
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => onSelectWorkspace(node.workspaceId)}
                        onDoubleClick={() => onDiveWorkspace(node.workspaceId)}
                        className="arbor-ui-ease flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-sm border-0 bg-transparent px-1.5 py-2 text-left font-sans text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-pressed:bg-popover aria-pressed:shadow-card"
                      >
                        <span className="flex flex-wrap items-center justify-between gap-2 text-small">
                          <span className="inline-flex min-w-0 items-center gap-2 font-medium">
                            <StudioStatusDot state={dotState} />
                            <span className="truncate">{node.name}</span>
                          </span>
                          <span className="inline-flex shrink-0 items-center gap-1.5 font-sans text-caption text-subtle">
                            {tokens > 0 ? (
                              <span className="font-mono tabular-nums">
                                {formatCompactTokens(tokens)}
                              </span>
                            ) : null}
                            <span>{statusLabel}</span>
                          </span>
                        </span>
                        {summaryText ? (
                          <span className="line-clamp-2 text-caption leading-[1.45] text-muted-foreground">
                            {summaryText}
                          </span>
                        ) : null}
                        {directAttention === 0 &&
                        directActionRequired === 0 &&
                        childOnlyActionRequired === 0 ? null : (
                          <span className="flex flex-wrap items-center gap-1">
                            {directAttention === 0 ? null : (
                              <Badge tone="attention">
                                {t("views.workspace.attentionBadge", {
                                  count: directAttention,
                                })}
                              </Badge>
                            )}
                            {directActionRequired === 0 ? null : (
                              <Badge tone="danger">
                                {t("views.workspace.actionRequiredBadge", {
                                  count: directActionRequired,
                                })}
                              </Badge>
                            )}
                            {childOnlyActionRequired > 0 ? (
                              <span
                                title={t("studio.railChildAttentionHint", {
                                  count: childOnlyActionRequired,
                                })}
                                className="inline-flex items-center gap-1 text-caption text-attention"
                              >
                                <span
                                  aria-hidden="true"
                                  className="size-1.5 rounded-full bg-attention"
                                />
                                <span>
                                  {t("studio.railChildAttentionHint", {
                                    count: childOnlyActionRequired,
                                  })}
                                </span>
                              </span>
                            ) : null}
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => onDiveWorkspace(node.workspaceId)}
                        className="arbor-ui-ease my-auto mr-1.5 shrink-0 cursor-pointer rounded-xs border-0 bg-transparent px-1.5 py-1 font-sans text-caption font-medium text-muted-foreground opacity-80 hover:bg-card hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring group-hover/wsitem:opacity-100"
                      >
                        {t("studio.graphEnterStream")}
                      </button>
                    </div>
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
                    variant={inspectorOpen ? "secondary" : "quiet"}
                    aria-pressed={inspectorOpen}
                    className="min-h-6 h-6 px-2 py-0 text-caption"
                    onClick={onToggleInspector ?? onOpenInspector}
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
                {selected.responsibilitySummary ??
                  selected.currentWork?.objective ??
                  (selected.isExecuting ||
                  selected.currentWork?.activeExecution != null
                    ? t("studio.workspaceExecutingHint")
                    : selected.status === "retired"
                      ? resolveEnumLabel(WORKSPACE_STATUS_MAP, "retired", t)
                          .label
                      : t("studio.workspaceReadyStatus"))}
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

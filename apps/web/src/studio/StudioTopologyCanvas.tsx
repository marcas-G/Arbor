import type {
  AttentionRow,
  DependencyRes,
  Problem,
  TreeViewNode,
} from "@arbor/api-contracts";
import { layout as dagreLayout, graphlib } from "@dagrejs/dagre";
import { useQueries } from "@tanstack/react-query";
import {
  Background,
  BackgroundVariant,
  type Edge,
  Handle,
  type Node,
  type NodeProps,
  type NodeTypes,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useViewport,
} from "@xyflow/react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { fetchView } from "../api/transport.js";
import { Icon } from "../components/Icon.js";
import { resolveEnumLabel, WORKSPACE_STATUS_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { useSession } from "../session/SessionContext.js";
import {
  usePassiveCachedPendingProposals,
  usePassiveCachedWorkspaceWriteScopes,
} from "../shell/usePassiveCachedView.js";
import { deriveWorkspaceDotState, StudioStatusDot } from "./StudioStatusDot.js";
import {
  computeDirectAttentionMap,
  type DirectWorkspaceAttention,
  sumRootSubtreeActionRequired,
} from "./workspaceAttention.js";

const FULL_NODE_WIDTH = 252;
const FULL_NODE_HEIGHT = 108;
const COMPACT_NODE_WIDTH = 220;
const COMPACT_NODE_HEIGHT = 98;

export interface WorkspaceNodeData extends Record<string, unknown> {
  readonly node: TreeViewNode;
  readonly isRoot: boolean;
  readonly depth: number;
  readonly pendingProposalCount: number;
  readonly writeScopeSummary?: string | undefined;
  readonly selected: boolean;
  readonly directAttention: DirectWorkspaceAttention;
  readonly rankdir: "LR" | "TB";
  readonly nodeWidth: number;
  readonly nodeHeight: number;
  readonly onSelect: (workspaceId: string) => void;
  readonly onDive?: ((workspaceId: string) => void) | undefined;
}

/**
 * Computes each node's hierarchy depth (`0` = Root, `1` = L1, `2` = L2, ...)
 * by following `parentWorkspaceId` links with cycle protection.
 */
export function computeWorkspaceDepthMap(
  nodes: ReadonlyArray<TreeViewNode>,
): ReadonlyMap<string, number> {
  const byId = new Map<string, TreeViewNode>(
    nodes.map((node) => [String(node.workspaceId), node] as const),
  );
  const depths = new Map<string, number>();
  for (const node of nodes) {
    const startId = String(node.workspaceId);
    const visited = new Set<string>([startId]);
    let current: TreeViewNode | undefined = node;
    let depth = 0;
    while (current?.parentWorkspaceId != null) {
      const parentId = String(current.parentWorkspaceId);
      if (visited.has(parentId)) break;
      const parent = byId.get(parentId);
      if (parent === undefined) break;
      visited.add(parentId);
      depth += 1;
      current = parent;
    }
    depths.set(startId, depth);
  }
  return depths;
}

function formatWriteScopeSummary(
  globs: ReadonlyArray<string> | undefined,
): string | undefined {
  if (globs === undefined || globs.length === 0) return undefined;
  const cleaned = globs
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (cleaned.length === 0) return undefined;
  if (cleaned.length <= 2) return cleaned.join(", ");
  return `${cleaned.slice(0, 2).join(", ")} +${String(cleaned.length - 2)}`;
}

type WorkspaceFlowNode = Node<WorkspaceNodeData, "workspaceNode">;

export function computeTopologyLayout(input: {
  readonly nodes: ReadonlyArray<TreeViewNode>;
  readonly attentionRows?: ReadonlyArray<AttentionRow> | undefined;
  readonly dependenciesByWorkspace: ReadonlyMap<
    string,
    ReadonlyArray<DependencyRes["rows"][number]>
  >;
  readonly pendingProposalCountByWorkspace?:
    | ReadonlyMap<string, number>
    | undefined;
  readonly writeScopeByWorkspace?:
    | ReadonlyMap<string, ReadonlyArray<string>>
    | undefined;
  readonly selectedWorkspaceId: string | null;
  readonly showDependencies: boolean;
  readonly rankdir?: "LR" | "TB" | undefined;
  readonly compact?: boolean | undefined;
  readonly onSelect: (workspaceId: string) => void;
  readonly onDive?: ((workspaceId: string) => void) | undefined;
}): {
  readonly flowNodes: WorkspaceFlowNode[];
  readonly flowEdges: Edge[];
  readonly dependencyEdgeCount: number;
} {
  const rankdir = input.rankdir ?? "LR";
  const compact = input.compact ?? false;
  const nodeWidth = compact ? COMPACT_NODE_WIDTH : FULL_NODE_WIDTH;
  const nodeHeight = compact ? COMPACT_NODE_HEIGHT : FULL_NODE_HEIGHT;
  const directAttentionMap = computeDirectAttentionMap(
    input.nodes,
    input.attentionRows,
  );
  const depthMap = computeWorkspaceDepthMap(input.nodes);
  const g = new graphlib.Graph();
  g.setGraph({
    rankdir,
    nodesep: compact ? 16 : 22,
    ranksep: compact ? 48 : 76,
    marginx: compact ? 18 : 24,
    marginy: compact ? 18 : 24,
  });
  g.setDefaultEdgeLabel(() => ({}));

  const nodeById = new Map<string, TreeViewNode>();
  const workToWorkspace = new Map<string, string>();
  for (const node of input.nodes) {
    nodeById.set(node.workspaceId, node);
    if (node.currentWork?.workId !== undefined) {
      workToWorkspace.set(node.currentWork.workId, node.workspaceId);
    }
    g.setNode(node.workspaceId, { width: nodeWidth, height: nodeHeight });
  }

  const flowEdges: Edge[] = [];
  for (const node of input.nodes) {
    if (
      node.parentWorkspaceId !== null &&
      nodeById.has(node.parentWorkspaceId)
    ) {
      g.setEdge(node.parentWorkspaceId, node.workspaceId);
      flowEdges.push({
        id: `tree:${node.parentWorkspaceId}->${node.workspaceId}`,
        source: node.parentWorkspaceId,
        target: node.workspaceId,
        type: "default",
        style: {
          stroke:
            "color-mix(in srgb, var(--arbor-ink-soft) 36%, var(--arbor-line))",
          strokeWidth: 1.4,
        },
      });
    }
  }

  let dependencyEdgeCount = 0;
  const seenDeps = new Set<string>();
  for (const [consumerWorkspaceId, rows] of input.dependenciesByWorkspace) {
    for (const row of rows) {
      const producerWorkspaceId =
        row.binding._tag === "WorkspaceBound"
          ? row.binding.workspaceId
          : row.binding._tag === "WorkBound"
            ? workToWorkspace.get(row.binding.workId)
            : undefined;
      if (
        producerWorkspaceId === undefined ||
        producerWorkspaceId === consumerWorkspaceId ||
        !nodeById.has(producerWorkspaceId) ||
        !nodeById.has(consumerWorkspaceId)
      ) {
        continue;
      }
      const key = `${producerWorkspaceId}=>${consumerWorkspaceId}`;
      if (seenDeps.has(key)) continue;
      seenDeps.add(key);
      dependencyEdgeCount += 1;
      if (input.showDependencies) {
        const satisfied = row.satisfiedBy != null || row.state === "Satisfied";
        flowEdges.push({
          id: `dep:${row.dependencyId}`,
          source: producerWorkspaceId,
          target: consumerWorkspaceId,
          type: "default",
          ...(satisfied ? {} : { className: "arbor-dep-flow" }),
          style: {
            stroke: satisfied
              ? "var(--arbor-leaf-bright)"
              : "var(--arbor-attention)",
            strokeWidth: 1.25,
            strokeDasharray: "4 3.5",
            opacity: 0.8,
          },
        });
      }
    }
  }

  dagreLayout(g);

  const flowNodes: WorkspaceFlowNode[] = input.nodes.map((node, index) => {
    const pos = g.node(node.workspaceId);
    const x =
      pos !== undefined && Number.isFinite(pos.x) ? pos.x - nodeWidth / 2 : 28;
    const y =
      pos !== undefined && Number.isFinite(pos.y)
        ? pos.y - nodeHeight / 2
        : 28 + index * (nodeHeight + 20);
    return {
      id: node.workspaceId,
      type: "workspaceNode",
      position: { x, y },
      width: nodeWidth,
      height: nodeHeight,
      data: {
        node,
        isRoot: node.parentWorkspaceId === null,
        depth: depthMap.get(String(node.workspaceId)) ?? 0,
        pendingProposalCount:
          input.pendingProposalCountByWorkspace?.get(
            String(node.workspaceId),
          ) ?? 0,
        writeScopeSummary: formatWriteScopeSummary(
          input.writeScopeByWorkspace?.get(String(node.workspaceId)),
        ),
        selected: node.workspaceId === input.selectedWorkspaceId,
        directAttention: directAttentionMap.get(String(node.workspaceId)) ?? {
          directActionRequired: node.subtreeAttention.actionRequired,
          directAttention: node.subtreeAttention.attention,
          childActionRequired: 0,
          childAttention: 0,
        },
        rankdir,
        nodeWidth,
        nodeHeight,
        onSelect: input.onSelect,
        onDive: input.onDive,
      },
    };
  });

  return { flowNodes, flowEdges, dependencyEdgeCount };
}

function WorkspaceTopologyNode({ data }: NodeProps<WorkspaceFlowNode>) {
  const { t } = useI18n();
  const {
    node,
    isRoot,
    depth,
    pendingProposalCount,
    writeScopeSummary,
    selected,
    directAttention,
    rankdir,
    nodeWidth,
    nodeHeight,
    onSelect,
    onDive,
  } = data;
  const isExecuting = Boolean(
    node.isExecuting || node.currentWork?.activeExecution != null,
  );
  const directActionCount = directAttention.directActionRequired;
  const directAttnCount = directAttention.directAttention;
  const childOnlyActionCount =
    directActionCount === 0 ? directAttention.childActionRequired : 0;
  const dotState = deriveWorkspaceDotState({
    status: node.status,
    currentWorkStatus: node.currentWork?.status,
    activeExecutionPresent: isExecuting,
    waitingExternal: Boolean(node.waitingExternal),
    actionRequired: directActionCount,
    attention: directAttnCount,
  });
  const statusLabel = isExecuting
    ? t("studio.railRunning")
    : node.waitingExternal === true
      ? t("studio.waitingExternalStatus")
      : node.status === "retired"
        ? resolveEnumLabel(WORKSPACE_STATUS_MAP, "retired", t).label
        : t("studio.workspaceReadyStatus");
  const needsAction = directActionCount > 0;
  const hasAttention = directAttnCount > 0;
  const targetPos = rankdir === "TB" ? Position.Top : Position.Left;
  const sourcePos = rankdir === "TB" ? Position.Bottom : Position.Right;
  const descriptionText =
    node.responsibilitySummary ??
    node.currentWork?.objective ??
    (isExecuting
      ? t("studio.workspaceExecutingHint")
      : t("studio.graphNoObjective"));

  return (
    <div
      style={{ width: nodeWidth, height: nodeHeight }}
      className={cn(
        "arbor-ui-ease relative flex flex-col justify-between rounded-lg border border-solid bg-card px-3.5 py-2.5 text-left shadow-card hover:-translate-y-[1px]",
        selected
          ? "border-primary/70 ring-1 ring-primary/25 before:pointer-events-none before:absolute before:inset-y-2.5 before:left-0 before:w-[2.5px] before:rounded-r-xs before:bg-primary"
          : needsAction
            ? "border-attention/45"
            : "border-border/70 hover:border-border-strong",
      )}
    >
      <Handle
        type="target"
        position={targetPos}
        className={cn(isRoot && "pointer-events-none opacity-0")}
      />
      <button
        type="button"
        aria-pressed={selected}
        onClick={() => onSelect(node.workspaceId)}
        onDoubleClick={(event) => {
          if (onDive !== undefined) {
            event.stopPropagation();
            onDive(node.workspaceId);
          }
        }}
        className="nodrag nopan flex min-w-0 flex-1 cursor-pointer flex-col justify-between border-0 bg-transparent p-0 text-left font-sans text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <span className="flex w-full items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <StudioStatusDot state={dotState} />
            <span className="truncate text-small font-semibold text-foreground">
              {node.name}
            </span>
          </span>
          {isRoot ? (
            <span className="shrink-0 rounded-xs bg-surface-subtle px-1.5 py-0.5 font-sans text-caption font-medium text-subtle">
              {t("studio.graphRootBadge")}
            </span>
          ) : (
            <span
              data-testid="topology-depth-badge"
              className="shrink-0 rounded-xs border border-solid border-border/65 bg-surface-subtle px-1.5 py-0.5 font-mono text-caption font-medium text-subtle tabular-nums"
            >
              {`L${String(depth)}`}
            </span>
          )}
        </span>

        <span
          className={cn(
            "text-caption leading-[1.38] text-muted-foreground",
            writeScopeSummary !== undefined ? "line-clamp-1" : "line-clamp-2",
          )}
        >
          {descriptionText}
        </span>
        {writeScopeSummary !== undefined ? (
          <span
            data-testid="topology-write-scope"
            title={writeScopeSummary}
            className="truncate font-mono text-caption text-subtle"
          >
            {writeScopeSummary}
          </span>
        ) : null}
      </button>

      <div className="mt-1.5 flex items-center justify-between gap-2 border-0 border-t border-solid border-border/55 pt-1.5 text-caption">
        <div className="flex min-w-0 items-center gap-1.5 font-mono text-caption tabular-nums">
          {pendingProposalCount > 0 ? (
            <span
              data-testid="topology-pending-proposals-badge"
              className="shrink-0 rounded-xs bg-[color-mix(in_srgb,var(--arbor-attention)_14%,transparent)] px-1.5 py-0 font-sans text-caption font-medium text-attention tabular-nums"
            >
              {t("studio.graphPendingProposals", {
                count: pendingProposalCount,
              })}
            </span>
          ) : null}
          {needsAction ? (
            <span className="font-medium text-attention">
              {t("views.workspace.actionRequiredBadge", {
                count: directActionCount,
              })}
            </span>
          ) : hasAttention ? (
            <span className="font-medium text-attention">
              {t("views.workspace.attentionBadge", {
                count: directAttnCount,
              })}
            </span>
          ) : pendingProposalCount === 0 ? (
            <span
              className={cn(
                "inline-flex items-center gap-1.5",
                dotState === "running" || dotState === "completed"
                  ? "text-accent-foreground"
                  : "text-subtle",
              )}
            >
              <span>{statusLabel}</span>
              {childOnlyActionCount > 0 ? (
                <span
                  role="img"
                  title={t("studio.railChildAttentionHint", {
                    count: childOnlyActionCount,
                  })}
                  aria-label={t("studio.railChildAttentionHint", {
                    count: childOnlyActionCount,
                  })}
                  className="size-1.5 shrink-0 rounded-full bg-attention"
                />
              ) : null}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onDive !== undefined ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onDive(node.workspaceId);
              }}
              className="nodrag nopan arbor-ui-ease cursor-pointer rounded-xs border-0 bg-transparent px-1.5 py-0.5 font-sans text-caption font-medium text-muted-foreground hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {t("studio.graphEnterStream")}
            </button>
          ) : null}
        </div>
      </div>
      <Handle type="source" position={sourcePos} />
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  workspaceNode: WorkspaceTopologyNode,
};

function FloatingZoomBar({
  nodeCount,
  containerRef,
}: {
  readonly nodeCount: number;
  readonly containerRef: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useI18n();
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const viewport = useViewport();

  useEffect(() => {
    if (nodeCount > 0) {
      const id = window.requestAnimationFrame(() => {
        void fitView({ padding: 0.16, maxZoom: 1.0, duration: 0 });
      });
      return () => window.cancelAnimationFrame(id);
    }
    return undefined;
  }, [fitView, nodeCount]);

  useEffect(() => {
    const el = containerRef.current;
    if (el === null || typeof ResizeObserver === "undefined" || nodeCount === 0)
      return undefined;
    let frame = 0;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect === undefined || rect.width <= 0 || rect.height <= 0) return;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        void fitView({ padding: 0.16, maxZoom: 1.0, duration: 0 });
      });
    });
    observer.observe(el);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [containerRef, fitView, nodeCount]);

  const motionDuration = (ms: number): number =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? 0
      : ms;

  const zoomPercent = Math.round((viewport.zoom || 1) * 100);
  return (
    <div className="absolute bottom-3 left-3 z-10 inline-flex items-center gap-0.5 rounded-md border border-solid border-border/65 bg-card/90 p-0.5 font-mono text-caption shadow-card backdrop-blur-xs">
      <button
        type="button"
        aria-label={t("studio.graphZoomOut")}
        title={t("studio.graphZoomOut")}
        onClick={() => void zoomOut({ duration: motionDuration(140) })}
        className="arbor-ui-ease grid size-6 cursor-pointer place-items-center rounded-[calc(var(--arbor-radius-small)-1.5px)] border-0 bg-transparent text-muted-foreground hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        −
      </button>
      <span className="px-1.5 text-caption text-muted-foreground tabular-nums">
        {zoomPercent}%
      </span>
      <button
        type="button"
        aria-label={t("studio.graphZoomIn")}
        title={t("studio.graphZoomIn")}
        onClick={() => void zoomIn({ duration: motionDuration(140) })}
        className="arbor-ui-ease grid size-6 cursor-pointer place-items-center rounded-[calc(var(--arbor-radius-small)-1.5px)] border-0 bg-transparent text-muted-foreground hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        +
      </button>
      <button
        type="button"
        aria-label={t("studio.graphFitView")}
        title={t("studio.graphFitView")}
        onClick={() =>
          void fitView({
            padding: 0.16,
            maxZoom: 1.0,
            duration: motionDuration(160),
          })
        }
        className="arbor-ui-ease grid size-6 cursor-pointer place-items-center rounded-[calc(var(--arbor-radius-small)-1.5px)] border-0 bg-transparent text-muted-foreground hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <Icon name="fit" size={12} />
      </button>
    </div>
  );
}

const fetchWorkspaceDependencies = async (
  workspaceId: TreeViewNode["workspaceId"],
  token: string | null,
  signal: AbortSignal,
  onUnauthenticated: (problem: Problem) => void,
): Promise<DependencyRes> => {
  const outcome = await fetchView(
    "dependency-view",
    { workspaceId },
    { token, signal, onUnauthenticated },
  );
  if (!outcome.ok) {
    throw outcome.problem;
  }
  return outcome.dto;
};

export function StudioTopologyCanvas({
  nodes,
  attentionRows,
  pendingProposalCountByWorkspace,
  writeScopeByWorkspace,
  selectedWorkspaceId,
  onSelectWorkspace,
  onDiveWorkspace,
  compactToolbar = false,
  className,
}: {
  readonly nodes: ReadonlyArray<TreeViewNode>;
  readonly attentionRows?: ReadonlyArray<AttentionRow> | undefined;
  readonly pendingProposalCountByWorkspace?:
    | ReadonlyMap<string, number>
    | undefined;
  readonly writeScopeByWorkspace?:
    | ReadonlyMap<string, ReadonlyArray<string>>
    | undefined;
  readonly selectedWorkspaceId: string | null;
  readonly onSelectWorkspace: (workspaceId: string) => void;
  readonly onDiveWorkspace?: ((workspaceId: string) => void) | undefined;
  readonly compactToolbar?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const { t } = useI18n();
  const session = useSession();
  const [showDeps, setShowDeps] = useState(false);
  const [rankdir, setRankdir] = useState<"LR" | "TB">("LR");
  const canvasContainerRef = useRef<HTMLDivElement>(null);
  const workspaceIds = useMemo(
    () => nodes.map((node) => String(node.workspaceId)),
    [nodes],
  );
  const cachedPendingProposals = usePassiveCachedPendingProposals(workspaceIds);
  const cachedWriteScopes = usePassiveCachedWorkspaceWriteScopes(workspaceIds);
  const resolvedPendingProposalMap =
    pendingProposalCountByWorkspace ?? cachedPendingProposals.countByWorkspace;
  const resolvedWriteScopeMap = writeScopeByWorkspace ?? cachedWriteScopes;

  const depQueries = useQueries({
    queries: nodes.map((node) => ({
      queryKey: ["view", "dependency-view", { workspaceId: node.workspaceId }],
      enabled: showDeps && session.token !== null && nodes.length > 1,
      queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
        fetchWorkspaceDependencies(
          node.workspaceId,
          session.token,
          signal,
          session.reportUnauthenticated,
        ),
    })),
  });

  const dependenciesByWorkspace = useMemo(() => {
    const map = new Map<string, ReadonlyArray<DependencyRes["rows"][number]>>();
    nodes.forEach((node, idx) => {
      const rows = depQueries[idx]?.data?.rows;
      if (rows !== undefined && rows.length > 0) {
        map.set(node.workspaceId, rows);
      }
    });
    return map;
  }, [depQueries, nodes]);

  const { flowNodes, flowEdges } = useMemo(
    () =>
      computeTopologyLayout({
        nodes,
        attentionRows,
        dependenciesByWorkspace,
        pendingProposalCountByWorkspace: resolvedPendingProposalMap,
        writeScopeByWorkspace: resolvedWriteScopeMap,
        selectedWorkspaceId,
        showDependencies: showDeps,
        rankdir,
        compact: compactToolbar,
        onSelect: onSelectWorkspace,
        onDive: onDiveWorkspace,
      }),
    [
      attentionRows,
      compactToolbar,
      dependenciesByWorkspace,
      nodes,
      onDiveWorkspace,
      onSelectWorkspace,
      rankdir,
      resolvedPendingProposalMap,
      resolvedWriteScopeMap,
      selectedWorkspaceId,
      showDeps,
    ],
  );

  const runningCount = nodes.filter(
    (node) =>
      Boolean(node.isExecuting || node.currentWork?.activeExecution != null) ||
      node.status === "executing",
  ).length;
  const totalActionRequired = sumRootSubtreeActionRequired(nodes);

  return (
    <div
      className={cn(
        "flex h-full min-h-[240px] w-full min-w-0 flex-1 flex-col overflow-hidden bg-background",
        className,
      )}
      data-testid="studio-topology-canvas"
    >
      {nodes.length > 1 ? (
        <div
          data-testid="topology-toolbar"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/55 bg-background/95 px-3 py-1.5"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-solid border-border/65 bg-card/90 px-2.5 py-1 text-caption text-muted-foreground shadow-card hover:text-foreground focus-within:ring-2 focus-within:ring-ring/30">
              <input
                type="checkbox"
                checked={showDeps}
                onChange={(event) => setShowDeps(event.target.checked)}
                className="accent-[var(--arbor-leaf)]"
              />
              <span>{t("studio.graphShowDeps")}</span>
            </label>
            <button
              type="button"
              onClick={() =>
                setRankdir((prev) => (prev === "LR" ? "TB" : "LR"))
              }
              aria-label={
                rankdir === "LR"
                  ? t("studio.graphLayoutVertical")
                  : t("studio.graphLayoutHorizontal")
              }
              className="arbor-ui-ease inline-flex cursor-pointer items-center gap-1 rounded-md border border-solid border-border/65 bg-card/90 px-2.5 py-1 font-sans text-caption text-muted-foreground shadow-card hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Icon name="swap" size={11} />
              <span>
                {rankdir === "LR"
                  ? t("studio.graphLayoutHorizontal")
                  : t("studio.graphLayoutVertical")}
              </span>
            </button>
          </div>
          <div className="inline-flex items-center gap-2 rounded-md border border-solid border-border/65 bg-card/90 px-2.5 py-1 font-mono text-caption text-muted-foreground shadow-card tabular-nums">
            <span>
              {t("studio.graphRunningCount", {
                running: runningCount,
                total: nodes.length,
              })}
            </span>
            {totalActionRequired > 0 ? (
              <span className="font-semibold text-attention">
                · {totalActionRequired} {t("studio.graphNeedsAction")}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
      <div
        ref={canvasContainerRef}
        className="relative min-h-[240px] w-full flex-1"
      >
        <div className="absolute inset-0">
          <ReactFlowProvider>
            <ReactFlow
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={NODE_TYPES}
              onNodeClick={(_, clicked) => onSelectWorkspace(clicked.id)}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              onlyRenderVisibleElements={false}
              fitView
              fitViewOptions={{ padding: 0.16, maxZoom: 1.0 }}
              minZoom={0.2}
              maxZoom={1.5}
              proOptions={{ hideAttribution: true }}
              className="arbor-studio-flow"
            >
              <Background
                variant={BackgroundVariant.Dots}
                gap={18}
                size={1.1}
                color="color-mix(in srgb, var(--arbor-ink) 12%, transparent)"
              />
              <FloatingZoomBar
                nodeCount={flowNodes.length}
                containerRef={canvasContainerRef}
              />
            </ReactFlow>
          </ReactFlowProvider>
        </div>
      </div>
    </div>
  );
}

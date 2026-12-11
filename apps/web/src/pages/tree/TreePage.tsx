/**
 * W-04 — Responsibility Tree 页（只读导航面，frozen §2.3）。
 * 只做三件事：select（本地选中高亮）、inspect（右侧 mini-detail）、通过
 * 明确动作 navigate。wire preorder 保持稳定展示顺序；层级只来自 server
 * `parentWorkspaceId`，绝不从顺序或名称推断。
 * 硬约束：本页 0 个 command 发起——只有 view 查询与本地导航状态。
 */
import type { TreeViewNode } from "@arbor/api-contracts";
import { type CSSProperties, useId, useState } from "react";
import type { Route } from "../../api/router.js";
import { navigateToStudio } from "../../api/router.js";
import { problemFromUnknown } from "../../api/transport.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { cx } from "../../components/cx.js";
import { Empty } from "../../components/Empty.js";
import { KeyValue, type KeyValuePair } from "../../components/KeyValue.js";
import { SegmentedControl } from "../../components/SegmentedControl.js";
import { Sheet } from "../../components/Sheet.js";
import { StatusBadge } from "../../components/StatusBadge.js";
import { Select } from "../../components/ui/select.js";
import { useCompactLayout } from "../../components/useCompactLayout.js";
import { resolveEnumLabel, WORKSPACE_STATUS_MAP } from "../../i18n/enumMaps.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import {
  deriveWorkspaceDotState,
  StudioStatusDot,
} from "../../studio/StudioStatusDot.js";
import { StudioTopologyCanvas } from "../../studio/StudioTopologyCanvas.js";
import { formatCompactTokens, formatCost } from "../../views/shared.js";
import styles from "./tree.styles.js";
import { presentResponsibilityTree } from "./treePresentation.js";

const DEPTH_OPTIONS: ReadonlyArray<number> = [1, 2, 3, 4, 5, 6];
const DEFAULT_DEPTH = 3;

function openWorkspace(projectId: string, workspaceId: string): void {
  navigateToStudio(projectId, {
    stream: workspaceId,
    inspect: workspaceId,
    inspector: true,
  });
}

function usageText(
  usageSummary: NonNullable<TreeViewNode["usageSummary"]>,
  t: TranslateFn,
): string {
  const tokens = formatCompactTokens(usageSummary.tokens);
  if (usageSummary.cost._tag !== "Known") {
    return t("views.tree.usageSummaryNoCost", {
      tokens,
      turns: usageSummary.turns,
    });
  }
  return t("views.tree.usageSummary", {
    tokens,
    cost: formatCost(usageSummary.cost, t),
    turns: usageSummary.turns,
  });
}

function attentionText(node: TreeViewNode, t: TranslateFn): string {
  return t("views.tree.attentionSummary", {
    attention: node.subtreeAttention.attention,
    actionRequired: node.subtreeAttention.actionRequired,
  });
}

function TreeNodeCard({
  node,
  selected,
  depth,
  onActivate,
}: {
  readonly node: TreeViewNode;
  readonly selected: boolean;
  readonly depth: number;
  readonly onActivate: (node: TreeViewNode) => void;
}) {
  const { t } = useI18n();
  const statusResolved = resolveEnumLabel(WORKSPACE_STATUS_MAP, node.status, t);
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
  return (
    <li>
      <button
        type="button"
        className={cx([styles.node, selected ? styles.nodeSelected : null])}
        style={{ "--tree-depth": String(depth) } as CSSProperties}
        aria-pressed={selected}
        onClick={() => {
          onActivate(node);
        }}
      >
        <span className={styles.nodeHead}>
          <span className="inline-flex items-center gap-2">
            <StudioStatusDot state={dotState} />
            <span className={styles.nodeName}>{node.name}</span>
          </span>
          {isExecuting ? (
            <span className="text-caption text-accent-foreground">
              {resolveEnumLabel(WORKSPACE_STATUS_MAP, "executing", t).label}
            </span>
          ) : statusResolved.known ? (
            <span className="text-caption text-muted-foreground">
              {statusResolved.label}
            </span>
          ) : (
            <StatusBadge label={node.status} />
          )}
          {node.subtreeAttention.attention > 0 ? (
            <Badge tone="attention">
              {t("views.workspace.attentionBadge", {
                count: node.subtreeAttention.attention,
              })}
            </Badge>
          ) : null}
          {node.subtreeAttention.actionRequired > 0 ? (
            <Badge tone="danger">
              {t("views.workspace.actionRequiredBadge", {
                count: node.subtreeAttention.actionRequired,
              })}
            </Badge>
          ) : null}
        </span>
        {node.currentWork == null ? null : (
          <span className={styles.nodeObjective}>
            {node.currentWork.objective}
          </span>
        )}
        {node.usageSummary == null ? null : (
          <span className={styles.nodeUsage}>
            {usageText(node.usageSummary, t)}
          </span>
        )}
      </button>
    </li>
  );
}

function MiniDetail({
  node,
  projectId,
}: {
  readonly node: TreeViewNode;
  readonly projectId: string;
}) {
  const { t } = useI18n();
  const pairs: ReadonlyArray<KeyValuePair> = [
    { label: t("views.tree.nameLabel"), value: node.name },
    { label: t("views.tree.typeLabel"), value: t("views.tree.typeValue") },
    {
      label: t("views.tree.statusLabel"),
      value: <StatusBadge label={node.status} />,
    },
    {
      label: t("views.tree.currentWorkLabel"),
      value:
        node.currentWork == null
          ? node.isExecuting
            ? t("studio.railRunning")
            : t("views.dependency.noneDash")
          : node.currentWork.objective,
    },
    { label: t("views.tree.attentionLabel"), value: attentionText(node, t) },
    {
      label: t("views.tree.usageLabel"),
      value:
        node.usageSummary == null
          ? t("views.dependency.noneDash")
          : usageText(node.usageSummary, t),
    },
  ];
  return (
    <Card title={t("views.tree.detailTitle")}>
      <div className={styles.detailBody}>
        <KeyValue pairs={pairs} />
        <Button
          variant="primary"
          onClick={() => {
            openWorkspace(projectId, node.workspaceId);
          }}
        >
          {t("views.tree.viewWorkspace")}
        </Button>
      </div>
    </Card>
  );
}

export function TreePage({
  route,
}: {
  readonly route: Extract<Route, { name: "tree" }>;
}) {
  const { t } = useI18n();
  const compact = useCompactLayout();
  const depthSelectId = useId();
  const [depth, setDepth] = useState<number>(DEFAULT_DEPTH);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<"list" | "graph">("list");
  const query = useViewQuery("responsibility-tree", {
    projectId: route.projectId as never,
    depth,
  });
  const nodes = query.data?.nodes ?? [];
  const selected =
    nodes.find((node) => node.workspaceId === selectedId) ?? null;
  const presented =
    query.data === undefined ? undefined : presentResponsibilityTree(nodes);
  const depthOptions = DEPTH_OPTIONS.map((option) => ({
    value: String(option),
    label: String(option),
  }));

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        {/* W-02 shell smoke（不可改）锁定页面标记为单一文本节点。 */}
        <h1 className={styles.title} aria-label={t("views.tree.title")}>
          {t("views.tree.title")}
        </h1>
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedControl
            ariaLabel={t("views.tree.title")}
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              { value: "list", label: t("studio.graphViewList") },
              { value: "graph", label: t("studio.graphViewCanvas") },
            ]}
          />
          <div className={styles.depthLabel}>
            <label htmlFor={depthSelectId}>{t("views.tree.depthLabel")}</label>
            <div className="w-18">
              <Select
                id={depthSelectId}
                className={styles.depthSelect}
                value={String(depth)}
                options={depthOptions}
                onValueChange={(next) => {
                  setDepth(Number(next));
                }}
              />
            </div>
          </div>
        </div>
      </header>
      <div className={styles.layout}>
        <section
          className={styles.listSection}
          aria-label={t("views.tree.listAriaLabel")}
        >
          {query.isPending ? (
            <Empty>{t("views.loading")}</Empty>
          ) : query.isError ? (
            <ProblemCard
              problem={problemFromUnknown(query.error)}
              onRetry={() => {
                void query.refetch();
              }}
            />
          ) : presented === null || presented === undefined ? (
            <Empty>{t("views.tree.unavailable")}</Empty>
          ) : mode === "graph" ? (
            <div className="h-[min(68vh,40rem)] min-h-[24rem] w-full">
              <StudioTopologyCanvas
                nodes={nodes}
                selectedWorkspaceId={selectedId}
                onSelectWorkspace={(wsId) => setSelectedId(wsId)}
                onDiveWorkspace={(wsId) => openWorkspace(route.projectId, wsId)}
              />
            </div>
          ) : (
            <ul className={styles.list}>
              {nodes.map((node) => (
                <TreeNodeCard
                  key={node.workspaceId}
                  node={node}
                  selected={node.workspaceId === selectedId}
                  depth={presented.depths.get(node.workspaceId as string) ?? 0}
                  onActivate={(activated) => {
                    setSelectedId(activated.workspaceId);
                  }}
                />
              ))}
            </ul>
          )}
        </section>
        {!compact ? (
          <aside
            className={styles.detail}
            aria-label={t("views.tree.detailAriaLabel")}
          >
            {selected === null ? (
              <Card title={t("views.tree.detailTitle")}>
                <Empty>{t("views.tree.selectHint")}</Empty>
              </Card>
            ) : (
              <MiniDetail node={selected} projectId={route.projectId} />
            )}
          </aside>
        ) : null}
        <Sheet
          open={compact && selected !== null}
          title={t("views.tree.detailTitle")}
          onClose={() => setSelectedId(null)}
        >
          {selected !== null ? (
            <MiniDetail node={selected} projectId={route.projectId} />
          ) : null}
        </Sheet>
      </div>
    </div>
  );
}

/**
 * W-04 — Responsibility Tree 页（只读导航面，frozen §2.3）。
 * 只做三件事：select（本地选中高亮）、inspect（右侧 mini-detail）、通过
 * 明确动作 navigate。wire preorder 保持稳定展示顺序；层级只来自 server
 * `parentWorkspaceId`，绝不从顺序或名称推断。
 * 硬约束：本页 0 个 command 发起——只有 view 查询与本地导航状态。
 */
import type { TreeViewNode } from "@arbor/api-contracts";
import { type CSSProperties, useState } from "react";
import type { Route } from "../../api/router.js";
import { navigate } from "../../api/router.js";
import { problemFromUnknown } from "../../api/transport.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";
import { cx } from "../../components/cx.js";
import { Empty } from "../../components/Empty.js";
import { Icon } from "../../components/Icon.js";
import { KeyValue, type KeyValuePair } from "../../components/KeyValue.js";
import { StatusBadge } from "../../components/StatusBadge.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import type { TranslateFn } from "../../i18n/types.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { formatCost } from "../../views/shared.js";
import styles from "./tree.styles.js";
import { presentResponsibilityTree } from "./treePresentation.js";

const DEPTH_OPTIONS: ReadonlyArray<number> = [1, 2, 3, 4, 5, 6];
const DEFAULT_DEPTH = 3;

function openWorkspace(projectId: string, workspaceId: string): void {
  navigate({ name: "workspace", projectId, workspaceId, tab: "overview" });
}

function usageText(
  usageSummary: NonNullable<TreeViewNode["usageSummary"]>,
  t: TranslateFn,
): string {
  return t("views.tree.usageSummary", {
    tokens: usageSummary.tokens,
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
          <span className={styles.nodeName}>
            <Icon name="folder" size={15} />
            {node.name}
          </span>
          <StatusBadge label={node.status} />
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
          ? t("views.dependency.noneDash")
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
          <Icon name="arrow-up-right" size={15} />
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
  const [depth, setDepth] = useState<number>(DEFAULT_DEPTH);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const query = useViewQuery("responsibility-tree", {
    projectId: route.projectId as never,
    depth,
  });
  const nodes = query.data?.nodes ?? [];
  const selected =
    nodes.find((node) => node.workspaceId === selectedId) ?? null;
  const presented =
    query.data === undefined ? undefined : presentResponsibilityTree(nodes);

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>{t("views.tree.eyebrow")}</p>
          {/* W-02 shell smoke（不可改）锁定页面标记为单一文本节点。 */}
          <h1 className={styles.title} aria-label={t("views.tree.title")}>
            {t("views.tree.title")}
          </h1>
          <p className={styles.intro}>{t("views.tree.intro")}</p>
        </div>
        <label className={styles.depthLabel}>
          {t("views.tree.depthLabel")}
          <select
            className={styles.depthSelect}
            aria-label={t("views.tree.depthLabel")}
            value={depth}
            onChange={(event) => {
              setDepth(Number(event.target.value));
            }}
          >
            {DEPTH_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {String(option)}
              </option>
            ))}
          </select>
        </label>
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
            <Empty variant="panel">{t("views.tree.unavailable")}</Empty>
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
        <aside
          className={styles.detail}
          aria-label={t("views.tree.detailAriaLabel")}
        >
          {selected === null ? (
            <Card title={t("views.tree.detailTitle")}>
              <Empty variant="panel">{t("views.tree.selectHint")}</Empty>
            </Card>
          ) : (
            <MiniDetail node={selected} projectId={route.projectId} />
          )}
        </aside>
      </div>
    </div>
  );
}

/**
 * W-07 — Usage 页（frozen §2.9）：groupBy 三态（workspace/subtree/project）
 * 是本地 state，进 query key/body（URL 不携带）；表格复用 views/UsageView
 * 逐行呈现 server rows——不做浏览器端合计（`03` §2 I2），cost Unknown
 * 原样 "unknown"（P12 `04` TR-5）。ceiling 对照条仅当 DTO 提供字段时呈现
 * （当前 UsageRes 只有 rows → 不渲染，不发明）。空态/失败就地处理。
 */
import type { UsageReq } from "@arbor/api-contracts";
import { useMemo, useState } from "react";
import type { Route } from "../../api/router.js";
import { problemFromUnknown } from "../../api/transport.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { Empty } from "../../components/Empty.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { useSession } from "../../session/SessionContext.js";
import { UsageView } from "../../views/UsageView.js";
import { FinOpsBudgetCard } from "./FinOpsBudgetCard.js";
import styles from "./usage.styles.js";

export function UsagePage({
  route,
}: {
  readonly route: Extract<Route, { name: "usage" }>;
}) {
  const { t } = useI18n();
  const { token } = useSession();
  const [groupBy, setGroupBy] = useState<UsageReq["groupBy"]>("workspace");
  const query = useViewQuery("usage", {
    projectId: route.projectId as never,
    groupBy,
  });
  const tree = useViewQuery("responsibility-tree", {
    projectId: route.projectId as never,
  });
  const workspaceNames = useMemo(
    () =>
      new Map(
        tree.data?.nodes.map(
          (node) => [node.workspaceId, node.name] as const,
        ) ?? [],
      ),
    [tree.data],
  );
  return (
    <div className={styles.page}>
      <h1 className={styles.title}>{t("views.usagePage.title")}</h1>
      <section
        className={styles.panel}
        aria-label={t("views.usagePage.detailTitle")}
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
        ) : (
          <UsageView
            res={query.data}
            groupBy={groupBy}
            onGroupByChange={setGroupBy}
            workspaceNames={workspaceNames}
          />
        )}
      </section>
      <FinOpsBudgetCard token={token} />
    </div>
  );
}

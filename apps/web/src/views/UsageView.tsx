/**
 * usage view: groupBy switch (value + change forwarded by the parent layer)
 * and the server-provided rows. No browser-side aggregation (`03` §2 I2);
 * cost Unknown renders non-zero unavailable text, never 0 (P12 `04` TR-5).
 */
import type { UsageReq, UsageRes } from "@arbor/api-contracts";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { useCompactLayout } from "../components/useCompactLayout.js";
import { cn } from "../lib/utils.js";
import styles from "../pages/usage/usage.styles.js";
import { formatCost, Mono } from "./shared.js";

const GROUP_BY_OPTIONS: ReadonlyArray<UsageReq["groupBy"]> = [
  "workspace",
  "subtree",
  "project",
];

const GROUP_BY_LABELS: Readonly<Record<UsageReq["groupBy"], string>> = {
  workspace: "按责任",
  subtree: "含下级责任",
  project: "整个项目",
};

const renderCost = (cost: UsageRes["rows"][number]["cost"]) =>
  cost._tag === "Known" ? (
    <Mono>{formatCost(cost)}</Mono>
  ) : (
    <span className="font-sans text-muted-foreground">{formatCost(cost)}</span>
  );

export function UsageView({
  res,
  groupBy,
  onGroupByChange,
  workspaceNames,
}: {
  readonly res: UsageRes;
  readonly groupBy: UsageReq["groupBy"];
  readonly onGroupByChange?: ((next: UsageReq["groupBy"]) => void) | undefined;
  readonly workspaceNames?: ReadonlyMap<string, string> | undefined;
}) {
  const knownGroup = GROUP_BY_OPTIONS.includes(groupBy);
  const compact = useCompactLayout();
  return (
    <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
      <fieldset
        className={cn(
          "arbor-segmented",
          "flex flex-wrap items-center gap-ui-2 border-0 p-0 m-0",
        )}
        aria-label="统计范围"
      >
        {GROUP_BY_OPTIONS.map((option) => (
          <Button
            key={option}
            variant={option === groupBy ? "primary" : "quiet"}
            aria-pressed={option === groupBy}
            onClick={() => onGroupByChange?.(option)}
          >
            {GROUP_BY_LABELS[option]}
          </Button>
        ))}
        {knownGroup ? null : <Mono>{groupBy}</Mono>}
      </fieldset>
      {res.rows.length === 0 ? (
        <Empty>无用量数据</Empty>
      ) : compact ? (
        <ul className={styles.mobileRows} aria-label="用量明细">
          {res.rows.map((row, index) => (
            <li className={styles.mobileRow} key={row.workspaceId}>
              <dl className={styles.rowValues}>
                <div>
                  <dt>分工</dt>
                  <dd>
                    {workspaceNames?.get(row.workspaceId) ??
                      `责任 ${String(index + 1)}`}
                  </dd>
                </div>
                <div>
                  <dt>处理量</dt>
                  <dd className="font-mono tabular-nums">
                    {String(row.tokens)}
                  </dd>
                </div>
                <div>
                  <dt>费用</dt>
                  <dd className="tabular-nums">{renderCost(row.cost)}</dd>
                </div>
                <div>
                  <dt>运行次数</dt>
                  <dd className="font-mono tabular-nums">
                    {String(row.turns)}
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      ) : (
        <div className="w-full overflow-x-auto [overscroll-behavior-inline:contain]">
          <table
            className={cn(
              "arbor-table",
              "w-full border-collapse text-small [&_th]:whitespace-nowrap [&_td]:wrap-anywhere [&_th]:px-ui-3 [&_th]:py-ui-2 [&_th]:border-b [&_th]:border-solid [&_th]:border-border [&_th]:text-muted-foreground [&_th]:font-sans [&_th]:text-caption [&_th]:font-semibold [&_td]:px-ui-3 [&_td]:py-ui-2 [&_td]:border-b [&_td]:border-solid [&_td]:border-border [&_td]:align-top",
            )}
          >
            <thead>
              <tr>
                <th scope="col" className="text-left">
                  分工
                </th>
                <th scope="col" className="text-right">
                  处理量
                </th>
                <th scope="col" className="text-right">
                  费用
                </th>
                <th scope="col" className="text-right">
                  运行次数
                </th>
              </tr>
            </thead>
            <tbody>
              {res.rows.map((row, index) => (
                <tr key={row.workspaceId}>
                  <td className="text-left font-medium">
                    {workspaceNames?.get(row.workspaceId) ??
                      `责任 ${String(index + 1)}`}
                  </td>
                  <td className="text-right font-mono tabular-nums">
                    {String(row.tokens)}
                  </td>
                  <td className="text-right tabular-nums">
                    {renderCost(row.cost)}
                  </td>
                  <td className="text-right font-mono tabular-nums">
                    {String(row.turns)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

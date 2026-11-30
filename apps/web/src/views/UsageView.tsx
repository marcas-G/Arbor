/**
 * usage view: groupBy switch (value + change forwarded by the parent layer)
 * and the server-provided rows. No browser-side aggregation (`03` §2 I2);
 * cost Unknown renders non-zero unavailable text, never 0 (P12 `04` TR-5).
 */
import type { UsageReq, UsageRes } from "@arbor/api-contracts";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { useCompactLayout } from "../components/useCompactLayout.js";
import { resolveEnumLabel, USAGE_GROUP_BY_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import styles from "../pages/usage/usage.styles.js";
import { EnumBadge, formatCost, Mono } from "./shared.js";

const GROUP_BY_OPTIONS: ReadonlyArray<UsageReq["groupBy"]> = [
  "workspace",
  "subtree",
  "project",
];

const renderCost = (cost: UsageRes["rows"][number]["cost"], t: TranslateFn) =>
  cost._tag === "Known" ? (
    <Mono>{formatCost(cost, t)}</Mono>
  ) : (
    <span className="font-sans text-muted-foreground">
      {formatCost(cost, t)}
    </span>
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
  const { t } = useI18n();
  const knownGroup = GROUP_BY_OPTIONS.includes(groupBy);
  const compact = useCompactLayout();
  return (
    <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
      <fieldset
        className={cn(
          "arbor-segmented",
          "inline-flex w-fit max-w-full flex-wrap items-center gap-1 rounded-md bg-surface-subtle p-1 m-0 border-0",
        )}
        aria-label={t("views.usage.scopeAriaLabel")}
      >
        {GROUP_BY_OPTIONS.map((option) => (
          <Button
            key={option}
            variant={option === groupBy ? "primary" : "quiet"}
            aria-pressed={option === groupBy}
            onClick={() => onGroupByChange?.(option)}
          >
            {t(USAGE_GROUP_BY_MAP[option])}
          </Button>
        ))}
        {knownGroup ? null : (
          <EnumBadge
            label={resolveEnumLabel(USAGE_GROUP_BY_MAP, groupBy, t).label}
            raw={groupBy}
            known={false}
            tone="muted"
          />
        )}
      </fieldset>
      {res.rows.length === 0 ? (
        <Empty variant="panel">{t("views.usage.empty")}</Empty>
      ) : compact ? (
        <ul
          className={styles.mobileRows}
          aria-label={t("views.usage.mobileAriaLabel")}
        >
          {res.rows.map((row, index) => (
            <li className={styles.mobileRow} key={row.workspaceId}>
              <dl className={styles.rowValues}>
                <div>
                  <dt>{t("views.usage.colWorkspace")}</dt>
                  <dd>
                    {workspaceNames?.get(row.workspaceId) ??
                      t("views.usage.workspaceFallback", { index: index + 1 })}
                  </dd>
                </div>
                <div>
                  <dt>{t("views.usage.colTokens")}</dt>
                  <dd className="font-mono tabular-nums">
                    {String(row.tokens)}
                  </dd>
                </div>
                <div>
                  <dt>{t("views.usage.colCost")}</dt>
                  <dd className="tabular-nums">{renderCost(row.cost, t)}</dd>
                </div>
                <div>
                  <dt>{t("views.usage.colTurns")}</dt>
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
              "w-full border-collapse text-small [&_thead]:bg-surface-subtle [&_th]:whitespace-nowrap [&_td]:wrap-anywhere [&_th]:px-ui-3 [&_th]:py-ui-2 [&_th]:border-b [&_th]:border-solid [&_th]:border-border [&_th]:text-muted-foreground [&_th]:font-sans [&_th]:text-caption [&_th]:font-semibold [&_td]:px-ui-3 [&_td]:py-ui-3 [&_td]:border-b [&_td]:border-solid [&_td]:border-border [&_td]:align-top",
            )}
          >
            <thead>
              <tr>
                <th scope="col" className="text-left">
                  {t("views.usage.colWorkspace")}
                </th>
                <th scope="col" className="text-right">
                  {t("views.usage.colTokens")}
                </th>
                <th scope="col" className="text-right">
                  {t("views.usage.colCost")}
                </th>
                <th scope="col" className="text-right">
                  {t("views.usage.colTurns")}
                </th>
              </tr>
            </thead>
            <tbody>
              {res.rows.map((row, index) => (
                <tr key={row.workspaceId}>
                  <td className="text-left font-medium">
                    {workspaceNames?.get(row.workspaceId) ??
                      t("views.usage.workspaceFallback", { index: index + 1 })}
                  </td>
                  <td className="text-right font-mono tabular-nums">
                    {String(row.tokens)}
                  </td>
                  <td className="text-right tabular-nums">
                    {renderCost(row.cost, t)}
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

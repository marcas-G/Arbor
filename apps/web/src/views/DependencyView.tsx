/**
 * dependency-view: dependency row table, shared with workspace-detail.
 * Read-only — no in-row mutation actions (v1 has no dependency-class
 * Human-actionable command, `02` §4).
 */
import type { DependencyRes, DependencyRow } from "@arbor/api-contracts";
import { Empty } from "../components/Empty.js";
import {
  DEPENDENCY_LIFECYCLE_MAP,
  PRODUCER_BINDING_MAP,
  resolveEnumLabel,
} from "../i18n/enumMaps.js";
import { formatMessage, useI18n } from "../i18n/I18nProvider.js";
import { zhCNMessages } from "../i18n/locales/zh-CN/index.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import { statusTone } from "../tokens.js";
import { EnumBadge } from "./shared.js";

export function formatBinding(
  binding: DependencyRow["binding"],
  translate?: TranslateFn,
): string {
  const t: TranslateFn =
    translate ?? ((key, params) => formatMessage(zhCNMessages, key, params));
  return resolveEnumLabel(PRODUCER_BINDING_MAP, binding._tag, t).label;
}

export function DependencyTable({
  rows,
}: {
  readonly rows: ReadonlyArray<DependencyRow>;
}) {
  const { t } = useI18n();
  return (
    <div className="w-full overflow-x-auto [overscroll-behavior-inline:contain]">
      <table
        className={cn(
          "arbor-table",
          "w-full border-collapse text-small [&_th]:whitespace-nowrap [&_td]:wrap-anywhere [&_th]:px-ui-3 [&_th]:py-ui-2 [&_th]:border-b [&_th]:border-solid [&_th]:border-border [&_th]:text-muted-foreground [&_th]:font-sans [&_th]:text-caption [&_th]:font-semibold [&_th]:text-left [&_td]:px-ui-3 [&_td]:py-ui-2 [&_td]:border-b [&_td]:border-solid [&_td]:border-border [&_td]:text-left [&_td]:align-top",
        )}
      >
        <thead>
          <tr>
            <th scope="col">{t("views.dependency.colItem")}</th>
            <th scope="col">{t("views.dependency.colTarget")}</th>
            <th scope="col">{t("views.dependency.colState")}</th>
            <th scope="col">{t("views.dependency.colProgress")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const bindingResolved = resolveEnumLabel(
              PRODUCER_BINDING_MAP,
              row.binding._tag,
              t,
            );
            const state = resolveEnumLabel(
              DEPENDENCY_LIFECYCLE_MAP,
              row.state,
              t,
            );
            return (
              <tr key={row.dependencyId}>
                <td>{t("views.dependency.itemIndex", { index: index + 1 })}</td>
                <td>
                  {bindingResolved.known ? (
                    bindingResolved.label
                  ) : (
                    <EnumBadge
                      label={bindingResolved.label}
                      raw={JSON.stringify(row.binding) ?? bindingResolved.raw}
                      known={false}
                    />
                  )}
                </td>
                <td>
                  <EnumBadge
                    label={state.label}
                    raw={state.raw}
                    known={state.known}
                    tone={state.known ? statusTone(state.raw) : "muted"}
                  />
                </td>
                <td>
                  {row.satisfiedBy == null
                    ? t("views.dependency.noneDash")
                    : t("views.dependency.satisfiedResult")}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function DependencyView({ res }: { readonly res: DependencyRes }) {
  const { t } = useI18n();
  if (res.rows.length === 0) {
    return <Empty>{t("views.dependency.empty")}</Empty>;
  }
  return <DependencyTable rows={res.rows} />;
}

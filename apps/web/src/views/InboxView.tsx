/**
 * inbox-view: unconsumed inbox entries (kind + summary + watermark).
 * No "mark as read" action — no such Human-actionable command exists (`02`).
 */
import type { InboxUnconsumedEntry, InboxViewRes } from "@arbor/api-contracts";
import { Empty } from "../components/Empty.js";
import {
  INBOX_PRESENTATION_KIND_MAP,
  resolveEnumLabel,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { statusTone } from "../tokens.js";
import { EnumBadge } from "./shared.js";

export function InboxRows({
  rows,
}: {
  readonly rows: ReadonlyArray<InboxUnconsumedEntry>;
}) {
  const { t } = useI18n();
  return (
    <ul
      className={cn(
        "arbor-row-list",
        "flex flex-col gap-ui-2 m-0 p-0 list-none",
      )}
    >
      {rows.map((entry) => {
        const kind = resolveEnumLabel(
          INBOX_PRESENTATION_KIND_MAP,
          entry.kind,
          t,
        );
        return (
          <li
            key={entry.entryKey}
            className={cn(
              "arbor-inbox-row",
              "flex flex-wrap items-center gap-ui-3 pb-ui-2 border-b border-solid border-border",
            )}
          >
            <EnumBadge
              label={kind.label}
              raw={kind.raw}
              known={kind.known}
              tone={kind.known ? statusTone(kind.raw) : "muted"}
            />
            <span>{entry.summary}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function InboxView({ res }: { readonly res: InboxViewRes }) {
  const { t } = useI18n();
  if (res.unconsumed.length === 0) {
    return <Empty>{t("views.inbox.empty")}</Empty>;
  }
  return <InboxRows rows={res.unconsumed} />;
}

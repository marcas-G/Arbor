/**
 * transcript view: cursor-paginated read-only entry list rendering the frozen
 * P14 `03` union — HumanConversationTurn / AssistantConversationTurn carry
 * bounded bodies; the legacy arm keeps `kind + summaryRef + at`. Load-more
 * only forwards `onLoadMore(nextCursor)`; no input box.
 */
import type { TranscriptRes } from "@arbor/api-contracts";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import {
  resolveEnumLabel,
  TRANSCRIPT_EVENT_KIND_MAP,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import { statusTone } from "../tokens.js";
import { EnumBadge, TimeText } from "./shared.js";

function summaryLabel(summary: string, t: TranslateFn): string {
  return summary.startsWith("session-entry:")
    ? t("views.transcript.historicalEntry")
    : summary;
}

export function TranscriptView({
  res,
  onLoadMore,
}: {
  readonly res: TranscriptRes;
  readonly onLoadMore?: ((cursor: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const nextCursor = res.nextCursor;
  const visibleEntries = res.entries.filter(
    (entry) => entry.kind !== "ModelOutput",
  );
  return (
    <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
      {visibleEntries.length === 0 ? (
        <Empty>{t("views.transcript.empty")}</Empty>
      ) : (
        <ul
          className={cn(
            "arbor-conversation-list",
            "flex flex-col gap-ui-4 m-0 p-0 list-none",
          )}
        >
          {visibleEntries.map((entry, index) => {
            // The legacy arm's `kind: string` overlaps the turn literals, so
            // narrow by property presence (the frozen arms are distinguished
            // by their payload fields, not by the tag alone).
            if ("messageId" in entry) {
              return (
                <li
                  key={`human:${entry.messageId}`}
                  className={cn(
                    "arbor-conversation-turn arbor-conversation-human",
                    "flex max-w-[min(84%,_48rem)] flex-col gap-ui-1 p-[var(--arbor-space-3)_var(--arbor-space-4)] border border-solid border-border rounded-lg text-foreground [&_.arbor-time]:text-subtle [&_.arbor-time]:text-caption max-[47.99rem]:max-w-[100%] self-end rounded-br-[var(--arbor-space-1)] border-[color-mix(in_srgb,_var(--arbor-leaf)_18%,_var(--arbor-line))] bg-accent",
                  )}
                  data-conversation-turn-key={`human:${entry.messageId}`}
                >
                  <span
                    className={cn(
                      "arbor-conversation-author",
                      "text-primary text-caption font-bold tracking-[0.02em]",
                    )}
                  >
                    {t("views.transcript.you")}
                  </span>
                  <span
                    className={cn(
                      "arbor-conversation-body",
                      "wrap-anywhere whitespace-pre-wrap leading-[1.65]",
                    )}
                  >
                    {entry.body}
                  </span>
                  <TimeText at={entry.occurredAt} />
                </li>
              );
            }
            if ("executionId" in entry) {
              return (
                <li
                  key={`assistant:${entry.executionId}:${entry.occurredAt}`}
                  className={cn(
                    "arbor-conversation-turn arbor-conversation-assistant",
                    "flex max-w-[min(84%,_48rem)] flex-col gap-ui-1 p-[var(--arbor-space-3)_var(--arbor-space-4)] border border-solid border-border rounded-lg text-foreground [&_.arbor-time]:text-subtle [&_.arbor-time]:text-caption max-[47.99rem]:max-w-[100%] self-start rounded-bl-[var(--arbor-space-1)] bg-card [box-shadow:0_3px_12px_color-mix(in_srgb,_var(--arbor-ink)_5%,_transparent)]",
                  )}
                  data-conversation-turn-key={`assistant:${entry.executionId}:${entry.occurredAt}`}
                >
                  <span
                    className={cn(
                      "arbor-conversation-author",
                      "text-primary text-caption font-bold tracking-[0.02em]",
                    )}
                  >
                    {t("views.transcript.arbor")}
                  </span>
                  <span
                    className={cn(
                      "arbor-conversation-body",
                      "wrap-anywhere whitespace-pre-wrap leading-[1.65]",
                    )}
                  >
                    {entry.body}
                  </span>
                  <TimeText at={entry.occurredAt} />
                </li>
              );
            }
            const resolved = resolveEnumLabel(
              TRANSCRIPT_EVENT_KIND_MAP,
              entry.kind,
              t,
            );
            return (
              <li
                key={`${entry.at}:${String(index)}`}
                className={cn(
                  "arbor-conversation-turn arbor-conversation-event",
                  "flex max-w-[min(84%,_48rem)] flex-col gap-ui-1 p-[var(--arbor-space-3)_var(--arbor-space-4)] border border-solid border-border rounded-lg text-foreground [&_.arbor-time]:text-subtle [&_.arbor-time]:text-caption max-[47.99rem]:max-w-[100%] self-start rounded-bl-[var(--arbor-space-1)] bg-card [box-shadow:0_3px_12px_color-mix(in_srgb,_var(--arbor-ink)_5%,_transparent)]",
                )}
              >
                <EnumBadge
                  label={resolved.label}
                  raw={resolved.raw}
                  known={resolved.known}
                  tone={resolved.known ? statusTone(resolved.raw) : "muted"}
                />
                <span>{summaryLabel(entry.summaryRef, t)}</span>
                <TimeText at={entry.at} />
              </li>
            );
          })}
        </ul>
      )}
      {nextCursor == null || onLoadMore === undefined ? null : (
        <Button variant="quiet" onClick={() => onLoadMore?.(nextCursor)}>
          {t("views.transcript.loadMore")}
        </Button>
      )}
    </div>
  );
}

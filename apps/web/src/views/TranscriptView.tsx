/**
 * transcript view: cursor-paginated read-only entry list rendering the frozen
 * P14 `03` union — HumanConversationTurn / AssistantConversationTurn carry
 * bounded bodies; the legacy arm keeps `kind + summaryRef + at`. Load-more
 * only forwards `onLoadMore(nextCursor)`; no input box.
 */
import type { TranscriptRes } from "@arbor/api-contracts";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { MarkdownContent } from "../components/MarkdownContent.js";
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

type TimelineCategory = "tool-call" | "tool-result" | "control" | "observation";

function classifyEventKind(kind: string): TimelineCategory {
  switch (kind) {
    case "ToolCall":
      return "tool-call";
    case "ToolResult":
      return "tool-result";
    case "ControlResult":
    case "HumanInput":
    case "SpecialistSettled":
      return "control";
    default:
      return "observation";
  }
}

export function TranscriptView({
  res,
  onLoadMore,
  isLoadingMore = false,
}: {
  readonly res: TranscriptRes;
  readonly onLoadMore?: ((cursor: string) => void) | undefined;
  readonly isLoadingMore?: boolean | undefined;
}) {
  const { t } = useI18n();
  const nextCursor = res.nextCursor;
  const visibleEntries = res.entries.filter(
    (entry) => entry.kind !== "ModelOutput",
  );
  const seenKeys = new Map<string, number>();
  const uniqueKey = (baseKey: string): string => {
    const count = seenKeys.get(baseKey) ?? 0;
    seenKeys.set(baseKey, count + 1);
    return count === 0 ? baseKey : `${baseKey}#${String(count)}`;
  };

  return (
    <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
      {visibleEntries.length > 0 ? (
        <div className="flex items-center justify-between font-mono text-caption text-muted-foreground tabular-nums">
          <span>
            {t("views.transcript.entryCount", { count: visibleEntries.length })}
          </span>
        </div>
      ) : null}
      {visibleEntries.length === 0 ? (
        <Empty>{t("views.transcript.empty")}</Empty>
      ) : (
        <ol
          className={cn(
            "arbor-conversation-list",
            "m-0 flex list-none flex-col divide-y divide-border rounded-md border border-solid border-border bg-card p-0",
          )}
        >
          {visibleEntries.map((entry) => {
            // Check executionId BEFORE messageId: AssistantConversationTurn
            // carries an optional correlating messageId, so checking messageId
            // first would mislabel assistant replies as human turns.
            if ("executionId" in entry) {
              const turnKey = uniqueKey(
                `assistant:${entry.executionId}:${entry.messageId ?? ""}:${entry.occurredAt}`,
              );
              return (
                <li
                  key={turnKey}
                  className={cn(
                    "arbor-conversation-turn arbor-conversation-assistant",
                    "flex flex-col gap-ui-2 border-l-2 border-solid border-l-primary px-ui-3 py-ui-3 text-foreground [&_.arbor-time]:font-mono [&_.arbor-time]:text-caption [&_.arbor-time]:text-subtle",
                  )}
                  data-conversation-turn-key={turnKey}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={cn(
                        "arbor-conversation-author",
                        "inline-flex items-center gap-1.5 font-mono text-caption font-semibold text-primary",
                      )}
                    >
                      <Badge tone="leaf">
                        {t("views.transcript.roleAssistant")}
                      </Badge>
                    </span>
                    <TimeText at={entry.occurredAt} />
                  </div>
                  <div
                    className={cn(
                      "arbor-conversation-body",
                      "min-w-0 leading-[1.6] wrap-anywhere",
                    )}
                  >
                    <MarkdownContent content={entry.body} />
                  </div>
                </li>
              );
            }
            if ("messageId" in entry) {
              const turnKey = uniqueKey(`human:${entry.messageId}`);
              return (
                <li
                  key={turnKey}
                  className={cn(
                    "arbor-conversation-turn arbor-conversation-human",
                    "flex flex-col gap-ui-2 border-l-2 border-solid border-l-border-strong bg-surface-subtle px-ui-3 py-ui-3 text-foreground [&_.arbor-time]:font-mono [&_.arbor-time]:text-caption [&_.arbor-time]:text-subtle",
                  )}
                  data-conversation-turn-key={turnKey}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={cn(
                        "arbor-conversation-author",
                        "inline-flex items-center gap-1.5 font-mono text-caption font-semibold text-foreground",
                      )}
                    >
                      <Badge tone="muted">
                        {t("views.transcript.roleHuman")}
                      </Badge>
                    </span>
                    <TimeText at={entry.occurredAt} />
                  </div>
                  <span
                    className={cn(
                      "arbor-conversation-body",
                      "wrap-anywhere whitespace-pre-wrap leading-[1.6]",
                    )}
                  >
                    {entry.body}
                  </span>
                </li>
              );
            }
            const resolved = resolveEnumLabel(
              TRANSCRIPT_EVENT_KIND_MAP,
              entry.kind,
              t,
            );
            const category = classifyEventKind(entry.kind);
            const eventKey = uniqueKey(
              `event:${entry.kind}:${entry.summaryRef}:${entry.at}`,
            );
            const categoryTone =
              category === "tool-result"
                ? "leaf"
                : category === "tool-call" || category === "control"
                  ? "attention"
                  : "muted";
            const borderClass =
              category === "tool-result"
                ? "border-l-primary"
                : category === "tool-call" || category === "control"
                  ? "border-l-attention"
                  : "border-l-border-strong";
            const categoryLabel =
              category === "tool-call"
                ? t("views.transcript.badgeToolCall")
                : category === "tool-result"
                  ? t("views.transcript.badgeToolResult")
                  : category === "control"
                    ? t("views.transcript.badgeControlAction")
                    : t("views.transcript.badgeObservation");
            return (
              <li
                key={eventKey}
                className={cn(
                  "arbor-conversation-turn arbor-conversation-event",
                  "flex flex-col gap-ui-1 border-l-2 border-solid bg-surface-subtle px-ui-3 py-ui-2 text-foreground [&_.arbor-time]:font-mono [&_.arbor-time]:text-caption [&_.arbor-time]:text-subtle",
                  borderClass,
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {categoryLabel !== resolved.label ? (
                      <Badge tone={categoryTone}>{categoryLabel}</Badge>
                    ) : null}
                    <EnumBadge
                      label={resolved.label}
                      raw={resolved.raw}
                      known={resolved.known}
                      tone={resolved.known ? statusTone(resolved.raw) : "muted"}
                    />
                  </div>
                  <TimeText at={entry.at} />
                </div>
                <div className="flex flex-wrap items-baseline gap-1.5 text-small">
                  <span className="text-caption font-semibold text-muted-foreground">
                    {t("views.transcript.summaryLabel")}:
                  </span>
                  <span className="wrap-anywhere text-foreground">
                    {summaryLabel(entry.summaryRef, t)}
                  </span>
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {nextCursor == null || onLoadMore === undefined ? null : (
        <Button
          variant="quiet"
          disabled={isLoadingMore}
          loading={isLoadingMore}
          onClick={() => onLoadMore(nextCursor)}
        >
          {isLoadingMore
            ? t("views.transcript.loadingMore")
            : t("views.transcript.loadMore")}
        </Button>
      )}
    </div>
  );
}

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
import { Icon } from "../components/Icon.js";
import { MarkdownContent } from "../components/MarkdownContent.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import {
  resolveEnumLabel,
  TRANSCRIPT_EVENT_KIND_MAP,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import { statusTone } from "../tokens.js";
import { EnumBadge, TimeText } from "./shared.js";

function summaryLabel(summary: string, t: TranslateFn, locale: string): string {
  if (summary.startsWith("session-entry:")) {
    return t("views.transcript.historicalEntry");
  }
  if (locale === "en") return summary;
  return summary
    .replace(/ · Succeeded$/u, " · 成功")
    .replace(/ · Failed$/u, " · 失败")
    .replace(/ · Denied$/u, " · 已拒绝")
    .replace(/ · TimedOut$/u, " · 超时");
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
  const { locale, t } = useI18n();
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
            "m-0 flex list-none flex-col gap-2.5 p-0",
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
                    "arbor-conversation-turn arbor-conversation-assistant group/turn",
                    "flex flex-col gap-1.5 py-2 text-foreground",
                  )}
                  data-conversation-turn-key={turnKey}
                >
                  <div className="flex flex-wrap items-center gap-2 font-sans text-caption">
                    <span
                      className={cn(
                        "arbor-conversation-author",
                        "inline-flex items-center gap-1.5 font-medium text-muted-foreground",
                      )}
                    >
                      <span
                        className="inline-flex size-4 shrink-0 items-center justify-center rounded-xs border border-solid border-primary/20 bg-accent text-accent-foreground"
                        aria-hidden="true"
                      >
                        <Icon name="leaf" size={9} />
                      </span>
                      {t("views.transcript.roleAssistant")}
                    </span>
                    <TimeText
                      at={entry.occurredAt}
                      className="font-mono text-caption text-subtle tabular-nums opacity-75 transition-opacity group-hover/turn:opacity-100"
                    />
                  </div>
                  <div
                    className={cn(
                      "arbor-conversation-body",
                      "min-w-0 wrap-break-word",
                    )}
                  >
                    <ErrorBoundary variant="inline" resetKey={turnKey}>
                      <MarkdownContent content={entry.body} />
                    </ErrorBoundary>
                  </div>
                </li>
              );
            }
            if ("messageId" in entry) {
              const turnKey = uniqueKey(`human:${entry.messageId}`);
              const isParentOrigin = entry.senderKind === "ParentWorkspace";
              const parentBadgeText =
                entry.senderLabel !== undefined &&
                entry.senderLabel.trim().length > 0
                  ? t("studio.parentWorkspaceBadge", {
                      name: entry.senderLabel.trim(),
                    })
                  : t("studio.parentWorkspaceBadgeFallback");
              return (
                <li
                  key={turnKey}
                  className={cn(
                    "arbor-conversation-turn arbor-conversation-human group/turn",
                    "flex flex-col items-end gap-1 py-0.5 text-foreground",
                  )}
                  data-conversation-turn-key={turnKey}
                >
                  {isParentOrigin ? (
                    <header className="flex items-center gap-1.5 px-0.5">
                      <Badge tone="sky">{parentBadgeText}</Badge>
                    </header>
                  ) : null}
                  <div
                    className={cn(
                      "ml-auto w-fit max-w-[82%] min-w-0 rounded-lg border border-solid px-3.5 py-2 text-body leading-[1.6] wrap-break-word",
                      isParentOrigin
                        ? "border-[color-mix(in_srgb,var(--arbor-sky)_35%,transparent)] bg-[color-mix(in_srgb,var(--arbor-sky)_8%,var(--arbor-surface))]"
                        : "border-border/75 bg-surface-subtle",
                    )}
                  >
                    <span
                      className={cn(
                        "arbor-conversation-body",
                        "whitespace-pre-wrap",
                      )}
                    >
                      {entry.body}
                    </span>
                  </div>
                  <TimeText
                    at={entry.occurredAt}
                    className="px-1 font-mono text-caption text-subtle tabular-nums opacity-0 transition-opacity group-hover/turn:opacity-100"
                  />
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
            const dotClass =
              category === "tool-result"
                ? "bg-accent-foreground"
                : category === "tool-call" || category === "control"
                  ? "bg-attention"
                  : "bg-border-strong";
            return (
              <li
                key={eventKey}
                className={cn(
                  "arbor-conversation-turn arbor-conversation-event",
                  "flex flex-col gap-1 border-0 border-b border-solid border-border/55 py-2 text-foreground last:border-b-0",
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className={cn("size-1.5 shrink-0 rounded-full", dotClass)}
                    />
                    <EnumBadge
                      label={resolved.label}
                      raw={resolved.raw}
                      known={resolved.known}
                      tone={resolved.known ? statusTone(resolved.raw) : "muted"}
                    />
                  </div>
                  <TimeText
                    at={entry.at}
                    className="font-mono text-caption text-subtle tabular-nums"
                  />
                </div>
                <p className="m-0 pl-3 text-small leading-relaxed text-muted-foreground wrap-break-word">
                  {summaryLabel(entry.summaryRef, t, locale)}
                </p>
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

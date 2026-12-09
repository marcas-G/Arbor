import { useState } from "react";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";

export interface InlineToolEventSummary {
  readonly callId?: string;
  readonly toolName: string;
  readonly status: "running" | "done" | "error";
  readonly durationMs?: number;
  readonly summary?: string;
  readonly argumentsPreview?: string;
}

function formatTraceDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

function summarizeToolNames(
  events: ReadonlyArray<InlineToolEventSummary>,
): string {
  const unique: string[] = [];
  for (const event of events) {
    if (!unique.includes(event.toolName)) {
      unique.push(event.toolName);
    }
  }
  if (unique.length <= 3) {
    return unique.join(", ");
  }
  return `${unique.slice(0, 3).join(", ")} +${unique.length - 3}`;
}

type GroupedToolEntry =
  | {
      readonly kind: "single";
      readonly key: string;
      readonly event: InlineToolEventSummary;
    }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly toolName: string;
      readonly items: ReadonlyArray<InlineToolEventSummary>;
      readonly totalDurationMs: number;
    };

function groupConsecutiveToolEvents(
  events: ReadonlyArray<InlineToolEventSummary>,
): ReadonlyArray<GroupedToolEntry> {
  const result: GroupedToolEntry[] = [];
  let idx = 0;
  while (idx < events.length) {
    const first = events[idx];
    if (first === undefined) break;
    let end = idx + 1;
    if (first.status === "done") {
      while (
        end < events.length &&
        events[end]?.status === "done" &&
        events[end]?.toolName === first.toolName
      ) {
        end += 1;
      }
    }
    const runLen = end - idx;
    if (runLen >= 3) {
      const items = events.slice(idx, end);
      const totalDurationMs = items.reduce(
        (sum, item) => sum + (item.durationMs ?? 0),
        0,
      );
      result.push({
        kind: "group",
        key: `grp-${String(idx)}-${first.toolName}-${String(runLen)}`,
        toolName: first.toolName,
        items,
        totalDurationMs,
      });
    } else {
      for (let j = idx; j < end; j += 1) {
        const event = events[j];
        if (event !== undefined) {
          result.push({
            kind: "single",
            key:
              event.callId ??
              `t-${String(j)}-${event.toolName}-${event.status}`,
            event,
          });
        }
      }
    }
    idx = end;
  }
  return result;
}

export function InlineToolActivityCard({
  reasoningSummaries,
  toolEvents,
  hasReasoning = false,
  reasoningDurationMs,
  isThinkingLive = false,
}: {
  readonly reasoningSummaries: ReadonlyArray<string>;
  readonly toolEvents: ReadonlyArray<InlineToolEventSummary>;
  readonly hasReasoning?: boolean | undefined;
  readonly reasoningDurationMs?: number | undefined;
  readonly isThinkingLive?: boolean | undefined;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const joinedReasoning = reasoningSummaries
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .join("\n\n");
  const hasReadableReasoning = joinedReasoning.length > 0;
  const showReasoning = isThinkingLive || hasReasoning || hasReadableReasoning;
  const hasTools = toolEvents.length > 0;

  if (!showReasoning && !hasTools) {
    return null;
  }

  const canExpand = hasReadableReasoning || hasTools;
  const durationLabel = formatTraceDuration(reasoningDurationMs);

  const reasoningHeadline = isThinkingLive
    ? t("studio.toolActivityThinkingLive")
    : durationLabel !== null
      ? t("studio.toolActivityThoughtDuration", { duration: durationLabel })
      : hasReadableReasoning
        ? t("studio.toolActivityReasoning")
        : t("studio.toolActivityThoughtDone");

  const runningTool = toolEvents.find((event) => event.status === "running");
  const hasFailedTool = toolEvents.some((event) => event.status === "error");
  const singleTool = toolEvents.length === 1 ? toolEvents[0] : undefined;

  const toolHeadline =
    runningTool !== undefined
      ? `${t("studio.toolActivityRunningCall", { name: runningTool.toolName })}${!expanded && runningTool.summary ? ` · ${runningTool.summary}` : ""}`
      : singleTool !== undefined
        ? `${t("studio.toolActivitySingleCall", { name: singleTool.toolName })}${!expanded && singleTool.summary ? ` · ${singleTool.summary}` : ""}`
        : hasTools
          ? t("studio.toolActivityCalls", {
              count: toolEvents.length,
              names: summarizeToolNames(toolEvents),
            })
          : null;

  const headlineParts: string[] = [];
  if (showReasoning) headlineParts.push(reasoningHeadline);
  if (toolHeadline !== null) headlineParts.push(toolHeadline);
  const headline = headlineParts.join(" · ");

  // Non-expandable status line (e.g., encrypted reasoning with no summary text and zero tools, or live thinking before first delta)
  if (!canExpand) {
    return (
      <div className="my-0.5 flex items-center gap-1.5 px-0.5 font-sans text-caption text-subtle">
        <Icon
          name="spark"
          size={12}
          className={cn(
            "shrink-0",
            isThinkingLive
              ? "text-accent-foreground motion-safe:animate-pulse"
              : "text-subtle",
          )}
        />
        <span>{headline}</span>
      </div>
    );
  }

  return (
    <div className="my-0.5 flex min-w-0 flex-col items-start gap-1 text-caption">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-1 py-0.5 text-left font-sans text-caption text-muted-foreground select-none hover:bg-surface-subtle hover:text-foreground"
        aria-expanded={expanded}
      >
        <Icon
          name="chevron"
          size={11}
          className={cn(
            "shrink-0 text-subtle transition-transform",
            expanded ? "rotate-90" : "",
          )}
        />
        {runningTool !== undefined || isThinkingLive ? (
          <Icon
            name="loader"
            size={12}
            className="shrink-0 text-accent-foreground motion-safe:animate-spin"
          />
        ) : hasFailedTool ? (
          <Icon
            name="x-circle"
            size={12}
            className="shrink-0 text-destructive/85"
          />
        ) : showReasoning ? (
          <Icon name="spark" size={12} className="shrink-0 text-subtle" />
        ) : (
          <Icon name="terminal" size={12} className="shrink-0 text-subtle" />
        )}
        <span className="truncate">{headline}</span>
      </button>

      {expanded ? (
        <div className="ml-2 flex w-full max-w-full min-w-0 flex-col gap-2 border-0 border-l-2 border-solid border-border/75 py-0.5 pl-3">
          {hasReadableReasoning ? (
            <div className="arbor-thin-scroll max-h-56 overflow-y-auto pr-1 text-caption leading-relaxed whitespace-pre-wrap text-muted-foreground">
              {joinedReasoning}
            </div>
          ) : null}

          {hasTools ? (
            <div className="flex min-w-0 flex-col gap-1">
              {groupConsecutiveToolEvents(toolEvents).map((entry) => {
                if (entry.kind === "group") {
                  const groupDur = formatTraceDuration(
                    entry.totalDurationMs > 0
                      ? entry.totalDurationMs
                      : undefined,
                  );
                  const previewSummaries = entry.items
                    .map((item) => item.summary)
                    .filter((s): s is string => Boolean(s))
                    .slice(0, 2)
                    .join(", ");
                  return (
                    <details
                      key={entry.key}
                      className="group/toolgroup min-w-0 rounded-xs"
                    >
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded px-1 py-0.5 font-mono text-caption hover:bg-surface-subtle [&::-webkit-details-marker]:hidden">
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          <Icon
                            name="check"
                            size={11}
                            className="shrink-0 text-primary"
                          />
                          <span className="shrink-0 font-medium text-foreground/90">
                            {t("studio.toolActivityGroupSummary", {
                              name: entry.toolName,
                              count: entry.items.length,
                            })}
                          </span>
                          {previewSummaries.length > 0 ? (
                            <span className="truncate font-sans text-muted-foreground">
                              {previewSummaries}
                            </span>
                          ) : null}
                          <Icon
                            name="chevron"
                            size={10}
                            className="shrink-0 text-subtle transition-transform group-open/toolgroup:rotate-90"
                          />
                        </span>
                        {groupDur !== null ? (
                          <span className="shrink-0 text-subtle tabular-nums">
                            {groupDur}
                          </span>
                        ) : null}
                      </summary>
                      <div className="ml-3 flex flex-col gap-0.5 border-0 border-l border-solid border-border/60 pl-2 pt-0.5">
                        {entry.items.map((sub, subIdx) => {
                          const subDur = formatTraceDuration(sub.durationMs);
                          return (
                            <div
                              key={
                                sub.callId ??
                                `${entry.key}-sub-${String(subIdx)}`
                              }
                              className="flex items-center justify-between gap-2 px-1 py-0.5 font-mono text-caption text-muted-foreground"
                            >
                              <span className="truncate">
                                {sub.summary ?? sub.toolName}
                              </span>
                              {subDur !== null ? (
                                <span className="shrink-0 text-subtle tabular-nums">
                                  {subDur}
                                </span>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  );
                }

                const event = entry.event;
                const dur = formatTraceDuration(event.durationMs);
                const key = entry.key;
                const statusIcon =
                  event.status === "running" ? (
                    <Icon
                      name="loader"
                      size={11}
                      className="shrink-0 text-accent-foreground motion-safe:animate-spin"
                    />
                  ) : event.status === "done" ? (
                    <Icon
                      name="check"
                      size={11}
                      className="shrink-0 text-primary"
                    />
                  ) : (
                    <Icon
                      name="x-circle"
                      size={11}
                      className="shrink-0 text-destructive"
                    />
                  );

                if (event.argumentsPreview) {
                  return (
                    <details key={key} className="group/tool min-w-0">
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded px-1 py-0.5 font-mono text-caption hover:bg-surface-subtle [&::-webkit-details-marker]:hidden">
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          {statusIcon}
                          <span className="shrink-0 font-medium text-foreground/90">
                            {event.toolName}
                          </span>
                          {event.summary ? (
                            <span className="truncate font-sans text-muted-foreground">
                              {event.summary}
                            </span>
                          ) : null}
                          <Icon
                            name="chevron"
                            size={10}
                            className="shrink-0 text-subtle transition-transform group-open/tool:rotate-90"
                          />
                        </span>
                        {dur !== null ? (
                          <span className="shrink-0 text-subtle tabular-nums">
                            {dur}
                          </span>
                        ) : null}
                      </summary>
                      <pre className="arbor-thin-scroll mt-1 mb-0.5 max-h-40 overflow-auto rounded-md border border-solid border-border/65 bg-surface-subtle px-2.5 py-1.5 font-mono text-caption leading-snug whitespace-pre-wrap text-muted-foreground">
                        {event.argumentsPreview}
                      </pre>
                    </details>
                  );
                }

                return (
                  <div
                    key={key}
                    className="flex items-center justify-between gap-2 px-1 py-0.5 font-mono text-caption"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      {statusIcon}
                      <span className="shrink-0 font-medium text-foreground/90">
                        {event.toolName}
                      </span>
                      {event.summary ? (
                        <span className="truncate font-sans text-muted-foreground">
                          {event.summary}
                        </span>
                      ) : null}
                    </span>
                    {dur !== null ? (
                      <span className="shrink-0 text-subtle tabular-nums">
                        {dur}
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

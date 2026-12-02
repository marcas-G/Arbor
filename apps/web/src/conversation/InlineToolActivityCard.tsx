import { useState } from "react";

export interface InlineToolEventSummary {
  readonly toolName: string;
  readonly status: "running" | "done" | "error";
  readonly durationMs?: number;
  readonly summary?: string;
}

export function InlineToolActivityCard({
  reasoningSummaries,
  toolEvents,
}: {
  readonly reasoningSummaries: ReadonlyArray<string>;
  readonly toolEvents: ReadonlyArray<InlineToolEventSummary>;
}) {
  const [expanded, setExpanded] = useState(false);
  if (reasoningSummaries.length === 0 && toolEvents.length === 0) return null;

  return (
    <div className="mt-1.5 rounded border border-solid border-border/70 bg-card/60 px-2.5 py-1.5 text-caption">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full cursor-pointer items-center justify-between gap-2 border-0 bg-transparent p-0 text-left font-mono text-caption text-muted-foreground hover:text-foreground"
        aria-expanded={expanded}
      >
        <span>
          {toolEvents.length > 0
            ? `工具调用 (${toolEvents.length}): ${toolEvents.map((e) => e.toolName).join(", ")}`
            : `推理摘要 (${reasoningSummaries.length})`}
        </span>
        <span>{expanded ? "收起 ▲" : "展开 ▼"}</span>
      </button>
      {expanded ? (
        <div className="mt-2 flex flex-col gap-1.5 border-0 border-t border-solid border-border/60 pt-1.5">
          {reasoningSummaries.map((item) => (
            <p
              key={`r-${item.slice(0, 48)}`}
              className="m-0 text-caption italic text-muted-foreground"
            >
              {item}
            </p>
          ))}
          {toolEvents.map((event) => (
            <div
              key={`t-${event.toolName}-${event.status}-${event.summary ?? ""}-${event.durationMs ?? 0}`}
              className="flex items-center justify-between gap-2 font-mono text-caption"
            >
              <span className="text-foreground">
                {event.status === "running"
                  ? "⏳"
                  : event.status === "done"
                    ? "✓"
                    : "✗"}{" "}
                {event.toolName}
                {event.summary ? ` — ${event.summary}` : ""}
              </span>
              {event.durationMs !== undefined ? (
                <span className="text-subtle">{event.durationMs}ms</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

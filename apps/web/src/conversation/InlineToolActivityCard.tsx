import type {
  ConversationTurnTraceStep,
  InlineToolEventSummary,
} from "@arbor/api-contracts";
import { useState } from "react";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import {
  resolveProposalDetailsFromTool,
  resolveToolHeaderSummary,
  ToolCallDetailBody,
  ToolStatusIcon,
} from "./ToolCallDetailView.js";

export type { InlineToolEventSummary };

function formatTraceDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms === 0) return "<1ms";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

export function formatToolDisplayName(
  toolName: string,
  t: TranslateFn,
): string {
  switch (toolName) {
    case "dispatch_executor":
      return t("studio.toolDisplayDispatchExecutor");
    case "workspace_memory_read":
      return t("studio.toolDisplayMemoryRead");
    case "mem":
      return t("studio.toolDisplayMem");
    case "wait_external":
      return t("studio.toolDisplayWaitExternal");
    default:
      return toolName;
  }
}

function summarizeToolNames(
  events: ReadonlyArray<InlineToolEventSummary>,
  t: TranslateFn,
): string {
  const unique: string[] = [];
  for (const event of events) {
    const label = formatToolDisplayName(event.toolName, t);
    if (!unique.includes(label)) {
      unique.push(label);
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
  keyPrefix = "",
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
        key: `${keyPrefix}grp-${String(idx)}-${first.toolName}-${String(runLen)}`,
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
              `${keyPrefix}t-${String(j)}-${event.toolName}-${event.status}`,
            event,
          });
        }
      }
    }
    idx = end;
  }
  return result;
}

function ReasoningBlock({ text }: { readonly text: string }) {
  const { t } = useI18n();
  const [expandedAll, setExpandedAll] = useState(false);
  const lineCount = text.split(/\r?\n/u).length;
  const isLong = text.length > 340 || lineCount > 6;

  return (
    <div className="flex flex-col gap-1">
      <div className="relative">
        <div
          className={cn(
            "arbor-thin-scroll pr-1.5 text-caption leading-relaxed whitespace-pre-wrap text-muted-foreground",
            isLong && !expandedAll
              ? "max-h-52 overflow-y-auto pb-5"
              : "overflow-visible",
          )}
        >
          {text}
        </div>
        {isLong && !expandedAll ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute right-2 bottom-0 left-0 h-7 bg-gradient-to-t from-background via-background/80 to-transparent"
          />
        ) : null}
      </div>
      {isLong ? (
        <button
          type="button"
          aria-expanded={expandedAll}
          onClick={() => setExpandedAll((prev) => !prev)}
          className="inline-flex w-fit cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-caption font-medium text-subtle hover:text-foreground"
        >
          <Icon name={expandedAll ? "chevron-up" : "chevron-down"} size={11} />
          <span>
            {expandedAll
              ? t("studio.toolActivityCollapseThinking")
              : t("studio.toolActivityExpandThinking")}
          </span>
        </button>
      ) : null}
    </div>
  );
}

function ToolEntriesList({
  events,
  keyPrefix = "",
  onEnterChildWorkspace,
}: {
  readonly events: ReadonlyArray<InlineToolEventSummary>;
  readonly keyPrefix?: string | undefined;
  readonly onEnterChildWorkspace?: ((workspaceId: string) => void) | undefined;
}) {
  const { t } = useI18n();

  return (
    <div className="flex min-w-0 flex-col gap-1">
      {groupConsecutiveToolEvents(events, keyPrefix).map((entry) => {
        if (entry.kind === "group") {
          const groupDur = formatTraceDuration(
            entry.totalDurationMs > 0 ? entry.totalDurationMs : undefined,
          );
          const previewSummaries = entry.items
            .map((item) => resolveToolHeaderSummary(item))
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
                      name: formatToolDisplayName(entry.toolName, t),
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
                    className="shrink-0 text-subtle transition-transform duration-150 ease-out motion-reduce:transition-none group-open/toolgroup:rotate-90"
                  />
                </span>
                {groupDur !== null ? (
                  <span className="shrink-0 text-subtle tabular-nums">
                    {groupDur}
                  </span>
                ) : null}
              </summary>
              <div className="ml-3 flex flex-col gap-0.5 border-0 border-l border-solid border-border/60 pt-0.5 pl-2">
                {entry.items.map((sub, subIdx) => {
                  const subKey =
                    sub.callId ?? `${entry.key}-sub-${String(subIdx)}`;
                  const subDur = formatTraceDuration(sub.durationMs);
                  const subSummary = resolveToolHeaderSummary(sub);
                  const subHasDetails = Boolean(
                    sub.argumentsPreview || sub.resultPreview,
                  );
                  if (subHasDetails) {
                    return (
                      <details key={subKey} className="group/subtool min-w-0">
                        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded px-1 py-0.5 font-mono text-caption text-muted-foreground hover:bg-surface-subtle hover:text-foreground [&::-webkit-details-marker]:hidden">
                          <span className="inline-flex min-w-0 items-center gap-1">
                            <span className="truncate">
                              {subSummary ??
                                formatToolDisplayName(sub.toolName, t)}
                            </span>
                            <Icon
                              name="chevron"
                              size={10}
                              className="shrink-0 text-subtle transition-transform duration-150 ease-out motion-reduce:transition-none group-open/subtool:rotate-90"
                            />
                          </span>
                          {subDur !== null ? (
                            <span className="shrink-0 text-subtle tabular-nums">
                              {subDur}
                            </span>
                          ) : null}
                        </summary>
                        <ToolCallDetailBody
                          event={sub}
                          onEnterChildWorkspace={onEnterChildWorkspace}
                        />
                      </details>
                    );
                  }
                  return (
                    <div
                      key={subKey}
                      className="flex items-center justify-between gap-2 px-1 py-0.5 font-mono text-caption text-muted-foreground"
                    >
                      <span className="truncate">
                        {subSummary ?? formatToolDisplayName(sub.toolName, t)}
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
        const headerSummary = resolveToolHeaderSummary(event);
        const proposalDetails = resolveProposalDetailsFromTool(event);
        const hasDetails = Boolean(
          event.argumentsPreview ||
            event.resultPreview ||
            proposalDetails !== undefined,
        );
        const showExitCodeBadge =
          event.toolName === "shell" &&
          event.exitCode !== undefined &&
          event.exitCode !== null;

        if (hasDetails) {
          return (
            <details
              key={entry.key}
              open={proposalDetails !== undefined}
              className="group/tool min-w-0"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded px-1 py-0.5 font-mono text-caption hover:bg-surface-subtle [&::-webkit-details-marker]:hidden">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <ToolStatusIcon status={event.status} />
                  <span className="shrink-0 font-medium text-foreground/90">
                    {formatToolDisplayName(event.toolName, t)}
                  </span>
                  {headerSummary ? (
                    <span className="truncate font-sans text-muted-foreground">
                      {headerSummary}
                    </span>
                  ) : null}
                  {showExitCodeBadge ? (
                    <Badge tone={event.exitCode === 0 ? "leaf" : "danger"}>
                      {t("devtoolsOps.diffReview.exitCodeBadge", {
                        code: event.exitCode as number,
                      })}
                    </Badge>
                  ) : null}
                  <Icon
                    name="chevron"
                    size={10}
                    className="shrink-0 text-subtle transition-transform duration-150 ease-out motion-reduce:transition-none group-open/tool:rotate-90"
                  />
                </span>
                {dur !== null ? (
                  <span className="shrink-0 text-subtle tabular-nums">
                    {dur}
                  </span>
                ) : null}
              </summary>
              <ToolCallDetailBody
                event={event}
                onEnterChildWorkspace={onEnterChildWorkspace}
              />
            </details>
          );
        }

        return (
          <div
            key={entry.key}
            className="flex items-center justify-between gap-2 px-1 py-0.5 font-mono text-caption"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <ToolStatusIcon status={event.status} />
              <span className="shrink-0 font-medium text-foreground/90">
                {formatToolDisplayName(event.toolName, t)}
              </span>
              {headerSummary ? (
                <span className="truncate font-sans text-muted-foreground">
                  {headerSummary}
                </span>
              ) : null}
              {showExitCodeBadge ? (
                <Badge tone={event.exitCode === 0 ? "leaf" : "danger"}>
                  {t("devtoolsOps.diffReview.exitCodeBadge", {
                    code: event.exitCode as number,
                  })}
                </Badge>
              ) : null}
            </span>
            {dur !== null ? (
              <span className="shrink-0 text-subtle tabular-nums">{dur}</span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

type RenderSegment =
  | { readonly kind: "thinking"; readonly key: string; readonly text: string }
  | {
      readonly kind: "tools";
      readonly key: string;
      readonly events: ReadonlyArray<InlineToolEventSummary>;
    };

function buildChronologicalSegments(
  steps: ReadonlyArray<ConversationTurnTraceStep>,
  toolEvents: ReadonlyArray<InlineToolEventSummary>,
): ReadonlyArray<RenderSegment> {
  const segments: RenderSegment[] = [];
  const usedIndices = new Set<number>();
  let currentTools: InlineToolEventSummary[] = [];

  const flushTools = (suffix: string): void => {
    if (currentTools.length > 0) {
      segments.push({
        kind: "tools",
        key: `seg-tools-${suffix}`,
        events: currentTools,
      });
      currentTools = [];
    }
  };

  steps.forEach((step, idx) => {
    if (step.kind === "thinking") {
      const trimmed = step.text.trim();
      if (trimmed.length === 0) return;
      flushTools(String(idx));
      segments.push({
        kind: "thinking",
        key: `seg-think-${String(idx)}`,
        text: trimmed,
      });
      return;
    }
    const tool = toolEvents[step.toolIndex];
    if (tool !== undefined) {
      usedIndices.add(step.toolIndex);
      currentTools.push(tool);
    }
  });
  flushTools("tail");

  const leftoverTools = toolEvents.filter((_, idx) => !usedIndices.has(idx));
  if (leftoverTools.length > 0) {
    segments.push({
      kind: "tools",
      key: "seg-tools-leftover",
      events: leftoverTools,
    });
  }
  return segments;
}

export function InlineToolActivityCard({
  reasoningSummaries,
  toolEvents,
  steps,
  hasReasoning = false,
  reasoningDurationMs,
  isThinkingLive = false,
  onEnterChildWorkspace,
}: {
  readonly reasoningSummaries: ReadonlyArray<string>;
  readonly toolEvents: ReadonlyArray<InlineToolEventSummary>;
  readonly steps?: ReadonlyArray<ConversationTurnTraceStep> | undefined;
  readonly hasReasoning?: boolean | undefined;
  readonly reasoningDurationMs?: number | undefined;
  readonly isThinkingLive?: boolean | undefined;
  readonly onEnterChildWorkspace?: ((workspaceId: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const joinedReasoning = reasoningSummaries
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .join("\n\n");
  const hasSteps = steps !== undefined && steps.length > 0;
  const hasStepThinking =
    hasSteps &&
    steps.some(
      (step) => step.kind === "thinking" && step.text.trim().length > 0,
    );
  const hasReadableReasoning = joinedReasoning.length > 0 || hasStepThinking;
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
  const runningSummary =
    runningTool !== undefined
      ? resolveToolHeaderSummary(runningTool)
      : undefined;
  const singleSummary =
    singleTool !== undefined ? resolveToolHeaderSummary(singleTool) : undefined;

  const toolHeadline =
    runningTool !== undefined
      ? `${t("studio.toolActivityRunningCall", { name: formatToolDisplayName(runningTool.toolName, t) })}${!expanded && runningSummary ? ` · ${runningSummary}` : ""}`
      : singleTool !== undefined
        ? `${t("studio.toolActivitySingleCall", { name: formatToolDisplayName(singleTool.toolName, t) })}${!expanded && singleSummary ? ` · ${singleSummary}` : ""}`
        : hasTools
          ? t("studio.toolActivityCalls", {
              count: toolEvents.length,
              names: summarizeToolNames(toolEvents, t),
            })
          : null;

  const headlineParts: string[] = [];
  if (showReasoning) headlineParts.push(reasoningHeadline);
  if (toolHeadline !== null) headlineParts.push(toolHeadline);
  const headline = headlineParts.join(" · ");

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

  const chronologicalSegments = hasSteps
    ? buildChronologicalSegments(steps, toolEvents)
    : null;

  const autoCreatedChildren = toolEvents.flatMap((event, idx) => {
    const details = resolveProposalDetailsFromTool(event);
    if (
      details?.createdWorkspaceId === undefined ||
      details.createdWorkspaceId.length === 0
    ) {
      return [];
    }
    return [
      {
        key: event.callId ?? `auto-child-${String(idx)}`,
        workspaceId: details.createdWorkspaceId,
        workspaceName: details.workspaceName ?? t("studio.toolProposalHeading"),
        formationDepthHint: details.formationDepthHint,
      },
    ];
  });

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
            "shrink-0 text-subtle transition-transform duration-150 ease-out motion-reduce:transition-none",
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

      {!expanded && autoCreatedChildren.length > 0 ? (
        <div
          className="ml-2 flex flex-wrap items-center gap-1.5"
          data-testid="auto-created-children-strip"
        >
          {autoCreatedChildren.map((child) => (
            <div
              key={child.key}
              className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-solid border-border/70 bg-card px-2 py-1 font-sans text-caption"
            >
              <Badge tone="leaf" data-testid="proposal-auto-created-badge">
                {t("studio.toolProposalAutoCreated")}
              </Badge>
              <span className="font-medium text-foreground">
                {child.workspaceName}
              </span>
              {child.formationDepthHint !== undefined ? (
                <Badge
                  tone={
                    child.formationDepthHint === "Recursive" ? "sky" : "muted"
                  }
                  data-testid="proposal-depth-hint-badge"
                >
                  {child.formationDepthHint === "Recursive"
                    ? t("studio.toolProposalDepthRecursive")
                    : t("studio.toolProposalDepthSingle")}
                </Badge>
              ) : null}
              {onEnterChildWorkspace !== undefined ? (
                <Button
                  type="button"
                  variant="quiet"
                  className="min-h-6 h-6 px-2 py-0 text-caption text-primary"
                  onClick={() => onEnterChildWorkspace(child.workspaceId)}
                >
                  {t("studio.toolProposalEnterChild")}
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {expanded ? (
        <div className="ml-2 flex w-full max-w-full min-w-0 flex-col gap-2 border-0 border-l-2 border-solid border-border/75 py-0.5 pl-3">
          {chronologicalSegments !== null &&
          chronologicalSegments.length > 0 ? (
            chronologicalSegments.map((seg) =>
              seg.kind === "thinking" ? (
                <ReasoningBlock key={seg.key} text={seg.text} />
              ) : (
                <ToolEntriesList
                  key={seg.key}
                  events={seg.events}
                  keyPrefix={`${seg.key}-`}
                  onEnterChildWorkspace={onEnterChildWorkspace}
                />
              ),
            )
          ) : (
            <>
              {joinedReasoning.length > 0 ? (
                <ReasoningBlock text={joinedReasoning} />
              ) : null}
              {hasTools ? (
                <ToolEntriesList
                  events={toolEvents}
                  onEnterChildWorkspace={onEnterChildWorkspace}
                />
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

import type { ConversationStreamEvent } from "@arbor/api-contracts";
import { useEffect, useMemo, useState } from "react";
import { useSession } from "../session/SessionContext.js";
import type { InlineToolEventSummary } from "./InlineToolActivityCard.js";

export interface ConversationProgressState {
  readonly text: string;
  readonly stage:
    | "connecting"
    | "thinking"
    | "answering"
    | "tool"
    | "retrying"
    | "done"
    | "error";
  readonly hasReasoning: boolean;
  readonly toolNames: ReadonlyArray<string>;
  readonly toolEvents: ReadonlyArray<InlineToolEventSummary>;
  readonly reasoningSummaries: ReadonlyArray<string>;
  readonly attemptNo: number | null;
}

const initialState = (): ConversationProgressState => ({
  text: "",
  stage: "connecting",
  hasReasoning: false,
  toolNames: [],
  toolEvents: [],
  reasoningSummaries: [],
  attemptNo: null,
});

const markRunningToolsDone = (
  events: ReadonlyArray<InlineToolEventSummary>,
): ReadonlyArray<InlineToolEventSummary> =>
  events.some((item) => item.status === "running")
    ? events.map((item) =>
        item.status === "running" ? { ...item, status: "done" as const } : item,
      )
    : events;

const isStreamEvent = (value: unknown): value is ConversationStreamEvent =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { readonly type?: unknown }).type === "string";

/**
 * Presentation-only SSE preview for one human message. The transcript query
 * remains authoritative; this hook is discarded as soon as the answer lands.
 * It deliberately accepts only safe stage markers and text deltas, never
 * model reasoning content.
 */
export function useConversationProgress(
  messageId: string | undefined,
  enabled: boolean,
): ConversationProgressState | null {
  const { token, reportUnauthenticated } = useSession();
  const [state, setState] = useState<ConversationProgressState | null>(null);

  useEffect(() => {
    if (!enabled || messageId === undefined || token === null) {
      setState(null);
      return;
    }
    const controller = new AbortController();
    setState(initialState());
    let active = true;
    let lastEventId = 0;
    let terminalEventReceived = false;

    const consume = async (): Promise<void> => {
      try {
        const headers: Record<string, string> = {
          Accept: "text/event-stream",
          Authorization: `Bearer ${token}`,
        };
        if (lastEventId > 0) headers["Last-Event-ID"] = String(lastEventId);
        const response = await fetch(
          `/conversation-progress/${encodeURIComponent(messageId)}`,
          {
            headers,
            signal: controller.signal,
          },
        );
        if (!response.ok || response.body === null) {
          if (response.status === 401) {
            reportUnauthenticated({
              code: "conversation-progress/unauthenticated",
              category: "unauthenticated",
              message: "conversation-progress/unauthenticated",
              correlationId: null,
              retryDisposition: "non-retryable",
              safeDetails: {},
            });
          }
          if (active) {
            setState((previous) => ({
              ...(previous ?? initialState()),
              stage: "error",
            }));
          }
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const apply = (event: ConversationStreamEvent): void => {
          if (!active) return;
          if (
            event.type === "ready" ||
            event.type === "settled" ||
            event.type === "interrupted"
          ) {
            terminalEventReceived = true;
          } else if (event.type === "reset") {
            terminalEventReceived = false;
          }
          setState((previous) => {
            const current = previous ?? initialState();
            switch (event.type) {
              case "started":
                return {
                  ...current,
                  stage: "thinking",
                  attemptNo: event.attemptNo,
                  toolEvents: markRunningToolsDone(current.toolEvents),
                };
              case "thinking":
                return {
                  ...current,
                  stage: "thinking",
                  hasReasoning: true,
                  attemptNo: event.attemptNo,
                };
              case "delta":
                return {
                  ...current,
                  stage: "answering",
                  attemptNo: event.attemptNo,
                  text: current.text + event.text,
                  toolEvents: markRunningToolsDone(current.toolEvents),
                };
              case "tool-started":
                return {
                  ...current,
                  stage: "tool",
                  attemptNo: event.attemptNo,
                  toolNames: current.toolNames.includes(event.toolName)
                    ? current.toolNames
                    : [...current.toolNames, event.toolName],
                  toolEvents: [
                    ...current.toolEvents,
                    {
                      toolName: event.toolName,
                      status: "running",
                      ...(event.summary === undefined
                        ? {}
                        : { summary: event.summary }),
                      ...(event.argumentsPreview === undefined
                        ? {}
                        : { argumentsPreview: event.argumentsPreview }),
                    },
                  ],
                };
              case "tool-finished": {
                const updatedEvents = current.toolEvents.map((item, idx) =>
                  idx === current.toolEvents.length - 1 &&
                  item.toolName === event.toolName &&
                  item.status === "running"
                    ? {
                        ...item,
                        status: event.ok
                          ? ("done" as const)
                          : ("error" as const),
                        ...(event.durationMs !== undefined
                          ? { durationMs: event.durationMs }
                          : {}),
                        ...(event.summary !== undefined
                          ? { summary: event.summary }
                          : {}),
                      }
                    : item,
                );
                return {
                  ...current,
                  attemptNo: event.attemptNo,
                  toolEvents: updatedEvents,
                };
              }
              case "reasoning-summary": {
                const prevSummaries = current.reasoningSummaries;
                const nextSummaries =
                  prevSummaries.length === 0
                    ? [event.summary]
                    : [
                        ...prevSummaries.slice(0, -1),
                        `${prevSummaries[prevSummaries.length - 1] ?? ""}${event.summary}`,
                      ];
                return {
                  ...current,
                  stage: "thinking",
                  hasReasoning: true,
                  attemptNo: event.attemptNo,
                  reasoningSummaries: nextSummaries,
                };
              }
              case "retrying":
                return {
                  ...current,
                  stage: "retrying",
                  attemptNo: event.attemptNo,
                };
              case "ready":
              case "settled":
                return {
                  ...current,
                  stage: "done",
                  toolEvents: markRunningToolsDone(current.toolEvents),
                };
              case "interrupted":
                return { ...current, stage: "error" };
              case "reset":
                return {
                  ...current,
                  text: "",
                  hasReasoning: false,
                  toolNames: [],
                  toolEvents: [],
                  reasoningSummaries: [],
                  stage: "thinking",
                };
              default:
                return current;
            }
          });
        };
        while (!controller.signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            let id: number | null = null;
            let data = "";
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith("id:")) id = Number(line.slice(3).trim());
              if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            if (id !== null && Number.isFinite(id)) lastEventId = id;
            if (data.length > 0) {
              try {
                const parsed: unknown = JSON.parse(data);
                if (isStreamEvent(parsed)) {
                  apply(parsed);
                }
              } catch {
                /* ignore malformed preview frame */
              }
            }
          }
        }
        if (active && !controller.signal.aborted && !terminalEventReceived) {
          setState((previous) => ({
            ...(previous ?? initialState()),
            stage: "error",
          }));
        }
      } catch (error) {
        if (
          active &&
          !(error instanceof DOMException && error.name === "AbortError")
        ) {
          setState((previous) => ({
            ...(previous ?? initialState()),
            stage: "error",
          }));
        }
      }
    };
    void consume();
    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled, messageId, reportUnauthenticated, token]);

  return useMemo(() => state, [state]);
}

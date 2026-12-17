import type {
  ConversationStreamEvent,
  ConversationTurnTraceStep,
} from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useState } from "react";
import { SessionContext } from "../session/SessionContext.js";
import type { InlineToolEventSummary } from "./InlineToolActivityCard.js";

export const SSE_RECONNECT_DELAYS_MS = [150, 300, 600] as const;

const sleepWithSignal = (ms: number, signal: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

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
  readonly steps: ReadonlyArray<ConversationTurnTraceStep>;
  readonly attemptNo: number | null;
}

interface InternalConversationProgressState extends ConversationProgressState {
  readonly lastDeltaTurnId: string | null;
}

const initialState = (): InternalConversationProgressState => ({
  text: "",
  stage: "connecting",
  hasReasoning: false,
  toolNames: [],
  toolEvents: [],
  reasoningSummaries: [],
  steps: [],
  attemptNo: null,
  lastDeltaTurnId: null,
});

const appendTurnSeparatedDelta = (
  currentText: string,
  deltaText: string,
  previousTurnId: string | null,
  nextTurnId: string | null,
): string => {
  if (deltaText.length === 0) return currentText;
  const isNewTurn =
    previousTurnId !== null &&
    nextTurnId !== null &&
    previousTurnId !== nextTurnId;
  if (!isNewTurn || currentText.trim().length === 0) {
    return currentText + deltaText;
  }
  if (currentText.endsWith("\n\n") || deltaText.startsWith("\n\n")) {
    return currentText + deltaText;
  }
  if (currentText.endsWith("\n") || deltaText.startsWith("\n")) {
    return `${currentText}\n${deltaText}`;
  }
  return `${currentText}\n\n${deltaText}`;
};

const markRunningToolsDone = (
  events: ReadonlyArray<InlineToolEventSummary>,
): ReadonlyArray<InlineToolEventSummary> =>
  events.some((item) => item.status === "running")
    ? events.map((item) =>
        item.status === "running" ? { ...item, status: "done" as const } : item,
      )
    : events;

const resolveFinishedToolIndex = (
  events: ReadonlyArray<InlineToolEventSummary>,
  event: Extract<ConversationStreamEvent, { readonly type: "tool-finished" }>,
): number => {
  if (event.callRef !== undefined && event.callRef.length > 0) {
    const runningByCallRef = events.findIndex(
      (item) => item.callId === event.callRef && item.status === "running",
    );
    if (runningByCallRef !== -1) return runningByCallRef;
    const byCallRef = events.findIndex((item) => item.callId === event.callRef);
    if (byCallRef !== -1) return byCallRef;
  }
  return events.findIndex(
    (item) => item.toolName === event.toolName && item.status === "running",
  );
};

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
function useProgressStream(
  streamUrl: string | undefined,
  enabled: boolean,
): ConversationProgressState | null {
  const session = useContext(SessionContext);
  const token = session?.token ?? null;
  const reportUnauthenticated = session?.reportUnauthenticated;
  const queryClient = useContext(QueryClientContext);
  const [state, setState] = useState<InternalConversationProgressState | null>(
    null,
  );

  useEffect(() => {
    if (!enabled || streamUrl === undefined || token === null) {
      setState(null);
      return;
    }
    const controller = new AbortController();
    setState(initialState());
    let active = true;
    let lastEventId = 0;
    let terminalEventReceived = false;
    let reconnectAttempt = 0;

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
      if (
        event.type === "tool-started" ||
        event.type === "tool-finished" ||
        event.type === "ready" ||
        event.type === "settled" ||
        event.type === "interrupted"
      ) {
        void queryClient?.invalidateQueries({
          queryKey: ["workspace-clarifications"],
        });
      }
      if (
        event.type === "ready" ||
        event.type === "settled" ||
        event.type === "interrupted"
      ) {
        void queryClient?.invalidateQueries({
          queryKey: ["view", "current-work"],
        });
        void queryClient?.invalidateQueries({
          queryKey: ["view", "responsibility-tree"],
        });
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
          case "delta": {
            const nextTurnId =
              typeof event.providerTurnId === "string" &&
              event.providerTurnId.length > 0
                ? event.providerTurnId
                : null;
            return {
              ...current,
              stage: "answering",
              attemptNo: event.attemptNo,
              text: appendTurnSeparatedDelta(
                current.text,
                event.text,
                current.lastDeltaTurnId,
                nextTurnId,
              ),
              lastDeltaTurnId:
                event.text.length > 0 && nextTurnId !== null
                  ? nextTurnId
                  : current.lastDeltaTurnId,
              toolEvents: markRunningToolsDone(current.toolEvents),
            };
          }
          case "tool-started": {
            const nextToolIndex = current.toolEvents.length;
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
                  ...(event.callRef === undefined || event.callRef.length === 0
                    ? {}
                    : { callId: event.callRef }),
                  toolName: event.toolName,
                  status: "running",
                  ...(event.summary === undefined
                    ? {}
                    : { summary: event.summary }),
                  ...(event.argumentsPreview === undefined
                    ? {}
                    : { argumentsPreview: event.argumentsPreview }),
                  ...(event.filePath === undefined
                    ? {}
                    : { filePath: event.filePath }),
                  ...(event.proposalDetails === undefined
                    ? {}
                    : { proposalDetails: event.proposalDetails }),
                },
              ],
              steps: [
                ...current.steps,
                { kind: "tool", toolIndex: nextToolIndex },
              ],
            };
          }
          case "tool-finished": {
            const matchedIndex = resolveFinishedToolIndex(
              current.toolEvents,
              event,
            );
            const updatedEvents =
              matchedIndex === -1
                ? current.toolEvents
                : current.toolEvents.map((item, idx) =>
                    idx === matchedIndex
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
                          ...(event.resultPreview !== undefined
                            ? { resultPreview: event.resultPreview }
                            : {}),
                          ...(event.exitCode !== undefined
                            ? { exitCode: event.exitCode }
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
            const lastStep = current.steps[current.steps.length - 1];
            const nextSteps: ReadonlyArray<ConversationTurnTraceStep> =
              lastStep?.kind === "thinking"
                ? [
                    ...current.steps.slice(0, -1),
                    {
                      kind: "thinking",
                      text: `${lastStep.text}${event.summary}`,
                    },
                  ]
                : [...current.steps, { kind: "thinking", text: event.summary }];
            return {
              ...current,
              stage: "thinking",
              hasReasoning: true,
              attemptNo: event.attemptNo,
              reasoningSummaries: nextSummaries,
              steps: nextSteps,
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
              steps: [],
              stage: "thinking",
              lastDeltaTurnId: null,
            };
          default:
            return current;
        }
      });
    };

    const consume = async (): Promise<void> => {
      while (active && !controller.signal.aborted && !terminalEventReceived) {
        let nonRetryable = false;
        try {
          const headers: Record<string, string> = {
            Accept: "text/event-stream",
            Authorization: `Bearer ${token}`,
          };
          if (lastEventId > 0) headers["Last-Event-ID"] = String(lastEventId);
          const response = await fetch(streamUrl, {
            headers,
            signal: controller.signal,
          });
          if (!response.ok || response.body === null) {
            if (response.status === 401) {
              reportUnauthenticated?.({
                code: "conversation-progress/unauthenticated",
                category: "unauthenticated",
                message: "conversation-progress/unauthenticated",
                correlationId: null,
                retryDisposition: "non-retryable",
                safeDetails: {},
              });
              nonRetryable = true;
            } else if (
              response.status >= 400 &&
              response.status < 500 &&
              response.status !== 408 &&
              response.status !== 429
            ) {
              nonRetryable = true;
            }
            if (nonRetryable) {
              if (active) {
                setState((previous) => ({
                  ...(previous ?? initialState()),
                  stage: "error",
                }));
              }
              return;
            }
          } else {
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            try {
              const processFrame = (frame: string): void => {
                if (frame.trim().length === 0) return;
                let id: number | null = null;
                let data = "";
                for (const line of frame.split(/\r?\n/)) {
                  if (line.startsWith("id:")) {
                    const parsedId = Number(line.slice(3).trim());
                    if (Number.isFinite(parsedId)) {
                      id = parsedId;
                    }
                  } else if (line.startsWith("data:")) {
                    data += line.slice(5).trim();
                  }
                }
                if (data.length > 0) {
                  try {
                    const parsed: unknown = JSON.parse(data);
                    if (isStreamEvent(parsed)) {
                      const isSyntheticTerminalFallback =
                        id !== null &&
                        id <= 0 &&
                        (parsed.type === "settled" ||
                          parsed.type === "interrupted" ||
                          parsed.type === "ready");
                      if (id !== null && !isSyntheticTerminalFallback) {
                        if (id <= lastEventId) {
                          return;
                        }
                        lastEventId = id;
                      }
                      reconnectAttempt = 0;
                      apply(parsed);
                    }
                  } catch {
                    /* ignore malformed preview frame */
                  }
                }
              };

              while (!controller.signal.aborted && !terminalEventReceived) {
                const chunk = await reader.read();
                if (chunk.done) break;
                buffer += decoder.decode(chunk.value, { stream: true });
                const frames = buffer.split(/\r?\n\r?\n/);
                buffer = frames.pop() ?? "";
                for (const frame of frames) {
                  processFrame(frame);
                  if (terminalEventReceived || controller.signal.aborted) break;
                }
              }
              if (
                !controller.signal.aborted &&
                !terminalEventReceived &&
                buffer.trim().length > 0
              ) {
                processFrame(buffer);
              }
            } finally {
              void reader.cancel().catch(() => undefined);
            }
          }
        } catch (error) {
          if (
            !active ||
            controller.signal.aborted ||
            (error instanceof DOMException && error.name === "AbortError")
          ) {
            return;
          }
        }

        if (!active || controller.signal.aborted || terminalEventReceived) {
          return;
        }
        const delay = SSE_RECONNECT_DELAYS_MS[reconnectAttempt];
        if (delay === undefined) {
          setState((previous) => ({
            ...(previous ?? initialState()),
            stage: "error",
          }));
          return;
        }
        reconnectAttempt += 1;
        setState((previous) => ({
          ...(previous ?? initialState()),
          stage: "retrying",
        }));
        const shouldContinue = await sleepWithSignal(delay, controller.signal);
        if (!shouldContinue || !active || terminalEventReceived) {
          return;
        }
      }
    };
    void consume();
    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled, streamUrl, queryClient, reportUnauthenticated, token]);

  return useMemo(() => {
    if (state === null) return null;
    const { lastDeltaTurnId: _omit, ...publicState } = state;
    return publicState;
  }, [state]);
}

/** Presentation-only SSE preview for one human conversation message. */
export function useConversationProgress(
  messageId: string | undefined,
  enabled: boolean,
): ConversationProgressState | null {
  return useProgressStream(
    messageId === undefined
      ? undefined
      : `/conversation-progress/${encodeURIComponent(messageId)}`,
    enabled,
  );
}

/** Presentation-only SSE preview for any execution (including WorkEpisode). */
export function useExecutionProgress(
  executionId: string | undefined,
  enabled: boolean,
): ConversationProgressState | null {
  return useProgressStream(
    executionId === undefined
      ? undefined
      : `/conversation-progress/executions/${encodeURIComponent(executionId)}`,
    enabled,
  );
}

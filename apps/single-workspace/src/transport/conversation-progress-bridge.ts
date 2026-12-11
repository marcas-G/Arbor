import type { ActionFinishedProgressEvent } from "@arbor/agent-runtime";
import type { ConversationStreamEvent } from "@arbor/api-contracts";
import type { ProviderRuntimeProgress } from "@arbor/ports";
import {
  extractProposalDetails,
  extractReadableReasoningChunk,
  extractToolFilePath,
  formatToolArgumentsPreview,
  summarizeToolArguments,
} from "../runtime/projection-query/conversation-turn-trace.js";
import {
  type ConversationProgressHub,
  defaultConversationProgressHub,
} from "./conversation-progress.js";

/**
 * Presentation-only streaming bridge: maps executionId -> messageId (when linked
 * to a root human conversation) AND publishes directly under executionId so
 * both `/conversation-progress/:messageId` and `/execution-progress/:executionId`
 * receive live text, reasoning previews, and tool start/finish frames.
 */

const MAX_TRACKED_ENTRIES = 512;

const links = new Map<string, string>();
const latestAttemptByTurn = new Map<string, number>();
const streamedReasoningTurns = new Set<string>();

const setBounded = <K, V>(map: Map<K, V>, key: K, value: V): void => {
  if (!map.has(key) && map.size >= MAX_TRACKED_ENTRIES) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
};

const addBounded = (set: Set<string>, key: string): void => {
  if (!set.has(key) && set.size >= MAX_TRACKED_ENTRIES) {
    const oldest = set.values().next();
    if (!oldest.done) set.delete(oldest.value);
  }
  set.add(key);
};

const turnKey = (executionId: string, providerTurnId: string): string =>
  `${executionId}:${providerTurnId}`;

const attemptKey = (
  executionId: string,
  providerTurnId: string,
  attemptNo: number,
): string => `${executionId}:${providerTurnId}:${attemptNo}`;

const clearExecutionTurnTracking = (executionId: string): void => {
  const prefix = `${executionId}:`;
  for (const key of latestAttemptByTurn.keys()) {
    if (key.startsWith(prefix)) latestAttemptByTurn.delete(key);
  }
  for (const key of streamedReasoningTurns) {
    if (key.startsWith(prefix)) streamedReasoningTurns.delete(key);
  }
};

export const registerExecutionMessageLink = (
  executionId: string,
  messageId: string,
): void => {
  links.set(executionId, messageId);
};

export const unregisterExecutionMessageLink = (executionId: string): void => {
  links.delete(executionId);
};

const publish = (
  hub: ConversationProgressHub,
  targetId: string,
  event: ConversationStreamEvent,
): void => {
  try {
    hub.publish(targetId, event);
  } catch {
    // A transient preview must never affect execution semantics.
  }
};

const publishToTargets = (
  hub: ConversationProgressHub,
  executionId: string,
  event: ConversationStreamEvent,
): void => {
  publish(hub, executionId, event);
  const messageId = links.get(executionId);
  if (messageId !== undefined && messageId !== executionId) {
    publish(hub, messageId, event);
  }
};

const translate = (
  executionId: string,
  event: ProviderRuntimeProgress,
): ReadonlyArray<ConversationStreamEvent> => {
  switch (event._tag) {
    case "AttemptStarted": {
      const providerTurnId = String(event.providerTurnId);
      setBounded(
        latestAttemptByTurn,
        turnKey(executionId, providerTurnId),
        event.attemptNo,
      );
      const started: ConversationStreamEvent = {
        type: "started",
        executionId,
        providerTurnId,
        attemptNo: event.attemptNo,
      };
      return event.attemptNo === 0
        ? [started]
        : [{ type: "reset", reason: "provider-retry" }, started];
    }
    case "ReasoningPreview": {
      const providerTurnId = String(event.providerTurnId);
      setBounded(
        latestAttemptByTurn,
        turnKey(executionId, providerTurnId),
        event.attemptNo,
      );
      addBounded(
        streamedReasoningTurns,
        attemptKey(executionId, providerTurnId, event.attemptNo),
      );
      const extracted = extractReadableReasoningChunk(event.text);
      const base: ConversationStreamEvent = {
        type: "thinking",
        executionId,
        providerTurnId,
        attemptNo: event.attemptNo,
      };
      return extracted.text.length > 0
        ? [
            base,
            {
              type: "reasoning-summary",
              executionId,
              providerTurnId,
              attemptNo: event.attemptNo,
              summary: extracted.text,
            },
          ]
        : [base];
    }
    case "ProviderEvent": {
      const providerTurnId = String(event.providerTurnId);
      setBounded(
        latestAttemptByTurn,
        turnKey(executionId, providerTurnId),
        event.attemptNo,
      );
      if (event.event._tag === "TextDelta") {
        return [
          {
            type: "delta",
            executionId,
            providerTurnId,
            attemptNo: event.attemptNo,
            text: event.event.text,
          },
        ];
      }
      if (event.event._tag === "ReasoningDelta") {
        const base: ConversationStreamEvent = {
          type: "thinking",
          executionId,
          providerTurnId,
          attemptNo: event.attemptNo,
        };
        if (
          streamedReasoningTurns.has(
            attemptKey(executionId, providerTurnId, event.attemptNo),
          )
        ) {
          return [base];
        }
        const extracted = extractReadableReasoningChunk(event.event.text);
        return extracted.text.length > 0
          ? [
              base,
              {
                type: "reasoning-summary",
                executionId,
                providerTurnId,
                attemptNo: event.attemptNo,
                summary: extracted.text,
              },
            ]
          : [base];
      }
      if (event.event._tag === "ToolCallProposed") {
        const summary = summarizeToolArguments(
          event.event.argumentsJson,
          event.event.toolName,
        );
        const argumentsPreview = formatToolArgumentsPreview(
          event.event.argumentsJson,
        );
        const filePath = extractToolFilePath(
          event.event.toolName,
          event.event.argumentsJson,
        );
        const proposalDetails = extractProposalDetails(
          event.event.toolName,
          event.event.argumentsJson,
        );
        return [
          {
            type: "tool-started",
            executionId,
            providerTurnId,
            attemptNo: event.attemptNo,
            ...(event.event.callRef.length > 0
              ? { callRef: event.event.callRef }
              : {}),
            toolName: event.event.toolName,
            ...(summary === undefined ? {} : { summary }),
            ...(argumentsPreview === undefined ? {} : { argumentsPreview }),
            ...(filePath === undefined ? {} : { filePath }),
            ...(proposalDetails === undefined ? {} : { proposalDetails }),
          },
        ];
      }
      return [];
    }
    case "AttemptFailed":
      return event.retrying
        ? [{ type: "retrying", executionId, attemptNo: event.attemptNo + 1 }]
        : [];
    default:
      return [];
  }
};

/** Driver-facing provider progress tap. */
export const publishConversationProgress = (
  executionId: string,
  event: ProviderRuntimeProgress,
  hub: ConversationProgressHub = defaultConversationProgressHub,
): void => {
  for (const translated of translate(executionId, event)) {
    publishToTargets(hub, executionId, translated);
  }
};

/** Driver-facing action completion tap emitting `tool-finished` frames. */
export const publishConversationToolFinished = (
  event: ActionFinishedProgressEvent,
  hub: ConversationProgressHub = defaultConversationProgressHub,
): void => {
  const executionId = String(event.executionId);
  const providerTurnId = String(event.providerTurnId);
  const attemptNo =
    latestAttemptByTurn.get(turnKey(executionId, providerTurnId)) ?? 0;
  publishToTargets(hub, executionId, {
    type: "tool-finished",
    executionId,
    providerTurnId,
    attemptNo,
    ...(event.callRef === undefined ? {} : { callRef: event.callRef }),
    toolName: event.toolName,
    ok: event.ok,
    durationMs: event.durationMs,
    ...(event.summary === undefined ? {} : { summary: event.summary }),
  });
};

/** Terminal event publisher for execution streams (including WorkEpisode). */
export const publishExecutionSettled = (
  executionId: string,
  settlement: { readonly _tag: string },
  hub: ConversationProgressHub = defaultConversationProgressHub,
): void => {
  const terminalEvent: ConversationStreamEvent = {
    type: settlement._tag === "Interrupted" ? "interrupted" : "settled",
    executionId,
  };
  try {
    publish(hub, executionId, terminalEvent);
  } finally {
    clearExecutionTurnTracking(executionId);
  }
};

/** Terminal events at settlement for linked human conversation streams. */
export const publishConversationSettled = (
  executionId: string,
  settlement: { readonly _tag: string },
  hub: ConversationProgressHub = defaultConversationProgressHub,
): void => {
  const messageId = links.get(executionId);
  try {
    publishExecutionSettled(executionId, settlement, hub);
    if (messageId !== undefined && messageId !== executionId) {
      publish(hub, messageId, {
        type: settlement._tag === "Interrupted" ? "interrupted" : "settled",
        executionId,
      });
    }
  } finally {
    unregisterExecutionMessageLink(executionId);
  }
};

export const __resetExecutionMessageLinks = (): void => {
  links.clear();
  latestAttemptByTurn.clear();
  streamedReasoningTurns.clear();
};

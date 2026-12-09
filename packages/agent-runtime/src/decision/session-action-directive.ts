import type { PortableInputItem } from "@arbor/ports";
import type { ConversationCheckpointProjection } from "../checkpoint/conversation/projection.js";
import type { WorkspaceSessionActionDirective } from "./contract.js";

export const partitionSessionActionCutoff = (input: {
  readonly sessionAction: WorkspaceSessionActionDirective | undefined;
  readonly claimedMessageId: string;
  readonly uncovered: ConversationCheckpointProjection["uncoveredAnswered"];
}): {
  readonly beforeCutoff: ConversationCheckpointProjection["uncoveredAnswered"];
  readonly afterCutoff: ConversationCheckpointProjection["uncoveredAnswered"];
} => {
  const { sessionAction, claimedMessageId, uncovered } = input;
  if (
    sessionAction === undefined ||
    sessionAction.cutoffMessageId === undefined ||
    sessionAction.cutoffMessageId === claimedMessageId
  ) {
    return { beforeCutoff: [], afterCutoff: uncovered };
  }
  const cutoffIdx = uncovered.findIndex(
    (item) => String(item.message.messageId) === sessionAction.cutoffMessageId,
  );
  const cutoffCreatedAt = sessionAction.cutoffCreatedAt;
  const beforeCutoff =
    cutoffIdx >= 0
      ? uncovered.slice(0, cutoffIdx + 1)
      : cutoffCreatedAt !== undefined
        ? uncovered.filter((item) => item.message.createdAt <= cutoffCreatedAt)
        : [];
  const afterCutoff =
    cutoffIdx >= 0
      ? uncovered.slice(cutoffIdx + 1)
      : cutoffCreatedAt !== undefined
        ? uncovered.filter((item) => item.message.createdAt > cutoffCreatedAt)
        : uncovered;
  return { beforeCutoff, afterCutoff };
};

/** Apply a `/clear` or `/compact` workspace session action cutoff directive to
 * uncovered conversation turns and context checkpoint items. */
export const applyWorkspaceSessionActionDirective = (input: {
  readonly sessionAction: WorkspaceSessionActionDirective | undefined;
  readonly claimedMessageId: string;
  readonly uncovered: ConversationCheckpointProjection["uncoveredAnswered"];
  readonly conversationCheckpointItems: PortableInputItem[];
  readonly conversationContextRefs: Array<string>;
}): ConversationCheckpointProjection["uncoveredAnswered"] => {
  const {
    sessionAction,
    claimedMessageId,
    uncovered,
    conversationCheckpointItems,
    conversationContextRefs,
  } = input;
  if (
    sessionAction === undefined ||
    sessionAction.cutoffMessageId === undefined ||
    sessionAction.cutoffMessageId === claimedMessageId
  ) {
    return uncovered;
  }
  const { beforeCutoff, afterCutoff } = partitionSessionActionCutoff({
    sessionAction,
    claimedMessageId,
    uncovered,
  });
  if (sessionAction.action === "clear") {
    conversationCheckpointItems.length = 0;
    conversationContextRefs.length = 0;
    conversationCheckpointItems.push({
      _tag: "ContextUpdate",
      sourceRef: `session-action:${sessionAction.checkpointRef}`,
      revision: sessionAction.epoch,
      updateKind: "Full",
      text: `[Conversation cleared at epoch #${sessionAction.epoch}; prior conversation messages omitted while durable audit history remains preserved.]`,
    });
    conversationContextRefs.push(
      `session-action:${sessionAction.checkpointRef}`,
    );
    return afterCutoff;
  }
  if (beforeCutoff.length > 0) {
    const focusLine =
      sessionAction.focusHint !== undefined &&
      sessionAction.focusHint.trim().length > 0
        ? `Focus: ${sessionAction.focusHint.trim()}\n`
        : "";
    const snippets = beforeCutoff
      .map(
        (item) =>
          `- User: ${item.message.bodyRef.replace(/\s+/gu, " ").slice(0, 160)}\n  Assistant: ${item.responseBody.replace(/\s+/gu, " ").slice(0, 200)}`,
      )
      .join("\n");
    const digestHeader = `[Conversation compacted at epoch #${sessionAction.epoch} (${beforeCutoff.length} earlier turn(s))]\n${focusLine}`;
    const maxSnippetChars = Math.max(200, 2400 - digestHeader.length);
    const boundedDigest =
      snippets.length > maxSnippetChars
        ? `${digestHeader}${snippets.slice(0, maxSnippetChars - 3)}...`
        : `${digestHeader}${snippets}`;
    conversationCheckpointItems.push({
      _tag: "ContextUpdate",
      sourceRef: `session-action:${sessionAction.checkpointRef}`,
      revision: sessionAction.epoch,
      updateKind: "Full",
      text: boundedDigest,
    });
    conversationContextRefs.push(
      `session-action:${sessionAction.checkpointRef}`,
    );
  }
  return afterCutoff;
};

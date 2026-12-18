import {
  ContextEpochNumber,
  type conversationResponseEpisode,
  type Execution,
  parse,
} from "@arbor/domain";
import type {
  AgentLoopStepRecord,
  ConversationCheckpointOwner,
  ConversationResponseJob,
  ModelCapability,
  PortableInputItem,
} from "@arbor/ports";
import { Effect } from "effect";
import { resolveResponseLanguageInstruction } from "../agent-preferences.js";
import { runConversationCheckpointCompaction } from "../checkpoint/conversation/compaction.js";
import type { ConversationCheckpointProjection } from "../checkpoint/conversation/projection.js";
import type {
  ModelDecisionDependencies,
  WorkspaceSessionActionDirective,
} from "./contract.js";
import type { ConversationDecisionContextError } from "./errors.js";
import {
  compactionTargetFields,
  resolveEffectiveRoleTarget,
  routingFailureOf,
} from "./preparation/turn-context-helpers.js";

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

type ConversationCompactionPhaseDeps = Pick<
  Parameters<typeof runConversationCheckpointCompaction>[1],
  "providerRuntime" | "admitProviderTurn" | "completeProviderTurn" | "tx"
>;

export const maybeRunSessionActionCompaction = (input: {
  readonly activeSessionAction: WorkspaceSessionActionDirective | undefined;
  readonly claimedMessageId: string;
  readonly execution: Execution;
  readonly capability: ModelCapability;
  readonly currentBindingFingerprint: string;
  readonly turn: number;
  readonly loopStep: AgentLoopStepRecord | undefined;
  readonly loopStepFence: ModelDecisionDependencies["loopStepFence"];
  readonly providerTurns: ModelDecisionDependencies["providerTurns"];
  readonly blobs: ModelDecisionDependencies["blobs"];
  readonly conversationCheckpoints: ModelDecisionDependencies["conversationCheckpoints"];
  readonly conversationOwner: ConversationCheckpointOwner | undefined;
  readonly conversationProjection: ConversationCheckpointProjection;
  readonly currentResponseJob: ConversationResponseJob;
  readonly exactConversationMessageId: ReturnType<
    typeof conversationResponseEpisode
  > &
    object;
  readonly currentEpoch: ContextEpochNumber;
  readonly coveredThrough: ConversationCheckpointOwner["coveredThrough"];
  readonly options: ModelDecisionDependencies["options"];
  readonly compactionDependencies: ConversationCompactionPhaseDeps;
  readonly tx: ModelDecisionDependencies["tx"];
  readonly now: ModelDecisionDependencies["now"];
}): Effect.Effect<boolean, ConversationDecisionContextError> =>
  Effect.gen(function* () {
    const { activeSessionAction } = input;
    if (
      activeSessionAction?.action !== "compact" ||
      activeSessionAction.cutoffMessageId === undefined ||
      activeSessionAction.cutoffMessageId === input.claimedMessageId
    ) {
      return false;
    }
    const { beforeCutoff } = partitionSessionActionCutoff({
      sessionAction: activeSessionAction,
      claimedMessageId: input.claimedMessageId,
      uncovered: input.conversationProjection.uncoveredAnswered,
    });
    if (
      beforeCutoff.length === 0 ||
      input.conversationOwner === undefined ||
      input.loopStepFence === undefined ||
      input.providerTurns === undefined ||
      input.blobs === undefined ||
      input.conversationCheckpoints === undefined ||
      input.currentResponseJob.state._tag !== "Running" ||
      input.currentResponseJob.state.executionId !== input.execution.executionId
    ) {
      return false;
    }
    const sourcesToCompact = [
      ...input.conversationProjection.coveredAnswered,
      ...beforeCutoff,
    ];
    const latestSource = sourcesToCompact.at(-1);
    const responseLanguageInstruction = resolveResponseLanguageInstruction(
      input.options.loadAgentPreferences?.(),
    );
    const compactionTarget = resolveEffectiveRoleTarget({
      role: "Compaction",
      baseCapability: input.capability,
      defaultBindingFingerprint: input.currentBindingFingerprint,
      options: input.options,
    });
    if (compactionTarget.routingError !== undefined) {
      return yield* Effect.fail<ConversationDecisionContextError>(
        routingFailureOf(compactionTarget.routingError),
      );
    }
    const compacted = yield* runConversationCheckpointCompaction(
      {
        execution: input.execution,
        logicalStepNo: input.loopStep?.identity.logicalStepNo ?? input.turn,
        owner: input.conversationOwner,
        sources: sourcesToCompact,
        coveredThrough:
          latestSource === undefined
            ? input.coveredThrough
            : {
                createdAt: latestSource.message.createdAt,
                messageId: latestSource.message.messageId,
              },
        currentMessageId: input.exactConversationMessageId.messageId,
        currentResponseJob: input.currentResponseJob,
        checkpointKind: "Summary",
        ...(activeSessionAction.focusHint !== undefined
          ? { focusHint: activeSessionAction.focusHint }
          : {}),
        ...(responseLanguageInstruction === undefined
          ? {}
          : { responseLanguageInstruction }),
        bindingFingerprint: compactionTarget.bindingFingerprint,
        ...compactionTargetFields(compactionTarget),
        fence: input.loopStepFence,
        updatedAt: yield* input.now(),
        ...(input.options.qualificationProbe === undefined
          ? {}
          : { qualificationProbe: input.options.qualificationProbe }),
      },
      {
        ...input.compactionDependencies,
        checkpointStore: input.conversationCheckpoints,
        providerTurns: input.providerTurns,
        blobs: input.blobs,
        tx: input.tx,
      },
    );
    return (
      !("_tag" in compacted) &&
      compacted.checkpointKind === "Summary" &&
      compacted.newEpoch ===
        parse(ContextEpochNumber)(Number(input.currentEpoch) + 1)
    );
  });

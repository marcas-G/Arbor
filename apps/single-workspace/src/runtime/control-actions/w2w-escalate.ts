import type {
  AgentActionHandler,
  AgentActionOutcome,
} from "@arbor/agent-runtime";
import {
  type CommandGatewayService,
  newUuid7,
  type SendMessagePayload,
  type SendMessageResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  formatW2WProtocolError,
  MessageId,
  parse,
  workEpisode,
} from "@arbor/domain";
import type {
  BlobStorePortService,
  ClockService,
  TransactionPortService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  actionError,
  actionOperationalFailure,
  generationScopedCommandId,
} from "./command-receipts.js";

export interface EscalateActionDependencies {
  readonly gateway: CommandGatewayService;
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly blobs: Pick<BlobStorePortService, "put">;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
}

export const escalateHandler = (
  dependencies: EscalateActionDependencies,
): AgentActionHandler => ({
  action: "Escalate",
  handle: ({ action, invocation, execution, context }) =>
    Effect.gen(function* () {
      if (action._tag !== "Escalate") {
        return yield* Effect.fail(
          actionOperationalFailure("Escalate.dispatch")(
            "Escalate handler received a different AgentAction",
          ),
        );
      }
      if (workEpisode(execution) !== null) {
        const evidenceNote =
          action.evidenceRefs !== undefined && action.evidenceRefs.length > 0
            ? ` [Evidence: ${action.evidenceRefs.join(", ")}]`
            : "";
        return {
          _tag: "BlockedWorkEpisodeRequest",
          request: `[W2W Escalate:${action.category}] ${action.summary}${evidenceNote}`,
          blockerCategory: action.category,
          triedSummary: action.triedSummary,
        } satisfies AgentActionOutcome;
      }
      const sender = yield* dependencies.tx.transact(
        dependencies.workspaces.findById(execution.workspaceId),
      );
      if (Option.isNone(sender) || sender.value.parentWorkspaceId === null) {
        return yield* Effect.fail(
          actionError(
            formatW2WProtocolError({
              code: "NotDirectParentChildEdge",
              reason:
                "Root Workspace has no parent Workspace to escalate to; use ask_question to consult the human user.",
              allowedNextActions: ["ask_question", "update_plan"],
            }),
            "action/not-applicable",
            "ChooseAlternative",
          ),
        );
      }
      const parentId = sender.value.parentWorkspaceId;
      const bodyJson = JSON.stringify({
        category: action.category,
        summary: action.summary,
        triedSummary: action.triedSummary,
        ...(action.evidenceRefs === undefined
          ? {}
          : { evidenceRefs: action.evidenceRefs }),
      });
      const bodyRef = yield* dependencies.tx.transact(
        dependencies.blobs.put(new TextEncoder().encode(bodyJson)),
      );
      const occurrence = `${invocation.providerTurnId}:${invocation.outputPosition}`;
      const commandId = generationScopedCommandId(
        "escalate-message-command",
        occurrence,
        context,
      );
      const messageId = parse(MessageId)(
        `msg_${newUuid7("escalate-message", occurrence)}`,
      );
      const payload: SendMessagePayload = {
        messageId,
        senderWorkspaceId: execution.workspaceId,
        message: {
          kind: "DecisionRequest",
          recipientWorkspaceId: parentId,
          bodyRef,
          urgency: "Normal",
        },
      };
      const actor = context.principal as never;
      const receipt = yield* dependencies.gateway.execute<
        SendMessagePayload,
        SendMessageResult
      >(
        {
          commandType: "SendMessage",
          commandId,
          projectId: execution.projectId,
          actor,
          issuedAt: yield* dependencies.clock.now(),
          payload,
        },
        context,
        {
          _tag: "SendMessageAuthority",
          principal: context.principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "SendMessage",
            projectId: execution.projectId,
            actor,
            schemaVersion: "1",
            payload,
          }),
          projectId: execution.projectId,
          senderWorkspaceId: execution.workspaceId,
        },
      );
      if (receipt.resolution._tag !== "Committed") {
        return yield* Effect.fail(
          actionError(
            "Escalate message failed to commit",
            "action/canonical-rejected",
            "RetryWithChangedInput",
          ),
        );
      }
      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: `Escalated(${action.category}, ${parentId}, ${messageId})`,
          truncated: false,
        },
      };
    }).pipe(Effect.mapError(actionOperationalFailure("Escalate"))),
});

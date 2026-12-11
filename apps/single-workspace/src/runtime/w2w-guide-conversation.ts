import type { AgentActionOutcome } from "@arbor/agent-runtime";
import {
  type ChildWorkspaceBaselineSynchronizer,
  type CommandGatewayService,
  newUuid7,
  type SubmitHumanMessagePayload,
  type SubmitHumanMessageResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  type CommandSubmissionContext,
  type Execution,
  MessageId,
  Principal,
  parse,
  type Workspace,
  type WorkspaceId,
} from "@arbor/domain";
import type { ToolInvocation } from "@arbor/model-context";
import type {
  ClockService,
  TransactionPortService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { resolveWorkspaceTreePath } from "../sandbox/workspace-isolation-materializer.js";
import {
  actionError,
  generationScopedCommandId,
} from "./control-actions/command-receipts.js";

export const dispatchGuideChildToUnifiedConversation = (input: {
  readonly childWorkspace: Workspace;
  readonly guidance: string;
  readonly invocation: ToolInvocation;
  readonly execution: Execution;
  readonly context: CommandSubmissionContext;
  readonly gateway: CommandGatewayService;
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly isolationSynchronizer?: ChildWorkspaceBaselineSynchronizer;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
}): Effect.Effect<AgentActionOutcome, unknown> =>
  Effect.gen(function* () {
    const {
      childWorkspace,
      guidance,
      invocation,
      execution,
      context,
      gateway,
      workspaces,
      isolationSynchronizer,
      clock,
      tx,
    } = input;

    // Best-effort parent -> child baseline sync before dispatching the directive
    // into the child's unified conversation stream.
    if (isolationSynchronizer !== undefined) {
      const parentOpt = yield* tx.transact(
        workspaces.findById(execution.workspaceId),
      );
      if (Option.isSome(parentOpt)) {
        const parentRootPath = resolveWorkspaceTreePath(parentOpt.value);
        const childTreePath = resolveWorkspaceTreePath(childWorkspace);
        if (parentRootPath !== null && childTreePath !== null) {
          yield* Effect.match(
            isolationSynchronizer.syncFromParent({
              workspaceId: childWorkspace.workspaceId,
              parentRootPath,
              childTreePath,
            }),
            { onFailure: () => undefined, onSuccess: () => undefined },
          );
        }
      }
    }

    const occurrence = `${invocation.providerTurnId}:${invocation.outputPosition}`;
    const commandId = generationScopedCommandId(
      "guide-child-conversation-command",
      occurrence,
      context,
    );
    const messageId = parse(MessageId)(
      `msg_${newUuid7("guide-child-conversation-msg", occurrence)}`,
    );
    const parentIdentity = `workspace:${String(execution.workspaceId)}`;
    const parentPrincipal = parse(Principal)(parentIdentity);
    const actor = parse(Actor)(parentIdentity);
    const childWorkspaceId: WorkspaceId = childWorkspace.workspaceId;

    const payload: SubmitHumanMessagePayload = {
      messageId,
      targetWorkspaceId: childWorkspaceId,
      bodyRef: guidance,
    };

    const submitContext: CommandSubmissionContext =
      context._tag === "ExecutionOrigin"
        ? {
            ...context,
            principal: parentPrincipal,
          }
        : {
            _tag: "System",
            principal: parentPrincipal,
            causationRef: `guide-child:${execution.workspaceId}:${childWorkspaceId}`,
          };

    const receipt = yield* gateway.execute<
      SubmitHumanMessagePayload,
      SubmitHumanMessageResult
    >(
      {
        commandType: "SubmitHumanMessage",
        commandId,
        projectId: execution.projectId,
        actor,
        issuedAt: yield* clock.now(),
        payload,
      },
      submitContext,
      {
        _tag: "SubmitHumanMessageAuthority",
        submissionOrigin: submitContext._tag,
        senderWorkspaceId: execution.workspaceId,
        principal: parentPrincipal,
        commandId,
        semanticRequestFingerprint: semanticRequestFingerprint({
          commandType: "SubmitHumanMessage",
          projectId: execution.projectId,
          actor,
          schemaVersion: "1",
          payload,
        }),
        projectId: execution.projectId,
        targetWorkspaceId: childWorkspaceId,
        messageId,
      },
    );
    if (receipt.resolution._tag !== "Committed") {
      return yield* Effect.fail(
        actionError(
          receipt.resolution._tag === "TerminalRejected"
            ? JSON.stringify(receipt.resolution.error)
            : "GuideChild SubmitHumanMessage failed operationally",
          "action/canonical-rejected",
          "RetryWithChangedInput",
        ),
      );
    }
    return {
      _tag: "Observation" as const,
      source: "Runtime" as const,
      observation: {
        text: `ChildConversationGuided(${childWorkspaceId}, messageId=${messageId})`,
        truncated: false,
      },
    };
  });

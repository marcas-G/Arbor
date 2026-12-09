import type { AgentActionHandler } from "@arbor/agent-runtime";
import { executionEpisode } from "@arbor/domain";
import type {
  InboxProjectionStoreService,
  TransactionPortService,
} from "@arbor/ports";
import { Effect } from "effect";
import type { ClarificationStore } from "../clarification-store.js";
import { actionOperationalFailure } from "./command-receipts.js";

export interface AskQuestionActionDependencies {
  readonly tx: TransactionPortService;
  readonly inbox?: Partial<
    Pick<InboxProjectionStoreService, "currentSequence">
  >;
  readonly clarificationStore: ClarificationStore;
}

export const askQuestionHandler = (
  dependencies: AskQuestionActionDependencies,
): AgentActionHandler => ({
  action: "AskQuestion",
  handle: ({ action, execution }) =>
    Effect.gen(function* () {
      if (action._tag !== "AskQuestion") {
        return yield* Effect.fail({
          _tag: "AgentActionOperationalFailure" as const,
          operation: "AskQuestion.dispatch",
          cause: "AskQuestion handler received a different AgentAction",
        });
      }
      const created = dependencies.clarificationStore.create({
        workspaceId: String(execution.workspaceId),
        executionId: String(execution.executionId),
        questions: action.questions.map((question) => ({
          id: question.id,
          question: question.question,
          multiSelect: question.multiSelect ?? false,
          options: question.options,
        })),
      });
      const episode = executionEpisode(execution);
      if (
        episode?._tag === "WorkEpisode" &&
        dependencies.inbox?.currentSequence !== undefined
      ) {
        const observedSequence = yield* dependencies.tx.transact(
          dependencies.inbox.currentSequence(execution.workspaceId),
        );
        return {
          _tag: "Settle" as const,
          settlement: {
            _tag: "Completed" as const,
            result: {
              _tag: "Yielded" as const,
              reason: `Awaiting clarification answers (${created.requestId})`,
              waitSpec: {
                mode: "Any" as const,
                conditions: [
                  {
                    _tag: "InboxAdvanced" as const,
                    workspaceId: execution.workspaceId,
                    observedSequence,
                  },
                ],
              },
            },
          },
        };
      }
      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: JSON.stringify({
            ok: true,
            requestId: created.requestId,
            status: "Pending",
            questionCount: created.questions.length,
            nextStep:
              "Clarification card created for the user. Briefly explain your questions and end your turn to await the user's response.",
          }),
          truncated: false,
        },
      };
    }).pipe(Effect.mapError(actionOperationalFailure("AskQuestion"))),
});

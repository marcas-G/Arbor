import {
  conversationResponseEpisode,
  type Execution,
  workEpisode,
} from "@arbor/domain";
import {
  DomainEventJournal,
  type DomainEventJournalError,
  type DomainEventJournalService,
  type ReasoningEffortLevel,
  type TransactionOperationalFailure,
  type TransactionPortService,
} from "@arbor/ports";
import { Effect, Option } from "effect";

const VALID_REASONING_EFFORTS: ReadonlySet<string> =
  new Set<ReasoningEffortLevel>(["none", "low", "medium", "high", "xhigh"]);

export const parseReasoningEffort = (
  value: unknown,
): ReasoningEffortLevel | undefined =>
  typeof value === "string" && VALID_REASONING_EFFORTS.has(value)
    ? (value as ReasoningEffortLevel)
    : undefined;

const JOURNAL_PAGE_SIZE = 500;

export const resolveExecutionReasoningEffort = (input: {
  readonly execution: Execution;
  readonly tx: TransactionPortService;
  readonly journal?: DomainEventJournalService;
}): Effect.Effect<
  ReasoningEffortLevel | undefined,
  DomainEventJournalError | TransactionOperationalFailure
> =>
  Effect.gen(function* () {
    const optionalJournal = yield* Effect.serviceOption(DomainEventJournal);
    const journal =
      input.journal ??
      (Option.isSome(optionalJournal) ? optionalJournal.value : undefined);
    if (journal === undefined) return undefined;

    const conversation = conversationResponseEpisode(input.execution);
    const work = workEpisode(input.execution);
    if (conversation === null && work === null) return undefined;

    return yield* input.tx.transact(
      Effect.gen(function* () {
        let afterSequence = 0;
        let resolved: ReasoningEffortLevel | undefined;
        let resolvedConversationTurn = false;
        while (true) {
          const batch = yield* journal.readAfter(
            input.execution.projectId,
            afterSequence,
            JOURNAL_PAGE_SIZE,
          );
          if (batch.length === 0) break;
          for (const event of batch) {
            const payload =
              typeof event.payload === "object" && event.payload !== null
                ? (event.payload as Record<string, unknown>)
                : undefined;
            if (payload === undefined) continue;
            if (
              conversation !== null &&
              event.eventType === "HumanMessageSubmitted" &&
              (event.aggregateRef === conversation.messageId ||
                payload.messageId === conversation.messageId)
            ) {
              const effort = parseReasoningEffort(payload.reasoningEffort);
              if (effort !== undefined) {
                resolved = effort;
              }
              if (work === null) {
                resolvedConversationTurn = true;
                break;
              }
            } else if (
              work !== null &&
              (event.eventType === "WorkSteered" ||
                event.eventType === "WorkAmended") &&
              (event.aggregateRef === work.workId ||
                payload.workId === work.workId)
            ) {
              const effort = parseReasoningEffort(payload.reasoningEffort);
              if (effort !== undefined) {
                resolved = effort;
              }
            }
          }
          if (resolvedConversationTurn || batch.length < JOURNAL_PAGE_SIZE) {
            break;
          }
          const last = batch.at(-1);
          if (last === undefined || last.sequence <= afterSequence) break;
          afterSequence = last.sequence;
        }
        return resolved;
      }),
    );
  });

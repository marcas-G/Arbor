import type {
  AgentAction,
  AgentActionError,
  AgentActionHandler,
  AgentActionOutcome,
} from "@arbor/agent-runtime";
import {
  type CommandGatewayService,
  type CommandHandlerRegistryService,
  type DeliverMessageResult,
  decodeRegisteredCommandReceipt,
  deliverMessagePlan,
  makeSendMessageHandler,
  newUuid7,
  submitDeliver,
} from "@arbor/application";
import {
  CommandId,
  type CommandId as CommandIdType,
  type CommandReceipt,
  type DomainEvent,
  type Execution,
  type LeaseGeneration,
  MessageId as MessageIdSchema,
  type MessageId as MessageIdType,
  messageEntryKey,
  parse,
  type WorkspaceId,
} from "@arbor/domain";
import {
  type ClockService,
  type CommandStoreService,
  type DeliverableRepositoryService,
  type DeliverReplayFailureCode,
  type DomainEventJournalService,
  IdGenerator,
  type IdGeneratorService,
  type InboxProjectionStoreService,
  type MessageStoreService,
  type RecoveryAttentionFactStoreService,
  sha256Hex,
  type TransactionPortService,
  type WorkRepositoryService,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  actionError,
  actionOperationalFailure,
  generationScopedCommandId,
  isFencingRejectedReceipt,
} from "./command-receipts.js";

export interface DeliverActionDependencies {
  readonly gateway: CommandGatewayService;
  readonly commandHandlerRegistry?: CommandHandlerRegistryService;
  readonly commandReceipts?: Pick<
    CommandStoreService,
    "findResolution" | "hasRetryableAttempt"
  >;
  readonly deliverables: DeliverableRepositoryService;
  readonly works: WorkRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly messages: MessageStoreService;
  readonly inbox: Pick<InboxProjectionStoreService, "admitUpsert"> &
    Partial<Pick<InboxProjectionStoreService, "findByKey">>;
  readonly journal: DomainEventJournalService;
  readonly replayAttention?: Pick<
    RecoveryAttentionFactStoreService,
    "recordDeliverReplayFailure" | "findDeliverReplayFailure"
  >;
  /** Test-only process-crash seam. Production composition must omit it. */
  readonly deliverReplayQualificationProbe?: DeliverReplayQualificationProbe;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
  readonly ids: IdGeneratorService;
}

export interface DeliverReplayQualificationEvent {
  readonly boundary:
    | "BeforeDeliverReplayAttentionCommit"
    | "AfterDeliverReplayAttentionCommit";
  readonly executionId: string;
  readonly logicalActionId: string;
  readonly messageId: string;
  readonly failureCode: DeliverReplayFailureCode;
}

export type DeliverReplayQualificationProbe = (
  event: DeliverReplayQualificationEvent,
) => Promise<void>;

const isRecord = (
  value: unknown,
  key?: string,
  expected?: unknown,
): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    key === undefined ||
    (Object.hasOwn(record, key) && record[key] === expected)
  );
};

const exactObject = (
  actual: unknown,
  expected: Readonly<Record<string, unknown>>,
): boolean => {
  if (!isRecord(actual)) return false;
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  return (
    actualKeys.length === expectedKeys.length &&
    actualKeys.every(
      (key, index) =>
        key === expectedKeys[index] && actual[key] === expected[key],
    )
  );
};

const exactDeliverMessage = (
  actual: import("@arbor/domain").OutboundMessage,
  expected: {
    readonly recipientWorkspaceId: import("@arbor/domain").WorkspaceId;
    readonly bodyRef: string;
  },
): boolean =>
  actual.kind === "Deliver" &&
  actual.recipientWorkspaceId === expected.recipientWorkspaceId &&
  actual.bodyRef === expected.bodyRef &&
  actual.correlationId === undefined &&
  actual.causationId === undefined &&
  actual.urgency === "Normal";

type DeliverAction = Extract<AgentAction, { readonly _tag: "Deliver" }>;
type DeliverContext = Parameters<AgentActionHandler["handle"]>[0]["context"];
type CommittedDeliverReceipt = Omit<
  CommandReceipt<DeliverMessageResult, unknown>,
  "resolution"
> & {
  readonly resolution: Extract<
    CommandReceipt<DeliverMessageResult, unknown>["resolution"],
    { readonly _tag: "Committed" }
  >;
};

const deliverFailure = (safeMessage: string): AgentActionError =>
  actionOperationalFailure("Deliver.recovery")(safeMessage);

const deliverObservation = (text: string): AgentActionOutcome => ({
  _tag: "Observation",
  source: "Runtime",
  observation: { text, truncated: false },
});

const recordDeliverReplayBlocked = (
  dependencies: DeliverActionDependencies,
  replayAttention: NonNullable<DeliverActionDependencies["replayAttention"]>,
  execution: Execution,
  pinnedLogicalActionId: string,
  messageId: MessageIdType,
  failureCode: DeliverReplayFailureCode,
  causedByCommandId?: CommandIdType,
): Effect.Effect<never, AgentActionError> =>
  Effect.gen(function* () {
    const factInput = {
      projectId: execution.projectId,
      executionId: execution.executionId,
      targetWorkspaceId: execution.workspaceId,
      logicalActionId: pinnedLogicalActionId,
      messageId,
      failureCode,
      firstDetectedAt: yield* dependencies.clock.now(),
      ...(causedByCommandId === undefined ? {} : { causedByCommandId }),
    };
    const notify = (boundary: DeliverReplayQualificationEvent["boundary"]) =>
      Effect.promise(
        () =>
          dependencies.deliverReplayQualificationProbe?.({
            boundary,
            executionId: execution.executionId,
            logicalActionId: pinnedLogicalActionId,
            messageId,
            failureCode,
          }) ?? Promise.resolve(),
      );
    yield* dependencies.tx.transact(
      Effect.gen(function* () {
        yield* replayAttention.recordDeliverReplayFailure(factInput);
        yield* notify("BeforeDeliverReplayAttentionCommit");
      }),
    );
    yield* notify("AfterDeliverReplayAttentionCommit");
    return yield* Effect.fail<AgentActionError>({
      _tag: "AgentActionRecoveryBlocked",
      executionId: execution.executionId,
      logicalActionId: pinnedLogicalActionId,
    });
  }).pipe(Effect.mapError(actionOperationalFailure("Deliver")));

const readDeliverEffects = (
  dependencies: DeliverActionDependencies,
  execution: Execution,
  messageId: MessageIdType,
  expectedRecipientWorkspaceId: WorkspaceId | null,
) =>
  Effect.gen(function* () {
    const findInboxByKey = dependencies.inbox.findByKey;
    if (findInboxByKey === undefined) {
      return yield* Effect.fail(
        deliverFailure("Deliver Inbox evidence lookup is unavailable"),
      );
    }
    return yield* dependencies.tx.transact(
      Effect.gen(function* () {
        const message = yield* dependencies.messages.findById(messageId);
        const inbox = yield* findInboxByKey(
          expectedRecipientWorkspaceId ?? execution.workspaceId,
          messageEntryKey(messageId),
        );
        const matchingEvents: Array<DomainEvent<unknown>> = [];
        let cursor = 0;
        for (;;) {
          const batch = yield* dependencies.journal.readAfter(
            execution.projectId,
            cursor,
            512,
          );
          for (const event of batch) {
            if (
              event.eventType !== "MessageSent" ||
              (event.aggregateRef !== messageId &&
                !isRecord(event.payload, "messageId", messageId))
            ) {
              continue;
            }
            matchingEvents.push(event);
          }
          if (batch.length < 512) break;
          const last = batch[batch.length - 1];
          if (last === undefined || Number(last.sequence) <= cursor) {
            return yield* Effect.fail(
              deliverFailure("MessageSent journal scan did not advance"),
            );
          }
          cursor = Number(last.sequence);
        }
        return { message, inbox, events: matchingEvents };
      }),
    );
  });

const scanDeliverCommandReceipts = (
  dependencies: DeliverActionDependencies,
  execution: Execution,
  action: DeliverAction,
  messageId: MessageIdType,
  occurrence: string,
  initialCommandId: CommandIdType,
  context: DeliverContext,
  block: (
    failureCode: DeliverReplayFailureCode,
    causedByCommandId?: CommandIdType,
  ) => Effect.Effect<never, AgentActionError>,
) =>
  Effect.gen(function* () {
    if (context._tag !== "ExecutionOrigin") {
      return {
        chosenCommandId: initialCommandId,
        committedReceipt: undefined,
        rejectedReceipt: undefined,
        fencingRejectedCommandId: undefined,
        retryableCommandId: undefined,
      };
    }
    const recoverableContext = context;
    if (
      dependencies.commandReceipts === undefined ||
      dependencies.commandHandlerRegistry === undefined
    ) {
      return yield* Effect.fail(
        deliverFailure("Deliver receipt recovery dependencies are unavailable"),
      );
    }
    const handler =
      dependencies.commandHandlerRegistry.lookup("DeliverMessage");
    if (
      Option.isNone(handler) ||
      handler.value.commandType !== "DeliverMessage"
    ) {
      return yield* Effect.fail(
        deliverFailure("DeliverMessage receipt decoder is not registered"),
      );
    }
    let chosenCommandId = initialCommandId;
    let committedReceipt: CommittedDeliverReceipt | undefined;
    let rejectedReceipt: CommandReceipt<unknown, unknown> | undefined;
    let fencingRejectedCommandId: CommandIdType | undefined;
    let retryableCommandId: CommandIdType | undefined;
    for (
      let priorGeneration = 0;
      priorGeneration <= recoverableContext.fencingGeneration;
      priorGeneration += 1
    ) {
      const candidateCommandId = generationScopedCommandId(
        "deliver-command",
        occurrence,
        {
          ...recoverableContext,
          fencingGeneration: priorGeneration as LeaseGeneration,
        },
      );
      const raw = yield* dependencies.tx.transact(
        dependencies.commandReceipts.findResolution(candidateCommandId),
      );
      if (Option.isNone(raw)) {
        if (
          priorGeneration < recoverableContext.fencingGeneration &&
          dependencies.commandReceipts.hasRetryableAttempt === undefined
        ) {
          return yield* Effect.fail(
            deliverFailure(
              "Deliver retry-attempt lookup is required for cross-generation recovery",
            ),
          );
        }
        if (
          dependencies.commandReceipts.hasRetryableAttempt !== undefined &&
          (yield* dependencies.tx.transact(
            dependencies.commandReceipts.hasRetryableAttempt(
              candidateCommandId,
            ),
          )) &&
          retryableCommandId === undefined
        ) {
          retryableCommandId = candidateCommandId;
        }
        continue;
      }
      if (
        raw.value.commandId !== candidateCommandId ||
        raw.value.projectId !== execution.projectId ||
        raw.value.fingerprintAlgorithmVersion !== 1
      ) {
        return yield* block("PriorReceiptResultMismatch", candidateCommandId);
      }
      if (raw.value.schemaVersion !== handler.value.schemaVersion) {
        return yield* block("PriorReceiptDecodeMismatch", candidateCommandId);
      }
      const decoded =
        yield* decodeRegisteredCommandReceipt<DeliverMessageResult>(
          raw.value,
          "DeliverMessage",
          handler.value.schemaVersion,
        ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (decoded === null) {
        return yield* block("PriorReceiptDecodeMismatch", candidateCommandId);
      }
      const expectedFingerprint = deliverMessagePlan({
        messageId,
        commandId: candidateCommandId,
        projectId: execution.projectId,
        senderWorkspaceId: execution.workspaceId,
        deliverableId: action.deliverableId,
        bodyRef: action.summary,
        principal: recoverableContext.principal,
        actor: recoverableContext.principal as never,
      }).authority.semanticRequestFingerprint;
      // A Committed receipt from the current generation is the immutable
      // request for this same CommandId, so its fingerprint must still
      // match. A prior-generation receipt is a receipt-first handoff: its
      // fingerprint binds the old request and is not compared to the
      // current generation's candidate request. Its CommandId, trusted
      // schema, result, and canonical effects remain verified below.
      if (
        priorGeneration === recoverableContext.fencingGeneration &&
        decoded.semanticRequestFingerprint !== expectedFingerprint
      ) {
        return yield* block("PriorReceiptResultMismatch", candidateCommandId);
      }
      if (decoded.resolution._tag === "Committed") {
        committedReceipt = decoded as CommittedDeliverReceipt;
        chosenCommandId = candidateCommandId;
        break;
      }
      if (isFencingRejectedReceipt(decoded.resolution)) {
        fencingRejectedCommandId = candidateCommandId;
        continue;
      }
      rejectedReceipt = decoded;
      chosenCommandId = candidateCommandId;
      break;
    }
    return {
      chosenCommandId,
      committedReceipt,
      rejectedReceipt,
      fencingRejectedCommandId,
      retryableCommandId,
    };
  });

const resolveLegacyDeliverOutcome = (
  deliverableId: DeliverAction["deliverableId"],
  occurrence: string,
  expectedRecipientWorkspaceId: WorkspaceId | null,
  hasInbox: boolean,
  hasMessage: boolean,
  eventCount: number,
  eventOccurredAt: string,
  exactRecord: boolean,
  deliverableSourceIsExact: boolean,
  eventMatches: (cause: CommandIdType) => boolean,
  inboxMatchesIfPresent: (admittedAt: string) => boolean,
  block: (
    failureCode: DeliverReplayFailureCode,
    causedByCommandId?: CommandIdType,
  ) => Effect.Effect<never, AgentActionError>,
): Effect.Effect<AgentActionOutcome, AgentActionError> => {
  const legacyCommandId = parse(CommandId)(
    `cmd_${newUuid7("deliver-command", occurrence)}`,
  );
  const legacyProof =
    exactRecord && deliverableSourceIsExact && eventMatches(legacyCommandId);
  if (hasInbox && (!legacyProof || !inboxMatchesIfPresent(eventOccurredAt))) {
    return block("LegacyInboxConflict");
  }
  if (eventCount === 0 && hasMessage) return block("LegacyMessageMissingEvent");
  if (!hasMessage && eventCount > 0) return block("LegacyEventMissingMessage");
  if (!legacyProof) return block("LegacyMessageBindingMismatch");
  return Effect.succeed(
    deliverObservation(
      `DeliverableDelivered(${deliverableId}, ${expectedRecipientWorkspaceId})`,
    ),
  );
};

const prepareDeliverContext = (
  deps: DeliverActionDependencies,
  replayAttention: NonNullable<DeliverActionDependencies["replayAttention"]>,
  exec: Execution,
  logicalActionId: string,
  messageId: MessageIdType,
  deliverableId: DeliverAction["deliverableId"],
) =>
  Effect.gen(function* () {
    const expectedAttentionFactId = `att_${sha256Hex(
      JSON.stringify({
        version: 1,
        executionId: exec.executionId,
        logicalActionId,
        messageId,
      }),
    )}`;
    const prior = yield* deps.tx.transact(
      replayAttention.findDeliverReplayFailure(expectedAttentionFactId),
    );
    if (Option.isSome(prior)) {
      const f = prior.value;
      if (
        f.attentionFactId !== expectedAttentionFactId ||
        f.projectId !== exec.projectId ||
        f.executionId !== exec.executionId ||
        f.targetWorkspaceId !== exec.workspaceId ||
        f.logicalActionId !== logicalActionId ||
        f.messageId !== messageId
      ) {
        return yield* Effect.fail(
          deliverFailure(
            "stored Deliver replay failure has conflicting identity",
          ),
        );
      }
      return yield* Effect.fail<AgentActionError>({
        _tag: "AgentActionRecoveryBlocked",
        executionId: exec.executionId,
        logicalActionId,
      });
    }
    const sender = yield* deps.tx.transact(
      deps.workspaces.findById(exec.workspaceId),
    );
    const deliverable = yield* deps.tx.transact(
      deps.deliverables.findById(deliverableId),
    );
    let deliverableSourceIsExact = false;
    if (Option.isSome(deliverable)) {
      const sourceWork = yield* deps.tx.transact(
        deps.works.findById(deliverable.value.sourceWorkId),
      );
      deliverableSourceIsExact =
        Option.isSome(sourceWork) &&
        sourceWork.value.projectId === exec.projectId &&
        sourceWork.value.workspaceId === exec.workspaceId;
    }
    const expectedRecipientWorkspaceId: WorkspaceId | null =
      Option.isSome(sender) &&
      sender.value.projectId === exec.projectId &&
      sender.value.parentWorkspaceId !== null
        ? sender.value.parentWorkspaceId
        : null;
    return { deliverableSourceIsExact, expectedRecipientWorkspaceId };
  });

export const deliverMessageGatewayHandler = (
  dependencies: DeliverActionDependencies,
): AgentActionHandler => ({
  action: "Deliver",
  handle: ({ action, invocation, execution, context, logicalActionId }) =>
    Effect.gen(function* () {
      if (action._tag !== "Deliver") {
        return yield* Effect.fail(
          actionOperationalFailure("Deliver.dispatch")(
            "Deliver handler received a different AgentAction",
          ),
        );
      }
      const occurrence = `${invocation.providerTurnId}:${invocation.outputPosition}`;
      const commandId = generationScopedCommandId(
        "deliver-command",
        occurrence,
        context,
      );
      const messageId = parse(MessageIdSchema)(
        `msg_${newUuid7("deliver-message", occurrence)}`,
      );
      const replayAttention = dependencies.replayAttention;
      if (logicalActionId === undefined || replayAttention === undefined) {
        return yield* Effect.fail(
          deliverFailure(
            "Deliver replay failure identity and store are required",
          ),
        );
      }
      const { deliverableSourceIsExact, expectedRecipientWorkspaceId } =
        yield* prepareDeliverContext(
          dependencies,
          replayAttention,
          execution,
          logicalActionId,
          messageId,
          action.deliverableId,
        );
      const block = (
        failureCode: DeliverReplayFailureCode,
        causedByCommandId?: CommandIdType,
      ) =>
        recordDeliverReplayBlocked(
          dependencies,
          replayAttention,
          execution,
          logicalActionId,
          messageId,
          failureCode,
          causedByCommandId,
        );
      const effects = yield* readDeliverEffects(
        dependencies,
        execution,
        messageId,
        expectedRecipientWorkspaceId,
      );
      const hasEffect =
        Option.isSome(effects.message) ||
        Option.isSome(effects.inbox) ||
        effects.events.length > 0;
      const messageRecord = Option.isSome(effects.message)
        ? effects.message.value
        : undefined;
      const exactRecord =
        messageRecord !== undefined &&
        expectedRecipientWorkspaceId !== null &&
        messageRecord.messageId === messageId &&
        messageRecord.senderWorkspaceId === execution.workspaceId &&
        messageRecord.sentAt !== "" &&
        exactDeliverMessage(messageRecord.message, {
          recipientWorkspaceId: expectedRecipientWorkspaceId,
          bodyRef: action.summary,
        });
      const inboxMatchesIfPresent = (admittedAt: string) =>
        Option.isNone(effects.inbox) ||
        (effects.inbox.value.recipientWorkspaceId ===
          expectedRecipientWorkspaceId &&
          effects.inbox.value.entryKey === messageEntryKey(messageId) &&
          effects.inbox.value.kind === "Message" &&
          effects.inbox.value.summary ===
            `Deliver ${action.deliverableId} from ${execution.workspaceId}` &&
          effects.inbox.value.correlationId === undefined &&
          effects.inbox.value.admittedAt === admittedAt);
      const eventMatches = (cause: CommandIdType) => {
        if (effects.events.length !== 1 || !exactRecord) return false;
        const event = effects.events[0];
        return (
          event !== undefined &&
          event.projectId === execution.projectId &&
          event.aggregateRef === messageId &&
          event.eventType === "MessageSent" &&
          event.eventVersion === 1 &&
          event.causedByCommandId === cause &&
          messageRecord !== undefined &&
          event.occurredAt === messageRecord.sentAt &&
          exactObject(event.payload, {
            messageId,
            kind: "Deliver",
            sender: execution.workspaceId,
            recipient: expectedRecipientWorkspaceId,
            deliverableId: action.deliverableId,
            correlationId: null,
            causationId: null,
          })
        );
      };
      const recoverableContext =
        context._tag === "ExecutionOrigin" ? context : undefined;
      const scanned = yield* scanDeliverCommandReceipts(
        dependencies,
        execution,
        action,
        messageId,
        occurrence,
        commandId,
        context,
        block,
      );
      let chosenCommandId = scanned.chosenCommandId;
      if (scanned.committedReceipt !== undefined) {
        const result = scanned.committedReceipt.resolution.result;
        if (
          expectedRecipientWorkspaceId === null ||
          result.messageId !== messageId ||
          result.deliverableId !== action.deliverableId ||
          result.senderWorkspaceId !== execution.workspaceId ||
          result.recipientWorkspaceId !== expectedRecipientWorkspaceId ||
          result.admitted !== true ||
          !exactRecord ||
          !deliverableSourceIsExact ||
          !eventMatches(chosenCommandId) ||
          !inboxMatchesIfPresent(effects.events[0]?.occurredAt ?? "")
        ) {
          return yield* block("PriorReceiptResultMismatch", chosenCommandId);
        }
        return deliverObservation(
          `DeliverableDelivered(${action.deliverableId}, ${expectedRecipientWorkspaceId})`,
        );
      }
      if (scanned.rejectedReceipt !== undefined) {
        if (hasEffect) {
          return yield* block("PriorReceiptEffectConflict", chosenCommandId);
        }
        return deliverObservation(
          `DeliverMessage rejected: ${JSON.stringify(scanned.rejectedReceipt.resolution)}`,
        );
      }
      if (scanned.fencingRejectedCommandId !== undefined && hasEffect) {
        return yield* block(
          "RejectedReceiptEffectConflict",
          scanned.fencingRejectedCommandId,
        );
      }
      if (scanned.retryableCommandId !== undefined && hasEffect) {
        return yield* block(
          "PriorReceiptEffectConflict",
          scanned.retryableCommandId,
        );
      }
      if (
        hasEffect &&
        recoverableContext !== undefined &&
        recoverableContext.fencingGeneration > 0
      ) {
        return yield* block("PriorReceiptEffectConflict");
      }
      if (hasEffect) {
        return yield* resolveLegacyDeliverOutcome(
          action.deliverableId,
          occurrence,
          expectedRecipientWorkspaceId,
          Option.isSome(effects.inbox),
          Option.isSome(effects.message),
          effects.events.length,
          effects.events[0]?.occurredAt ?? "",
          exactRecord,
          deliverableSourceIsExact,
          eventMatches,
          inboxMatchesIfPresent,
          block,
        );
      }
      if (scanned.retryableCommandId !== undefined) {
        chosenCommandId = scanned.retryableCommandId;
      }
      const plan = deliverMessagePlan({
        messageId,
        commandId: chosenCommandId,
        projectId: execution.projectId,
        senderWorkspaceId: execution.workspaceId,
        deliverableId: action.deliverableId,
        bodyRef: action.summary,
        principal: context.principal,
        actor: context.principal as never,
      });
      const receipt = yield* dependencies.gateway.execute<
        import("@arbor/application").DeliverMessagePayload,
        DeliverMessageResult
      >(
        {
          commandType: "DeliverMessage",
          commandId: chosenCommandId,
          projectId: execution.projectId,
          actor: context.principal as never,
          issuedAt: yield* dependencies.clock.now(),
          payload: plan.payload,
        },
        context,
        plan.authority,
      );
      if (receipt.resolution._tag !== "Committed") {
        const reason =
          receipt.resolution._tag === "TerminalRejected"
            ? JSON.stringify(receipt.resolution.error)
            : "operational DeliverMessage failure";
        return deliverObservation(`DeliverMessage rejected: ${reason}`);
      }
      return deliverObservation(
        `DeliverableDelivered(${action.deliverableId}, ${receipt.resolution.result.recipientWorkspaceId})`,
      );
    }).pipe(Effect.mapError(actionOperationalFailure("Deliver"))),
});

/** Historical direct-write handler retained only so the pending AH10
 * regression fixture can continue to reproduce the pre-Gateway bypass. The
 * production action registry below uses deliverMessageGatewayHandler. */
export const deliverHandler = (
  dependencies: Omit<DeliverActionDependencies, "gateway">,
): AgentActionHandler => ({
  action: "Deliver",
  handle: ({ action, invocation, execution, context }) =>
    Effect.gen(function* () {
      if (action._tag !== "Deliver") {
        return yield* Effect.fail(
          actionOperationalFailure("Deliver.dispatch")(
            "Deliver handler received a different AgentAction",
          ),
        );
      }
      const occurrence = `${invocation.providerTurnId}:${invocation.outputPosition}`;
      const commandId = parse(CommandId)(
        `cmd_${newUuid7("deliver-command", occurrence)}`,
      );
      const messageId = parse(MessageIdSchema)(
        `msg_${newUuid7("deliver-message", occurrence)}`,
      );
      const submission = yield* dependencies.tx.transact(
        submitDeliver(
          {
            senderWorkspaceId: execution.workspaceId,
            deliverableId: action.deliverableId,
            bodyRef: action.summary,
            commandId,
            messageId,
            projectId: execution.projectId,
            actor: context.principal as never,
            principal: context.principal,
          },
          {
            ...dependencies,
            sendMessage: makeSendMessageHandler(dependencies),
          },
        ).pipe(Effect.provideService(IdGenerator, dependencies.ids)),
      );
      if (submission._tag === "Rejected") {
        return yield* Effect.fail(
          actionError(
            JSON.stringify(submission.rejection),
            "action/canonical-rejected",
            "RetryWithChangedInput",
          ),
        );
      }
      return deliverObservation(
        `DeliverableDelivered(${action.deliverableId}, ${submission.outcome.recipientWorkspaceId})`,
      );
    }).pipe(Effect.mapError(actionOperationalFailure("Deliver"))),
});

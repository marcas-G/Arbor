import {
  classifyWorkspaceRun,
  InputPromotionService,
  isWorkInitiationToolName,
} from "@arbor/application";
import type {
  AgentExecutionState,
  Execution,
  ExecutionSettlement,
  WakeReason,
} from "@arbor/domain";
import {
  executionEpisode,
  resolveInboxEnvelopeKind,
  turnBudgetHandoffSettlement,
} from "@arbor/domain";
import {
  type AgentLoopStepFence,
  AgentLoopStepStore,
  Clock,
  ConversationCheckpointStore,
  DecisionRequestStore,
  type ExecutionActivity,
  type ExecutionDriveOutcome,
  type ExecutionDriverError,
  ExecutionDriverPort,
  InboxProjectionStore,
  type PortableOperationKind,
  type ProviderCancellationSignal,
  ProviderTurnStore,
  RecoveryEvidenceStore,
  type RuntimeSafetyGateService,
  type RuntimeSafetyObservation,
  SessionRepository,
  ToolInvocationStore,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { foldAgentLoopActionPhaseError } from "./agent-loop-actions/errors.js";
import type {
  ActionFinishedProgressEvent,
  ReconciliationEscalationRecorderError,
} from "./agent-loop-actions/types.js";
import { executeAgentLoopActions } from "./agent-loop-actions.js";
import { recoverAgentLoopFrontier } from "./agent-loop-driver/recovery.js";
import { MAX_TURNS } from "./agent-loop-policy.js";
import { completeAgentLoopStep } from "./agent-loop-step-completion.js";
import {
  type ControlToolRegistryService,
  type ExecutableInvocationHandler,
  makeControlToolRegistry,
} from "./control.js";
import type { ControlActionAuthorizerService } from "./control-authorization.js";
import { foldAgentLoopStepCompletionError } from "./decision/errors.js";
import { toExecutionDriverError } from "./execution-driver-failure.js";
import { ModelDecisionService } from "./model-decision-service.js";
import type { AgentLoopQualificationProbe } from "./qualification-probe.js";
import { selectPendingInputPromotions } from "./safe-input-drain.js";
import { providerTurnSafetyFingerprint } from "./safety-identity.js";
import { settlementProposal } from "./settlement-proposal.js";

export {
  type AgentLoopStepCursor,
  isAgentLoopStepManifestBound,
  isPreparedStepAwaitingInitialManifest,
  selectInitialAgentLoopStepCursor,
} from "./agent-loop-driver/cursor.js";

export interface AgentLoopDriverOptions {
  /** The typed control-tool registry. Composition supplies the live registry;
   * the default keeps Wait available for focused runtime tests. */
  readonly controlRegistry?: ControlToolRegistryService;
  readonly controlAuthorizer?: ControlActionAuthorizerService;
  readonly executableInvocationHandler?: ExecutableInvocationHandler;
  readonly onActionFinished?:
    | ((event: ActionFinishedProgressEvent) => void)
    | undefined;
  readonly onExecutionSettled?:
    | ((event: {
        readonly execution: Execution;
        readonly settlement: ExecutionSettlement;
      }) => void | Promise<void>)
    | undefined;
  /** P9 durable recovery escalation for unknown external effects. */
  readonly recordReconciliationEscalation?: (input: {
    readonly execution: Execution;
    readonly fence: AgentLoopStepFence;
    readonly principal: import("@arbor/domain").Principal;
    readonly invocationRefs: ReadonlyArray<string>;
  }) => Effect.Effect<void, ReconciliationEscalationRecorderError>;
  readonly qualificationProbe?: AgentLoopQualificationProbe;
  /** Optional turn budget override (defaults to `MAX_TURNS`). */
  readonly maxTurns?: number;
}
export const AgentLoopDriverLive = (
  options: AgentLoopDriverOptions = {},
): Layer.Layer<
  ExecutionDriverPort,
  never,
  | ModelDecisionService
  | SessionRepository
  | TransactionPort
  | InboxProjectionStore
  | InputPromotionService
  | ConversationCheckpointStore
  | DecisionRequestStore
  | ToolInvocationStore
  | RecoveryEvidenceStore
  | Clock
> =>
  Layer.effect(
    ExecutionDriverPort,
    Effect.gen(function* () {
      const modelDecisionService = yield* ModelDecisionService;
      const sessions = yield* SessionRepository;
      // E06 normalization (object 1, batch two): every service the
      // production composition always provides becomes a typed Layer
      // requirement. Only AgentLoopStepStore/ProviderTurnStore keep their
      // optionality — their absence carries schema-migration gating that
      // must stay fail-closed rather than become a type-level demand.
      const conversationCheckpointStore = yield* ConversationCheckpointStore;
      // E06 normalization (architecture-evolution object 1, first seam):
      // inbox draining is production-required — the composition root
      // always provides both services — and a missing pair previously
      // silently disabled workspace input promotion. They are now typed
      // requirements of the driver Layer.
      const inbox = yield* InboxProjectionStore;
      const inputPromotion = yield* InputPromotionService;
      const tx = yield* TransactionPort;
      const invocationStore = yield* ToolInvocationStore;
      const p39Recovery = yield* RecoveryEvidenceStore;
      const loopStepStoreOption =
        yield* Effect.serviceOption(AgentLoopStepStore);
      const providerTurnStoreOption =
        yield* Effect.serviceOption(ProviderTurnStore);
      const configuredLoopSteps = Option.isSome(loopStepStoreOption)
        ? loopStepStoreOption.value
        : undefined;
      const providerTurns = Option.isSome(providerTurnStoreOption)
        ? providerTurnStoreOption.value
        : undefined;
      const decisionRequests = yield* DecisionRequestStore;
      const clock = yield* Clock;
      const controlRegistry =
        options.controlRegistry ?? makeControlToolRegistry();
      const failure = toExecutionDriverError;

      const drive = (input: {
        readonly execution: Execution;
        readonly agentExecutionState: AgentExecutionState;
        readonly wakeReason: WakeReason;
        readonly context: import("@arbor/domain").CommandSubmissionContext;
        readonly safetyGate: RuntimeSafetyGateService;
        readonly cancellationSignal?: ProviderCancellationSignal;
      }): Effect.Effect<ExecutionDriveOutcome, ExecutionDriverError> =>
        Effect.gen(function* () {
          const commitSettlementProposal = (
            settlement: ExecutionSettlement,
          ) => {
            try {
              void Promise.resolve(
                options.onExecutionSettled?.({
                  execution: input.execution,
                  settlement,
                }),
              ).catch(() => undefined);
            } catch {
              // Best-effort presentation/hook callback must never affect settlement.
            }
            return settlementProposal(settlement).settlement;
          };
          if (
            input.execution.binding._tag === "WorkspaceExecution" &&
            executionEpisode(input.execution) === undefined
          ) {
            return {
              _tag: "Failed",
              failure: {
                _tag: "ExecutionFailure",
                reason: "legacy ambiguous Workspace execution cannot be driven",
              },
            } as const;
          }
          const loopSteps =
            configuredLoopSteps !== undefined &&
            (yield* tx
              .transact(configuredLoopSteps.isAvailable())
              .pipe(Effect.mapError(failure)))
              ? configuredLoopSteps
              : undefined;
          const frontier = yield* recoverAgentLoopFrontier(
            input,
            loopSteps,
            providerTurns,
            invocationStore,
            p39Recovery,
            conversationCheckpointStore,
            decisionRequests,
            sessions,
            tx,
            failure,
            options,
          );
          if (frontier._tag === "Terminal") return frontier.outcome;
          const {
            firstLogicalStepNo,
            firstRepairAttempt,
            exactNotAdmittedRecovery,
          } = frontier;
          // P12 `08` §7: the driver reports the D1/D3/D4/D5/D6 observation
          // signals at the ProviderTurn / ToolInvocation / Specialist
          // boundaries. The gate never reads durable state (R = never).
          const now = clock.now;
          const leaseGeneration =
            input.context._tag === "ExecutionOrigin"
              ? input.context.fencingGeneration
              : undefined;
          const loopStepFence: AgentLoopStepFence | undefined =
            input.context._tag === "ExecutionOrigin" &&
            input.context.workerId !== undefined &&
            input.context.workerIncarnationId !== undefined
              ? {
                  executionId: input.execution.executionId,
                  workerId: input.context.workerId,
                  workerIncarnationId: input.context.workerIncarnationId,
                  fencingGeneration: input.context.fencingGeneration,
                }
              : undefined;
          const admit = (
            activity: ExecutionActivity,
            observation: RuntimeSafetyObservation,
          ): Effect.Effect<"Continue" | "Stop"> =>
            input.safetyGate.admitActivity(
              input.execution.executionId,
              activity,
              observation,
            );
          let progressedSinceBoundary = false;
          let mutatedSinceBoundary = false;
          const admitProviderTurn = (
            operationKind: PortableOperationKind,
            compiledRequestHash: string,
          ) =>
            Effect.gen(function* () {
              const activity: ExecutionActivity = {
                _tag: "ProviderTurn",
                fingerprint: providerTurnSafetyFingerprint(
                  operationKind,
                  compiledRequestHash,
                ),
              };
              const decision = yield* admit(activity, {
                retryCount: 0,
                chainDepth: 0,
                durableProgress: progressedSinceBoundary,
                mutatingProgress: mutatedSinceBoundary,
                ...(leaseGeneration !== undefined
                  ? { inFlight: "begin" as const, leaseGeneration }
                  : {}),
                observedAt: yield* now(),
              });
              if (decision === "Continue") {
                progressedSinceBoundary = false;
                mutatedSinceBoundary = false;
              }
              return { activity, decision } as const;
            });
          const completeProviderTurn = (
            activity: ExecutionActivity,
            attemptNo?: number,
          ) =>
            Effect.gen(function* () {
              if (
                leaseGeneration === undefined &&
                (attemptNo === undefined || attemptNo === 0)
              ) {
                return "Continue" as const;
              }
              return yield* admit(activity, {
                ...(attemptNo === undefined ? {} : { retryCount: attemptNo }),
                inFlight: "end",
                ...(leaseGeneration !== undefined ? { leaseGeneration } : {}),
                observedAt: yield* now(),
              });
            });

          const boundModelDecision = yield* modelDecisionService.forExecution({
            execution: input.execution,
            agentExecutionState: input.agentExecutionState,
            context: input.context,
            ...(loopSteps === undefined ? {} : { loopSteps }),
            ...(loopStepFence === undefined ? {} : { loopStepFence }),
            ...(providerTurns === undefined ? {} : { providerTurns }),
            ...(input.cancellationSignal === undefined
              ? {}
              : { cancellationSignal: input.cancellationSignal }),
            admitProviderTurn,
            completeProviderTurn,
            now,
          });
          const currentControlBasis = boundModelDecision.currentControlBasis;

          const maxTurns = options.maxTurns ?? MAX_TURNS;
          let promotedOpenWork = false;
          const deferredDeliverEntryKeys = new Set<string>();
          let handledDeliveryAction = false;
          const isInboxEpisodeRun =
            executionEpisode(input.execution)?._tag === "InboxEpisode";
          const deliveryHandlingTools = new Set([
            "review_delivery",
            "accept_result",
            "merge_child",
            "guide_child",
            "cancel_child_work",
          ]);
          const consumeDeferredDeliverEntries = () =>
            Effect.gen(function* () {
              if (deferredDeliverEntryKeys.size === 0) return;
              const keys = [...deferredDeliverEntryKeys];
              yield* tx
                .transact(
                  Effect.forEach(
                    keys,
                    (entryKey) =>
                      inbox.markConsumed(input.execution.workspaceId, entryKey),
                    { discard: true },
                  ),
                )
                .pipe(Effect.mapError(failure));
              deferredDeliverEntryKeys.clear();
            });
          const repeatedActionCounts = new Map<string, number>();
          let pendingRepeatWarning:
            | { readonly actionName: string; readonly count: number }
            | undefined;

          for (
            let turn = firstLogicalStepNo, repairAttempt = firstRepairAttempt;
            turn < maxTurns;
            turn += 1, repairAttempt = 0
          ) {
            // Only WorkspaceExecution sessions (WorkspacePrimary) own Workspace
            // Inbox promotion; ExecutionBoundAgentBinding runs (e.g.
            // IndependentVerifier) use isolated ephemeral sessions and must never
            // consume Workspace Inbox entries.
            if (
              loopStepFence !== undefined &&
              input.execution.binding._tag === "WorkspaceExecution"
            ) {
              const pending = yield* tx
                .transact(inbox.listUnconsumed(input.execution.workspaceId))
                .pipe(Effect.mapError(failure));
              const workspaceInputExecution =
                input.execution.binding._tag === "WorkspaceExecution" &&
                (executionEpisode(input.execution)?._tag === "WorkEpisode" ||
                  executionEpisode(input.execution)?._tag === "InboxEpisode");
              // Child PASS notifications are addressed to the owning Parent
              // Workspace. They are consumable by a WorkEpisode or the
              // InboxEpisode admitted for that Workspace, both of which expose
              // the placement/accept_result control surface. A
              // RootConversation must not consume them before a workspace
              // execution is admitted; doing so loses the ready result from
              // the Work's durable frontier.
              const eligiblePending = workspaceInputExecution
                ? pending
                : pending.filter(
                    (entry) => resolveInboxEnvelopeKind(entry) !== "Deliver",
                  );
              for (const selected of selectPendingInputPromotions(
                eligiblePending,
                {
                  freshDrain: turn === 0,
                },
              )) {
                if (deferredDeliverEntryKeys.has(selected.entry.entryKey)) {
                  continue;
                }
                const deferConsume =
                  isInboxEpisodeRun &&
                  resolveInboxEnvelopeKind(selected.entry) === "Deliver";
                yield* inputPromotion
                  .promoteInbox({
                    workspaceId: input.execution.workspaceId,
                    entryKey: selected.entry.entryKey,
                    targetSessionId: input.execution.sessionId,
                    delivery: selected.delivery,
                    fence: loopStepFence,
                    ...(deferConsume ? { deferConsume: true } : {}),
                  })
                  .pipe(Effect.mapError(failure));
                if (deferConsume) {
                  deferredDeliverEntryKeys.add(selected.entry.entryKey);
                }
              }
            }
            const modelDecision = yield* boundModelDecision.decide({
              turn,
              repairAttempt,
              maxTurns,
              ...(pendingRepeatWarning !== undefined
                ? { repeatedActionWarning: pendingRepeatWarning }
                : {}),
              ...(exactNotAdmittedRecovery !== undefined &&
              exactNotAdmittedRecovery.logicalStepNo === turn &&
              exactNotAdmittedRecovery.repairAttempt === repairAttempt
                ? {
                    resumeExactActionStepIdentity: exactNotAdmittedRecovery,
                  }
                : {}),
            });
            if (modelDecision._tag === "Settle") {
              return commitSettlementProposal(modelDecision.settlement);
            }
            if (modelDecision._tag === "SubmittedDecisionBindingMismatch") {
              return modelDecision;
            }
            if (modelDecision._tag === "RecoveryBlocked") {
              return { _tag: "RecoveryBlocked" } as const;
            }
            const preparedTurn = modelDecision.turn;
            const decodedOutput = modelDecision.output;
            let currentLoopStep = modelDecision.loopStep;
            const actionProgression = yield* executeAgentLoopActions({
              input,
              preparedTurn,
              decodedOutput,
              turn,
              maxTurns,
              ...(currentLoopStep === undefined ? {} : { currentLoopStep }),
              ...(loopSteps === undefined ? {} : { loopSteps }),
              ...(providerTurns === undefined ? {} : { providerTurns }),
              inboxSequence: inbox,
              ...(loopStepFence === undefined ? {} : { loopStepFence }),
              tx,
              sessions,
              controlRegistry,
              ...(options.controlAuthorizer === undefined
                ? {}
                : { controlAuthorizer: options.controlAuthorizer }),
              ...(options.executableInvocationHandler === undefined
                ? {}
                : {
                    executableInvocationHandler:
                      options.executableInvocationHandler,
                  }),
              ...(options.onActionFinished === undefined
                ? {}
                : { onActionFinished: options.onActionFinished }),
              ...(exactNotAdmittedRecovery === undefined ||
              exactNotAdmittedRecovery.logicalStepNo !== turn ||
              exactNotAdmittedRecovery.repairAttempt !== repairAttempt
                ? {}
                : {
                    recoverExactNotAdmittedAction: exactNotAdmittedRecovery,
                  }),
              ...(options.recordReconciliationEscalation === undefined
                ? {}
                : {
                    recordReconciliationEscalation:
                      options.recordReconciliationEscalation,
                  }),
              currentControlBasis,
              admit,
              failure,
              now,
              ...(options.qualificationProbe === undefined
                ? {}
                : { qualificationProbe: options.qualificationProbe }),
            }).pipe(Effect.mapError(foldAgentLoopActionPhaseError));
            if (actionProgression._tag === "Settle") {
              return commitSettlementProposal(actionProgression.settlement);
            }
            if (actionProgression._tag === "SandboxProviderUnavailable") {
              return actionProgression;
            }
            if (
              actionProgression._tag === "SandboxPolicyRequiredInterruption"
            ) {
              return actionProgression;
            }
            if (actionProgression._tag === "DecisionStale") {
              continue;
            }
            if (actionProgression._tag === "RecoveryBlocked") {
              return { _tag: "RecoveryBlocked" };
            }
            if (actionProgression._tag === "ApprovalRequired") {
              return actionProgression;
            }
            currentLoopStep = actionProgression.loopStep;
            if (
              actionProgression.durableProgress &&
              actionProgression.mutatingProgress
            ) {
              repeatedActionCounts.clear();
              pendingRepeatWarning = undefined;
            } else {
              let nextWarning:
                | { readonly actionName: string; readonly count: number }
                | undefined;
              for (const inv of decodedOutput.toolInvocations) {
                const key = `${inv.toolName}:${inv.argumentsJson}`;
                const nextCount = (repeatedActionCounts.get(key) ?? 0) + 1;
                repeatedActionCounts.set(key, nextCount);
                if (nextCount >= 2) {
                  nextWarning = { actionName: inv.toolName, count: nextCount };
                }
              }
              pendingRepeatWarning = nextWarning;
            }
            progressedSinceBoundary =
              progressedSinceBoundary || actionProgression.durableProgress;
            mutatedSinceBoundary =
              mutatedSinceBoundary || actionProgression.mutatingProgress;
            if (
              actionProgression.durableProgress &&
              decodedOutput.toolInvocations.some((invocation) =>
                isWorkInitiationToolName(invocation.toolName),
              )
            ) {
              promotedOpenWork = true;
            }
            if (
              actionProgression.durableProgress &&
              decodedOutput.toolInvocations.some((invocation) =>
                deliveryHandlingTools.has(invocation.toolName),
              )
            ) {
              handledDeliveryAction = true;
              yield* consumeDeferredDeliverEntries();
            }
            const observations = actionProgression.observations;
            const turnPurpose = preparedTurn.manifest.turnProfile?.purpose;
            const finalization = yield* completeAgentLoopStep({
              input,
              decodedOutput,
              observations,
              conversation: modelDecision.conversation === true,
              ...(modelDecision.effectivePermissionMode === undefined
                ? {}
                : {
                    effectivePermissionMode:
                      modelDecision.effectivePermissionMode,
                  }),
              ...(turnPurpose === undefined ? {} : { turnPurpose }),
              ...(promotedOpenWork ? { hasActiveOpenWork: true } : {}),
              ...(progressedSinceBoundary ? { hasToolProgress: true } : {}),
              ...(isInboxEpisodeRun &&
              deferredDeliverEntryKeys.size > 0 &&
              !handledDeliveryAction
                ? { deliverInboxPending: true }
                : {}),
              turn,
              maxTurns,
              ...(currentLoopStep === undefined ? {} : { currentLoopStep }),
              ...(loopSteps === undefined ? {} : { loopSteps }),
              ...(loopStepFence === undefined ? {} : { loopStepFence }),
              tx,
              sessions,
              now,
              ...(options.qualificationProbe === undefined
                ? {}
                : { qualificationProbe: options.qualificationProbe }),
            }).pipe(Effect.mapError(foldAgentLoopStepCompletionError));
            if (finalization._tag === "Settle") {
              yield* consumeDeferredDeliverEntries();
              return commitSettlementProposal(finalization.settlement);
            }
          }
          if (
            classifyWorkspaceRun({
              execution: input.execution,
              ...(promotedOpenWork ? { hasActiveOpenWork: true } : {}),
              ...(progressedSinceBoundary ? { hasToolProgress: true } : {}),
            }).handoffOnTurnBudgetExhausted
          ) {
            return commitSettlementProposal(turnBudgetHandoffSettlement());
          }
          return {
            _tag: "Failed",
            failure: { _tag: "ExecutionFailure", reason: "max turns reached" },
          };
        });

      return ExecutionDriverPort.of({ drive });
    }),
  );

export { Option };

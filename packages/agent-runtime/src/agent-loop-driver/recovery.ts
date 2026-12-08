import { type Execution, executionEpisode } from "@arbor/domain";
import type {
  AgentLoopStepRecord,
  AgentLoopStepStoreService,
  ConversationCheckpointStoreService,
  DecisionRequestStoreService,
  ExecutionDriverError,
  ProviderTurnStoreService,
  RecoveryEvidenceStoreService,
  SessionRepositoryService,
  ToolInvocationStoreService,
  TransactionPortService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { submittedDecisionManifestMismatchOutcome } from "../agent-loop-step-recovery.js";
import { classifySubmittedDecisionBindingFailure } from "../model-decision.js";
import type { AgentLoopQualificationProbe } from "../qualification-probe.js";
import {
  isAgentLoopStepManifestBound,
  isPreparedStepAwaitingInitialManifest,
  selectInitialAgentLoopStepCursor,
} from "./cursor.js";
import { verifyOverflowReplacementChain } from "./recovery-overflow.js";

type ExactNotAdmittedRecovery = {
  readonly executionId: Execution["executionId"];
  readonly logicalStepNo: number;
  readonly repairAttempt: number;
  readonly providerTurnId: string;
  readonly logicalActionId: string;
  readonly actionIndex: number;
  readonly callRef: string;
};

const findExactNotAdmittedRecovery = (params: {
  readonly execution: Execution;
  readonly persistedSteps: ReadonlyArray<AgentLoopStepRecord>;
  readonly loopSteps: AgentLoopStepStoreService;
  readonly invocationStore: ToolInvocationStoreService;
  readonly p39Recovery: RecoveryEvidenceStoreService;
  readonly tx: TransactionPortService;
  readonly failure: (cause: unknown) => ExecutionDriverError;
}) =>
  Effect.gen(function* () {
    const {
      execution,
      persistedSteps,
      loopSteps,
      invocationStore,
      p39Recovery,
      tx,
      failure,
    } = params;
    const unsettled = yield* tx
      .transact(invocationStore.findUnsettled(execution.executionId))
      .pipe(Effect.mapError(failure));
    const candidates: ExactNotAdmittedRecovery[] = [];
    for (const invocation of unsettled) {
      if (
        invocation.effectAdmissionState !== "NotAdmitted" ||
        invocation.settledAt !== null ||
        invocation.settlement !== null
      ) {
        continue;
      }
      const bindingOption = yield* tx
        .transact(p39Recovery.findBinding(invocation.invocationId))
        .pipe(Effect.mapError(failure));
      if (Option.isNone(bindingOption)) {
        continue;
      }
      const binding = bindingOption.value.value;
      const source = persistedSteps.find(
        (step) =>
          step.identity.logicalStepNo === binding.logicalStepNo &&
          step.identity.repairAttempt === binding.repairAttempt &&
          step.providerTurnId === binding.providerTurnId,
      );
      if (
        binding.executionId !== execution.executionId ||
        binding.invocationId !== invocation.invocationId ||
        source === undefined ||
        (source.state !== "NextStepReady" &&
          source.state !== "ActionsInProgress") ||
        (source.state === "NextStepReady" && source.successor === undefined)
      ) {
        continue;
      }
      const actions = yield* tx
        .transact(loopSteps.listActions(source.identity))
        .pipe(Effect.mapError(failure));
      const action = actions.find(
        (candidate) =>
          candidate.actionIndex === binding.actionIndex &&
          candidate.logicalActionId === binding.logicalActionId &&
          candidate.callRef === binding.callRef,
      );
      if (
        (action?.state !== "Applied" && action?.state !== "Pending") ||
        action.routeKind !== "Executable" ||
        action.actionKind !== binding.toolName
      ) {
        continue;
      }
      candidates.push({
        executionId: execution.executionId,
        logicalStepNo: binding.logicalStepNo,
        repairAttempt: binding.repairAttempt,
        providerTurnId: binding.providerTurnId,
        logicalActionId: binding.logicalActionId,
        actionIndex: binding.actionIndex,
        callRef: binding.callRef,
      });
    }
    if (candidates.length > 1) {
      return { _tag: "Blocked" as const };
    }
    return { _tag: "Selected" as const, recovery: candidates[0] };
  });

const checkSubmittedDecisionBindingMismatch = (params: {
  readonly execution: Execution;
  readonly current: AgentLoopStepRecord;
  readonly priorManifest: {
    readonly manifestId: string;
    readonly manifestJson: string;
    readonly portableRequestJson: string;
  } | null;
  readonly decisionId: Extract<
    ReturnType<typeof executionEpisode>,
    { readonly _tag: "DecisionEpisode" }
  >["decisionId"];
  readonly episode: Extract<
    NonNullable<ReturnType<typeof executionEpisode>>,
    { readonly _tag: "DecisionEpisode" }
  >;
  readonly loopSteps: AgentLoopStepStoreService;
  readonly providerTurns: ProviderTurnStoreService;
  readonly decisionRequests: DecisionRequestStoreService;
  readonly tx: TransactionPortService;
  readonly failure: (cause: unknown) => ExecutionDriverError;
}) =>
  Effect.gen(function* () {
    const {
      execution,
      current,
      priorManifest,
      decisionId,
      episode,
      loopSteps,
      providerTurns,
      decisionRequests,
      tx,
      failure,
    } = params;
    const [request, actions, settledResult] = yield* Effect.all(
      [
        tx.transact(decisionRequests.findById(decisionId)),
        tx.transact(loopSteps.listActions(current.identity)),
        tx.transact(providerTurns.findSettledResult(current.providerTurnId)),
      ],
      { concurrency: 1 },
    ).pipe(Effect.mapError(failure));
    const pendingAction = actions.find(
      (action) =>
        action.actionIndex === current.nextActionIndex &&
        action.routeKind === "Control" &&
        action.actionKind === "select_current_work" &&
        action.state === "Pending",
    );
    if (Option.isSome(request) && settledResult?._tag === "SettledSuccess") {
      const failureCode = classifySubmittedDecisionBindingFailure({
        executionWorkspaceId: String(execution.workspaceId),
        episode,
        request: request.value,
        workspace: undefined,
        step: current,
        pendingAction,
        providerTurnId: String(current.providerTurnId),
        providerResult: {
          _tag: "SettledSuccess",
          manifestId: String(settledResult.manifestId),
        },
      });
      return submittedDecisionManifestMismatchOutcome({
        decisionEpisode: true,
        failureCode,
        step: current,
        executionId: String(execution.executionId),
        sessionId: String(execution.sessionId),
        manifest: priorManifest,
        settledManifestId: String(settledResult.manifestId),
        logicalActionId: pendingAction?.logicalActionId,
      });
    }
    return undefined;
  });

/** Select the exact durable cursor and validate its manifest before model or action replay. */
export const recoverAgentLoopFrontier = (
  input: { readonly execution: Execution },
  loopSteps: AgentLoopStepStoreService | undefined,
  providerTurns: ProviderTurnStoreService | undefined,
  invocationStore: ToolInvocationStoreService,
  p39Recovery: RecoveryEvidenceStoreService,
  conversationCheckpointStore: ConversationCheckpointStoreService,
  decisionRequests: DecisionRequestStoreService,
  sessions: SessionRepositoryService,
  tx: TransactionPortService,
  failure: (cause: unknown) => ExecutionDriverError,
  options: { readonly qualificationProbe?: AgentLoopQualificationProbe },
) =>
  Effect.gen(function* () {
    // Resume from the latest durable P9 cursor, not turn zero. Without
    // this, a restart after a completed earlier step can re-open its
    // old executable output and repair later unresolved ToolCalls as
    // interrupted, even though a successor step is already persisted.
    let firstLogicalStepNo = 0;
    let firstRepairAttempt = 0;
    let exactNotAdmittedRecovery: ExactNotAdmittedRecovery | undefined;
    if (loopSteps !== undefined) {
      const persistedSteps = yield* tx
        .transact(loopSteps.listByExecution(input.execution.executionId))
        .pipe(Effect.mapError(failure));
      const cursor = selectInitialAgentLoopStepCursor(persistedSteps);
      if (cursor === undefined) {
        return yield* Effect.fail(
          failure({ _tag: "AgentLoopStepReplayBindingMismatch" }),
        );
      }
      firstLogicalStepNo = cursor.logicalStepNo;
      firstRepairAttempt = cursor.repairAttempt;
      const recoverySelection = yield* findExactNotAdmittedRecovery({
        execution: input.execution,
        persistedSteps,
        loopSteps,
        invocationStore,
        p39Recovery,
        tx,
        failure,
      });
      if (recoverySelection._tag === "Blocked") {
        return {
          _tag: "Terminal" as const,
          outcome: { _tag: "RecoveryBlocked" as const },
        };
      }
      exactNotAdmittedRecovery = recoverySelection.recovery;
      if (exactNotAdmittedRecovery !== undefined) {
        firstLogicalStepNo = exactNotAdmittedRecovery.logicalStepNo;
        firstRepairAttempt = exactNotAdmittedRecovery.repairAttempt;
      }
      if (persistedSteps.length > 0) {
        const current = persistedSteps.find(
          (step) =>
            step.identity.logicalStepNo === cursor.logicalStepNo &&
            step.identity.repairAttempt === cursor.repairAttempt,
        );
        if (
          current === undefined ||
          current.identity.executionId !== input.execution.executionId ||
          providerTurns === undefined
        ) {
          return yield* Effect.fail(
            failure({ _tag: "AgentLoopStepReplayBindingMismatch" }),
          );
        }
        const priorManifest = yield* tx
          .transact(providerTurns.findManifestByTurn(current.providerTurnId))
          .pipe(Effect.mapError(failure));
        let manifestBound = isAgentLoopStepManifestBound(
          current,
          input.execution.executionId,
          input.execution.sessionId,
          priorManifest,
        );
        let p20ReplacementGateStage = "primary-manifest-bound";
        if (
          !manifestBound &&
          current.manifestId !== undefined &&
          priorManifest?.manifestId !== current.manifestId
        ) {
          const verified = yield* verifyOverflowReplacementChain({
            execution: input.execution,
            current,
            loopSteps,
            providerTurns,
            conversationCheckpointStore,
            sessions,
            tx,
            failure,
          });
          manifestBound = verified.manifestBound;
          p20ReplacementGateStage = verified.p20ReplacementGateStage;
        }
        if (
          p20ReplacementGateStage !== "primary-manifest-bound" &&
          options.qualificationProbe !== undefined
        ) {
          yield* Effect.promise(
            () =>
              options.qualificationProbe?.({
                boundary: "AH19NativeCheckpointRecovery",
                stage: `P20ReplacementStepManifestGate:${p20ReplacementGateStage}`,
                executionId: String(input.execution.executionId),
                providerTurnId: String(current.providerTurnId),
              }) ?? Promise.resolve(),
          );
        }
        const episode = executionEpisode(input.execution);
        if (!manifestBound && episode?._tag === "DecisionEpisode") {
          const submittedDecisionBindingMismatch =
            yield* checkSubmittedDecisionBindingMismatch({
              execution: input.execution,
              current,
              priorManifest,
              decisionId: episode.decisionId,
              episode,
              loopSteps,
              providerTurns,
              decisionRequests,
              tx,
              failure,
            });
          if (submittedDecisionBindingMismatch !== undefined) {
            // Return the typed outcome directly to ExecutionRuntime's
            // existing P9 fact transaction before context, Provider, or
            // action replay can observe the corrupted Step manifest.
            return {
              _tag: "Terminal" as const,
              outcome: submittedDecisionBindingMismatch,
            };
          }
        }
        if (
          !isPreparedStepAwaitingInitialManifest(current, priorManifest) &&
          !manifestBound
        ) {
          return yield* Effect.fail(
            failure({ _tag: "AgentLoopStepReplayBindingMismatch" }),
          );
        }
      }
    }
    return {
      _tag: "Ready" as const,
      firstLogicalStepNo,
      firstRepairAttempt,
      exactNotAdmittedRecovery,
    };
  });

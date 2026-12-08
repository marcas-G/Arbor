import type { Session } from "@arbor/domain";
import type { ExecutionDriverError } from "@arbor/ports";
import { sha256Hex } from "@arbor/ports";
import { Effect, Option } from "effect";
import { safetyStop } from "../agent-loop-policy.js";
import {
  containsNativeCheckpointInput,
  decodeUniqueNativePortableFrontier,
  nativeCompactionProviderTurnId,
} from "../checkpoint/native-evidence.js";
import {
  commitRecoveredNativeCompaction,
  runCompaction,
  runSummaryCompaction,
  type SummaryCompactionInput,
} from "../compaction-coordinator.js";
import type { ModelDecisionDependencies } from "./contract.js";
import type { StartupRecoveryError } from "./errors.js";
import type {
  DecisionCursor,
  StartupRecoveryResult,
} from "./startup-recovery.js";

export type StartupDependencies = Pick<
  ModelDecisionDependencies,
  | "input"
  | "capability"
  | "tx"
  | "loopSteps"
  | "loopStepFence"
  | "providerTurns"
  | "sessions"
  | "options"
>;

export interface StartupPhaseHelpers {
  readonly currentBindingFingerprint: string;
  readonly compactionDependencies: Parameters<typeof runCompaction>[1];
  readonly loadWorkCompactionPinning: () => Effect.Effect<
    Pick<
      SummaryCompactionInput,
      "pinnedInstructions" | "pinnedInstructionFragments" | "controlBasis"
    >,
    ExecutionDriverError
  >;
}

const mismatch = () =>
  Effect.fail<StartupRecoveryError>({
    _tag: "AgentLoopStepReplayBindingMismatch",
  });

export const recoverUnlinkedPendingNativeCompaction = (
  dependencies: StartupDependencies,
  phase: StartupPhaseHelpers,
  startupSession: Session,
  candidate: NonNullable<
    Effect.Success<
      ReturnType<
        NonNullable<
          StartupDependencies["providerTurns"]
        >["findNativeCompactionsBySessionEpoch"]
      >
    >[number]
  >,
): Effect.Effect<
  | { readonly _tag: "Cursor"; readonly cursor: DecisionCursor }
  | { readonly _tag: "Complete"; readonly result: StartupRecoveryResult },
  StartupRecoveryError
> =>
  Effect.gen(function* () {
    const {
      input,
      capability,
      tx,
      loopSteps,
      loopStepFence,
      providerTurns,
      sessions,
      options,
    } = dependencies;
    if (
      loopSteps === undefined ||
      loopStepFence === undefined ||
      providerTurns === undefined
    ) {
      return yield* mismatch();
    }
    const frontier = decodeUniqueNativePortableFrontier(
      candidate.manifestJson,
      candidate.portableRequestJson,
    );
    const manifest = frontier?.manifest;
    const sourceValue = manifest?.sourceAgentLoopStep;
    if (
      frontier === null ||
      manifest === undefined ||
      typeof sourceValue !== "object" ||
      sourceValue === null ||
      Array.isArray(sourceValue)
    ) {
      return yield* mismatch();
    }
    const sourceRecord = sourceValue as Record<string, unknown>;
    if (
      sourceRecord.executionId !== input.execution.executionId ||
      !Number.isSafeInteger(sourceRecord.logicalStepNo) ||
      !Number.isSafeInteger(sourceRecord.repairAttempt) ||
      typeof sourceRecord.providerTurnId !== "string" ||
      candidate.executionId !== input.execution.executionId ||
      candidate.sessionId !== input.execution.sessionId ||
      Number(candidate.contextEpoch) !== Number(startupSession.contextEpoch) ||
      candidate.modelRef !== capability.modelRef ||
      candidate.outputContractRef !== "provider-native-compaction-v1" ||
      manifest.providerTurnId !== candidate.providerTurnId ||
      manifest.executionId !== input.execution.executionId ||
      manifest.sessionId !== input.execution.sessionId ||
      manifest.contextEpoch !== candidate.contextEpoch ||
      manifest.logicalStepNo !== sourceRecord.logicalStepNo ||
      manifest.operationKind !== "CompactionNative" ||
      manifest.outputContractRef !== "provider-native-compaction-v1" ||
      manifest.compiledRequestHash !== sha256Hex(candidate.portableRequestJson)
    ) {
      return yield* mismatch();
    }
    const sourceIdentity = {
      executionId: input.execution.executionId,
      logicalStepNo: Number(sourceRecord.logicalStepNo),
      repairAttempt: Number(sourceRecord.repairAttempt),
    };
    const sourceStepOption = yield* tx.transact(loopSteps.find(sourceIdentity));
    if (
      !Option.isSome(sourceStepOption) ||
      sourceStepOption.value.providerTurnId !== sourceRecord.providerTurnId
    ) {
      return yield* mismatch();
    }
    const sourceStep = sourceStepOption.value;
    let cursor: DecisionCursor;
    if (
      sourceStep.state === "Prepared" ||
      sourceStep.state === "ProviderResultAvailable" ||
      sourceStep.state === "OutputRejected" ||
      sourceStep.state === "OutputAccepted" ||
      sourceStep.state === "ActionsInProgress"
    ) {
      cursor = {
        turn: sourceIdentity.logicalStepNo,
        repairAttempt: sourceIdentity.repairAttempt,
      };
    } else if (
      (sourceStep.state === "StepEffectsCommitted" ||
        sourceStep.state === "NextStepReady") &&
      sourceStep.successor !== undefined
    ) {
      cursor = {
        turn: sourceStep.successor.logicalStepNo,
        repairAttempt: sourceStep.successor.repairAttempt,
      };
    } else {
      return yield* mismatch();
    }
    const priorReceipt = yield* tx.transact(
      providerTurns.findSettledResult(candidate.providerTurnId),
    );
    const sourceAgentLoopStep = {
      executionId: String(sourceIdentity.executionId),
      logicalStepNo: sourceIdentity.logicalStepNo,
      repairAttempt: sourceIdentity.repairAttempt,
      providerTurnId: String(sourceStep.providerTurnId),
    };
    if (
      manifest.resolvedModelBindingFingerprint ===
        phase.currentBindingFingerprint &&
      priorReceipt._tag === "SettledSuccess"
    ) {
      const continuationEvents = priorReceipt.canonicalEvents.filter(
        (event) => event._tag === "ContinuationState",
      );
      if (
        priorReceipt.evidenceVersion !== "provider-success-v1" ||
        priorReceipt.finishReason !== "Stop" ||
        priorReceipt.manifestJson !== candidate.manifestJson ||
        priorReceipt.turn.providerTurnId !== candidate.providerTurnId ||
        priorReceipt.turn.manifestId !== candidate.manifestId ||
        priorReceipt.turn.executionId !== input.execution.executionId ||
        priorReceipt.turn.sessionId !== input.execution.sessionId ||
        priorReceipt.turn.contextEpoch !== candidate.contextEpoch ||
        priorReceipt.turn.modelRef !== capability.modelRef ||
        priorReceipt.turn.outputContractRef !==
          "provider-native-compaction-v1" ||
        continuationEvents.length !== 1 ||
        continuationEvents[0]?._tag !== "ContinuationState" ||
        continuationEvents[0].stateRef.length === 0
      ) {
        return yield* mismatch();
      }
      yield* commitRecoveredNativeCompaction(
        {
          execution: input.execution,
          providerTurnId: candidate.providerTurnId,
          expectedEpoch: startupSession.contextEpoch,
          bindingFingerprint: phase.currentBindingFingerprint,
          opaqueItemRef: continuationEvents[0].stateRef,
          fence: loopStepFence,
        },
        { sessions, tx },
      );
      return { _tag: "Cursor", cursor };
    }
    if (
      manifest.resolvedModelBindingFingerprint ===
        phase.currentBindingFingerprint &&
      priorReceipt._tag === "Unsettled"
    ) {
      const startupCompaction = yield* runCompaction(
        {
          execution: input.execution,
          logicalStepNo: sourceIdentity.logicalStepNo,
          sourceAgentLoopStep,
          currentEpoch: startupSession.contextEpoch,
          modelRef: capability.modelRef,
          ...(options.secretRef === undefined
            ? {}
            : { secretRef: options.secretRef }),
          bindingFingerprint: phase.currentBindingFingerprint,
          inputFrontier: frontier.inputFrontier,
          contextRefs: frontier.contextRefs,
          inputItems: frontier.inputItems,
          ...(yield* phase.loadWorkCompactionPinning()),
          maxInputTokens: Math.max(1024, capability.contextWindow - 3072),
          fence: loopStepFence,
          nativeSupported: true,
          nativeRecovery: {
            manifestJson: candidate.manifestJson,
            request: frontier.request,
          },
        },
        phase.compactionDependencies,
      );
      if ("_tag" in startupCompaction) {
        return {
          _tag: "Complete",
          result: {
            _tag: "Complete",
            outcome: {
              _tag: "Settle",
              settlement: safetyStop("RuntimeSafetyStop"),
            },
          },
        };
      }
      return { _tag: "Cursor", cursor };
    }
    if (
      priorReceipt._tag === "SettledFailure" ||
      priorReceipt._tag === "SettledSuccess" ||
      priorReceipt._tag === "Unsettled"
    ) {
      const startupCompaction = yield* runSummaryCompaction(
        {
          execution: input.execution,
          logicalStepNo: sourceIdentity.logicalStepNo,
          sourceAgentLoopStep,
          currentEpoch: startupSession.contextEpoch,
          modelRef: capability.modelRef,
          ...(options.secretRef === undefined
            ? {}
            : { secretRef: options.secretRef }),
          bindingFingerprint: phase.currentBindingFingerprint,
          inputFrontier: frontier.inputFrontier,
          contextRefs: frontier.contextRefs,
          inputItems: frontier.inputItems,
          maxInputTokens: Math.max(1024, capability.contextWindow - 3072),
          fence: loopStepFence,
        },
        phase.compactionDependencies,
      );
      if ("_tag" in startupCompaction) {
        return {
          _tag: "Complete",
          result: {
            _tag: "Complete",
            outcome: {
              _tag: "Settle",
              settlement: safetyStop("RuntimeSafetyStop"),
            },
          },
        };
      }
      return { _tag: "Cursor", cursor };
    }
    return yield* mismatch();
  });

const emitStartupManifestProbe = (
  dependencies: StartupDependencies,
  startupCheckpoint: {
    readonly sequence: number;
    readonly providerTurnId?: string;
    readonly fromEpoch?: number;
    readonly toEpoch?: number;
    readonly opaqueItemRef?: string;
    readonly bindingFingerprint?: string;
    readonly bindingMatches: boolean;
  },
  startupSession: Session,
  startupNativeTurnId: ReturnType<typeof nativeCompactionProviderTurnId> &
    string,
  startupManifest: NonNullable<
    Effect.Success<
      ReturnType<
        NonNullable<StartupDependencies["providerTurns"]>["findManifestByTurn"]
      >
    >
  >,
  startupManifestValue: Record<string, unknown>,
  startupSourceRecord: Record<string, unknown>,
): Effect.Effect<void, StartupRecoveryError> =>
  Effect.gen(function* () {
    const { input, capability, tx, loopSteps, providerTurns, options } =
      dependencies;
    if (
      options.qualificationProbe === undefined ||
      loopSteps === undefined ||
      providerTurns === undefined
    ) {
      return;
    }
    const sourceIdentityValid =
      startupSourceRecord.executionId === input.execution.executionId &&
      Number.isSafeInteger(startupSourceRecord.logicalStepNo) &&
      Number(startupSourceRecord.logicalStepNo) >= 0 &&
      Number.isSafeInteger(startupSourceRecord.repairAttempt) &&
      Number(startupSourceRecord.repairAttempt) >= 0 &&
      typeof startupSourceRecord.providerTurnId === "string";
    const sourceStepOption = sourceIdentityValid
      ? yield* tx.transact(
          loopSteps.find({
            executionId: input.execution.executionId,
            logicalStepNo: Number(startupSourceRecord.logicalStepNo),
            repairAttempt: Number(startupSourceRecord.repairAttempt),
          }),
        )
      : Option.none();
    const sourceStep = Option.isSome(sourceStepOption)
      ? sourceStepOption.value
      : undefined;
    const sourceLinkOption = yield* tx.transact(
      loopSteps.findProviderTurnLinkByProviderTurnId(startupNativeTurnId),
    );
    const startupReceipt = yield* tx.transact(
      providerTurns.findSettledResult(startupNativeTurnId),
    );
    let startupRequestValue: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(startupManifest.portableRequestJson) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        startupRequestValue = parsed as Record<string, unknown>;
      }
    } catch {
      startupRequestValue = undefined;
    }
    const frontierValue = startupManifestValue.inputFrontier;
    const frontierRecord =
      typeof frontierValue === "object" &&
      frontierValue !== null &&
      !Array.isArray(frontierValue)
        ? (frontierValue as Record<string, unknown>)
        : undefined;
    const firstSequence = frontierRecord?.firstSequence;
    const lastSequence = frontierRecord?.lastSequence;
    const contextRefs = startupManifestValue.contextRefs;
    const inputItems = startupRequestValue?.inputItems;
    const frontierValid =
      typeof firstSequence === "number" &&
      Number.isSafeInteger(firstSequence) &&
      firstSequence >= 0 &&
      typeof lastSequence === "number" &&
      Number.isSafeInteger(lastSequence) &&
      lastSequence >= firstSequence &&
      lastSequence < startupCheckpoint.sequence &&
      Array.isArray(contextRefs) &&
      contextRefs.length > 0 &&
      contextRefs.every(
        (ref): ref is string => typeof ref === "string" && ref.length > 0,
      ) &&
      new Set(contextRefs).size === contextRefs.length &&
      Array.isArray(inputItems) &&
      inputItems.length > 0 &&
      !containsNativeCheckpointInput(inputItems);
    const receiptValid =
      startupReceipt._tag === "SettledSuccess" &&
      startupReceipt.evidenceVersion === "provider-success-v1" &&
      startupReceipt.finishReason === "Stop" &&
      startupReceipt.manifestId === startupManifest.manifestId &&
      startupReceipt.manifestJson === startupManifest.manifestJson &&
      startupReceipt.turn.providerTurnId === startupNativeTurnId &&
      startupReceipt.turn.executionId === input.execution.executionId &&
      startupReceipt.turn.sessionId === input.execution.sessionId &&
      startupReceipt.turn.contextEpoch === startupCheckpoint.fromEpoch &&
      startupReceipt.turn.modelRef === capability.modelRef &&
      startupReceipt.turn.outputContractRef ===
        "provider-native-compaction-v1" &&
      startupReceipt.canonicalEvents.filter(
        (event) =>
          event._tag === "ContinuationState" &&
          event.stateRef === startupCheckpoint.opaqueItemRef,
      ).length === 1;
    const startupChecks = {
      checkpoint:
        startupCheckpoint.providerTurnId === startupNativeTurnId &&
        startupCheckpoint.fromEpoch !== undefined &&
        startupCheckpoint.toEpoch === startupCheckpoint.fromEpoch + 1 &&
        startupCheckpoint.toEpoch === Number(startupSession.contextEpoch) &&
        startupCheckpoint.opaqueItemRef !== undefined &&
        startupCheckpoint.bindingFingerprint !== undefined &&
        startupCheckpoint.bindingMatches,
      providerTurn: startupManifestValue.providerTurnId === startupNativeTurnId,
      execution:
        startupManifestValue.executionId === input.execution.executionId,
      session: startupManifestValue.sessionId === input.execution.sessionId,
      source: sourceIdentityValid,
      step: sourceStep !== undefined,
      sourceProviderTurn:
        sourceStep?.providerTurnId === startupSourceRecord.providerTurnId,
      stepState:
        sourceStep !== undefined &&
        (sourceStep.state === "Prepared" ||
          sourceStep.state === "ProviderResultAvailable" ||
          sourceStep.state === "OutputRejected" ||
          sourceStep.state === "OutputAccepted" ||
          sourceStep.state === "ActionsInProgress" ||
          sourceStep.state === "StepEffectsCommitted" ||
          (sourceStep.state === "NextStepReady" &&
            sourceStep.successor !== undefined)),
      sourceLinkAbsent: !Option.isSome(sourceLinkOption),
      frontier: frontierValid,
      receipt: receiptValid,
      operation:
        startupManifestValue.operationKind === "CompactionNative" &&
        startupManifestValue.outputContractRef ===
          "provider-native-compaction-v1",
      bindingFingerprint:
        startupManifestValue.resolvedModelBindingFingerprint ===
        startupCheckpoint.bindingFingerprint,
      contextEpoch:
        startupManifestValue.contextEpoch === startupCheckpoint.fromEpoch,
      compiledRequestHash:
        startupManifestValue.compiledRequestHash ===
        sha256Hex(startupManifest.portableRequestJson),
    };
    yield* Effect.promise(
      () =>
        options.qualificationProbe?.({
          boundary: "AH19NativeCheckpointRecovery",
          stage: `NativeStartupManifestChecks:${Object.entries(startupChecks)
            .map(([key, value]) => `${key}=${String(value)}`)
            .join(",")}`,
          executionId: String(input.execution.executionId),
          providerTurnId: startupNativeTurnId,
        }) ?? Promise.resolve(),
    );
  });

export const resolveExistingStartupCheckpointCursor = (
  dependencies: StartupDependencies,
  startupCheckpoint: {
    readonly sequence: number;
    readonly providerTurnId?: string;
    readonly fromEpoch?: number;
    readonly toEpoch?: number;
    readonly opaqueItemRef?: string;
    readonly bindingFingerprint?: string;
    readonly bindingMatches: boolean;
  },
  startupSession: Session,
): Effect.Effect<DecisionCursor, StartupRecoveryError> =>
  Effect.gen(function* () {
    const { input, tx, loopSteps, providerTurns, options } = dependencies;
    if (
      startupCheckpoint.providerTurnId === undefined ||
      loopSteps === undefined ||
      providerTurns === undefined
    ) {
      return yield* mismatch();
    }
    const startupNativeTurnId = nativeCompactionProviderTurnId(
      startupCheckpoint.providerTurnId,
    );
    if (startupNativeTurnId === null) return yield* mismatch();
    const startupManifest = yield* tx.transact(
      providerTurns.findManifestByTurn(startupNativeTurnId),
    );
    if (startupManifest === null) return yield* mismatch();
    let startupManifestValue: Record<string, unknown>;
    try {
      const parsed = JSON.parse(startupManifest.manifestJson) as unknown;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return yield* mismatch();
      }
      startupManifestValue = parsed as Record<string, unknown>;
    } catch {
      return yield* mismatch();
    }
    const startupSource = startupManifestValue.sourceAgentLoopStep;
    if (
      typeof startupSource !== "object" ||
      startupSource === null ||
      Array.isArray(startupSource)
    ) {
      return yield* mismatch();
    }
    const startupSourceRecord = startupSource as Record<string, unknown>;
    yield* emitStartupManifestProbe(
      dependencies,
      startupCheckpoint,
      startupSession,
      startupNativeTurnId,
      startupManifest,
      startupManifestValue,
      startupSourceRecord,
    );
    if (
      startupSourceRecord.executionId !== input.execution.executionId ||
      !Number.isSafeInteger(startupSourceRecord.logicalStepNo) ||
      !Number.isSafeInteger(startupSourceRecord.repairAttempt) ||
      typeof startupSourceRecord.providerTurnId !== "string" ||
      startupManifestValue.providerTurnId !== startupNativeTurnId ||
      startupManifestValue.executionId !== input.execution.executionId ||
      startupManifestValue.sessionId !== input.execution.sessionId ||
      startupManifestValue.contextEpoch !== startupCheckpoint.fromEpoch ||
      startupManifestValue.operationKind !== "CompactionNative" ||
      startupManifestValue.resolvedModelBindingFingerprint !==
        startupCheckpoint.bindingFingerprint ||
      startupManifestValue.compiledRequestHash !==
        sha256Hex(startupManifest.portableRequestJson)
    ) {
      return yield* mismatch();
    }
    const startupIdentity = {
      executionId: input.execution.executionId,
      logicalStepNo: Number(startupSourceRecord.logicalStepNo),
      repairAttempt: Number(startupSourceRecord.repairAttempt),
    };
    const startupStepOption = yield* tx.transact(
      loopSteps.find(startupIdentity),
    );
    if (!Option.isSome(startupStepOption)) return yield* mismatch();
    const startupStep = startupStepOption.value;
    if (startupStep.providerTurnId !== startupSourceRecord.providerTurnId) {
      return yield* mismatch();
    }
    if (
      startupStep.state === "NextStepReady" &&
      startupStep.successor === undefined
    ) {
      return yield* mismatch();
    }
    let turn = startupIdentity.logicalStepNo;
    let repairAttempt = startupIdentity.repairAttempt;
    if (
      (startupStep.state === "StepEffectsCommitted" ||
        startupStep.state === "NextStepReady") &&
      startupCheckpoint.bindingMatches &&
      startupStep.successor !== undefined
    ) {
      turn = startupStep.successor.logicalStepNo;
      repairAttempt = startupStep.successor.repairAttempt;
    }
    if (options.qualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: `StartupCheckpointCursor:bindingMatches=${startupCheckpoint.bindingMatches}:source=${startupIdentity.logicalStepNo}:repair=${startupIdentity.repairAttempt}:state=${startupStep.state}:successor=${startupStep.successor?.providerTurnId ?? "none"}:cursor=${turn}`,
            executionId: String(input.execution.executionId),
            providerTurnId: startupCheckpoint.providerTurnId ?? "unknown",
          }) ?? Promise.resolve(),
      );
    }
    return { turn, repairAttempt };
  });

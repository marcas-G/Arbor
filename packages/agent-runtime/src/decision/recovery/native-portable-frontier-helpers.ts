import type { Execution, ProviderTurnId } from "@arbor/domain";
import type { SessionTimelineProjection } from "@arbor/model-context";
import type {
  AgentLoopStepIdentity,
  AgentLoopStepProviderTurnLink,
  AgentLoopStepRecord,
  AgentLoopStepStoreService,
  ProviderTurnStoreService,
  SettledProviderTurnResult,
} from "@arbor/ports";
import { sha256Hex } from "@arbor/ports";
import { Effect, Option } from "effect";
import type { decodeUniqueNativePortableFrontier } from "../../checkpoint/native-evidence.js";
import type { ModelDecisionDependencies } from "../contract.js";
import type { NativePortableFrontierError } from "./errors.js";

export type PortableFrontierDependencies = Pick<
  ModelDecisionDependencies,
  "input" | "tx" | "options"
> & {
  readonly loopSteps: AgentLoopStepStoreService;
  readonly providerTurns: ProviderTurnStoreService;
};

const mismatch = () =>
  Effect.fail<NativePortableFrontierError>({
    _tag: "AgentLoopStepReplayBindingMismatch",
  });

const parseObjectJson = (raw: string): Record<string, unknown> | undefined => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

export const resolveNativeCheckpointSource = (
  dependencies: PortableFrontierDependencies,
  phase: {
    readonly nativeCheckpoint: NonNullable<
      SessionTimelineProjection["nativeCheckpoint"]
    >;
    readonly nativeProviderTurnId: ProviderTurnId;
    readonly expectedCheckpointOwnerExecutionId: Execution["executionId"];
    readonly checkpointSourceIdentity: AgentLoopStepIdentity;
    readonly checkpointFrontier: ReturnType<
      typeof decodeUniqueNativePortableFrontier
    >;
    readonly checkpointReceipt: SettledProviderTurnResult;
    readonly checkpointManifestJson: Record<string, unknown> | undefined;
    readonly checkpointNativeProviderTurnId: ProviderTurnId;
  },
): Effect.Effect<
  {
    readonly nativeManifest: {
      readonly manifestId: string;
      readonly manifestJson: string;
      readonly portableRequestJson: string;
    };
    readonly sourceStepIdentity: AgentLoopStepIdentity;
    readonly sourceStep: AgentLoopStepRecord;
    readonly sourceStepLinks: ReadonlyArray<AgentLoopStepProviderTurnLink>;
  },
  NativePortableFrontierError
> =>
  Effect.gen(function* () {
    const { input, tx, loopSteps, providerTurns, options } = dependencies;
    const {
      nativeCheckpoint,
      nativeProviderTurnId,
      expectedCheckpointOwnerExecutionId,
      checkpointSourceIdentity,
      checkpointFrontier,
      checkpointReceipt,
      checkpointManifestJson,
      checkpointNativeProviderTurnId,
    } = phase;
    const sourceLinkOption = yield* tx.transact(
      loopSteps.findProviderTurnLinkByProviderTurnId(nativeProviderTurnId),
    );
    const nativeManifest = yield* tx.transact(
      providerTurns.findManifestByTurn(nativeProviderTurnId),
    );
    if (nativeManifest === null) return yield* mismatch();
    const nativeManifestValue = parseObjectJson(nativeManifest.manifestJson);
    if (nativeManifestValue === undefined) return yield* mismatch();
    const sourceIdentityValue = nativeManifestValue.sourceAgentLoopStep;
    const sourceIdentity =
      typeof sourceIdentityValue === "object" &&
      sourceIdentityValue !== null &&
      !Array.isArray(sourceIdentityValue)
        ? (sourceIdentityValue as Record<string, unknown>)
        : undefined;
    if (options.qualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: `NativeCheckpointEvidence:frontier=${checkpointFrontier !== null}:source=${checkpointSourceIdentity !== undefined}:receipt=${checkpointReceipt._tag}:manifestTurn=${checkpointManifestJson?.providerTurnId === checkpointNativeProviderTurnId}:requestEpoch=${checkpointManifestJson?.contextEpoch === nativeCheckpoint.fromEpoch}`,
            executionId: String(input.execution.executionId),
            providerTurnId: checkpointNativeProviderTurnId,
          }) ?? Promise.resolve(),
      );
    }
    const sourceLink = Option.isSome(sourceLinkOption)
      ? sourceLinkOption.value
      : undefined;
    const sourceStepIdentity =
      sourceLink?.identity ??
      (sourceIdentity !== undefined &&
      sourceIdentity.executionId === expectedCheckpointOwnerExecutionId &&
      Number.isSafeInteger(sourceIdentity.logicalStepNo) &&
      Number(sourceIdentity.logicalStepNo) >= 0 &&
      Number.isSafeInteger(sourceIdentity.repairAttempt) &&
      Number(sourceIdentity.repairAttempt) >= 0
        ? {
            executionId: expectedCheckpointOwnerExecutionId,
            logicalStepNo: Number(sourceIdentity.logicalStepNo),
            repairAttempt: Number(sourceIdentity.repairAttempt),
          }
        : undefined);
    if (
      sourceStepIdentity === undefined ||
      (sourceLink !== undefined &&
        (sourceLink.providerTurnId !== nativeProviderTurnId ||
          sourceLink.identity.executionId !==
            expectedCheckpointOwnerExecutionId ||
          sourceLink.role !== "OverflowCompaction" ||
          sourceLink.overflowOrdinal !== 0 ||
          sourceLink.contextEpoch !== nativeCheckpoint.fromEpoch ||
          sourceLink.predecessorProviderTurnId === undefined)) ||
      sourceIdentity?.providerTurnId === undefined ||
      sourceIdentity.executionId !== expectedCheckpointOwnerExecutionId ||
      sourceStepIdentity.executionId !== expectedCheckpointOwnerExecutionId ||
      sourceIdentity.logicalStepNo !== sourceStepIdentity.logicalStepNo ||
      sourceIdentity.repairAttempt !== sourceStepIdentity.repairAttempt
    ) {
      return yield* mismatch();
    }
    const sourceStepOption = yield* tx.transact(
      loopSteps.find(sourceStepIdentity),
    );
    if (!Option.isSome(sourceStepOption)) return yield* mismatch();
    const sourceStep = sourceStepOption.value;
    const sourceStepLinks = yield* tx.transact(
      loopSteps.listProviderTurnLinks(sourceStepIdentity),
    );
    const inferenceLinks = sourceStepLinks.filter(
      (link) => link.role === "Inference",
    );
    const compactionLinks = sourceStepLinks.filter(
      (link) => link.role === "OverflowCompaction",
    );
    const sourceInferenceLink = inferenceLinks[0];
    const hasOverflowSource = sourceLink !== undefined;
    if (
      sourceStep.identity.executionId !== expectedCheckpointOwnerExecutionId ||
      sourceStep.providerTurnId !== sourceIdentity.providerTurnId ||
      (hasOverflowSource
        ? sourceStep.providerTurnId !== sourceLink.predecessorProviderTurnId ||
          inferenceLinks.length !== 1 ||
          compactionLinks.length !== 1 ||
          compactionLinks[0]?.providerTurnId !== nativeProviderTurnId ||
          sourceInferenceLink === undefined ||
          sourceInferenceLink.providerTurnId !==
            sourceLink.predecessorProviderTurnId ||
          sourceInferenceLink.contextEpoch !== sourceLink.contextEpoch
        : compactionLinks.length !== 0 ||
          inferenceLinks.length > 1 ||
          (sourceInferenceLink !== undefined &&
            sourceInferenceLink.providerTurnId !== sourceStep.providerTurnId))
    ) {
      return yield* mismatch();
    }
    if (sourceLink !== undefined && sourceInferenceLink !== undefined) {
      const sourceInferenceResult = yield* tx.transact(
        providerTurns.findSettledResult(sourceInferenceLink.providerTurnId),
      );
      if (
        sourceInferenceResult._tag !== "SettledFailure" ||
        sourceInferenceResult.turn.providerTurnId !==
          sourceInferenceLink.providerTurnId ||
        sourceInferenceResult.failureKind !== "ContextLimitExceeded" ||
        sourceInferenceResult.turn.executionId !==
          expectedCheckpointOwnerExecutionId ||
        sourceInferenceResult.turn.sessionId !== input.execution.sessionId ||
        sourceInferenceResult.turn.contextEpoch !== sourceLink.contextEpoch
      ) {
        return yield* mismatch();
      }
    }
    if (options.qualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: `NativeSourceIdentity:step=${sourceStepIdentity.logicalStepNo}:repair=${sourceStepIdentity.repairAttempt}:sourceProviderTurn=${sourceStep.providerTurnId}:overflow=${hasOverflowSource}:state=${sourceStep.state}:successor=${sourceStep.successor?.providerTurnId ?? "none"}`,
            executionId: String(input.execution.executionId),
            providerTurnId: nativeProviderTurnId,
          }) ?? Promise.resolve(),
      );
    }
    return {
      nativeManifest,
      sourceStepIdentity,
      sourceStep,
      sourceStepLinks,
    };
  });

export const validateNativeManifestAndReceipt = (
  dependencies: PortableFrontierDependencies,
  phase: {
    readonly nativeCheckpoint: NonNullable<
      SessionTimelineProjection["nativeCheckpoint"]
    >;
    readonly nativeCheckpointProviderTurnId: string;
    readonly nativeProviderTurnId: ProviderTurnId;
    readonly expectedCheckpointOwnerExecutionId: Execution["executionId"];
    readonly nativeManifest: {
      readonly manifestId: string;
      readonly manifestJson: string;
      readonly portableRequestJson: string;
    };
    readonly sourceStepIdentity: AgentLoopStepIdentity;
    readonly sourceStep: AgentLoopStepRecord;
  },
): Effect.Effect<
  {
    readonly nativeManifestJson: Record<string, unknown>;
    readonly nativeContextRefs: ReadonlyArray<string>;
    readonly nativeInputFrontier: {
      readonly firstSequence?: unknown;
      readonly lastSequence?: unknown;
    };
    readonly nativeInputItems: ReadonlyArray<unknown>;
  },
  NativePortableFrontierError
> =>
  Effect.gen(function* () {
    const { input, tx, providerTurns, options } = dependencies;
    const {
      nativeCheckpoint,
      nativeCheckpointProviderTurnId,
      nativeProviderTurnId,
      expectedCheckpointOwnerExecutionId,
      nativeManifest,
      sourceStepIdentity,
      sourceStep,
    } = phase;
    if (options.qualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: "NativeManifestQueryStarted",
            executionId: String(input.execution.executionId),
            providerTurnId: nativeProviderTurnId,
          }) ?? Promise.resolve(),
      );
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: "NativeManifestQueryFound",
            executionId: String(input.execution.executionId),
            providerTurnId: nativeProviderTurnId,
          }) ?? Promise.resolve(),
      );
    }
    const nativeReceipt = yield* tx.transact(
      providerTurns.findSettledResult(nativeProviderTurnId),
    );
    if (options.qualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: `NativeReceiptLookup:${nativeReceipt._tag}`,
            executionId: String(input.execution.executionId),
            providerTurnId: nativeProviderTurnId,
          }) ?? Promise.resolve(),
      );
    }
    if (
      nativeReceipt._tag !== "SettledSuccess" ||
      nativeReceipt.finishReason !== "Stop" ||
      nativeReceipt.evidenceVersion !== "provider-success-v1" ||
      nativeReceipt.turn.providerTurnId !== nativeProviderTurnId ||
      nativeReceipt.turn.executionId !== expectedCheckpointOwnerExecutionId ||
      nativeReceipt.turn.sessionId !== input.execution.sessionId ||
      nativeReceipt.turn.contextEpoch !== nativeCheckpoint.fromEpoch ||
      nativeReceipt.manifestJson !== nativeManifest.manifestJson
    ) {
      return yield* mismatch();
    }
    const nativeManifestJson = parseObjectJson(nativeManifest.manifestJson);
    const nativeRequest = parseObjectJson(nativeManifest.portableRequestJson);
    if (nativeManifestJson === undefined || nativeRequest === undefined) {
      return yield* mismatch();
    }
    const nativeInputFrontier = nativeManifestJson.inputFrontier as
      | { firstSequence?: unknown; lastSequence?: unknown }
      | undefined;
    const nativeContextRefs = nativeManifestJson.contextRefs;
    const nativeInputItems = nativeRequest.inputItems;
    const nativeContinuationRefs = nativeReceipt.canonicalEvents.filter(
      (event) => event._tag === "ContinuationState",
    );
    const validContextRefs =
      Array.isArray(nativeContextRefs) &&
      nativeContextRefs.length > 0 &&
      nativeContextRefs.every(
        (ref): ref is string => typeof ref === "string" && ref.length > 0,
      ) &&
      new Set(nativeContextRefs).size === nativeContextRefs.length;
    const emptyNativeFrontier =
      nativeInputFrontier?.firstSequence === null &&
      nativeInputFrontier.lastSequence === null;
    const nonEmptyNativeFrontier =
      typeof nativeInputFrontier?.firstSequence === "number" &&
      Number.isSafeInteger(nativeInputFrontier.firstSequence) &&
      nativeInputFrontier.firstSequence >= 0 &&
      typeof nativeInputFrontier.lastSequence === "number" &&
      Number.isSafeInteger(nativeInputFrontier.lastSequence) &&
      nativeInputFrontier.lastSequence >= nativeInputFrontier.firstSequence &&
      nativeInputFrontier.lastSequence < nativeCheckpoint.sequence;
    const validNativeFrontier = emptyNativeFrontier || nonEmptyNativeFrontier;
    const manifestSourceIdentity = nativeManifestJson.sourceAgentLoopStep;
    const sourceAgentLoopStepMatches =
      typeof manifestSourceIdentity === "object" &&
      manifestSourceIdentity !== null &&
      !Array.isArray(manifestSourceIdentity) &&
      (manifestSourceIdentity as Record<string, unknown>).executionId ===
        sourceStepIdentity.executionId &&
      (manifestSourceIdentity as Record<string, unknown>).logicalStepNo ===
        sourceStepIdentity.logicalStepNo &&
      (manifestSourceIdentity as Record<string, unknown>).repairAttempt ===
        sourceStepIdentity.repairAttempt &&
      (manifestSourceIdentity as Record<string, unknown>).providerTurnId ===
        sourceStep.providerTurnId;
    const hasNestedNative =
      Array.isArray(nativeInputItems) &&
      nativeInputItems.some(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          "_tag" in item &&
          item._tag === "CompactionCheckpoint" &&
          "implementation" in item &&
          item.implementation === "ProviderNative",
      );
    if (options.qualificationProbe !== undefined) {
      const checks = {
        providerTurn:
          nativeManifestJson.providerTurnId === nativeCheckpoint.providerTurnId,
        execution:
          nativeManifestJson.executionId === expectedCheckpointOwnerExecutionId,
        session: nativeManifestJson.sessionId === input.execution.sessionId,
        epoch: nativeManifestJson.contextEpoch === nativeCheckpoint.fromEpoch,
        operation: nativeManifestJson.operationKind === "CompactionNative",
        step:
          nativeManifestJson.logicalStepNo === sourceStepIdentity.logicalStepNo,
        sourceAgentLoopStep: sourceAgentLoopStepMatches,
        fingerprint:
          nativeManifestJson.resolvedModelBindingFingerprint ===
          nativeCheckpoint.bindingFingerprint,
        hash:
          nativeManifestJson.compiledRequestHash ===
          sha256Hex(nativeManifest.portableRequestJson),
        version: nativeRequest.requestVersion === 2,
        requestOperation: nativeRequest.operationKind === "CompactionNative",
        model: nativeRequest.modelRef === nativeManifestJson.modelRef,
        output:
          nativeRequest.outputContractRef === "provider-native-compaction-v1",
        refs: validContextRefs,
        frontier: validNativeFrontier,
        items: Array.isArray(nativeInputItems) && nativeInputItems.length > 0,
        nestedNative: hasNestedNative,
        continuationCount: nativeContinuationRefs.length,
        continuationRef:
          nativeContinuationRefs[0]?._tag === "ContinuationState" &&
          nativeContinuationRefs[0].stateRef === nativeCheckpoint.opaqueItemRef,
      };
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: `NativeManifestChecks:${Object.entries(checks)
              .map(([key, value]) => `${key}=${String(value)}`)
              .join(",")}`,
            executionId: String(input.execution.executionId),
            providerTurnId: nativeCheckpointProviderTurnId,
          }) ?? Promise.resolve(),
      );
    }
    if (
      nativeManifestJson.providerTurnId !== nativeCheckpoint.providerTurnId ||
      nativeManifestJson.executionId !== expectedCheckpointOwnerExecutionId ||
      nativeManifestJson.sessionId !== input.execution.sessionId ||
      nativeManifestJson.contextEpoch !== nativeCheckpoint.fromEpoch ||
      nativeManifestJson.operationKind !== "CompactionNative" ||
      nativeManifestJson.logicalStepNo !== sourceStepIdentity.logicalStepNo ||
      !sourceAgentLoopStepMatches ||
      nativeManifestJson.resolvedModelBindingFingerprint !==
        nativeCheckpoint.bindingFingerprint ||
      nativeManifestJson.compiledRequestHash !==
        sha256Hex(nativeManifest.portableRequestJson) ||
      nativeRequest.requestVersion !== 2 ||
      nativeRequest.operationKind !== "CompactionNative" ||
      nativeRequest.modelRef !== nativeManifestJson.modelRef ||
      nativeRequest.outputContractRef !== "provider-native-compaction-v1" ||
      !validContextRefs ||
      !validNativeFrontier ||
      !Array.isArray(nativeInputItems) ||
      nativeInputItems.length === 0 ||
      hasNestedNative ||
      nativeContinuationRefs.length !== 1 ||
      nativeContinuationRefs[0]?.stateRef !== nativeCheckpoint.opaqueItemRef
    ) {
      return yield* mismatch();
    }
    if (options.qualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: "PortableFrontierValidated",
            executionId: String(input.execution.executionId),
            providerTurnId: nativeCheckpointProviderTurnId,
          }) ?? Promise.resolve(),
      );
    }
    return {
      nativeManifestJson,
      nativeContextRefs: nativeContextRefs as ReadonlyArray<string>,
      nativeInputFrontier: nativeInputFrontier as {
        readonly firstSequence?: unknown;
        readonly lastSequence?: unknown;
      },
      nativeInputItems,
    };
  });

import { type Execution, executionEpisode } from "@arbor/domain";
import {
  projectSessionTimeline,
  SESSION_TIMELINE_ENTRY_LIMIT,
} from "@arbor/model-context";
import {
  type AgentLoopStepRecord,
  type AgentLoopStepStoreService,
  type ConversationCheckpointStoreService,
  type ExecutionDriverError,
  type ProviderTurnStoreService,
  type SessionRepositoryService,
  type SettledProviderTurnResult,
  sha256Hex,
  type TransactionPortService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  isV20OverflowReplacementManifestBound,
  p20OverflowReplacementManifestBindingFailures,
  resolveOverflowReplacementChain,
} from "../agent-loop-step-recovery.js";

type CompactionManifestRecord = {
  readonly manifestId: string;
  readonly manifestJson: string;
  readonly portableRequestJson: string;
};

type CompactionChain = NonNullable<
  ReturnType<typeof resolveOverflowReplacementChain>
>;

export const parseManifestRecord = (
  value: string | null,
): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(value ?? "null");
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const evaluateCompactionTurn = (params: {
  readonly execution: Execution;
  readonly current: AgentLoopStepRecord;
  readonly chain: CompactionChain;
  readonly sourceInferenceReceipt: SettledProviderTurnResult;
  readonly compactionManifest: CompactionManifestRecord | null;
  readonly compactionReceipt: SettledProviderTurnResult;
}) => {
  const {
    execution,
    current,
    chain,
    sourceInferenceReceipt,
    compactionManifest,
    compactionReceipt,
  } = params;
  const nativeManifest = parseManifestRecord(
    compactionManifest?.manifestJson ?? null,
  );
  const nativeSourceStep = parseManifestRecord(
    JSON.stringify(nativeManifest?.sourceAgentLoopStep ?? null) ?? null,
  );
  const nativeRequest = parseManifestRecord(
    compactionManifest?.portableRequestJson ?? null,
  );
  const sourceInferenceMatches =
    sourceInferenceReceipt._tag === "SettledFailure" &&
    sourceInferenceReceipt.failureKind === "ContextLimitExceeded" &&
    sourceInferenceReceipt.turn.providerTurnId ===
      chain.inference.providerTurnId &&
    sourceInferenceReceipt.turn.executionId === execution.executionId &&
    sourceInferenceReceipt.turn.sessionId === execution.sessionId &&
    sourceInferenceReceipt.turn.contextEpoch === chain.inference.contextEpoch;
  const commonCompactionTurnMatches =
    sourceInferenceMatches &&
    compactionManifest !== null &&
    compactionReceipt._tag === "SettledSuccess" &&
    compactionReceipt.evidenceVersion === "provider-success-v1" &&
    compactionReceipt.finishReason === "Stop" &&
    compactionReceipt.manifestId === compactionManifest.manifestId &&
    compactionReceipt.manifestJson === compactionManifest.manifestJson &&
    compactionReceipt.turn.providerTurnId === chain.compaction.providerTurnId &&
    compactionReceipt.turn.executionId === execution.executionId &&
    compactionReceipt.turn.sessionId === execution.sessionId &&
    compactionReceipt.turn.contextEpoch === chain.compaction.contextEpoch &&
    nativeManifest !== undefined &&
    nativeRequest !== undefined &&
    nativeManifest.providerTurnId === chain.compaction.providerTurnId &&
    nativeManifest.executionId === execution.executionId &&
    nativeManifest.sessionId === execution.sessionId &&
    nativeManifest.logicalStepNo === current.identity.logicalStepNo &&
    nativeManifest.contextEpoch === chain.compaction.contextEpoch &&
    typeof nativeManifest.resolvedModelBindingFingerprint === "string" &&
    nativeManifest.resolvedModelBindingFingerprint.length > 0 &&
    nativeManifest.compiledRequestHash ===
      sha256Hex(compactionManifest.portableRequestJson) &&
    nativeRequest.modelRef === nativeManifest.modelRef;
  const nativeSuccess =
    commonCompactionTurnMatches &&
    compactionReceipt.turn.outputContractRef ===
      "provider-native-compaction-v1" &&
    nativeManifest.operationKind === "CompactionNative" &&
    nativeManifest.outputContractRef === "provider-native-compaction-v1" &&
    nativeRequest.operationKind === "CompactionNative" &&
    nativeRequest.outputContractRef === "provider-native-compaction-v1" &&
    compactionReceipt.canonicalEvents.filter(
      (event) =>
        event._tag === "ContinuationState" && event.stateRef.length > 0,
    ).length === 1;
  const summaryText =
    compactionReceipt._tag === "SettledSuccess"
      ? compactionReceipt.canonicalEvents
          .flatMap((event) => (event._tag === "TextDelta" ? [event.text] : []))
          .join("")
          .trim()
      : "";
  const summarySuccess =
    commonCompactionTurnMatches &&
    compactionReceipt.turn.outputContractRef === "compaction-result-v1" &&
    nativeManifest.operationKind === "CompactionSummary" &&
    nativeManifest.outputContractRef === "compaction-result-v1" &&
    nativeRequest.operationKind === "CompactionSummary" &&
    nativeRequest.outputContractRef === "compaction-result-v1" &&
    summaryText.length > 0;
  return {
    nativeManifest,
    nativeSourceStep,
    nativeSuccess,
    summaryText,
    summarySuccess,
    compactionSuccess: nativeSuccess || summarySuccess,
  };
};

const verifyConversationCheckpointOwner = (params: {
  readonly execution: Execution;
  readonly messageId: string;
  readonly chain: CompactionChain;
  readonly nativeManifest: Record<string, unknown>;
  readonly nativeSuccess: boolean;
  readonly nativeStateRef:
    | Extract<
        Extract<
          SettledProviderTurnResult,
          { readonly _tag: "SettledSuccess" }
        >["canonicalEvents"][number],
        { readonly _tag: "ContinuationState" }
      >
    | undefined;
  readonly conversationCheckpointStore: ConversationCheckpointStoreService;
  readonly tx: TransactionPortService;
  readonly failure: (cause: unknown) => ExecutionDriverError;
}) =>
  Effect.gen(function* () {
    const {
      execution,
      messageId,
      chain,
      nativeManifest,
      nativeSuccess,
      nativeStateRef,
      conversationCheckpointStore,
      tx,
      failure,
    } = params;
    const ownerOption = yield* tx
      .transact(conversationCheckpointStore.findOwner(execution.workspaceId))
      .pipe(Effect.mapError(failure));
    if (Option.isNone(ownerOption)) {
      return false;
    }
    const owner = ownerOption.value;
    const ownerSource = parseManifestRecord(owner.sourceManifestJson);
    const nested = parseManifestRecord(
      JSON.stringify(nativeManifest.conversationCheckpoint),
    );
    const kindMatches = nativeSuccess
      ? owner.checkpointKind === "ProviderNative" &&
        owner.bindingFingerprint ===
          nativeManifest.resolvedModelBindingFingerprint &&
        owner.checkpointRef !== null &&
        nativeStateRef?._tag === "ContinuationState" &&
        owner.checkpointRef === nativeStateRef.stateRef
      : owner.checkpointKind === "Summary" &&
        owner.bindingFingerprint === null &&
        typeof owner.checkpointRef === "string" &&
        owner.checkpointRef.length > 0;
    return (
      owner.contextEpoch === chain.replacement.contextEpoch &&
      owner.producerExecutionId === execution.executionId &&
      owner.producerProviderTurnId === chain.compaction.providerTurnId &&
      kindMatches &&
      ownerSource !== undefined &&
      ownerSource.rootWorkspaceId === execution.workspaceId &&
      ownerSource.fromEpoch === chain.compaction.contextEpoch &&
      ownerSource.toEpoch === owner.contextEpoch &&
      ownerSource.currentMessageId === messageId &&
      ownerSource.producerExecutionId === execution.executionId &&
      ownerSource.producerProviderTurnId === chain.compaction.providerTurnId &&
      nested !== undefined &&
      nested.rootWorkspaceId === ownerSource.rootWorkspaceId &&
      nested.fromEpoch === ownerSource.fromEpoch &&
      nested.toEpoch === ownerSource.toEpoch &&
      nested.currentMessageId === ownerSource.currentMessageId &&
      JSON.stringify(nested.coveredSources) ===
        JSON.stringify(ownerSource.coveredSources) &&
      JSON.stringify(nested.coveredThrough) ===
        JSON.stringify(ownerSource.coveredThrough) &&
      JSON.stringify(nested.fromFrontier) ===
        JSON.stringify(ownerSource.fromFrontier) &&
      nested.currentRunningJobRevision ===
        ownerSource.currentRunningJobRevision &&
      nested.currentRunningAttemptNo === ownerSource.currentRunningAttemptNo &&
      nested.currentAdmissionJobRevision ===
        ownerSource.currentAdmissionJobRevision
    );
  });

const verifySessionCheckpointOwner = (params: {
  readonly execution: Execution;
  readonly current: AgentLoopStepRecord;
  readonly chain: CompactionChain;
  readonly nativeManifest: Record<string, unknown>;
  readonly nativeSourceStep: Record<string, unknown> | undefined;
  readonly nativeSuccess: boolean;
  readonly nativeStateRefValue: string | undefined;
  readonly summaryText: string;
  readonly sessions: SessionRepositoryService;
  readonly tx: TransactionPortService;
  readonly failure: (cause: unknown) => ExecutionDriverError;
}) =>
  Effect.gen(function* () {
    const {
      execution,
      current,
      chain,
      nativeManifest,
      nativeSourceStep,
      nativeSuccess,
      nativeStateRefValue,
      summaryText,
      sessions,
      tx,
      failure,
    } = params;
    const nativeSourceStepMatches =
      nativeSourceStep !== undefined &&
      nativeSourceStep.executionId === current.identity.executionId &&
      nativeSourceStep.logicalStepNo === current.identity.logicalStepNo &&
      nativeSourceStep.repairAttempt === current.identity.repairAttempt &&
      nativeSourceStep.providerTurnId === current.providerTurnId;
    const sessionOption = yield* tx
      .transact(sessions.findById(execution.sessionId))
      .pipe(Effect.mapError(failure));
    if (Option.isNone(sessionOption)) {
      return false;
    }
    const timeline = yield* tx
      .transact(
        sessions.listRecentEntries(
          execution.sessionId,
          SESSION_TIMELINE_ENTRY_LIMIT,
        ),
      )
      .pipe(Effect.mapError(failure));
    if (nativeSuccess) {
      const projection = projectSessionTimeline(
        timeline,
        String(nativeManifest.resolvedModelBindingFingerprint),
        true,
      );
      const checkpoint = projection.nativeCheckpoint;
      return (
        Number(sessionOption.value.contextEpoch) ===
          Number(chain.replacement.contextEpoch) &&
        nativeSourceStepMatches &&
        checkpoint !== undefined &&
        checkpoint.providerTurnId === chain.compaction.providerTurnId &&
        checkpoint.fromEpoch === Number(chain.compaction.contextEpoch) &&
        checkpoint.toEpoch === Number(chain.replacement.contextEpoch) &&
        checkpoint.bindingMatches &&
        checkpoint.bindingFingerprint ===
          nativeManifest.resolvedModelBindingFingerprint &&
        checkpoint.opaqueItemRef === nativeStateRefValue
      );
    }
    const expectedSummaryRef = `summary:${sha256Hex(summaryText)}`;
    const summaryCheckpointPresent = timeline.some((entry) => {
      if (
        entry.source?.kind !== "CompactionTurn" ||
        entry.source.ref !== chain.compaction.providerTurnId ||
        typeof entry.payload !== "object" ||
        entry.payload === null
      ) {
        return false;
      }
      const payload = entry.payload as Record<string, unknown>;
      return (
        payload._tag === "CompactionCheckpoint" &&
        payload.implementation === "Summary" &&
        Number(payload.fromEpoch) === Number(chain.compaction.contextEpoch) &&
        Number(payload.toEpoch) === Number(chain.replacement.contextEpoch) &&
        payload.summaryRef === expectedSummaryRef &&
        payload.summaryText === summaryText
      );
    });
    return (
      Number(sessionOption.value.contextEpoch) ===
        Number(chain.replacement.contextEpoch) &&
      (nativeSourceStep === undefined || nativeSourceStepMatches) &&
      summaryCheckpointPresent
    );
  });

/** Verify an overflow compaction + replacement chain when primary step manifest binding fails. */
export const verifyOverflowReplacementChain = (params: {
  readonly execution: Execution;
  readonly current: AgentLoopStepRecord;
  readonly loopSteps: AgentLoopStepStoreService;
  readonly providerTurns: ProviderTurnStoreService;
  readonly conversationCheckpointStore: ConversationCheckpointStoreService;
  readonly sessions: SessionRepositoryService;
  readonly tx: TransactionPortService;
  readonly failure: (cause: unknown) => ExecutionDriverError;
}) =>
  Effect.gen(function* () {
    const {
      execution,
      current,
      loopSteps,
      providerTurns,
      conversationCheckpointStore,
      sessions,
      tx,
      failure,
    } = params;
    const providerLinks = yield* tx
      .transact(loopSteps.listProviderTurnLinks(current.identity))
      .pipe(Effect.mapError(failure));
    const chain = resolveOverflowReplacementChain(
      providerLinks,
      current.identity,
      String(current.providerTurnId),
    );
    let p20ReplacementGateStage = `chain=${chain !== undefined}`;
    if (chain === undefined) {
      return { manifestBound: false, p20ReplacementGateStage };
    }
    const [
      sourceInferenceReceipt,
      replacementManifest,
      replacementReceipt,
      compactionManifest,
      compactionReceipt,
    ] = yield* Effect.all(
      [
        tx.transact(
          providerTurns.findSettledResult(chain.inference.providerTurnId),
        ),
        tx.transact(
          providerTurns.findManifestByTurn(chain.replacement.providerTurnId),
        ),
        tx.transact(
          providerTurns.findSettledResult(chain.replacement.providerTurnId),
        ),
        tx.transact(
          providerTurns.findManifestByTurn(chain.compaction.providerTurnId),
        ),
        tx.transact(
          providerTurns.findSettledResult(chain.compaction.providerTurnId),
        ),
      ],
      { concurrency: 1 },
    ).pipe(Effect.mapError(failure));
    const replacementManifestBound = isV20OverflowReplacementManifestBound({
      step: current,
      sessionId: String(execution.sessionId),
      chain,
      manifest: replacementManifest,
      settled: replacementReceipt,
    });
    const replacementManifestFailures =
      p20OverflowReplacementManifestBindingFailures({
        step: current,
        sessionId: String(execution.sessionId),
        chain,
        manifest: replacementManifest,
        settled: replacementReceipt,
      });
    p20ReplacementGateStage += `;replacement=${replacementManifestBound}:${replacementManifestFailures.join(",")}`;
    const evaluated = evaluateCompactionTurn({
      execution,
      current,
      chain,
      sourceInferenceReceipt,
      compactionManifest,
      compactionReceipt,
    });
    let checkpointOwnerCurrent = false;
    if (
      replacementManifestBound &&
      evaluated.compactionSuccess &&
      evaluated.nativeManifest !== undefined &&
      compactionReceipt._tag === "SettledSuccess"
    ) {
      const episode = executionEpisode(execution);
      const nativeStateRef = compactionReceipt.canonicalEvents.find(
        (event) => event._tag === "ContinuationState",
      );
      const nativeStateRefValue =
        nativeStateRef?._tag === "ContinuationState"
          ? nativeStateRef.stateRef
          : undefined;
      if (episode?._tag === "ConversationResponseEpisode") {
        checkpointOwnerCurrent = yield* verifyConversationCheckpointOwner({
          execution,
          messageId: episode.messageId,
          chain,
          nativeManifest: evaluated.nativeManifest,
          nativeSuccess: evaluated.nativeSuccess,
          nativeStateRef:
            nativeStateRef?._tag === "ContinuationState"
              ? nativeStateRef
              : undefined,
          conversationCheckpointStore,
          tx,
          failure,
        });
      } else {
        checkpointOwnerCurrent = yield* verifySessionCheckpointOwner({
          execution,
          current,
          chain,
          nativeManifest: evaluated.nativeManifest,
          nativeSourceStep: evaluated.nativeSourceStep,
          nativeSuccess: evaluated.nativeSuccess,
          nativeStateRefValue,
          summaryText: evaluated.summaryText,
          sessions,
          tx,
          failure,
        });
      }
    }
    const manifestBound =
      replacementManifestBound &&
      evaluated.compactionSuccess &&
      checkpointOwnerCurrent;
    p20ReplacementGateStage += `;native=${evaluated.nativeSuccess};summary=${evaluated.summarySuccess};owner=${checkpointOwnerCurrent};bound=${manifestBound}`;
    return { manifestBound, p20ReplacementGateStage };
  });

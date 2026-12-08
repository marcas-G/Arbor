import {
  ContextEpochNumber,
  providerTurnOverflowReplacementId as makeOverflowReplacementProviderTurnId,
  parse,
} from "@arbor/domain";
import type {
  AgentLoopStepFence,
  AgentLoopStepIdentity,
  AgentLoopStepProviderTurnLink,
  AgentLoopStepStoreService,
  ExecutionDriverError,
  ProviderTurnStoreService,
  SessionRepositoryService,
  SettledProviderTurnResult,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  type ModelDecisionOutcome,
  safetyStop,
} from "../../agent-loop-policy.js";
import {
  decodeUniqueNativePortableFrontier,
  portableRequestHasNativeCheckpoint,
} from "../../checkpoint/native-evidence.js";
import {
  commitRecoveredNativeCompaction,
  runSummaryCompaction,
  type SummaryCompactionInput,
} from "../../compaction-coordinator.js";
import type { ModelDecisionDependencies } from "../contract.js";
import type { WorkOverflowError } from "./errors.js";
import type { OverflowRecoveryState } from "./overflow-state.js";

export type WorkOverflowDependencies = Pick<
  ModelDecisionDependencies,
  "input" | "capability" | "tx" | "sessions" | "options" | "now"
> & {
  readonly loopSteps: AgentLoopStepStoreService;
  readonly loopStepFence: AgentLoopStepFence;
  readonly providerTurns: ProviderTurnStoreService;
};

export type WorkOverflowResult =
  | { readonly _tag: "Ready"; readonly overflow: OverflowRecoveryState }
  | { readonly _tag: "Restart"; readonly overflow: OverflowRecoveryState }
  | { readonly _tag: "Complete"; readonly outcome: ModelDecisionOutcome };

const mismatch = () =>
  Effect.fail<WorkOverflowError>({
    _tag: "AgentLoopStepReplayBindingMismatch",
  });

export const recoverUnsettledOverflowCompaction = (
  dependencies: WorkOverflowDependencies,
  phase: {
    readonly turn: number;
    readonly currentBindingFingerprint: string;
    readonly compactionLink: AgentLoopStepProviderTurnLink;
    readonly compactionReceipt: Extract<
      SettledProviderTurnResult,
      { readonly _tag: "NotFound" | "Unsettled" }
    >;
    readonly compactionManifest: {
      readonly manifestJson: string;
      readonly portableRequestJson: string;
    } | null;
  },
): Effect.Effect<
  {
    readonly resumeOverflowCompactionProviderTurnId: AgentLoopStepProviderTurnLink["providerTurnId"];
    readonly resumeOverflowNativeCompaction: boolean;
    readonly resumeOverflowNativeCompactionInput?: {
      readonly manifestJson: string;
      readonly request: NonNullable<
        ReturnType<typeof decodeUniqueNativePortableFrontier>
      >["request"];
    };
  },
  WorkOverflowError
> =>
  Effect.gen(function* () {
    const { input, capability, tx, sessions } = dependencies;
    const {
      turn,
      currentBindingFingerprint,
      compactionLink,
      compactionReceipt,
      compactionManifest,
    } = phase;
    const existingCompactionTurn =
      compactionReceipt._tag === "Unsettled"
        ? compactionReceipt.turn
        : undefined;
    const existingNativeCompaction =
      existingCompactionTurn?.outputContractRef ===
      "provider-native-compaction-v1";
    const currentSession = yield* tx.transact(
      sessions.findById(input.execution.sessionId),
    );
    if (
      (compactionReceipt._tag === "NotFound" && compactionManifest !== null) ||
      (existingCompactionTurn !== undefined &&
        (existingCompactionTurn.providerTurnId !==
          compactionLink.providerTurnId ||
          existingCompactionTurn.executionId !== input.execution.executionId ||
          existingCompactionTurn.sessionId !== input.execution.sessionId ||
          existingCompactionTurn.contextEpoch !== compactionLink.contextEpoch ||
          existingCompactionTurn.modelRef !== capability.modelRef ||
          existingCompactionTurn.outputContractRef !==
            (existingNativeCompaction
              ? "provider-native-compaction-v1"
              : "compaction-result-v1") ||
          compactionManifest === null)) ||
      Option.isNone(currentSession) ||
      Number(currentSession.value.contextEpoch) !==
        Number(compactionLink.contextEpoch)
    ) {
      return yield* mismatch();
    }
    if (existingNativeCompaction) {
      const nativeFrontier =
        compactionManifest === null
          ? null
          : decodeUniqueNativePortableFrontier(
              compactionManifest.manifestJson,
              compactionManifest.portableRequestJson,
            );
      const nativeManifest = nativeFrontier?.manifest;
      if (
        nativeFrontier === null ||
        nativeManifest === undefined ||
        compactionReceipt._tag !== "Unsettled" ||
        compactionManifest === null ||
        nativeManifest.providerTurnId !== compactionLink.providerTurnId ||
        nativeManifest.executionId !== input.execution.executionId ||
        nativeManifest.sessionId !== input.execution.sessionId ||
        nativeManifest.contextEpoch !== compactionLink.contextEpoch ||
        nativeManifest.operationKind !== "CompactionNative" ||
        nativeManifest.logicalStepNo !== turn ||
        nativeManifest.modelRef !== capability.modelRef ||
        nativeManifest.outputContractRef !== "provider-native-compaction-v1" ||
        nativeManifest.resolvedModelBindingFingerprint !==
          currentBindingFingerprint ||
        nativeFrontier.request.modelRef !== capability.modelRef
      ) {
        return yield* mismatch();
      }
      return {
        resumeOverflowCompactionProviderTurnId: compactionLink.providerTurnId,
        resumeOverflowNativeCompaction: true,
        resumeOverflowNativeCompactionInput: {
          manifestJson: compactionManifest.manifestJson,
          request: nativeFrontier.request,
        },
      };
    }
    return {
      resumeOverflowCompactionProviderTurnId: compactionLink.providerTurnId,
      resumeOverflowNativeCompaction: false,
    };
  });

export const recoverSettledNativeOverflowCompaction = (
  dependencies: WorkOverflowDependencies,
  phase: {
    readonly turn: number;
    readonly loopStepIdentity: AgentLoopStepIdentity;
    readonly providerTurnLinks: ReadonlyArray<AgentLoopStepProviderTurnLink>;
    readonly compactionLink: AgentLoopStepProviderTurnLink;
    readonly compactionReceipt: Extract<
      SettledProviderTurnResult,
      { readonly _tag: "SettledSuccess" }
    >;
    readonly compactionManifest: {
      readonly manifestJson: string;
      readonly portableRequestJson: string;
    } | null;
    readonly currentBindingFingerprint: string;
    readonly providerNativeSupported: boolean;
    readonly compactionDependencies: Parameters<typeof runSummaryCompaction>[1];
    readonly readExecutionTimeline: () => ReturnType<
      SessionRepositoryService["listRecentEntries"]
    >;
    readonly loadWorkCompactionPinning: () => Effect.Effect<
      Pick<
        SummaryCompactionInput,
        "pinnedInstructions" | "pinnedInstructionFragments" | "controlBasis"
      >,
      ExecutionDriverError
    >;
  },
): Effect.Effect<
  | {
      readonly _tag: "Restart";
      readonly overflowReplacementProviderTurnId: AgentLoopStepProviderTurnLink["providerTurnId"];
    }
  | { readonly _tag: "Continue" }
  | { readonly _tag: "Complete"; readonly outcome: ModelDecisionOutcome },
  WorkOverflowError
> =>
  Effect.gen(function* () {
    const {
      input,
      capability,
      tx,
      loopSteps,
      loopStepFence,
      sessions,
      options,
      now,
    } = dependencies;
    const {
      turn,
      loopStepIdentity,
      providerTurnLinks,
      compactionLink,
      compactionReceipt,
      compactionManifest,
      currentBindingFingerprint,
      providerNativeSupported,
      compactionDependencies,
      readExecutionTimeline,
      loadWorkCompactionPinning,
    } = phase;
    if (
      compactionReceipt.evidenceVersion !== "provider-success-v1" ||
      compactionReceipt.finishReason !== "Stop" ||
      compactionReceipt.turn.providerTurnId !== compactionLink.providerTurnId ||
      compactionReceipt.turn.executionId !== input.execution.executionId ||
      compactionReceipt.turn.sessionId !== input.execution.sessionId ||
      compactionReceipt.turn.contextEpoch !== compactionLink.contextEpoch ||
      compactionManifest === null ||
      compactionManifest.manifestJson !== compactionReceipt.manifestJson
    ) {
      return yield* mismatch();
    }
    let nativeManifest: Record<string, unknown>;
    try {
      const manifest = JSON.parse(compactionManifest.manifestJson) as unknown;
      if (
        typeof manifest !== "object" ||
        manifest === null ||
        Array.isArray(manifest)
      ) {
        return yield* mismatch();
      }
      nativeManifest = manifest as Record<string, unknown>;
    } catch {
      return yield* mismatch();
    }
    const nativeFrontier = decodeUniqueNativePortableFrontier(
      compactionManifest.manifestJson,
      compactionManifest.portableRequestJson,
    );
    if (
      nativeFrontier === null &&
      portableRequestHasNativeCheckpoint(
        compactionManifest.portableRequestJson,
      ) &&
      options.qualificationProbe !== undefined
    ) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: "NestedNativeFrontierRejected",
            executionId: String(input.execution.executionId),
            providerTurnId: String(compactionLink.providerTurnId),
          }) ?? Promise.resolve(),
      );
    }
    const nativeContinuationStates = compactionReceipt.canonicalEvents.filter(
      (event) => event._tag === "ContinuationState",
    );
    if (
      nativeFrontier === null ||
      nativeManifest.providerTurnId !== compactionLink.providerTurnId ||
      nativeManifest.executionId !== input.execution.executionId ||
      nativeManifest.sessionId !== input.execution.sessionId ||
      nativeManifest.contextEpoch !== compactionLink.contextEpoch ||
      nativeManifest.operationKind !== "CompactionNative" ||
      nativeManifest.logicalStepNo !== turn ||
      typeof nativeManifest.modelRef !== "string" ||
      typeof nativeManifest.resolvedModelBindingFingerprint !== "string" ||
      !/^p16fp_[0-9a-f]{64}$/u.test(
        nativeManifest.resolvedModelBindingFingerprint,
      ) ||
      nativeFrontier.request.modelRef !== nativeManifest.modelRef ||
      nativeContinuationStates.length !== 1 ||
      nativeContinuationStates[0]?._tag !== "ContinuationState"
    ) {
      return yield* mismatch();
    }
    const nativeStateRef = nativeContinuationStates[0].stateRef;
    const currentSession = yield* tx.transact(
      sessions.findById(input.execution.sessionId),
    );
    if (Option.isNone(currentSession)) return yield* mismatch();
    const currentEpoch = Number(currentSession.value.contextEpoch);
    const compactionEpoch = Number(compactionLink.contextEpoch);
    if (
      currentEpoch !== compactionEpoch &&
      currentEpoch !== compactionEpoch + 1
    ) {
      return yield* mismatch();
    }
    const recentEntries = yield* tx.transact(readExecutionTimeline());
    const nativeCheckpointEntries = recentEntries.filter(
      (entry) =>
        entry.source?.kind === "CompactionTurn" &&
        entry.source.ref === compactionLink.providerTurnId &&
        typeof entry.payload === "object" &&
        entry.payload !== null &&
        (entry.payload as { readonly _tag?: unknown })._tag ===
          "CompactionCheckpoint" &&
        (entry.payload as { readonly implementation?: unknown })
          .implementation === "ProviderNative",
    );
    if (
      (currentEpoch === compactionEpoch &&
        nativeCheckpointEntries.length !== 0) ||
      (currentEpoch === compactionEpoch + 1 &&
        (nativeCheckpointEntries.length !== 1 ||
          (
            nativeCheckpointEntries[0]?.payload as
              | Record<string, unknown>
              | undefined
          )?.opaqueItemRef !== nativeStateRef ||
          (
            nativeCheckpointEntries[0]?.payload as
              | Record<string, unknown>
              | undefined
          )?.bindingFingerprint !==
            nativeManifest.resolvedModelBindingFingerprint))
    ) {
      return yield* mismatch();
    }
    const bindingMatches =
      providerNativeSupported &&
      nativeManifest.resolvedModelBindingFingerprint ===
        currentBindingFingerprint;
    if (!bindingMatches && options.qualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          options.qualificationProbe?.({
            boundary: "AH19NativeCheckpointRecovery",
            stage: "SettledNativeReceiptBindingMismatch",
            executionId: String(input.execution.executionId),
            providerTurnId: String(compactionLink.providerTurnId),
          }) ?? Promise.resolve(),
      );
    }
    const replacementProviderTurnId = makeOverflowReplacementProviderTurnId(
      input.execution.executionId,
      turn,
    );
    let replacementEpoch: number;
    if (bindingMatches) {
      if (currentEpoch === compactionEpoch) {
        const committed = yield* commitRecoveredNativeCompaction(
          {
            execution: input.execution,
            providerTurnId: compactionLink.providerTurnId,
            expectedEpoch: compactionLink.contextEpoch,
            bindingFingerprint: currentBindingFingerprint,
            opaqueItemRef: nativeStateRef,
            fence: loopStepFence,
          },
          {
            sessions,
            tx,
            ...(options.qualificationProbe === undefined
              ? {}
              : { qualificationProbe: options.qualificationProbe }),
          },
        );
        replacementEpoch = Number(committed.newEpoch);
      } else {
        replacementEpoch = compactionEpoch + 1;
      }
    } else if (currentEpoch === compactionEpoch) {
      const compacted = yield* runSummaryCompaction(
        {
          execution: input.execution,
          logicalStepNo: compactionLink.identity.logicalStepNo,
          sourceAgentLoopStep: {
            executionId: String(compactionLink.identity.executionId),
            logicalStepNo: compactionLink.identity.logicalStepNo,
            repairAttempt: compactionLink.identity.repairAttempt,
            providerTurnId: String(compactionLink.predecessorProviderTurnId),
          },
          currentEpoch: compactionLink.contextEpoch,
          modelRef: capability.modelRef,
          ...(options.secretRef === undefined
            ? {}
            : { secretRef: options.secretRef }),
          bindingFingerprint: currentBindingFingerprint,
          inputFrontier: nativeFrontier.inputFrontier,
          contextRefs: nativeFrontier.contextRefs,
          inputItems: nativeFrontier.inputItems,
          ...(yield* loadWorkCompactionPinning()),
          maxInputTokens: Math.max(1024, capability.contextWindow - 3072),
          fence: loopStepFence,
        },
        compactionDependencies,
      );
      if ("_tag" in compacted) {
        return {
          _tag: "Complete",
          outcome: {
            _tag: "Settle",
            settlement: safetyStop("RuntimeSafetyStop"),
          },
        };
      }
      replacementEpoch = Number(compacted.newEpoch);
    } else {
      replacementEpoch = Number.NaN;
    }
    if (!Number.isFinite(replacementEpoch)) {
      return { _tag: "Continue" };
    }
    if (
      replacementEpoch !==
      currentEpoch + (currentEpoch === compactionEpoch ? 1 : 0)
    ) {
      return yield* mismatch();
    }
    const existingReplacement = providerTurnLinks.filter(
      (link) => link.role === "OverflowReplacement",
    );
    if (existingReplacement.length > 1) return yield* mismatch();
    const existingReplacementLink = existingReplacement[0];
    if (existingReplacementLink !== undefined) {
      if (
        existingReplacementLink.providerTurnId !== replacementProviderTurnId ||
        existingReplacementLink.predecessorProviderTurnId !==
          compactionLink.providerTurnId ||
        Number(existingReplacementLink.contextEpoch) !== replacementEpoch
      ) {
        return yield* mismatch();
      }
    } else {
      yield* tx.transact(
        loopSteps.ensureProviderTurnLink(
          {
            identity: loopStepIdentity,
            overflowOrdinal: 0,
            role: "OverflowReplacement",
            providerTurnId: replacementProviderTurnId,
            predecessorProviderTurnId: compactionLink.providerTurnId,
            contextEpoch: parse(ContextEpochNumber)(replacementEpoch),
            state: "Prepared",
            createdAt: yield* now(),
          },
          loopStepFence,
        ),
      );
    }
    return {
      _tag: "Restart",
      overflowReplacementProviderTurnId: replacementProviderTurnId,
    };
  });

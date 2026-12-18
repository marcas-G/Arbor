import {
  ContextEpochNumber,
  type Execution,
  type ProviderTurnId,
  parse,
  providerTurnNativeCompactionId,
  providerTurnSummaryCompactionId,
  workEpisode,
} from "@arbor/domain";
import type {
  ExecutionActivity,
  PortableInputItem,
  PortableModelRequestV2,
  PortableOperationKind,
  ProviderCancellationSignal,
  ProviderExecutionPolicyOverrides,
  ProviderRunResult,
  ProviderRuntimeService,
  ProviderTurnStoreService,
  SecretRef,
  SessionCompactionCommit,
  SessionRepositoryService,
  SessionWriteFence,
  TransactionPortService,
} from "@arbor/ports";
import { sessionCausalBindingForWork, sha256Hex } from "@arbor/ports";
import { Effect } from "effect";
import { boundCompactionInputItems } from "./compaction-input-bounds.js";
import { buildStructuredCompactionInstruction } from "./compaction-prompt.js";
import type { AgentLoopQualificationProbe } from "./qualification-probe.js";

export { boundCompactionInputItems };

export interface SummaryCompactionInput {
  readonly execution: Execution;
  readonly logicalStepNo: number;
  /** Durable AgentLoopStep that owns this explicit compaction ProviderTurn. */
  readonly sourceAgentLoopStep?: {
    readonly executionId: string;
    readonly logicalStepNo: number;
    readonly repairAttempt: number;
    readonly providerTurnId: string;
  };
  readonly currentEpoch: ContextEpochNumber;
  readonly modelRef: string;
  readonly secretRef?: SecretRef;
  readonly executionPolicyOverrides?: ProviderExecutionPolicyOverrides;
  readonly admissionDeploymentKey?: string;
  readonly admissionIsLocalEndpoint?: boolean;
  readonly bindingFingerprint: string;
  /** Exact portable Session frontier which produced this compaction request. */
  readonly inputFrontier?: {
    readonly firstSequence: number | null;
    readonly lastSequence: number | null;
  };
  /** Exact source refs for the portable Session input items. */
  readonly contextRefs?: ReadonlyArray<string>;
  readonly inputItems: ReadonlyArray<PortableInputItem>;
  /** Work's canonical hard instructions stay pinned independently of the
   * Session frontier, including on an explicit compaction Provider request. */
  readonly pinnedInstructions?: ReadonlyArray<
    PortableModelRequestV2["instructions"][number]
  >;
  readonly pinnedInstructionFragments?: ReadonlyArray<{
    readonly identity: string;
    readonly revision: number;
    readonly hash: string;
    readonly source: string;
    readonly scope: string;
  }>;
  readonly controlBasis?: {
    readonly projectPolicyRevision: number;
    readonly workspacePolicyRevision: number;
    readonly responsibilityRevision: number;
    readonly resourceBoundaryRevision: number;
    readonly workId?: string;
    readonly workRevision?: number;
    readonly authorizationDigest: string;
    readonly environmentRevision: string;
  };
  /** Exact durable Native request when P9 is retrying its pinned Turn. */
  readonly nativeRecovery?: {
    readonly manifestJson: string;
    readonly request: PortableModelRequestV2;
  };
  readonly maxInputTokens?: number;
  readonly focusHint?: string;
  readonly cancellationSignal?: ProviderCancellationSignal;
  readonly fence: SessionWriteFence;
}

interface CompactionDependencies {
  readonly providerRuntime: ProviderRuntimeService;
  readonly providerTurns?: ProviderTurnStoreService;
  readonly sessions: SessionRepositoryService;
  readonly tx: TransactionPortService;
  readonly cancellationSignal?: ProviderCancellationSignal;
  readonly admitProviderTurn?: (
    operationKind: PortableOperationKind,
    compiledRequestHash: string,
  ) => Effect.Effect<{
    readonly activity: ExecutionActivity;
    readonly decision: "Continue" | "Stop";
  }>;
  readonly completeProviderTurn?: (
    activity: ExecutionActivity,
    attemptNo?: number,
  ) => Effect.Effect<"Continue" | "Stop">;
  /** Explicit test-only crash boundary; absent in production. */
  readonly qualificationProbe?: AgentLoopQualificationProbe;
}

const commitCheckpointEpoch = (
  input: {
    readonly execution: Execution;
    readonly providerTurnId: ProviderTurnId;
    readonly expectedEpoch: ContextEpochNumber;
    readonly nextEpoch: ContextEpochNumber;
    readonly checkpoint: SessionCompactionCommit["checkpoint"];
    readonly fence: SessionWriteFence;
  },
  deps: Pick<CompactionDependencies, "sessions" | "tx" | "qualificationProbe">,
) =>
  Effect.gen(function* () {
    const workBinding = workEpisode(input.execution);
    const causalBinding =
      workBinding === null
        ? undefined
        : sessionCausalBindingForWork({
            projectId: input.execution.projectId,
            workspaceId: input.execution.workspaceId,
            workId: workBinding.workId,
            executionId: input.execution.executionId,
            causedByRef: String(input.providerTurnId),
          });
    const probe = deps.qualificationProbe;
    const probeIdentity = {
      executionId: String(input.execution.executionId),
      providerTurnId: String(input.providerTurnId),
    };
    if (probe !== undefined) {
      yield* Effect.promise(() =>
        probe({
          boundary: "AH17BeforeCheckpointEpochCommit",
          ...probeIdentity,
        }),
      );
    }
    const committed = yield* deps.tx.transact(
      deps.sessions.commitCompaction(
        input.execution.sessionId,
        {
          expectedEpoch: input.expectedEpoch,
          nextEpoch: input.nextEpoch,
          checkpoint: input.checkpoint,
          source: { kind: "CompactionTurn", ref: input.providerTurnId },
          contentHash: sha256Hex(JSON.stringify(input.checkpoint)),
          ...(causalBinding === undefined ? {} : { causalBinding }),
        },
        input.fence,
      ),
    );
    if (probe !== undefined) {
      yield* Effect.promise(() =>
        probe({
          boundary: "AH17AfterCheckpointEpochCommit",
          ...probeIdentity,
        }),
      );
    }
    return committed;
  });

export const runSummaryCompaction = (
  input: SummaryCompactionInput,
  deps: CompactionDependencies,
) =>
  Effect.gen(function* () {
    const providerTurnId = providerTurnSummaryCompactionId(
      input.execution.executionId,
      input.logicalStepNo,
      input.currentEpoch,
    );
    const nextEpoch = parse(ContextEpochNumber)(Number(input.currentEpoch) + 1);
    const boundedInputItems = boundCompactionInputItems(
      input.inputItems,
      input.maxInputTokens,
    );
    const request = {
      requestVersion: 2 as const,
      operationKind: "CompactionSummary" as const,
      modelRef: input.modelRef,
      instructions: [
        {
          slotId: "compaction",
          authorityRole: "A0",
          text: buildStructuredCompactionInstruction({
            scope: "execution",
            ...(input.focusHint !== undefined
              ? { focusHint: input.focusHint }
              : {}),
          }),
        },
        ...(input.pinnedInstructions ?? []),
      ],
      inputItems: boundedInputItems,
      toolDefinitions: [],
      outputContractRef: "compaction-result-v1",
      budget: { maxOutputTokens: 2048 },
      cacheHints: [],
    };
    const manifest = {
      providerTurnId,
      executionId: input.execution.executionId,
      sessionId: input.execution.sessionId,
      contextEpoch: input.currentEpoch,
      modelRef: input.modelRef,
      outputContractRef: "compaction-result-v1",
      compiledRequestHash: sha256Hex(JSON.stringify(request)),
      operationKind: "CompactionSummary" as const,
      logicalStepNo: input.logicalStepNo,
      ...(input.sourceAgentLoopStep === undefined
        ? {}
        : { sourceAgentLoopStep: input.sourceAgentLoopStep }),
      resolvedModelBindingFingerprint: input.bindingFingerprint,
      ...(input.inputFrontier === undefined
        ? {}
        : { inputFrontier: input.inputFrontier }),
      ...(input.contextRefs === undefined
        ? {}
        : { contextRefs: input.contextRefs }),
      ...(input.pinnedInstructionFragments === undefined
        ? {}
        : { instructionFragments: input.pinnedInstructionFragments }),
      ...(input.controlBasis === undefined
        ? {}
        : { controlBasis: input.controlBasis }),
    };
    const settledReceipt =
      deps.providerTurns === undefined
        ? undefined
        : yield* deps.tx.transact(
            deps.providerTurns.findSettledResult(providerTurnId),
          );
    if (
      settledReceipt?._tag === "SettledFailure" ||
      settledReceipt?._tag === "SettledEvidenceInvalid"
    ) {
      return { _tag: "SafetyStop" as const };
    }
    let result: ProviderRunResult;
    if (settledReceipt?._tag === "SettledSuccess") {
      if (
        settledReceipt.turn.executionId !== input.execution.executionId ||
        settledReceipt.turn.sessionId !== input.execution.sessionId ||
        settledReceipt.turn.contextEpoch !== input.currentEpoch ||
        settledReceipt.turn.modelRef !== input.modelRef ||
        settledReceipt.turn.outputContractRef !== "compaction-result-v1"
      ) {
        return yield* Effect.fail({
          _tag: "SummaryCompactionInvalid" as const,
          reason: "settled summary compaction receipt binding mismatch",
        });
      }
      result = {
        events: settledReceipt.canonicalEvents,
        attemptNo: settledReceipt.attemptNo,
        retryDecisions: [],
      };
    } else {
      const providerAdmission =
        deps.admitProviderTurn === undefined
          ? undefined
          : yield* deps.admitProviderTurn(
              manifest.operationKind,
              manifest.compiledRequestHash,
            );
      if (providerAdmission?.decision === "Stop") {
        return { _tag: "SafetyStop" as const };
      }
      const cancellationSignal =
        input.cancellationSignal ?? deps.cancellationSignal;
      const providerResult = yield* Effect.match(
        deps.providerRuntime.runTurn({
          providerTurnId,
          executionId: input.execution.executionId,
          sessionId: input.execution.sessionId,
          contextEpoch: input.currentEpoch,
          modelRef: input.modelRef,
          ...(input.secretRef === undefined
            ? {}
            : { secretRef: input.secretRef }),
          ...(input.executionPolicyOverrides === undefined
            ? {}
            : { executionPolicyOverrides: input.executionPolicyOverrides }),
          ...(cancellationSignal === undefined ? {} : { cancellationSignal }),
          outputContractRef: "compaction-result-v1",
          manifestJson: JSON.stringify(manifest),
          request,
          admissionHint: {
            lane: "interactive",
            fairKey: String(input.execution.workspaceId),
            ...(input.admissionDeploymentKey !== undefined
              ? { deploymentKey: input.admissionDeploymentKey }
              : {}),
            ...(input.admissionIsLocalEndpoint !== undefined
              ? { isLocalEndpoint: input.admissionIsLocalEndpoint }
              : {}),
          },
        }),
        {
          onFailure: (cause) => ({ ok: false as const, cause }),
          onSuccess: (value) => ({ ok: true as const, value }),
        },
      );
      if (
        providerAdmission !== undefined &&
        deps.completeProviderTurn !== undefined
      ) {
        const endDecision = yield* deps.completeProviderTurn(
          providerAdmission.activity,
          providerResult.ok ? providerResult.value.attemptNo : undefined,
        );
        if (endDecision === "Stop") return { _tag: "SafetyStop" as const };
      }
      if (!providerResult.ok) return yield* Effect.fail(providerResult.cause);
      result = providerResult.value;
    }
    const summary = result.events
      .flatMap((event) => (event._tag === "TextDelta" ? [event.text] : []))
      .join("")
      .trim();
    if (summary.length === 0) {
      return yield* Effect.fail({
        _tag: "SummaryCompactionInvalid" as const,
        reason: "provider returned no summary text",
      });
    }
    const checkpoint = {
      _tag: "CompactionCheckpoint" as const,
      implementation: "Summary" as const,
      fromEpoch: input.currentEpoch,
      toEpoch: nextEpoch,
      retainedFrontierRef: `frontier:${input.execution.sessionId}:${input.currentEpoch}`,
      summaryRef: `summary:${sha256Hex(summary)}`,
      summaryText: summary,
      bindingFingerprint: null,
    };
    yield* commitCheckpointEpoch(
      {
        execution: input.execution,
        providerTurnId,
        expectedEpoch: input.currentEpoch,
        nextEpoch,
        checkpoint,
        fence: input.fence,
      },
      deps,
    );
    return { newEpoch: nextEpoch, providerTurnId, summary };
  });

export const runNativeCompaction = (
  input: SummaryCompactionInput,
  deps: CompactionDependencies,
) =>
  Effect.gen(function* () {
    const providerTurnId = providerTurnNativeCompactionId(
      input.execution.executionId,
      input.logicalStepNo,
      input.currentEpoch,
    );
    const nextEpoch = parse(ContextEpochNumber)(Number(input.currentEpoch) + 1);
    const boundedInputItems =
      input.nativeRecovery !== undefined
        ? input.nativeRecovery.request.inputItems
        : boundCompactionInputItems(input.inputItems, input.maxInputTokens);
    const request = input.nativeRecovery?.request ?? {
      requestVersion: 2 as const,
      operationKind: "CompactionNative" as const,
      modelRef: input.modelRef,
      instructions: input.pinnedInstructions ?? [],
      inputItems: boundedInputItems,
      toolDefinitions: [],
      outputContractRef: "provider-native-compaction-v1",
      budget: { maxOutputTokens: 0 },
      cacheHints: [],
    };
    const manifest = {
      providerTurnId,
      executionId: input.execution.executionId,
      sessionId: input.execution.sessionId,
      contextEpoch: input.currentEpoch,
      modelRef: input.modelRef,
      outputContractRef: request.outputContractRef,
      compiledRequestHash: sha256Hex(JSON.stringify(request)),
      operationKind: request.operationKind,
      logicalStepNo: input.logicalStepNo,
      ...(input.sourceAgentLoopStep === undefined
        ? {}
        : { sourceAgentLoopStep: input.sourceAgentLoopStep }),
      resolvedModelBindingFingerprint: input.bindingFingerprint,
      ...(input.inputFrontier === undefined
        ? {}
        : { inputFrontier: input.inputFrontier }),
      ...(input.contextRefs === undefined
        ? {}
        : { contextRefs: input.contextRefs }),
      ...(input.pinnedInstructionFragments === undefined
        ? {}
        : { instructionFragments: input.pinnedInstructionFragments }),
      ...(input.controlBasis === undefined
        ? {}
        : { controlBasis: input.controlBasis }),
    };
    const settledReceipt =
      deps.providerTurns === undefined
        ? undefined
        : yield* deps.tx.transact(
            deps.providerTurns.findSettledResult(providerTurnId),
          );
    if (
      settledReceipt?._tag === "SettledFailure" ||
      settledReceipt?._tag === "SettledEvidenceInvalid"
    ) {
      return { _tag: "SafetyStop" as const };
    }
    let result: ProviderRunResult;
    if (settledReceipt?._tag === "SettledSuccess") {
      if (
        settledReceipt.turn.executionId !== input.execution.executionId ||
        settledReceipt.turn.sessionId !== input.execution.sessionId ||
        settledReceipt.turn.contextEpoch !== input.currentEpoch ||
        settledReceipt.turn.modelRef !== input.modelRef ||
        settledReceipt.turn.outputContractRef !== request.outputContractRef
      ) {
        return yield* Effect.fail({
          _tag: "NativeCompactionInvalid" as const,
          reason: "settled native compaction receipt binding mismatch",
        });
      }
      result = {
        events: settledReceipt.canonicalEvents,
        attemptNo: settledReceipt.attemptNo,
        retryDecisions: [],
      };
    } else {
      const providerAdmission =
        deps.admitProviderTurn === undefined
          ? undefined
          : yield* deps.admitProviderTurn(
              manifest.operationKind,
              manifest.compiledRequestHash,
            );
      if (providerAdmission?.decision === "Stop") {
        return { _tag: "SafetyStop" as const };
      }
      const cancellationSignal =
        input.cancellationSignal ?? deps.cancellationSignal;
      const providerResult = yield* Effect.match(
        deps.providerRuntime.runTurn({
          providerTurnId,
          executionId: input.execution.executionId,
          sessionId: input.execution.sessionId,
          contextEpoch: input.currentEpoch,
          modelRef: input.modelRef,
          ...(input.secretRef === undefined
            ? {}
            : { secretRef: input.secretRef }),
          ...(input.executionPolicyOverrides === undefined
            ? {}
            : { executionPolicyOverrides: input.executionPolicyOverrides }),
          ...(cancellationSignal === undefined ? {} : { cancellationSignal }),
          outputContractRef: request.outputContractRef,
          manifestJson:
            input.nativeRecovery?.manifestJson ?? JSON.stringify(manifest),
          request,
          admissionHint: {
            lane: "interactive",
            fairKey: String(input.execution.workspaceId),
            ...(input.admissionDeploymentKey !== undefined
              ? { deploymentKey: input.admissionDeploymentKey }
              : {}),
            ...(input.admissionIsLocalEndpoint !== undefined
              ? { isLocalEndpoint: input.admissionIsLocalEndpoint }
              : {}),
          },
        }),
        {
          onFailure: (cause) => ({ ok: false as const, cause }),
          onSuccess: (value) => ({ ok: true as const, value }),
        },
      );
      if (
        providerAdmission !== undefined &&
        deps.completeProviderTurn !== undefined
      ) {
        const endDecision = yield* deps.completeProviderTurn(
          providerAdmission.activity,
          providerResult.ok ? providerResult.value.attemptNo : undefined,
        );
        if (endDecision === "Stop") return { _tag: "SafetyStop" as const };
      }
      if (!providerResult.ok) return yield* Effect.fail(providerResult.cause);
      result = providerResult.value;
    }
    const opaqueItemRef = result.events.find(
      (event) => event._tag === "ContinuationState",
    )?.stateRef;
    if (opaqueItemRef === undefined) {
      return yield* Effect.fail({
        _tag: "NativeCompactionInvalid" as const,
        reason: "provider returned no opaque continuation item",
      });
    }
    const checkpoint = {
      _tag: "CompactionCheckpoint" as const,
      implementation: "ProviderNative" as const,
      fromEpoch: input.currentEpoch,
      toEpoch: nextEpoch,
      retainedFrontierRef: `frontier:${input.execution.sessionId}:${input.currentEpoch}`,
      opaqueItemRef,
      bindingFingerprint: input.bindingFingerprint,
    };
    yield* commitCheckpointEpoch(
      {
        execution: input.execution,
        providerTurnId,
        expectedEpoch: input.currentEpoch,
        nextEpoch,
        checkpoint,
        fence: input.fence,
      },
      deps,
    );
    return { newEpoch: nextEpoch, providerTurnId, opaqueItemRef };
  });

export interface RecoveredSummaryCompactionInput {
  readonly execution: Execution;
  readonly providerTurnId: ProviderTurnId;
  readonly expectedEpoch: ContextEpochNumber;
  readonly bindingFingerprint: string;
  readonly summary: string;
  readonly fence: SessionWriteFence;
}

/** Commit a summary already durably returned by the same compaction ProviderTurn.
 * Recovery uses this after validating the persisted ProviderTurn manifest and
 * success receipt; it never issues another provider request. */
export const commitRecoveredSummaryCompaction = (
  input: RecoveredSummaryCompactionInput,
  deps: Pick<CompactionDependencies, "sessions" | "tx" | "qualificationProbe">,
) =>
  Effect.gen(function* () {
    const summary = input.summary.trim();
    if (summary.length === 0) {
      return yield* Effect.fail({
        _tag: "SummaryCompactionInvalid" as const,
        reason: "persisted provider receipt contained no summary",
      });
    }
    const nextEpoch = parse(ContextEpochNumber)(
      Number(input.expectedEpoch) + 1,
    );

    const checkpoint = {
      _tag: "CompactionCheckpoint" as const,
      implementation: "Summary" as const,
      fromEpoch: input.expectedEpoch,
      toEpoch: nextEpoch,
      retainedFrontierRef: `frontier:${input.execution.sessionId}:${input.expectedEpoch}`,
      summaryRef: `summary:${sha256Hex(summary)}`,
      summaryText: summary,
      bindingFingerprint: null,
    };
    yield* commitCheckpointEpoch(
      {
        execution: input.execution,
        providerTurnId: input.providerTurnId,
        expectedEpoch: input.expectedEpoch,
        nextEpoch,
        checkpoint,
        fence: input.fence,
      },
      deps,
    );
    return { newEpoch: nextEpoch, providerTurnId: input.providerTurnId };
  });

export interface RecoveredNativeCompactionInput {
  readonly execution: Execution;
  readonly providerTurnId: ProviderTurnId;
  readonly expectedEpoch: ContextEpochNumber;
  readonly bindingFingerprint: string;
  readonly opaqueItemRef: string;
  readonly fence: SessionWriteFence;
}

/** Commit an already-settled, exact-binding Native receipt without asking the
 * provider again. The caller must validate the pinned receipt/Manifest before
 * using this recovery path. */
export const commitRecoveredNativeCompaction = (
  input: RecoveredNativeCompactionInput,
  deps: Pick<CompactionDependencies, "sessions" | "tx" | "qualificationProbe">,
) =>
  Effect.gen(function* () {
    if (
      input.opaqueItemRef.length === 0 ||
      !/^p16fp_[0-9a-f]{64}$/.test(input.bindingFingerprint)
    ) {
      return yield* Effect.fail({
        _tag: "NativeCompactionInvalid" as const,
        reason: "persisted Native checkpoint binding is incomplete",
      });
    }
    const nextEpoch = parse(ContextEpochNumber)(
      Number(input.expectedEpoch) + 1,
    );
    const checkpoint = {
      _tag: "CompactionCheckpoint" as const,
      implementation: "ProviderNative" as const,
      fromEpoch: input.expectedEpoch,
      toEpoch: nextEpoch,
      retainedFrontierRef: `frontier:${input.execution.sessionId}:${input.expectedEpoch}`,
      opaqueItemRef: input.opaqueItemRef,
      bindingFingerprint: input.bindingFingerprint,
    };
    yield* commitCheckpointEpoch(
      {
        execution: input.execution,
        providerTurnId: input.providerTurnId,
        expectedEpoch: input.expectedEpoch,
        nextEpoch,
        checkpoint,
        fence: input.fence,
      },
      deps,
    );
    return { newEpoch: nextEpoch, providerTurnId: input.providerTurnId };
  });

export const runCompaction = (
  input: SummaryCompactionInput & { readonly nativeSupported: boolean },
  deps: Parameters<typeof runSummaryCompaction>[1],
) =>
  Effect.gen(function* () {
    if (input.nativeSupported) {
      return yield* runNativeCompaction(input, deps);
    }
    return yield* runSummaryCompaction(input, deps);
  });

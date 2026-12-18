import type {
  ExecutionSettlement,
  ProviderTurnId,
  Work,
  Workspace,
  WorkspacePermissionMode,
} from "@arbor/domain";
import { MAX_WORKSPACE_DEPTH, responsibilityBound } from "@arbor/domain";
import {
  type ControlBasis,
  compilePlannerFourSegments,
  GENERIC_COGNITION_PROGRAM,
  type InstructionFragment,
  ModelContext,
  type projectCompressibleHistory,
  type SessionTimelineProjection,
  type TurnPreparation,
  TurnProfileResolver,
} from "@arbor/model-context";
import type {
  AgentLoopStepIdentity,
  AgentLoopStepRecord,
  DecisionRequestStore,
  ExecutionDriverError,
  PortableInputItem,
  ProviderRunInput,
  ReasoningEffortLevel,
} from "@arbor/ports";
import { Effect, type Option } from "effect";
import {
  type ModelDecisionOutcome,
  runtimeSafetyFragment,
  safetyStop,
} from "../../agent-loop-policy.js";
import { buildAgentPreferenceFragments } from "../../agent-preferences.js";
import { runConversationCheckpointCompaction } from "../../checkpoint/conversation/compaction.js";
import { runCompaction } from "../../compaction-coordinator.js";
import {
  GENERIC_INSTRUCTION_ASSETS,
  instructionAssetFragment,
  workCodingCraftFragmentsFor,
  workExecutionLoopFragmentsFor,
} from "../../prompt-assets.js";
import { loadRolePromptProgramFragments } from "../../prompt-programs.js";
import type { AgentStepContext } from "../../step-context.js";
import type { WorkspaceHierarchyContext } from "../../work-context.js";
import type { ModelDecisionDependencies } from "../contract.js";
import type { ConversationDecisionContextResult } from "../conversation-context.js";
import { resolveExecutionReasoningEffort } from "../reasoning-effort.js";
import type { OverflowRecoveryState } from "../recovery/overflow-state.js";
import { resumePinnedOverflowCompaction } from "../recovery/resume-overflow-compaction.js";
import type { TurnPreparationError } from "./errors.js";
import {
  assembleDecisionInstructions,
  type CompactionWorkPinning,
} from "./instructions.js";
import {
  buildTurnDynamicReminderText,
  buildWorkspaceSnapshotFragment,
  compactionTargetFields,
  extractActivePathsForTurn,
  resolveEffectiveRoleTarget,
  routingFailureOf,
  routingRoleForTurn,
} from "./turn-context-helpers.js";

const hasActiveChildrenFromPlacement = (
  workspaceId: Workspace["workspaceId"],
  inputItems: ReadonlyArray<PortableInputItem>,
  hierarchy?: WorkspaceHierarchyContext,
): boolean => {
  const targetSource = `workspace-placement:${workspaceId}`;
  for (const item of inputItems) {
    if (item._tag !== "ContextUpdate" || item.sourceRef !== targetSource) {
      continue;
    }
    try {
      const parsed = JSON.parse(item.text) as {
        readonly directChildren?: ReadonlyArray<unknown>;
        readonly inFlightFormations?: ReadonlyArray<unknown>;
      };
      if (
        Array.isArray(parsed.directChildren) &&
        Array.isArray(parsed.inFlightFormations)
      ) {
        return (
          parsed.directChildren.length > 0 ||
          parsed.inFlightFormations.length > 0
        );
      }
    } catch {
      return true;
    }
  }
  if (hierarchy !== undefined) {
    return (
      hierarchy.directChildrenCount > 0 || hierarchy.pendingFormationCount > 0
    );
  }
  return true;
};

type PreparationDependencies = Pick<
  ModelDecisionDependencies,
  | "input"
  | "capability"
  | "tx"
  | "loopSteps"
  | "loopStepFence"
  | "providerTurns"
  | "journal"
  | "options"
  | "budgetCalibration"
  | "maxTurns"
  | "pinnedWorkspaceSnapshot"
  | "repeatedActionWarning"
  | "now"
  | "conversationCheckpoints"
  | "blobs"
>;

type PreparationResult =
  | ModelDecisionOutcome
  | {
      readonly _tag: "Prepared";
      readonly preparation: Extract<
        TurnPreparation,
        { readonly _tag: "Ready" }
      >;
      readonly turnInput: ProviderRunInput;
      readonly compactionWorkPinning: CompactionWorkPinning;
    }
  | {
      readonly _tag: "Restart";
      readonly overflow: OverflowRecoveryState;
      readonly compactionAttempts: number;
    };

/** Assemble canonical instructions and decision context, resume any pinned
 * compaction, then prepare the exact Provider request. No inference is admitted here. */
/** When a previous attempt exhausted `max_output_tokens` (e.g. reasoning spiral
 * or truncated tool JSON), step down reasoning effort to `"low"` for the repair
 * turn so the model immediately emits a concrete tool call or final response. */
export const resolveRepairReasoningEffort = (
  base: ReasoningEffortLevel | undefined,
  repairAttempt: number,
  repairFragments: ReadonlyArray<InstructionFragment>,
): ReasoningEffortLevel | undefined => {
  if (
    repairAttempt <= 0 ||
    !repairFragments.some((fragment) =>
      /max_output_tokens/iu.test(fragment.contentRef),
    )
  ) {
    return base;
  }
  if (base === "none" || base === "low") {
    return base;
  }
  return "low";
};

export const prepareTurnForDecision = (
  dependencies: PreparationDependencies,
  phase: {
    readonly turn: number;
    readonly repairAttempt: number;
    readonly repairFragments: ReadonlyArray<InstructionFragment>;
    readonly providerTurnId: ProviderTurnId;
    readonly loopStep: AgentLoopStepRecord | undefined;
    readonly loopStepIdentity: AgentLoopStepIdentity;
    readonly workspace: Option.Some<Workspace>;
    readonly currentWork: Work | null;
    readonly hierarchy?: WorkspaceHierarchyContext;
    readonly conversation: Extract<
      ConversationDecisionContextResult,
      { readonly _tag: "Ready" }
    >;
    readonly controlBasis: ControlBasis;
    readonly stepContext: AgentStepContext;
    readonly sessionProjection: SessionTimelineProjection;
    readonly historyContext: ReturnType<typeof projectCompressibleHistory>;
    readonly inputItems: PortableInputItem[];
    readonly messageContextRefs: string[];
    readonly overflow: OverflowRecoveryState;
    readonly compactionAttempts: number;
    readonly currentBindingFingerprint: string;
    readonly providerNativeSupported: boolean;
    readonly effectivePermissionMode?: WorkspacePermissionMode;
    readonly compactionDependencies: Parameters<typeof runCompaction>[1];
    readonly proposeSettlement: (
      settlement: ExecutionSettlement,
    ) => Effect.Effect<ModelDecisionOutcome, ExecutionDriverError>;
  },
): Effect.Effect<
  PreparationResult,
  TurnPreparationError,
  ModelContext | TurnProfileResolver | DecisionRequestStore
> => {
  const { input, capability, loopStepFence, options } = dependencies;
  const agentBinding =
    input.execution.binding._tag === "WorkspaceExecution"
      ? responsibilityBound(input.execution.binding.workspaceId)
      : input.execution.binding;
  const {
    turn,
    repairFragments,
    providerTurnId,
    loopStep,
    loopStepIdentity,
    workspace,
    currentWork,
    controlBasis,
    stepContext,
    sessionProjection,
    historyContext,
    inputItems,
    messageContextRefs,
    currentBindingFingerprint,
    providerNativeSupported,
    compactionDependencies,
    proposeSettlement,
  } = phase;
  const { conversationMessages, conversationExecution } = phase.conversation;
  return Effect.gen(function* () {
    const modelContext = yield* ModelContext;
    const turnProfileResolver = yield* TurnProfileResolver;
    let compactionAttempts = phase.compactionAttempts;
    const agentPreferences = options.loadAgentPreferences?.();
    const agentPreferenceFragments =
      buildAgentPreferenceFragments(agentPreferences);
    const instructions = yield* assembleDecisionInstructions(dependencies, {
      workspace,
      currentWork,
      ...(phase.hierarchy === undefined ? {} : { hierarchy: phase.hierarchy }),
      controlBasis,
      conversationExecution,
      loopStep,
      providerTurnId,
      inputItems,
      messageContextRefs,
      ...(agentPreferenceFragments.languageFragment === undefined
        ? {}
        : {
            languagePreferenceFragment:
              agentPreferenceFragments.languageFragment,
          }),
      proposeSettlement,
    });
    if (instructions._tag !== "Assembled") return instructions;
    const {
      workContext,
      compactionWorkPinning,
      conversationActionFragments,
      workExecutionLoopAsset,
      instructionContents,
    } = instructions;
    const resumed = yield* resumePinnedOverflowCompaction(dependencies, {
      turn,
      loopStepIdentity,
      loopStep,
      conversation: phase.conversation,
      stepContext,
      inputItems,
      messageContextRefs,
      currentBindingFingerprint,
      providerNativeSupported,
      compactionDependencies,
      compactionWorkPinning,
      compactionAttempts,
      overflow: phase.overflow,
      proposeSettlement,
    });
    if (resumed._tag !== "Proceed") return resumed;
    const networkEnabled =
      options.resolveWorkspaceNetworkEnabled !== undefined
        ? yield* options.resolveWorkspaceNetworkEnabled(
            input.execution.projectId,
            input.execution.workspaceId,
          )
        : false;
    const isRootWorkspace = workspace.value.parentWorkspaceId === null;
    const hasActiveChildren = hasActiveChildrenFromPlacement(
      input.execution.workspaceId,
      inputItems,
      phase.hierarchy,
    );
    const workspaceDepth =
      phase.hierarchy?.depth ??
      workspace.value.depth ??
      (isRootWorkspace ? 0 : 1);
    const maxWorkspaceDepth = phase.hierarchy?.maxDepth ?? MAX_WORKSPACE_DEPTH;
    const turnProfile = yield* turnProfileResolver.resolve({
      execution: input.execution,
      conversation: conversationExecution && conversationMessages.length > 0,
      networkEnabled,
      isRootWorkspace,
      hasActiveChildren,
      workspaceDepth,
      maxWorkspaceDepth,
      ...(phase.effectivePermissionMode === undefined
        ? {}
        : { permissionMode: phase.effectivePermissionMode }),
    });
    const workExecutionLoopFragments = workExecutionLoopFragmentsFor(
      turnProfile.purpose,
    );
    const workCodingCraftFragments = workCodingCraftFragmentsFor(
      turnProfile.purpose,
    );
    instructionContents.set(
      GENERIC_INSTRUCTION_ASSETS.runtimeSafety.contentRef,
      GENERIC_INSTRUCTION_ASSETS.runtimeSafety.text,
    );
    if (workExecutionLoopFragments.length > 0) {
      instructionContents.set(
        workExecutionLoopAsset.contentRef,
        workExecutionLoopAsset.text,
      );
    }
    if (workCodingCraftFragments.length > 0) {
      instructionContents.set(
        GENERIC_INSTRUCTION_ASSETS.codingCraft.contentRef,
        GENERIC_INSTRUCTION_ASSETS.codingCraft.text,
      );
    }
    const extraProtocolFragments: InstructionFragment[] = [];
    if (agentPreferences !== undefined) {
      extraProtocolFragments.push(...agentPreferenceFragments.fragments);
      for (const [ref, text] of agentPreferenceFragments.contents) {
        instructionContents.set(ref, text);
      }
    }
    const isPlanWorkspaceTurn =
      phase.effectivePermissionMode === "Plan" &&
      turnProfile.purpose !== "Verifier" &&
      turnProfile.purpose !== "ExecutionBoundSpecialist";
    if (isPlanWorkspaceTurn) {
      const planAsset = GENERIC_INSTRUCTION_ASSETS.planModeProtocol;
      extraProtocolFragments.push(
        instructionAssetFragment("permission-mode-plan", planAsset),
      );
      instructionContents.set(planAsset.contentRef, planAsset.text);
    }
    if (turnProfile.purpose === "ExecutionBoundSpecialist") {
      const subagentAsset = GENERIC_INSTRUCTION_ASSETS.readOnlySubagentProtocol;
      extraProtocolFragments.push(
        instructionAssetFragment("readonly-subagent-protocol", subagentAsset),
      );
      instructionContents.set(subagentAsset.contentRef, subagentAsset.text);
    }
    const routingRole = routingRoleForTurn(
      turnProfile.purpose,
      isPlanWorkspaceTurn,
    );
    const roleTarget = resolveEffectiveRoleTarget({
      role: routingRole,
      baseCapability: capability,
      defaultBindingFingerprint: currentBindingFingerprint,
      options,
    });
    if (roleTarget.routingError !== undefined) {
      return yield* Effect.fail<TurnPreparationError>(
        routingFailureOf(roleTarget.routingError),
      );
    }
    const effectiveCap = roleTarget.capability;
    const rolePromptPrograms =
      effectiveCap.contextWindow - effectiveCap.outputCeiling >= 3000
        ? loadRolePromptProgramFragments(turnProfile.purpose)
        : { fragments: [], contents: new Map<string, string>() };
    for (const [ref, text] of rolePromptPrograms.contents) {
      instructionContents.set(ref, text);
    }
    const loadWorkspaceSnapshot =
      effectiveCap.contextWindow - effectiveCap.outputCeiling >= 3000
        ? (dependencies.pinnedWorkspaceSnapshot ??
          (options.loadWorkspaceEnvironmentContext !== undefined
            ? yield* options.loadWorkspaceEnvironmentContext(
                input.execution.workspaceId,
              )
            : undefined))
        : undefined;
    const snapshotSpec =
      loadWorkspaceSnapshot !== undefined
        ? buildWorkspaceSnapshotFragment(loadWorkspaceSnapshot)
        : undefined;
    if (snapshotSpec !== undefined) {
      extraProtocolFragments.push(snapshotSpec.fragment);
      instructionContents.set(snapshotSpec.contentRef, snapshotSpec.text);
    }
    const dynamicReminderText = buildTurnDynamicReminderText({
      turn,
      ...(dependencies.maxTurns !== undefined
        ? { maxTurns: dependencies.maxTurns }
        : {}),
      ...(dependencies.repeatedActionWarning !== undefined
        ? { repeatedActionWarning: dependencies.repeatedActionWarning }
        : {}),
    });
    const effectiveInputItems =
      dynamicReminderText !== undefined
        ? [
            ...inputItems,
            {
              _tag: "ContextUpdate" as const,
              sourceRef: "turn-dynamic-reminders",
              revision: turn,
              updateKind: "Replace" as const,
              text: dynamicReminderText,
            },
          ]
        : inputItems;
    const activePaths = extractActivePathsForTurn(inputItems);
    const routedModelRef = roleTarget.modelRef;
    const effectiveStepContext =
      roleTarget.bindingFingerprint !== stepContext.bindingFingerprint
        ? { ...stepContext, bindingFingerprint: roleTarget.bindingFingerprint }
        : stepContext;
    const projectInstructions =
      options.loadProjectInstructions !== undefined
        ? yield* options.loadProjectInstructions(input.execution.workspaceId)
        : [];
    const cpuPromptCtx =
      (turnProfile.purpose === "RootConversation" ||
        turnProfile.purpose === "WorkspaceWork") &&
      options.loadSemanticCpuPromptContext !== undefined
        ? yield* options.loadSemanticCpuPromptContext({
            workspaceId: input.execution.workspaceId,
            sessionId: input.execution.sessionId,
          })
        : undefined;
    const semanticCpuReserveTokens =
      cpuPromptCtx === undefined
        ? 0
        : Math.ceil(
            (cpuPromptCtx.memoryIndexMarkdown.length +
              cpuPromptCtx.workingNotesSnapshot.reduce(
                (acc, note) =>
                  acc + note.key.length + note.valuePreview.length + 32,
                0,
              ) +
              cpuPromptCtx.pendingIrqs.reduce(
                (acc, irq) =>
                  acc +
                  irq.sourceKind.length +
                  irq.summary.length +
                  (irq.payloadRegRef?.length ?? 0) +
                  48,
                0,
              )) /
              4,
          );
    const baseReasoningEffort =
      phase.conversation.reasoningEffort ??
      (yield* resolveExecutionReasoningEffort({
        execution: input.execution,
        tx: dependencies.tx,
        ...(dependencies.journal === undefined
          ? {}
          : { journal: dependencies.journal }),
      }));
    const reasoningEffort = resolveRepairReasoningEffort(
      baseReasoningEffort,
      phase.repairAttempt,
      repairFragments,
    );
    const prepared = yield* Effect.match(
      modelContext.prepareTurn({
        executionId: input.execution.executionId,
        sessionId: input.execution.sessionId,
        contextEpoch: stepContext.contextEpoch,
        providerTurnId,
        binding: agentBinding,
        workspaceId: input.execution.workspaceId,
        cognitiveMode: isPlanWorkspaceTurn
          ? "plan"
          : (input.agentExecutionState.currentMode ?? "execute"),
        program: GENERIC_COGNITION_PROGRAM,
        fragments: [
          runtimeSafetyFragment,
          ...workContext.fragments,
          ...workExecutionLoopFragments,
          ...workCodingCraftFragments,
          ...rolePromptPrograms.fragments,
          ...extraProtocolFragments,
          ...conversationActionFragments,
          ...repairFragments,
        ],
        contextFragments: historyContext.contextFragments,
        compressibleInputItemIndexes:
          historyContext.compressibleInputItemIndexes,
        budget: {
          modelWindow: effectiveCap.contextWindow,
          outputReserve: effectiveCap.outputCeiling,
          protocolReserve: 100 + semanticCpuReserveTokens,
          toolReserve: 100,
        },
        controlBasis,
        maxOutputTokens: effectiveCap.outputCeiling,
        bodySkillIds: [],
        turnProfile,
        ...(projectInstructions.length > 0 ? { projectInstructions } : {}),
        ...(activePaths.length > 0 ? { activePaths } : {}),
        ...(dependencies.budgetCalibration !== undefined
          ? { budgetCalibration: dependencies.budgetCalibration }
          : {}),
        ...(routedModelRef !== capability.modelRef
          ? { modelRefOverride: routedModelRef }
          : {}),
        instructionContents,
        stepContext: effectiveStepContext,
        ...(effectiveInputItems.length > 0
          ? { inputItems: effectiveInputItems }
          : {}),
        ...(messageContextRefs.length > 0 ? { messageContextRefs } : {}),
        ...(roleTarget.providerRef !== undefined
          ? { providerRef: roleTarget.providerRef }
          : {}),
        ...(roleTarget.protocolFamily !== undefined
          ? { protocolFamily: roleTarget.protocolFamily }
          : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...((sessionProjection.reasoningAttachmentRefs?.length ?? 0) > 0
          ? {
              reasoningAttachmentRefs:
                sessionProjection.reasoningAttachmentRefs as NonNullable<
                  typeof sessionProjection.reasoningAttachmentRefs
                >,
            }
          : {}),
      }),
      {
        onFailure: (cause) => ({ ok: false as const, cause }),
        onSuccess: (value) => ({ ok: true as const, value }),
      },
    );
    if (!prepared.ok) {
      if (prepared.cause._tag === "ContextUnsatisfiable") {
        return yield* proposeSettlement({
          _tag: "Failed",
          failure: {
            _tag: "ExecutionFailure",
            reason: "ContextUnsatisfiable",
          },
        });
      }
      return yield* Effect.fail<TurnPreparationError>(prepared.cause);
    }
    const preparation = prepared.value;

    if (preparation._tag === "GovernanceBlocked") {
      return yield* proposeSettlement(safetyStop("GovernanceBlocked"));
    }
    if (preparation._tag === "NeedsCompaction") {
      if (loopStepFence === undefined) {
        return yield* Effect.fail<TurnPreparationError>({
          _tag: "CompactionFenceUnavailable",
          executionId: input.execution.executionId,
        });
      }
      if (compactionAttempts >= 1) {
        return yield* proposeSettlement(safetyStop("CompactionNoGain"));
      }
      compactionAttempts += 1;
      const compactionTarget = resolveEffectiveRoleTarget({
        role: "Compaction",
        baseCapability: capability,
        defaultBindingFingerprint: currentBindingFingerprint,
        options,
      });
      if (compactionTarget.routingError !== undefined) {
        return yield* Effect.fail<TurnPreparationError>(
          routingFailureOf(compactionTarget.routingError),
        );
      }
      const nativeSupported = compactionTarget.nativeSupported;
      const compactionFields = compactionTargetFields(compactionTarget);
      const compacted = conversationExecution
        ? yield* Effect.gen(function* () {
            const {
              conversationOwner,
              conversationProjection,
              conversationCurrentJob,
              exactConversation,
            } = phase.conversation;
            if (
              conversationOwner === undefined ||
              conversationProjection === undefined ||
              conversationCurrentJob === undefined ||
              dependencies.conversationCheckpoints === undefined ||
              dependencies.blobs === undefined ||
              dependencies.providerTurns === undefined
            ) {
              return yield* Effect.fail<TurnPreparationError>({
                _tag: "ConversationCheckpointRuntimeUnavailable",
              });
            }
            const sources = [
              ...conversationProjection.coveredAnswered,
              ...conversationProjection.uncoveredAnswered,
            ];
            const latest = sources.at(-1);
            const coveredThrough =
              latest === undefined
                ? conversationProjection.checkpoint.coveredThrough
                : {
                    createdAt: latest.message.createdAt,
                    messageId: latest.message.messageId,
                  };
            return yield* runConversationCheckpointCompaction(
              {
                execution: input.execution,
                logicalStepNo: loopStep?.identity.logicalStepNo ?? turn,
                owner: conversationOwner,
                sources,
                coveredThrough,
                currentMessageId: exactConversation?.messageId ?? "",
                currentResponseJob: conversationCurrentJob,
                checkpointKind: nativeSupported ? "ProviderNative" : "Summary",
                ...(agentPreferenceFragments.languageFragment === undefined
                  ? {}
                  : {
                      responseLanguageInstruction:
                        agentPreferenceFragments.languageFragment.text,
                    }),
                bindingFingerprint: compactionTarget.bindingFingerprint,
                ...compactionFields,
                fence: loopStepFence,
                updatedAt: yield* dependencies.now(),
                ...(options.qualificationProbe === undefined
                  ? {}
                  : { qualificationProbe: options.qualificationProbe }),
              },
              {
                ...compactionDependencies,
                checkpointStore: dependencies.conversationCheckpoints,
                providerTurns: dependencies.providerTurns,
                blobs: dependencies.blobs,
                tx: dependencies.tx,
              },
            );
          })
        : yield* runCompaction(
            {
              execution: input.execution,
              logicalStepNo: loopStep?.identity.logicalStepNo ?? turn,
              ...(loopStep === undefined
                ? {}
                : {
                    sourceAgentLoopStep: {
                      executionId: String(loopStep.identity.executionId),
                      logicalStepNo: loopStep.identity.logicalStepNo,
                      repairAttempt: loopStep.identity.repairAttempt,
                      providerTurnId: String(loopStep.providerTurnId),
                    },
                  }),
              currentEpoch: stepContext.contextEpoch,
              ...compactionFields,
              bindingFingerprint: compactionTarget.bindingFingerprint,
              inputFrontier: stepContext.inputFrontier,
              contextRefs: messageContextRefs,
              inputItems,
              ...compactionWorkPinning,
              maxInputTokens: Math.max(
                1024,
                compactionTarget.capability.contextWindow - 3072,
              ),
              fence: loopStepFence,
              nativeSupported,
            },
            compactionDependencies,
          );
      if ("_tag" in compacted) {
        return yield* proposeSettlement(safetyStop("RuntimeSafetyStop"));
      }
      return {
        _tag: "Restart" as const,
        overflow: phase.overflow,
        compactionAttempts,
      };
    }

    const baseRequest = preparation.turn.request;
    let compiledRequest = baseRequest;
    if (baseRequest.requestVersion === 2 && cpuPromptCtx !== undefined) {
      const fourSeg = compilePlannerFourSegments({
        seg1CanonicalInstructions: baseRequest.instructions,
        ...(cpuPromptCtx.memoryIndexMarkdown.trim().length > 0
          ? {
              seg2LongTermMemoryIndexMarkdown: cpuPromptCtx.memoryIndexMarkdown,
            }
          : {}),
        seg2WorkingNotesSnapshot: cpuPromptCtx.workingNotesSnapshot,
        contextEpochNumber: Number(stepContext.contextEpoch),
        seg3FrontierItems: baseRequest.inputItems,
        ...(cpuPromptCtx.pendingIrqs.length > 0
          ? { seg4PendingIrqs: cpuPromptCtx.pendingIrqs }
          : {}),
      });
      compiledRequest = {
        ...baseRequest,
        instructions: fourSeg.instructions,
        inputItems: fourSeg.inputItems,
      };
      if (
        cpuPromptCtx.pendingIrqs.length > 0 &&
        options.markSemanticCpuIrqsConsumed !== undefined
      ) {
        yield* options.markSemanticCpuIrqsConsumed({
          workspaceId: input.execution.workspaceId,
          irqIds: cpuPromptCtx.pendingIrqs.map((irq) => irq.irqId),
        });
      }
    }

    const turnInput: ProviderRunInput = {
      providerTurnId: preparation.turn.manifest.providerTurnId,
      executionId: input.execution.executionId,
      sessionId: input.execution.sessionId,
      contextEpoch: preparation.turn.manifest.contextEpoch,
      modelRef: routedModelRef,
      outputContractRef: preparation.turn.manifest.outputContractRef,
      ...(options.onProviderProgress !== undefined
        ? {
            onProgress: (
              event: import("@arbor/ports").ProviderRuntimeProgress,
            ) => {
              options.onProviderProgress?.(
                String(input.execution.executionId),
                event,
              );
            },
          }
        : {}),
      manifestJson: JSON.stringify(preparation.turn.manifest),
      request: compiledRequest,
      ...(options.cancellationSignal === undefined
        ? {}
        : { cancellationSignal: options.cancellationSignal }),
      ...(roleTarget.secretRef !== undefined
        ? { secretRef: roleTarget.secretRef }
        : {}),
      ...(roleTarget.executionPolicyOverrides !== undefined
        ? {
            executionPolicyOverrides: roleTarget.executionPolicyOverrides,
          }
        : {}),
      admissionHint: {
        lane:
          isRootWorkspace || conversationExecution
            ? "interactive"
            : "delegated",
        fairKey: String(input.execution.workspaceId),
        ...(roleTarget.admissionDeploymentKey !== undefined
          ? { deploymentKey: roleTarget.admissionDeploymentKey }
          : {}),
        ...(roleTarget.admissionIsLocalEndpoint !== undefined
          ? { isLocalEndpoint: roleTarget.admissionIsLocalEndpoint }
          : {}),
      },
    };
    return {
      _tag: "Prepared" as const,
      preparation,
      turnInput,
      compactionWorkPinning,
    };
  });
};

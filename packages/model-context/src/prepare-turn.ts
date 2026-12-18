import type {
  AgentBinding,
  ContextEpochNumber,
  ExecutionId,
  ProviderTurnId,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type ModelCapabilityError,
  ModelCapabilityPort,
  type ModelContextError,
  type PortableInputItem,
  type PortableLegacyMessage,
  type ProjectInstructionDocument,
  type ReasoningEffortLevel,
  type SkillRef,
  SkillRegistry,
  type SkillRegistryError,
} from "@arbor/ports";
import { Context, Effect, Layer, type Option } from "effect";
import {
  computeTokenCalibrationFactor,
  resolveBudgetEvidence,
} from "./budget-evidence.js";
import {
  type ControlBasis,
  compileTurn,
  type PreparedModelTurn,
} from "./compiler.js";
import {
  type ContextBudget,
  type ContextFragment,
  type ContextUnsatisfiable,
  contextBudget,
  planContext,
} from "./context.js";
import { compileProjectInstructionFragments } from "./project-instructions.js";
import type { InstructionFragment, PromptProgram } from "./prompt.js";
import { estimateFixedRequestTokens } from "./request-budget.js";
import { type GovernanceIssue, resolveInstructions } from "./resolver.js";
import { skillFragment, skillSummaryCatalogFragment } from "./skills.js";
import type { ResolvedTurnProfile } from "./turn-profile.js";

/** DID v1.7 §6A.10/§8.2; P3 `02` §1. */
export type TurnPreparation =
  | { readonly _tag: "Ready"; readonly turn: PreparedModelTurn }
  | {
      readonly _tag: "NeedsCompaction";
      readonly reason: "ContextUnsatisfiable" | "BudgetPressure";
    }
  | { readonly _tag: "GovernanceBlocked"; readonly issue: GovernanceIssue };

export interface PrepareTurnInput {
  readonly executionId: ExecutionId;
  readonly sessionId: SessionId;
  readonly contextEpoch: ContextEpochNumber;
  readonly providerTurnId: ProviderTurnId;
  readonly binding: AgentBinding;
  readonly workspaceId: WorkspaceId;
  readonly cognitiveMode: string;
  readonly program: PromptProgram;
  readonly fragments: ReadonlyArray<InstructionFragment>;
  readonly contextFragments: ReadonlyArray<ContextFragment>;
  /** Portable input items whose cost is represented exactly once by C3
   * Compressible ContextFragments. The items remain in a compaction request;
   * this only assigns their budget ownership to context planning. */
  readonly compressibleInputItemIndexes?: ReadonlyArray<number>;
  readonly budget: ContextBudget;
  readonly controlBasis: ControlBasis;
  readonly maxOutputTokens: number;
  readonly bodySkillIds: ReadonlyArray<string>;
  readonly turnProfile: ResolvedTurnProfile;
  /** P14 conversation context: the current claimed human message (user) plus
   * recent answered turns (user/assistant). Absent on Work executions. */
  readonly conversationMessages?: ReadonlyArray<{
    readonly role: "user" | "assistant";
    readonly text: string;
  }>;
  /** Provider-neutral messages assembled by the runtime. Supports tool
   * observations without treating their text as instructions. */
  readonly messages?: ReadonlyArray<PortableLegacyMessage>;
  readonly inputItems?: ReadonlyArray<PortableInputItem>;
  /** Manifest refs for the conversation context (human-input:<messageId>). */
  readonly conversationContextRefs?: ReadonlyArray<string>;
  readonly messageContextRefs?: ReadonlyArray<string>;
  /** Adapter identity recorded on the manifest (composition-provided). */
  readonly providerRef?: string;
  /** Exact protocol family and Model Context attachment decisions for P16
   * reasoning round-trip. */
  readonly protocolFamily?: string;
  readonly reasoningAttachmentRefs?: ReadonlyArray<{
    readonly messageId: string;
    readonly modelRef: string;
    readonly protocolFamily: string;
    readonly bindingFingerprint: string;
    readonly decision: "Preserve" | "Inject" | "DiscardForCompaction";
  }>;
  readonly stepContext?: {
    readonly logicalStepNo: number;
    readonly repairAttempt: number;
    readonly inputFrontier: {
      readonly firstSequence: number | null;
      readonly lastSequence: number | null;
    };
    readonly fingerprint: string;
    readonly bindingFingerprint: string;
  };
  /** Optional target-workspace instruction documents (`AGENTS.md`, `CLAUDE.md`,
   * `.arbor/rules/*.md`) compiled at A5 (`Soft`). */
  readonly projectInstructions?: ReadonlyArray<ProjectInstructionDocument>;
  /** Optional relative paths touched or mentioned in the turn for glob-scoped
   * `.arbor/rules/*.md` activation. */
  readonly activePaths?: ReadonlyArray<string>;
  /** Content table (contentRef -> instruction body). When present,
   * compiled instructions carry the resolved text instead of the bare
   * reference (P3 `05` compile semantics). */
  readonly instructionContents?: ReadonlyMap<string, string>;
  /** Optional per-turn reasoning effort override (R3.4). */
  readonly reasoningEffort?: ReasoningEffortLevel;
  /** Optional real-usage calibration evidence from a prior provider turn. */
  readonly budgetCalibration?: {
    readonly providerObservedTokens?: number;
    readonly priorEstimatedTokens?: number;
    readonly calibrationFactor?: number;
  };
  /** Optional role-routed model override applied cleanly to compiled request & manifest. */
  readonly modelRefOverride?: string;
}

export interface ModelContextService {
  readonly prepareTurn: (
    input: PrepareTurnInput,
  ) => Effect.Effect<TurnPreparation, ContextUnsatisfiable | ModelContextError>;
}

export class ModelContext extends Context.Service<
  ModelContext,
  ModelContextService
>()("arbor/ModelContext") {}

const toModelContextError = (cause: unknown): ModelContextError => ({
  _tag: "ModelContextError",
  cause,
});

export const ModelContextLive: Layer.Layer<
  ModelContext,
  never,
  ModelCapabilityPort | SkillRegistry
> = Layer.effect(
  ModelContext,
  Effect.gen(function* () {
    const capabilityPort = yield* ModelCapabilityPort;
    const skills = yield* SkillRegistry;

    const prepareTurn = (input: PrepareTurnInput) =>
      Effect.gen(function* () {
        const extraFragments: InstructionFragment[] = [];
        const mergedContents = new Map<string, string>(
          input.instructionContents ?? [],
        );

        if (
          input.projectInstructions !== undefined &&
          input.projectInstructions.length > 0
        ) {
          const compiledProjectInstructions =
            compileProjectInstructionFragments(
              input.projectInstructions,
              input.activePaths ?? [],
            );
          extraFragments.push(...compiledProjectInstructions.fragments);
          for (const [key, value] of compiledProjectInstructions.contents) {
            mergedContents.set(key, value);
          }
        }

        const availableSkills =
          typeof skills.available === "function"
            ? yield* skills.available(input.binding, input.workspaceId)
            : [];
        if (availableSkills.length > 0) {
          const catalogEntries: Array<{
            readonly skillId: string;
            readonly name?: string;
            readonly description?: string;
            readonly summary: string;
          }> = [];
          for (const ref of availableSkills) {
            const summaryText =
              ref.description !== undefined && ref.description.length > 0
                ? ref.description
                : (yield* skills.load(ref.skillId, "Summary")).content;
            catalogEntries.push({
              skillId: ref.skillId,
              ...(ref.name !== undefined ? { name: ref.name } : {}),
              ...(ref.description !== undefined
                ? { description: ref.description }
                : {}),
              summary: summaryText,
            });
          }
          const catalog = skillSummaryCatalogFragment(catalogEntries);
          if (catalog !== null) {
            extraFragments.push(catalog.fragment);
            mergedContents.set(catalog.fragment.contentRef, catalog.content);
          }
        }

        const skillRefs: SkillRef[] = [];
        for (const skillId of input.bodySkillIds) {
          const loaded = yield* skills.load(skillId, "Body");
          skillRefs.push(loaded.skillRef);
          const contentRef = `skill-body:${skillId}`;
          extraFragments.push(skillFragment(`skill:${skillId}`, contentRef));
          mergedContents.set(contentRef, loaded.content);
        }

        const resolved = resolveInstructions({
          fragments:
            extraFragments.length === 0
              ? input.fragments
              : [...input.fragments, ...extraFragments],
          slots: input.program.slots,
        });
        if (resolved.governanceIssues.length > 0) {
          return {
            _tag: "GovernanceBlocked",
            issue: resolved.governanceIssues[0] as GovernanceIssue,
          } as TurnPreparation;
        }

        const overrideModelRef =
          input.modelRefOverride !== undefined &&
          input.modelRefOverride.trim().length > 0
            ? input.modelRefOverride.trim()
            : undefined;
        const capability = yield* capabilityPort.resolve({
          binding: input.binding,
          cognitiveMode: input.cognitiveMode,
          requiredCapabilities: [],
          ...(overrideModelRef !== undefined
            ? { modelRef: overrideModelRef }
            : {}),
        });
        const effectiveCapability =
          overrideModelRef !== undefined
            ? { ...capability, modelRef: overrideModelRef }
            : capability;
        const tools = input.turnProfile.executableTools;
        const controlTools = input.turnProfile.controlTools;
        const effectiveInstructionContents =
          mergedContents.size > 0 ? mergedContents : undefined;
        const messages = input.messages ?? input.conversationMessages ?? [];
        const inputItems = input.inputItems ?? [];
        const availableTokens = contextBudget(input.budget);
        const calibrationFactor =
          input.budgetCalibration === undefined
            ? 1
            : input.budgetCalibration.providerObservedTokens !== undefined &&
                input.budgetCalibration.priorEstimatedTokens !== undefined
              ? computeTokenCalibrationFactor({
                  estimatedTokens: input.budgetCalibration.priorEstimatedTokens,
                  providerObservedTokens:
                    input.budgetCalibration.providerObservedTokens,
                  ...(input.budgetCalibration.calibrationFactor === undefined
                    ? {}
                    : {
                        previousFactor:
                          input.budgetCalibration.calibrationFactor,
                      }),
                })
              : (input.budgetCalibration.calibrationFactor ?? 1);
        const estimatedFixedTokens = estimateFixedRequestTokens({
          instructions: resolved.effective,
          ...(effectiveInstructionContents === undefined
            ? {}
            : { instructionContents: effectiveInstructionContents }),
          messages,
          inputItems,
          ...(input.compressibleInputItemIndexes === undefined
            ? {}
            : {
                excludedInputItemIndexes: input.compressibleInputItemIndexes,
              }),
          tools,
          controlTools,
          calibrationFactor,
        });
        const fixedTokens = resolveBudgetEvidence({
          modelEstimate: estimatedFixedTokens,
          fallbackText: "",
          calibrationFactor,
        }).tokens;
        const planned = planContext(input.contextFragments, {
          modelWindow: availableTokens - fixedTokens,
          outputReserve: 0,
          protocolReserve: 0,
          toolReserve: 0,
        });
        if (planned.unsatisfiable) {
          const hard = input.contextFragments.filter(
            (fragment) =>
              fragment.retention === "Pinned" ||
              fragment.retention === "Protected",
          );
          const hardTokens = hard.reduce(
            (sum, fragment) => sum + fragment.tokens,
            0,
          );
          if (
            input.messages === undefined &&
            input.conversationMessages !== undefined &&
            input.conversationMessages.length > 1 &&
            inputItems.length === 0
          ) {
            const latestConversationMessage =
              input.conversationMessages.slice(-1);
            const minimalFixedTokens = estimateFixedRequestTokens({
              instructions: resolved.effective,
              ...(effectiveInstructionContents === undefined
                ? {}
                : { instructionContents: effectiveInstructionContents }),
              messages: latestConversationMessage,
              inputItems,
              tools,
              controlTools,
              calibrationFactor,
            });
            if (minimalFixedTokens + hardTokens <= availableTokens) {
              return {
                _tag: "NeedsCompaction",
                reason: "BudgetPressure",
              } as TurnPreparation;
            }
          }
          return yield* Effect.fail<ContextUnsatisfiable>({
            _tag: "ContextUnsatisfiable",
            requiredTokens: fixedTokens + hardTokens,
            availableTokens,
          });
        }
        if (planned.evicted.length > 0) {
          return {
            _tag: "NeedsCompaction",
            reason: "BudgetPressure",
          } as TurnPreparation;
        }

        const selectedContextTokens = planned.selected.reduce(
          (sum, fragment) => sum + Math.max(0, fragment.tokens),
          0,
        );
        const estimatedInputTokens = fixedTokens + selectedContextTokens;

        const compiled = compileTurn({
          plan: {
            instructions: resolved,
            context: planned.selected,
            tools,
            controlTools,
            skills: skillRefs,
            outputContract: input.turnProfile.outputContractRef,
            turnProfile: {
              purpose: input.turnProfile.purpose,
              version: input.turnProfile.profileVersion,
              fingerprint: input.turnProfile.fingerprint,
              contextPolicyRef: input.turnProfile.contextPolicyRef,
            },
            continuation: "recent-frontier",
            controlBasis: input.controlBasis,
            ...(input.conversationMessages !== undefined &&
            input.conversationMessages.length > 0
              ? { conversationMessages: input.conversationMessages }
              : {}),
            ...(input.messages !== undefined && input.messages.length > 0
              ? { messages: input.messages }
              : {}),
            ...(input.inputItems !== undefined && input.inputItems.length > 0
              ? { inputItems: input.inputItems }
              : {}),
            ...(input.conversationContextRefs !== undefined &&
            input.conversationContextRefs.length > 0
              ? { conversationContextRefs: input.conversationContextRefs }
              : {}),
            ...(input.messageContextRefs !== undefined &&
            input.messageContextRefs.length > 0
              ? { messageContextRefs: input.messageContextRefs }
              : {}),
            ...(input.providerRef !== undefined
              ? { providerRef: input.providerRef }
              : {}),
            ...(input.protocolFamily !== undefined
              ? { protocolFamily: input.protocolFamily }
              : {}),
            ...(input.reasoningAttachmentRefs !== undefined &&
            input.reasoningAttachmentRefs.length > 0
              ? {
                  reasoningAttachmentRefs: input.reasoningAttachmentRefs,
                }
              : {}),
            ...(effectiveInstructionContents !== undefined &&
            effectiveInstructionContents.size > 0
              ? { instructionContents: effectiveInstructionContents }
              : {}),
          },
          capability: effectiveCapability,
          providerTurnId: input.providerTurnId,
          executionId: input.executionId,
          sessionId: input.sessionId,
          contextEpoch: input.contextEpoch,
          maxOutputTokens: input.maxOutputTokens,
          ...(input.stepContext === undefined
            ? {}
            : { stepContext: input.stepContext }),
          ...(input.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: input.reasoningEffort }),
          estimatedInputTokens,
          calibrationFactor,
          ...(input.compressibleInputItemIndexes === undefined
            ? {}
            : {
                compressibleInputItemIndexes:
                  input.compressibleInputItemIndexes,
              }),
        });
        return { _tag: "Ready", turn: compiled } as TurnPreparation;
      }).pipe(
        Effect.mapError((cause): ContextUnsatisfiable | ModelContextError =>
          typeof cause === "object" &&
          cause !== null &&
          "_tag" in cause &&
          cause._tag === "ContextUnsatisfiable"
            ? (cause as ContextUnsatisfiable)
            : toModelContextError(cause),
        ),
      );

    return ModelContext.of({ prepareTurn });
  }),
);

export type { ModelCapabilityError, Option, SkillRegistryError };

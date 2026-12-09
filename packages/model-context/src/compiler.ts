import type {
  ContextEpochNumber,
  ExecutionId,
  ProviderTurnId,
  SessionId,
} from "@arbor/domain";
import type {
  ModelCapability,
  ModelFacingControlToolDefinition,
  ModelFacingToolDefinition,
  PortableInputItem,
  PortableInstructionTrust,
  PortableLegacyMessage,
  PortableModelRequest,
  PortableModelRequestV2,
  ReasoningEffortLevel,
  SkillRef,
} from "@arbor/ports";
import type { ContextFragment } from "./context.js";
import {
  PROJECT_INSTRUCTION_AUTHORITY_ROLE,
  PROJECT_INSTRUCTION_SCOPE,
} from "./project-instructions.js";
import type { InstructionFragment } from "./prompt.js";
import { estimateFixedRequestTokens } from "./request-budget.js";
import type { ResolvedInstructionSet } from "./resolver.js";

/** DID v1.7 §8.19/§7.5; P3 `02` §6, `05` §5. */

export interface ControlBasis {
  readonly projectPolicyRevision: number;
  readonly workspacePolicyRevision: number;
  readonly responsibilityRevision: number;
  readonly resourceBoundaryRevision: number;
  readonly workId?: string;
  readonly workRevision?: number;
  readonly authorizationDigest: string;
  readonly environmentRevision: string;
}

export interface ModelContextPlan {
  readonly instructions: ResolvedInstructionSet;
  readonly context: ReadonlyArray<ContextFragment>;
  readonly tools: ReadonlyArray<ModelFacingToolDefinition>;
  readonly controlTools?: ReadonlyArray<ModelFacingControlToolDefinition>;
  readonly turnProfile?: {
    readonly purpose: string;
    readonly version: string;
    readonly fingerprint: string;
    readonly contextPolicyRef: string;
    readonly reasoningEffort?: ReasoningEffortLevel;
  };
  readonly reasoningEffort?: ReasoningEffortLevel;
  readonly skills: ReadonlyArray<SkillRef>;
  readonly outputContract: string;
  /** P14 conversation context (user/assistant turns); absent on Work. */
  readonly conversationMessages?: ReadonlyArray<{
    readonly role: "user" | "assistant";
    readonly text: string;
  }>;
  /** Generic provider messages assembled by Agent Runtime (including tool
   * observations). Takes precedence over the P14 compatibility field. */
  readonly messages?: ReadonlyArray<PortableLegacyMessage>;
  readonly inputItems?: ReadonlyArray<PortableInputItem>;
  /** P14 conversation refs (human-input:<messageId>) — carried into the
   * manifest contextRefs so the claimed turn is auditable per turn. */
  readonly conversationContextRefs?: ReadonlyArray<string>;
  readonly messageContextRefs?: ReadonlyArray<string>;
  readonly providerRef?: string;
  readonly protocolFamily?: string;
  readonly reasoningAttachmentRefs?: ModelContextManifest["reasoningAttachmentRefs"];
  /** Optional content table: contentRef -> instruction body text. When
   * present, compiled instructions carry the resolved text instead of the
   * bare reference (P3 `05` compile semantics). */
  readonly instructionContents?: ReadonlyMap<string, string>;
  /** Optional explicit output-contract schema json (overrides the frozen
   * table for exotic deployments). */
  readonly outputContractSchemaJson?: string;
  readonly continuation: string;
  readonly controlBasis: ControlBasis;
}

export interface ModelContextManifest {
  readonly providerRef?: string;
  readonly protocolFamily?: string;
  readonly providerTurnId: ProviderTurnId;
  readonly executionId: ExecutionId;
  readonly sessionId: SessionId;
  readonly contextEpoch: ContextEpochNumber;
  readonly modelRef: string;
  readonly instructionFragments: ReadonlyArray<{
    readonly identity: string;
    readonly revision: number;
    readonly hash: string;
    readonly source: string;
    readonly scope: string;
  }>;
  readonly contextRefs: ReadonlyArray<string>;
  /**
   * Gate C C3: reasoning round-trip attachments preserved for this turn —
   * references only (model/protocol/fingerprint binding + conversation
   * message id). The opaque payloads stay in the conversation history; the
   * Model Context records what it preserved/injected/discarded (INV-C2-1:
   * turn-level opaque reference granularity, never parsed here).
   */
  readonly reasoningAttachmentRefs?: ReadonlyArray<{
    readonly messageId: string;
    readonly modelRef: string;
    readonly protocolFamily: string;
    readonly bindingFingerprint: string;
    readonly decision: "Preserve" | "Inject" | "DiscardForCompaction";
  }>;
  readonly skillRefs: ReadonlyArray<{
    readonly skillId: string;
    readonly revision: number;
  }>;
  readonly toolRefs: ReadonlyArray<string>;
  readonly toolRoutes: ReadonlyArray<{
    readonly name: string;
    readonly route: "Executable" | "Control";
    readonly stableId?: string;
    readonly version?: string;
    readonly hash?: string;
  }>;
  readonly outputContractRef: string;
  readonly budgetDecision: { readonly maxOutputTokens: number };
  readonly compiledRequestHash: string;
  readonly controlBasis: ControlBasis;
  readonly logicalStepNo?: number;
  readonly repairAttempt?: number;
  readonly operationKind?: PortableModelRequestV2["operationKind"];
  readonly inputFrontier?: {
    readonly firstSequence: number | null;
    readonly lastSequence: number | null;
  };
  readonly typedInputItemRefs?: ReadonlyArray<string>;
  readonly callRefs?: ReadonlyArray<string>;
  readonly agentStepContextFingerprint?: string;
  readonly resolvedModelBindingFingerprint?: string;
  readonly turnProfile?: {
    readonly purpose: string;
    readonly version: string;
    readonly fingerprint: string;
    readonly contextPolicyRef: string;
  };
  readonly budgetEvidence?: {
    readonly kind: "CharsPerFourFallback";
    readonly estimatedTokens: number;
    readonly observedTokens: number | null;
    readonly threshold: number;
    readonly calibrationFactor?: number;
  };
}

export interface PreparedModelTurn {
  readonly request: PortableModelRequest;
  readonly manifest: ModelContextManifest;
  readonly toolRoutes: ReadonlyArray<{
    readonly name: string;
    readonly route: "Executable" | "Control";
    readonly stableId?: string;
    readonly version?: string;
    readonly hash?: string;
  }>;
}

const fnv = (input: string): string => {
  let value = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    value ^= input.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, "0");
};

const isImportedArtifactFragment = (fragment: InstructionFragment): boolean =>
  fragment.provenance.provenanceKind === "ImportedArtifact" ||
  fragment.scope === PROJECT_INSTRUCTION_SCOPE ||
  fragment.semanticKind === "ProjectInstruction";

const instructionTrustFor = (
  fragment: InstructionFragment,
): PortableInstructionTrust =>
  isImportedArtifactFragment(fragment)
    ? "ImportedArtifact"
    : "CanonicalInstruction";

const compile = (
  instructions: ReadonlyArray<InstructionFragment>,
  contents?: ReadonlyMap<string, string>,
): ReadonlyArray<PortableModelRequest["instructions"][number]> =>
  instructions.map((fragment) => {
    const imported = isImportedArtifactFragment(fragment);
    return {
      slotId:
        imported && fragment.scope === "project-instruction"
          ? PROJECT_INSTRUCTION_SCOPE
          : fragment.scope,
      authorityRole:
        imported && fragment.authorityRole === "A0"
          ? PROJECT_INSTRUCTION_AUTHORITY_ROLE
          : fragment.authorityRole,
      text:
        contents?.get(fragment.contentRef) !== undefined
          ? (contents.get(fragment.contentRef) as string)
          : fragment.contentRef,
      trust: instructionTrustFor(fragment),
      cacheClass: fragment.cacheClass,
    };
  });

/**
 * Compile a plan into a portable request + manifest. The compiler may reorder/
 * format for a model family but cannot suppress an `A0`–`A3` instruction
 * (P3 `05` §5).
 */
export const compileTurn = (input: {
  readonly plan: ModelContextPlan;
  readonly capability: ModelCapability;
  readonly providerTurnId: ProviderTurnId;
  readonly executionId: ExecutionId;
  readonly sessionId: SessionId;
  readonly contextEpoch: ContextEpochNumber;
  readonly maxOutputTokens: number;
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
  readonly estimatedInputTokens?: number;
  readonly calibrationFactor?: number;
  readonly compressibleInputItemIndexes?: ReadonlyArray<number>;
  readonly reasoningEffort?: ReasoningEffortLevel;
}): PreparedModelTurn => {
  const controlTools = [...(input.plan.controlTools ?? [])];
  const names = [
    ...input.plan.tools.map((tool) => tool.name),
    ...controlTools.map((tool) => tool.name),
  ];
  if (new Set(names).size !== names.length) {
    throw new Error("tool identity collision across executable/control routes");
  }
  const toolRoutes = [
    ...input.plan.tools.map((tool) => ({
      name: tool.name,
      route: "Executable" as const,
      // P4 definitions use (name, version, hash) as their canonical identity.
      // Pin the name in the shared evidence projection at compilation time;
      // replay must never invent it for an incomplete historical manifest.
      stableId: tool.name,
      version: tool.version,
      hash: tool.hash,
    })),
    ...controlTools.map((tool) => ({
      name: tool.name,
      route: "Control" as const,
      stableId: tool.stableId,
      version: tool.version,
      hash: tool.hash,
    })),
  ];
  const reasoningEffort =
    input.reasoningEffort ??
    input.plan.reasoningEffort ??
    input.plan.turnProfile?.reasoningEffort;
  const request: PortableModelRequestV2 = {
    requestVersion: 2,
    operationKind: "Inference",
    modelRef: input.capability.modelRef,
    instructions: compile(
      input.plan.instructions.effective,
      input.plan.instructionContents,
    ),
    inputItems:
      input.plan.inputItems ??
      (input.plan.messages ?? input.plan.conversationMessages ?? []).map(
        (message) => ({
          _tag: "Message" as const,
          role: message.role,
          text: message.text,
        }),
      ),
    toolDefinitions: [
      ...input.plan.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        schemaJson: tool.schemaJson,
      })),
      ...controlTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        schemaJson: tool.schemaJson,
      })),
    ],
    outputContractRef: input.plan.outputContract,
    budget: { maxOutputTokens: input.maxOutputTokens },
    cacheHints: input.plan.context.map((fragment) => ({
      cacheClass: fragment.cacheClass,
    })),
    promptCacheKey: `arbor:${String(input.sessionId)}:e${Number(input.contextEpoch)}`,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };

  const estimatedInputTokens =
    input.estimatedInputTokens ??
    estimateFixedRequestTokens({
      instructions: input.plan.instructions.effective,
      ...(input.plan.instructionContents === undefined
        ? {}
        : { instructionContents: input.plan.instructionContents }),
      messages: input.plan.messages ?? input.plan.conversationMessages ?? [],
      ...(input.plan.inputItems === undefined
        ? {}
        : { inputItems: input.plan.inputItems }),
      ...(input.compressibleInputItemIndexes === undefined
        ? {}
        : {
            excludedInputItemIndexes: input.compressibleInputItemIndexes,
          }),
      tools: input.plan.tools,
      controlTools,
      ...(input.calibrationFactor === undefined
        ? {}
        : { calibrationFactor: input.calibrationFactor }),
    }) +
      input.plan.context.reduce(
        (sum, fragment) => sum + Math.max(0, fragment.tokens),
        0,
      );

  const manifest: ModelContextManifest = {
    ...(input.plan.providerRef !== undefined
      ? { providerRef: input.plan.providerRef }
      : {}),
    ...(input.plan.protocolFamily !== undefined
      ? { protocolFamily: input.plan.protocolFamily }
      : {}),
    providerTurnId: input.providerTurnId,
    executionId: input.executionId,
    sessionId: input.sessionId,
    contextEpoch: input.contextEpoch,
    modelRef: input.capability.modelRef,
    instructionFragments: input.plan.instructions.effective.map((fragment) => ({
      identity: fragment.identity,
      revision: fragment.revision,
      hash: fragment.hash,
      source: fragment.source,
      scope: fragment.scope,
    })),
    contextRefs: [
      ...input.plan.context.map((fragment) => fragment.ref),
      ...(input.plan.conversationContextRefs ?? []),
      ...(input.plan.messageContextRefs ?? []),
    ],
    ...(input.plan.reasoningAttachmentRefs !== undefined &&
    input.plan.reasoningAttachmentRefs.length > 0
      ? { reasoningAttachmentRefs: input.plan.reasoningAttachmentRefs }
      : {}),
    skillRefs: input.plan.skills.map((skill) => ({
      skillId: skill.skillId,
      revision: skill.revision,
    })),
    toolRefs: [
      ...input.plan.tools.map(
        (tool) => `Executable:${tool.name}@${tool.version}#${tool.hash}`,
      ),
      ...controlTools.map(
        (tool) => `Control:${tool.stableId}@${tool.version}#${tool.hash}`,
      ),
    ],
    toolRoutes,
    outputContractRef: input.plan.outputContract,
    budgetDecision: { maxOutputTokens: input.maxOutputTokens },
    compiledRequestHash: fnv(JSON.stringify({ request, toolRoutes })),
    controlBasis: input.plan.controlBasis,
    logicalStepNo: input.stepContext?.logicalStepNo ?? 0,
    repairAttempt: input.stepContext?.repairAttempt ?? 0,
    operationKind: request.operationKind,
    inputFrontier: input.stepContext?.inputFrontier ?? {
      firstSequence: null,
      lastSequence: null,
    },
    typedInputItemRefs: [...(input.plan.messageContextRefs ?? [])],
    callRefs: request.inputItems.flatMap((item) =>
      item._tag === "ToolCall" ||
      item._tag === "ToolResult" ||
      item._tag === "ControlResult"
        ? [item.callRef]
        : [],
    ),
    agentStepContextFingerprint:
      input.stepContext?.fingerprint ?? "legacy-step-context",
    resolvedModelBindingFingerprint:
      input.stepContext?.bindingFingerprint ?? "legacy-binding",
    ...(input.plan.turnProfile === undefined
      ? {}
      : { turnProfile: input.plan.turnProfile }),
    budgetEvidence: {
      kind: "CharsPerFourFallback",
      estimatedTokens: estimatedInputTokens,
      observedTokens: null,
      threshold: input.capability.contextWindow,
      ...(input.calibrationFactor === undefined
        ? {}
        : { calibrationFactor: input.calibrationFactor }),
    },
  };

  return { request, manifest, toolRoutes };
};

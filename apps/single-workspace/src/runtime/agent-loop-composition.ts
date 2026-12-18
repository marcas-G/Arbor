import type {
  AgentLoopDriverOptions,
  AgentLoopQualificationProbe,
  ModelDecisionServiceOptions,
} from "@arbor/agent-runtime";

interface ModelDecisionCompositionOptions {
  readonly secretRef: ModelDecisionServiceOptions["secretRef"];
  readonly executionPolicyOverrides: ModelDecisionServiceOptions["executionPolicyOverrides"];
  readonly providerRef: ModelDecisionServiceOptions["providerRef"];
  readonly protocolFamily: ModelDecisionServiceOptions["protocolFamily"];
  readonly onProviderProgress: ModelDecisionServiceOptions["onProviderProgress"];
  readonly qualificationProbe: AgentLoopQualificationProbe | undefined;
  readonly loadProjectInstructions?: ModelDecisionServiceOptions["loadProjectInstructions"];
  readonly loadWorkspaceEnvironmentContext?: ModelDecisionServiceOptions["loadWorkspaceEnvironmentContext"];
  readonly resolveWorkspaceNetworkEnabled?: ModelDecisionServiceOptions["resolveWorkspaceNetworkEnabled"];
  readonly loadWorkspaceSessionAction?: ModelDecisionServiceOptions["loadWorkspaceSessionAction"];
  readonly resolveModelForRole?: ModelDecisionServiceOptions["resolveModelForRole"];
  readonly resolveTargetForRole?: ModelDecisionServiceOptions["resolveTargetForRole"];
  readonly loadAgentPreferences?: ModelDecisionServiceOptions["loadAgentPreferences"];
  readonly loadAttachmentBlob?: ModelDecisionServiceOptions["loadAttachmentBlob"];
  readonly loadWorkspaceMediaBlob?: ModelDecisionServiceOptions["loadWorkspaceMediaBlob"];
  readonly loadSemanticCpuPromptContext?: ModelDecisionServiceOptions["loadSemanticCpuPromptContext"];
  readonly markSemanticCpuIrqsConsumed?: ModelDecisionServiceOptions["markSemanticCpuIrqsConsumed"];
}

export const makeModelDecisionServiceOptions = (
  input: ModelDecisionCompositionOptions,
): ModelDecisionServiceOptions => ({
  ...(input.secretRef === undefined ? {} : { secretRef: input.secretRef }),
  ...(input.executionPolicyOverrides === undefined
    ? {}
    : { executionPolicyOverrides: input.executionPolicyOverrides }),
  ...(input.providerRef === undefined
    ? {}
    : { providerRef: input.providerRef }),
  ...(input.protocolFamily === undefined
    ? {}
    : { protocolFamily: input.protocolFamily }),
  ...(input.onProviderProgress === undefined
    ? {}
    : { onProviderProgress: input.onProviderProgress }),
  ...(input.qualificationProbe === undefined
    ? {}
    : { qualificationProbe: input.qualificationProbe }),
  ...(input.loadProjectInstructions === undefined
    ? {}
    : { loadProjectInstructions: input.loadProjectInstructions }),
  ...(input.loadWorkspaceEnvironmentContext === undefined
    ? {}
    : {
        loadWorkspaceEnvironmentContext: input.loadWorkspaceEnvironmentContext,
      }),
  ...(input.resolveWorkspaceNetworkEnabled === undefined
    ? {}
    : {
        resolveWorkspaceNetworkEnabled: input.resolveWorkspaceNetworkEnabled,
      }),
  ...(input.loadWorkspaceSessionAction === undefined
    ? {}
    : { loadWorkspaceSessionAction: input.loadWorkspaceSessionAction }),
  ...(input.resolveModelForRole === undefined
    ? {}
    : { resolveModelForRole: input.resolveModelForRole }),
  ...(input.resolveTargetForRole === undefined
    ? {}
    : { resolveTargetForRole: input.resolveTargetForRole }),
  ...(input.loadAgentPreferences === undefined
    ? {}
    : { loadAgentPreferences: input.loadAgentPreferences }),
  ...(input.loadAttachmentBlob === undefined
    ? {}
    : { loadAttachmentBlob: input.loadAttachmentBlob }),
  ...(input.loadWorkspaceMediaBlob === undefined
    ? {}
    : { loadWorkspaceMediaBlob: input.loadWorkspaceMediaBlob }),
  ...(input.loadSemanticCpuPromptContext === undefined
    ? {}
    : {
        loadSemanticCpuPromptContext: input.loadSemanticCpuPromptContext,
      }),
  ...(input.markSemanticCpuIrqsConsumed === undefined
    ? {}
    : {
        markSemanticCpuIrqsConsumed: input.markSemanticCpuIrqsConsumed,
      }),
});

export const makeAgentLoopDriverOptions = (
  input: Omit<AgentLoopDriverOptions, "qualificationProbe">,
  qualificationProbe?: AgentLoopQualificationProbe,
): AgentLoopDriverOptions => ({
  ...input,
  ...(qualificationProbe === undefined ? {} : { qualificationProbe }),
});

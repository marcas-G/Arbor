import type { ExecutableInvocationOutcome } from "@arbor/agent-runtime";
import type {
  CanonicalToolObservation,
  ToolDefinitionRef,
  ToolExecutionContext,
  ToolIntent,
} from "@arbor/ports";
import { bounded } from "@arbor/tool-runtime";

/** Test-only catalog visibility probe. Production composition leaves this
 * absent; it observes the candidate refs immediately before the unchanged
 * exact-one handler gate. */
export type ExecutableToolHandlerQualificationProbe = (event: {
  readonly boundary:
    | "P4ExecutableCatalogRefs"
    | "P4ExecutableToolRuntimeOutcome";
  readonly executionId: string;
  readonly toolName: string;
  readonly invocationId?: string;
  readonly callRef?: string;
  readonly providerTurnId?: string;
  readonly logicalActionId?: string;
  readonly actionIndex?: number;
  readonly matchingRefs?: ReadonlyArray<ToolDefinitionRef>;
  readonly outcomeTag?: string;
  readonly errorTag?: string;
  readonly causeTag?: string;
  readonly stage?: string;
  readonly operation?: string;
  readonly causeRepository?: string;
  readonly causeOperation?: string;
  readonly nestedStage?: string;
  readonly safeDetailsSourceTag?: string;
  readonly approvalId?: string;
  readonly recoveryBindingIdentity?: {
    readonly executionId: string;
    readonly providerTurnId: string;
    readonly logicalStepNo: number;
    readonly repairAttempt: number;
    readonly logicalActionId: string;
    readonly actionIndex: number;
    readonly callRef: string;
  };
}) => Promise<void>;

type OutcomeSource = {
  readonly context: Pick<
    ToolExecutionContext,
    | "projectId"
    | "workspaceId"
    | "executionId"
    | "executionEpisodeBinding"
    | "recoveryBindingIdentity"
  >;
  readonly intent: ToolIntent;
};

const toSandboxProviderUnavailableOutcome = (
  unavailable: NonNullable<
    Extract<
      CanonicalToolObservation,
      { readonly _tag: "ExpectedFailure" }
    >["sandboxProviderUnavailable"]
  >,
  source?: OutcomeSource,
): ExecutableInvocationOutcome => {
  const context = source?.context;
  const intent = source?.intent;
  const identity = context?.recoveryBindingIdentity;
  const episodeBinding = context?.executionEpisodeBinding;
  if (
    context === undefined ||
    intent === undefined ||
    identity === undefined ||
    episodeBinding === undefined ||
    identity.executionId !== context.executionId ||
    identity.callRef !== intent.callRef ||
    intent.invocationId === undefined ||
    intent.callRef.length === 0
  ) {
    return {
      _tag: "Observation",
      source: "Runtime",
      observation: bounded(
        "sandbox provider-unavailable evidence lacks exact P3 source identity",
      ),
      status: "Failed",
    };
  }
  return {
    _tag: "SandboxProviderUnavailable",
    outcome: {
      _tag: "SandboxProviderUnavailable",
      projectId: context.projectId,
      workspaceId: context.workspaceId,
      executionId: context.executionId,
      episodeBinding,
      policyRevision: unavailable.policyRevision,
      policyDigest: unavailable.policyDigest,
      profileId: unavailable.profile,
      providerId: unavailable.providerId,
      providerVersion: unavailable.providerVersion,
      capabilityRevision: unavailable.capabilityRevision,
      probeEvidenceRef: unavailable.probeEvidenceRef,
      failureCode: unavailable.failureCode,
      actionBinding: {
        identity: {
          executionId: identity.executionId,
          logicalStepNo: identity.logicalStepNo,
          repairAttempt: identity.repairAttempt,
        },
        providerTurnId: identity.providerTurnId,
        logicalActionId: identity.logicalActionId,
        actionIndex: identity.actionIndex,
        callRef: intent.callRef,
        invocationId: intent.invocationId,
      },
    },
  };
};

export const toExecutableOutcome = (
  result: Exclude<
    CanonicalToolObservation,
    { readonly _tag: "ApprovalRequired" }
  >,
  source?: OutcomeSource,
): ExecutableInvocationOutcome => {
  switch (result._tag) {
    case "Success":
      return {
        _tag: "Observation",
        source: "Tool",
        observation: result.observation,
        status: "Succeeded",
        ...(result.resultRef === null ? {} : { resultRef: result.resultRef }),
        artifactRefs: result.resultRef === null ? [] : [result.resultRef],
      };
    case "ExpectedFailure":
      if (result.sandboxProviderUnavailable !== undefined) {
        return toSandboxProviderUnavailableOutcome(
          result.sandboxProviderUnavailable,
          source,
        );
      }
      return {
        _tag: "Observation",
        source: "Tool",
        observation: result.observation,
        status: "Failed",
        ...(result.artifactRef !== undefined
          ? { artifactRefs: [result.artifactRef] }
          : {}),
      };
    case "Denied":
      return {
        _tag: "Observation",
        source: "Runtime",
        observation: bounded(`tool denied: ${result.reason}`),
        status: "Denied",
        disposition: "AuthorizationDenied",
        ...(result.reasonCode === "ApprovalRequired"
          ? {}
          : {
              terminalDenial: {
                _tag: "P4NoEffectDenied" as const,
                reasonCode: result.reasonCode,
              },
            }),
      };
    case "Interrupted":
      return {
        _tag: "Observation",
        source: "Runtime",
        observation: bounded("tool invocation interrupted"),
        status: "Interrupted",
        disposition: "ExecutionStopping",
      };
    case "OutcomeUnknown":
      return {
        _tag: "Settle",
        settlement: {
          _tag: "OutcomeUnknown",
          reconciliation: {
            _tag: "ReconciliationRequired",
            invocationRefs: result.reconciliationRefs,
          },
        },
      };
    case "RuntimeFailure":
      return {
        _tag: "Observation",
        source: "Runtime",
        observation: bounded(`tool runtime failure: ${result.cause}`),
        status: "Failed",
      };
    case "SandboxProviderUnavailable":
      return {
        _tag: "SandboxProviderUnavailable",
        outcome: result,
      };
    case "SandboxPolicyRequiredInterruption":
      return { _tag: "SandboxPolicyRequiredInterruption" };
    case "ReconciledNoEffect": {
      const status =
        result.reasonCode === "StopRequested"
          ? "Interrupted"
          : result.reasonCode === "ReplayLimitReached"
            ? "Failed"
            : "Denied";
      const disposition =
        result.reasonCode === "StopRequested"
          ? "ExecutionStopping"
          : `ReconciledNoEffect:${result.reasonCode}`;
      return {
        _tag: "Observation",
        source: "Tool",
        observation: result.observation,
        status,
        disposition,
        resultRef: result.resultRef,
        artifactRefs: [result.resultRef],
        reconciliationFactRef: result.reconciliationFactRef,
      };
    }
  }
};

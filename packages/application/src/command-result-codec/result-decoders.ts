import {
  aggregateVerdict,
  decodeCanonicalSandboxPolicyDecisionCommittedInternal,
  decodeCanonicalSandboxPolicyDecisionCommittedInternalV1,
  decodeCanonicalSandboxPolicyDecisionCommittedInternalV3,
  decodeWorkspaceSandboxAuthorization,
  NO_EFFECT_DENIAL_CODES,
  Sha256,
  type VerificationVerdict as VerificationVerdictType,
} from "@arbor/domain";
import { sha256Hex } from "@arbor/ports";
import { workspaceModeResultDecoders } from "../command-result-codec-workspace-modes.js";
import type { RegisteredCommandType } from "../external-command-codec.js";
import {
  arrayOf,
  booleanValue,
  dependencyRevision,
  id,
  literal,
  nonNegativeInteger,
  objectWith,
  oneOf,
  recordOf,
  revision,
  schemaValue,
  stringValue,
  tagged,
  taggedUnionMember,
  type Validator,
  verificationVerdict,
  workRevision,
} from "./primitives.js";

const terminalDenial = (value: unknown): boolean =>
  taggedUnionMember(value, {
    P4NoEffectDenied: tagged("P4NoEffectDenied", {
      reasonCode: oneOf(
        ...NO_EFFECT_DENIAL_CODES.filter((code) => code !== "ApprovalRequired"),
      ),
    }),
    HandlerRejected: tagged("HandlerRejected", {
      routeKind: literal("Executable"),
    }),
    CognitiveEscalation: tagged("CognitiveEscalation", {
      category: oneOf(
        "NeedClarification",
        "NeedDecision",
        "NeedAuthority",
        "ContractConflict",
        "TrialExhausted",
      ),
      triedSummary: stringValue,
    }),
  });

const blockedActionRef: Validator = (value) =>
  objectWith(
    value,
    {
      executionId: id("ExecutionId"),
      providerTurnId: id("ProviderTurnId"),
      logicalStepNo: nonNegativeInteger,
      repairAttempt: nonNegativeInteger,
      actionIndex: nonNegativeInteger,
      logicalActionId: stringValue,
      callRef: stringValue,
      resultRef: stringValue,
      settlementRef: stringValue,
      observationSourceRef: stringValue,
      terminalDenial,
    },
    { toolInvocationId: id("ToolInvocationId") },
  );

const wakeReason = (value: unknown): boolean =>
  taggedUnionMember(value, {
    WorkSelected: tagged("WorkSelected"),
    InputArrived: tagged("InputArrived"),
    DependencySatisfied: tagged("DependencySatisfied"),
    VerificationReturned: tagged("VerificationReturned"),
    HumanIntervention: tagged("HumanIntervention"),
    ChildDelivered: tagged("ChildDelivered"),
    EnvironmentChanged: tagged("EnvironmentChanged"),
    Recovery: tagged("Recovery"),
  });

const wakeCondition = (value: unknown): boolean =>
  taggedUnionMember(value, {
    DependencyChanged: tagged("DependencyChanged", {
      dependencyId: id("DependencyId"),
      observedRevision: revision,
    }),
    DecisionChanged: tagged("DecisionChanged", {
      decisionId: id("DecisionId"),
      observedRevision: revision,
    }),
    VerificationChanged: tagged("VerificationChanged", {
      workId: id("WorkId"),
      targetWorkRevision: revision,
    }),
    InboxAdvanced: tagged("InboxAdvanced", {
      workspaceId: id("WorkspaceId"),
      observedSequence: nonNegativeInteger,
    }),
    EnvironmentChanged: tagged("EnvironmentChanged", {
      environmentRef: stringValue,
      observedRevision: stringValue,
    }),
    TimeReached: tagged("TimeReached", { instant: stringValue }),
    Manual: tagged("Manual"),
  });

const waitSpec: Validator = (value) =>
  objectWith(value, {
    mode: literal("Any"),
    conditions: arrayOf(wakeCondition, true),
  });

const completedResult = (value: unknown): boolean =>
  taggedUnionMember(value, {
    Blocked: tagged("Blocked", {
      workId: id("WorkId"),
      targetWorkRevision: workRevision,
      blockerId: schemaValue(Sha256),
      waitFor: waitSpec,
      request: stringValue,
      failedActionRefs: arrayOf(blockedActionRef, true),
    }),
    Yielded: tagged("Yielded", {
      reason: stringValue,
      waitSpec,
    }),
    CompletionClaimed: tagged("CompletionClaimed", {
      workRevision,
      claimRef: stringValue,
    }),
    // Historical variants remain readable in existing v1 receipts only.
    CoordinationCompleted: tagged("CoordinationCompleted"),
    QueryCompleted: tagged("QueryCompleted"),
    ConversationResponseProduced: tagged("ConversationResponseProduced", {
      messageId: id("MessageId"),
    }),
    InboxInputHandled: tagged("InboxInputHandled", { entryKey: stringValue }),
    DecisionSubmitted: tagged("DecisionSubmitted", {
      decisionId: id("DecisionId"),
    }),
    VerificationConcluded: tagged("VerificationConcluded", {
      verificationId: id("VerificationId"),
      verdict: verificationVerdict,
    }),
    SubagentCompleted: tagged("SubagentCompleted", {
      executionId: id("ExecutionId"),
    }),
  });

const interruptedResult = (value: unknown): boolean =>
  taggedUnionMember(value, {
    StopRequested: tagged("StopRequested"),
    ControlledInterruption: tagged("ControlledInterruption", {
      reason: stringValue,
    }),
  });

const executionSettlement: Validator = (value) =>
  taggedUnionMember(value, {
    Completed: tagged("Completed", { result: completedResult }),
    Interrupted: tagged("Interrupted", { result: interruptedResult }),
    Failed: tagged("Failed", {
      failure: tagged("ExecutionFailure", { reason: stringValue }),
    }),
    OutcomeUnknown: tagged("OutcomeUnknown", {
      reconciliation: tagged("ReconciliationRequired", {
        invocationRefs: arrayOf(stringValue, true),
      }),
    }),
  });

const satisfyDependencyWakeSignal: Validator = (value) =>
  objectWith(value, {
    workspaceId: id("WorkspaceId"),
    reason: wakeReason,
    detail: (detail) =>
      objectWith(detail, {
        dependencyId: id("DependencyId"),
        fromRevision: dependencyRevision,
        toRevision: dependencyRevision,
      }),
  });

const concludeVerificationWakeSignal: Validator = (value) =>
  objectWith(value, {
    workspaceId: id("WorkspaceId"),
    reason: wakeReason,
    detail: (detail) =>
      objectWith(detail, {
        verificationId: id("VerificationId"),
        workId: id("WorkId"),
        workRevision: workRevision,
        verdict: verificationVerdict,
      }),
  });

const permissionGrantLifecycle = oneOf("Active", "Revoked");
const formationProposalState = oneOf("Pending", "Approved", "Rejected");
const humanMessageState = oneOf("Pending", "Claimed", "Answered", "Declined");
const conversationResponseState = oneOf("Queued", "Cancelled");

const workspaceIsolationRoot: Validator = (value) =>
  taggedUnionMember(value, {
    ProjectRootDirect: tagged("ProjectRootDirect", {
      hostRealPath: stringValue,
    }),
    IsolatedGitWorktree: tagged("IsolatedGitWorktree", {
      worktreePath: stringValue,
      branchName: stringValue,
      baseCommitSha: stringValue,
    }),
    IsolatedSnapshotCopy: tagged("IsolatedSnapshotCopy", {
      copyPath: stringValue,
      baseSnapshotDigest: stringValue,
    }),
  });

const responsibilityScope: Validator = (value) =>
  objectWith(value, {
    allowedWriteGlobs: arrayOf(stringValue),
  });

const concludeVerificationResult: Validator = (value) =>
  objectWith(
    value,
    {
      verificationId: id("VerificationId"),
      state: literal("Concluded"),
      verdict: verificationVerdict,
      summaryRef: stringValue,
      wakeSignals: arrayOf(concludeVerificationWakeSignal),
      channel1Release: (release) =>
        objectWith(release, {
          workId: id("WorkId"),
          targetWorkRevision: workRevision,
        }),
    },
    { conclusionReason: oneOf("Orphaned") },
  ) &&
  (() => {
    const record = recordOf(value);
    return (
      record !== undefined &&
      (record.conclusionReason === undefined ||
        (record.conclusionReason === "Orphaned" &&
          record.verdict === "Unknown"))
    );
  })();

const concludeVerificationResultV2: Validator = (value) => {
  if (
    !objectWith(value, {
      verificationId: id("VerificationId"),
      state: literal("Concluded"),
      verdict: verificationVerdict,
      conclusionReason: (reason) =>
        reason === null ||
        (oneOf("Orphaned")(reason) && recordOf(value)?.verdict === "Unknown"),
      summaryRef: (ref) => typeof ref === "string" && ref.length > 0,
      wakeSignals: arrayOf(concludeVerificationWakeSignal),
      channel1Release: (release) =>
        release === null ||
        objectWith(release, {
          workId: id("WorkId"),
          targetWorkRevision: workRevision,
        }),
      missionSnapshot: (snapshot) =>
        objectWith(
          snapshot,
          {
            goal: stringValue,
            criteria: arrayOf((criterion) =>
              objectWith(criterion, {
                criterionId: stringValue,
                requirement: stringValue,
                required: booleanValue,
              }),
            ),
            riskRequirements: arrayOf(stringValue),
          },
          { preflightCommands: arrayOf(stringValue) },
        ),
      criteriaResults: arrayOf((result) =>
        objectWith(result, {
          criterionId: stringValue,
          requirement: stringValue,
          required: booleanValue,
          verdict: verificationVerdict,
          evidenceRefs: arrayOf(id("EvidenceId")),
        }),
      ),
      snapshotStatus: oneOf("Available", "NotApplicableOrphaned"),
    })
  ) {
    return false;
  }
  const record = recordOf(value);
  if (record === undefined) return false;
  const mission = recordOf(record.missionSnapshot);
  const criteria = mission?.criteria;
  const results = record?.criteriaResults;
  if (!Array.isArray(criteria) || !Array.isArray(results)) return false;
  if (record.snapshotStatus === "NotApplicableOrphaned") {
    return (
      record.verdict === "Unknown" &&
      record.conclusionReason === "Orphaned" &&
      results.length === 0
    );
  }
  if (
    record.conclusionReason === "Orphaned" ||
    results.length !== criteria.length
  )
    return false;
  for (const [index, criterionValue] of criteria.entries()) {
    const criterion = recordOf(criterionValue);
    const result = recordOf(results[index]);
    if (
      criterion === undefined ||
      result === undefined ||
      result.criterionId !== criterion.criterionId ||
      result.requirement !== criterion.requirement ||
      result.required !== criterion.required
    ) {
      return false;
    }
  }
  return (
    aggregateVerdict(
      results as ReadonlyArray<{
        readonly required: boolean;
        readonly verdict: VerificationVerdictType;
      }>,
    ) === record.verdict
  );
};

export type ReceiptCommandType =
  | RegisteredCommandType
  | "UpdateResourceBoundary"
  | "AuthorizeWorkspaceSandbox"
  | "BindWorkspaceSandboxPolicy"
  | "RevokeWorkspaceSandboxAuthorization"
  | "StartWorkspaceVerification";
export type ReceiptSchemaVersion = "1" | "2";
export type ResultDecoderRegistry = Readonly<
  Record<
    ReceiptCommandType,
    Readonly<Partial<Record<ReceiptSchemaVersion, Validator>>>
  >
>;

/** Strict JSON DTO decoders for the current registered Handler/result pairs.
 * Command-specific result shape remains owned by each command contract. */
export const resultDecoders: ResultDecoderRegistry = {
  AuthorizeWorkspaceSandbox: {
    "1": (value) =>
      objectWith(value, {
        authorization: (authorization) =>
          decodeWorkspaceSandboxAuthorization(authorization)?.state ===
          "Granted",
      }),
  },
  RevokeWorkspaceSandboxAuthorization: {
    "1": (value) =>
      objectWith(value, {
        authorization: (authorization) =>
          decodeWorkspaceSandboxAuthorization(authorization)?.state ===
          "Revoked",
      }),
  },
  // F21 v1 CreateProject receipts are preserve-only. The current Handler is v2.
  CreateProject: {
    "2": (value) =>
      objectWith(
        value,
        {
          projectId: id("ProjectId"),
          rootWorkspaceId: id("WorkspaceId"),
          primarySessionId: id("SessionId"),
        },
        {
          existingProject: booleanValue,
          workspaceAuthorization: (authorization) =>
            decodeWorkspaceSandboxAuthorization(authorization)?.state ===
            "Granted",
        },
      ),
  },
  CreateChildWorkspace: {
    "1": (value) =>
      objectWith(
        value,
        {
          workspaceId: id("WorkspaceId"),
          projectId: id("ProjectId"),
          parentWorkspaceId: id("WorkspaceId"),
          primarySessionId: id("SessionId"),
        },
        {
          isolationRoot: workspaceIsolationRoot,
          responsibilityScope,
          workspaceAuthorization: (authorization) =>
            decodeWorkspaceSandboxAuthorization(authorization)?.state ===
            "Granted",
        },
      ),
  },
  AssignWork: {
    "1": (value) =>
      objectWith(value, {
        workId: id("WorkId"),
        workspaceId: id("WorkspaceId"),
        lifecycle: literal("Open"),
        revision: workRevision,
      }),
  },
  UpdateResourceBoundary: {
    "1": (value) =>
      objectWith(value, {
        workspaceId: id("WorkspaceId"),
        revision,
        resourceBoundaryRevision: revision,
        releasedClaimIds: arrayOf(stringValue),
      }),
  },
  RenameProject: {
    "1": (value) => objectWith(value, { revision, name: stringValue }),
  },
  CloseProject: {
    "1": (value) =>
      objectWith(value, { revision, lifecycle: literal("Closed") }),
  },
  SelectCurrentWork: {
    "1": (value) =>
      objectWith(value, {
        workspaceId: id("WorkspaceId"),
        workId: id("WorkId"),
        revision,
      }),
  },
  AdmitExecution: {
    "1": (value) =>
      objectWith(value, {
        executionId: id("ExecutionId"),
        workspaceId: id("WorkspaceId"),
        sessionId: id("SessionId"),
        bindingKind: oneOf("WorkspaceMain", "ExecutionBound"),
      }),
  },
  StopExecution: {
    "1": (value) =>
      objectWith(value, {
        executionId: id("ExecutionId"),
        stopRequestedAt: stringValue,
      }),
  },
  SettleExecution: {
    "1": (value) =>
      objectWith(value, {
        executionId: id("ExecutionId"),
        settlement: executionSettlement,
      }),
  },
  SendMessage: {
    "1": (value) =>
      objectWith(value, {
        messageId: id("MessageId"),
        admitted: literal(true),
        promotion: (promotion) =>
          objectWith(promotion, {
            closesCorrelation: (candidate) =>
              candidate === null || stringValue(candidate),
            triggersReevaluation: booleanValue,
          }),
      }),
  },
  DeliverMessage: {
    "1": (value) =>
      objectWith(value, {
        messageId: id("MessageId"),
        deliverableId: id("DeliverableId"),
        senderWorkspaceId: id("WorkspaceId"),
        recipientWorkspaceId: id("WorkspaceId"),
        admitted: literal(true),
      }),
  },
  DeclareDependency: {
    "1": (value) =>
      objectWith(value, {
        dependencyId: id("DependencyId"),
        consumerWorkId: id("WorkId"),
        state: literal("Unsatisfied"),
        revision: dependencyRevision,
      }),
  },
  ProduceDeliverable: {
    "1": (value) =>
      objectWith(value, {
        deliverableId: id("DeliverableId"),
        sourceWorkId: id("WorkId"),
        sourceWorkRevision: workRevision,
        kind: stringValue,
        artifactRoles: arrayOf(stringValue),
      }),
  },
  SatisfyDependency: {
    "1": (value) =>
      objectWith(value, {
        dependencyId: id("DependencyId"),
        state: literal("Satisfied"),
        dependencyRevision,
        deliverableId: id("DeliverableId"),
        satisfiedAtDependencyRevision: dependencyRevision,
        wakeSignals: arrayOf(satisfyDependencyWakeSignal),
      }),
  },
  RecordDecision: {
    "1": (value) =>
      objectWith(value, {
        proposalId: id("FormationProposalId"),
        proposalRevision: nonNegativeInteger,
        decision: oneOf("Approve", "Reject", "Modify"),
        state: formationProposalState,
      }),
  },
  ResolveApproval: {
    "1": (value) =>
      objectWith(value, {
        approvalId: stringValue,
        approvalKind: oneOf("Command", "Domain", "Tool", "Scope", "Formation"),
        executionId: (candidate) =>
          candidate === null || id("ExecutionId")(candidate),
        state: oneOf("Approved", "Rejected", "Expired"),
        revision: nonNegativeInteger,
      }),
  },
  ResolveControlApproval: {
    "1": (value) =>
      objectWith(value, {
        approvalId: stringValue,
        executionId: stringValue,
        state: oneOf("Approved", "Rejected", "Expired"),
        revision: nonNegativeInteger,
      }),
  },
  ResolveExecutableApproval: {
    "1": (value) =>
      objectWith(value, {
        approvalId: stringValue,
        executionId: stringValue,
        state: oneOf("Approved", "Rejected"),
        revision: nonNegativeInteger,
      }),
  },
  SteerWork: {
    "1": (value) =>
      objectWith(value, {
        workId: id("WorkId"),
        workspaceId: id("WorkspaceId"),
        lifecycle: literal("Open"),
        fromRevision: workRevision,
        toRevision: workRevision,
        severity: oneOf("Normal", "Critical"),
      }),
    "2": (value) =>
      objectWith(value, {
        workId: id("WorkId"),
        workspaceId: id("WorkspaceId"),
        lifecycle: literal("Open"),
        fromRevision: workRevision,
        toRevision: workRevision,
        severity: oneOf("Normal", "Critical"),
      }),
  },
  CancelWork: {
    "1": (value) =>
      objectWith(value, {
        workId: id("WorkId"),
        workspaceId: id("WorkspaceId"),
        lifecycle: literal("Cancelled"),
        revision: workRevision,
        clearedCurrentWork: booleanValue,
      }),
  },
  AcceptWorkOutcome: {
    "1": (value) =>
      objectWith(
        value,
        {
          acceptanceId: id("AcceptanceId"),
          workId: id("WorkId"),
          targetWorkRevision: workRevision,
          verificationId: id("VerificationId"),
        },
        {
          lifecycle: literal("Completed"),
          clearedCurrentWork: booleanValue,
          changesetMerged: booleanValue,
        },
      ),
  },
  CompleteWork: {
    "1": (value) =>
      objectWith(value, {
        workId: id("WorkId"),
        workspaceId: id("WorkspaceId"),
        lifecycle: literal("Completed"),
        revision: workRevision,
        clearedCurrentWork: booleanValue,
      }),
  },
  StartVerification: {
    "1": (value) =>
      objectWith(value, {
        verificationId: id("VerificationId"),
        workId: id("WorkId"),
        targetWorkRevision: workRevision,
        ownerWorkspaceId: id("WorkspaceId"),
        state: literal("Open"),
        verifierExecutionId: id("ExecutionId"),
      }),
  },
  RecordVerificationEvidence: {
    "1": (value) =>
      objectWith(value, {
        verificationId: id("VerificationId"),
        evidenceId: id("EvidenceId"),
        state: literal("Recorded"),
      }),
  },
  ConcludeVerification: {
    "1": concludeVerificationResult,
    "2": concludeVerificationResultV2,
  },
  RetryVerification: {
    "1": (value) =>
      objectWith(value, {
        workId: id("WorkId"),
        orphanedVerificationId: id("VerificationId"),
        successorVerificationId: id("VerificationId"),
        verifierExecutionId: id("ExecutionId"),
        state: literal("OrphanedAndRetried"),
      }),
  },
  RetryWorkExecution: {
    "1": (value) =>
      objectWith(value, {
        workId: id("WorkId"),
        workspaceId: id("WorkspaceId"),
        workRevision,
        clearedSourceKind: (candidate) =>
          candidate === null || stringValue(candidate),
        state: literal("ReadmissionHoldCleared"),
      }),
  },
  GrantPermission: {
    "2": (value) =>
      objectWith(value, {
        permissionGrantId: id("PermissionGrantId"),
        state: permissionGrantLifecycle,
      }),
    "1": (value) =>
      objectWith(value, {
        permissionGrantId: id("PermissionGrantId"),
        state: permissionGrantLifecycle,
      }),
  },
  BindWorkspaceSandboxPolicy: {
    "1": (value) => {
      try {
        return (
          decodeCanonicalSandboxPolicyDecisionCommittedInternalV3(
            JSON.stringify(value),
            sha256Hex,
          ) !== undefined
        );
      } catch {
        return false;
      }
    },
  },
  DecideSandboxPolicy: {
    "1": (value) => {
      try {
        return (
          decodeCanonicalSandboxPolicyDecisionCommittedInternalV1(
            JSON.stringify(value),
            sha256Hex,
          ) !== undefined
        );
      } catch {
        return false;
      }
    },
    "2": (value) => {
      try {
        const json = JSON.stringify(value);
        const result = decodeCanonicalSandboxPolicyDecisionCommittedInternal(
          json,
          sha256Hex,
        );
        return result !== undefined && result.version !== 3;
      } catch {
        return false;
      }
    },
  },
  RevokePermission: {
    "1": (value) =>
      objectWith(value, {
        permissionGrantId: id("PermissionGrantId"),
        state: permissionGrantLifecycle,
      }),
  },
  SubmitHumanMessage: {
    "1": (value) =>
      objectWith(value, {
        // The current result DTO intentionally exposes this identity as string.
        messageId: stringValue,
        state: humanMessageState,
      }),
  },
  ResumeConversationResponse: {
    "1": (value) =>
      objectWith(value, {
        messageId: id("MessageId"),
        state: conversationResponseState,
        revision: nonNegativeInteger,
      }),
  },
  CancelConversationResponse: {
    "1": (value) =>
      objectWith(value, {
        messageId: id("MessageId"),
        state: conversationResponseState,
        revision: nonNegativeInteger,
      }),
  },
  StartWorkspaceVerification: {
    "1": (value) =>
      objectWith(
        value,
        {
          verificationId: id("VerificationId"),
          ownerWorkspaceId: id("WorkspaceId"),
          triggerKind: oneOf("DeliveryGate", "HumanManual"),
          verificationTier: oneOf("Fast", "Standard"),
          state: oneOf("Open", "ReusedPass"),
          verifierExecutionId: id("ExecutionId"),
        },
        { reusedVerificationId: id("VerificationId") },
      ),
  },
  ...workspaceModeResultDecoders,
};

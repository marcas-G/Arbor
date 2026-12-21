import type {
  AttentionSeverity,
  AttentionSource,
  BlockedActionDenialCategory,
  BlockedWorkEpisode,
  CanonicalAttentionCode,
  ConversationResponseStatus,
  CriterionResult,
  DependencyRow,
  ExecutableApprovalInboxTarget,
  ExecutionSummary,
  InboxEntryKind,
  TerminalProviderFailureIntegrityCode,
  TerminalProviderFailureView,
  TreeViewNode,
  UsageGroupBy,
  UsageRow,
  WorkDetailRes,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import type { WorkspaceTab } from "../api/router.js";
import type { HumanActionableCommand } from "../commands/catalog.js";
import type { MessageKey, TranslateFn } from "./types.js";

type WorkspaceStatusLabel = TreeViewNode["status"];
type WorkLifecycle = WorkDetailRes["lifecycle"];
type VerificationVerdict = CriterionResult["verdict"];
type DependencyLifecycle = DependencyRow["state"];
type ProducerBindingTag = DependencyRow["binding"]["_tag"];
type TerminalProviderFailureCode = Extract<
  TerminalProviderFailureView,
  { readonly kind: "TerminalProviderFailure" }
>["failureCode"];
type SandboxPolicy = NonNullable<ExecutionSummary["sandboxPolicy"]>;
type SandboxPolicyStatus = SandboxPolicy["status"];
type SandboxPolicyKind = SandboxPolicy["kind"];
type SandboxPolicyProfile = SandboxPolicy["profile"];
type SandboxNetworkMode = Extract<
  SandboxPolicy,
  { readonly kind: "OsEnforced" }
>["networkMode"];
type SandboxNetworkBoundary = Extract<
  SandboxPolicy,
  { readonly kind: "TrustedLocalUnconfinedV1" }
>["networkBoundary"];
type SandboxCandidateRead = NonNullable<
  WorkspaceDetailRes["sandboxPolicyCandidateRead"]
>;
type SandboxCandidateReason = SandboxCandidateRead["reason"];
type SandboxCandidateKind = SandboxCandidateRead["candidates"][number]["kind"];
type SandboxCandidateProfile = Extract<
  SandboxCandidateRead["candidates"][number],
  { readonly kind: "OsEnforced" }
>["profile"];
type SandboxCandidateNetworkMode = Extract<
  SandboxCandidateRead["candidates"][number],
  { readonly kind: "OsEnforced" }
>["networkMode"];
type WorkspaceSandboxAuth = NonNullable<
  NonNullable<WorkspaceDetailRes["workspaceSandboxAuthorization"]>["current"]
>;
type WorkspaceSandboxAuthState = WorkspaceSandboxAuth["state"];
type WorkspaceSandboxAuthProfile = Extract<
  WorkspaceSandboxAuth,
  { readonly state: "Granted" }
>["profile"];
type WorkspaceSandboxAuthOrigin = Extract<
  WorkspaceSandboxAuth,
  { readonly state: "Granted" }
>["origin"]["kind"];
type BlockedActionKind =
  BlockedWorkEpisode["blockers"][number]["failedActions"][number]["actionKind"];
type SideEffectSemantics = ExecutableApprovalInboxTarget["sideEffectSemantics"];
type ConversationResponseState = ConversationResponseStatus["state"];
type UsageUnknownReason = Extract<
  UsageRow["cost"],
  { readonly _tag: "Unknown" }
>["reason"];
type ProblemCategory =
  | "unauthenticated"
  | "forbidden"
  | "not-found"
  | "invalid-request"
  | "stale"
  | "unavailable";
type ResourceAddressTag =
  WorkspaceDetailRes["boundary"]["addresses"][number]["_tag"];

export const WORKSPACE_STATUS_MAP = {
  executing: "views.workspaceStatus.executing",
  "waiting-runnable": "views.workspaceStatus.waitingRunnable",
  "waiting-blocked": "views.workspaceStatus.waitingBlocked",
  idle: "views.workspaceStatus.idle",
  retired: "views.workspaceStatus.retired",
  "attention-flagged": "views.workspaceStatus.attentionFlagged",
} as const satisfies Record<WorkspaceStatusLabel, MessageKey>;

export const WORK_LIFECYCLE_MAP = {
  Open: "views.workLifecycle.open",
  Completed: "views.workLifecycle.completed",
  Cancelled: "views.workLifecycle.cancelled",
} as const satisfies Record<WorkLifecycle, MessageKey>;

export const VERIFICATION_VERDICT_MAP = {
  Pass: "views.verdict.pass",
  Fail: "views.verdict.fail",
  Unknown: "views.verdict.unknown",
} as const satisfies Record<VerificationVerdict, MessageKey>;

export const DEPENDENCY_LIFECYCLE_MAP = {
  Unsatisfied: "views.dependencyState.unsatisfied",
  Satisfied: "views.dependencyState.satisfied",
  Withdrawn: "views.dependencyState.withdrawn",
  Unfulfillable: "views.dependencyState.unfulfillable",
} as const satisfies Record<DependencyLifecycle, MessageKey>;

export const PRODUCER_BINDING_MAP = {
  AnyProducer: "views.producerBinding.anyProducer",
  WorkspaceBound: "views.producerBinding.workspaceBound",
  WorkBound: "views.producerBinding.workBound",
} as const satisfies Record<ProducerBindingTag, MessageKey>;

export const ATTENTION_SEVERITY_MAP = {
  Attention: "views.attentionSeverity.attention",
  ActionRequired: "views.attentionSeverity.actionRequired",
} as const satisfies Record<AttentionSeverity, MessageKey>;

export const ATTENTION_SOURCE_MAP = {
  DependencyUnfulfillable: "views.attentionSource.DependencyUnfulfillable",
  Deadlock: "views.attentionSource.Deadlock",
  RuntimeSafetyEnvelope: "views.attentionSource.RuntimeSafetyEnvelope",
  RecoveryEscalation: "views.attentionSource.RecoveryEscalation",
  AssignWorkTargetBindingFailure:
    "views.attentionSource.AssignWorkTargetBindingFailure",
  DeliverReplayFailure: "views.attentionSource.DeliverReplayFailure",
  WorkspaceResourceActivationPending:
    "views.attentionSource.WorkspaceResourceActivationPending",
  ToolObservationReplayEvidenceFailure:
    "views.attentionSource.ToolObservationReplayEvidenceFailure",
  LegacyAdoptionEvidenceInsufficient:
    "views.attentionSource.LegacyAdoptionEvidenceInsufficient",
  SandboxProviderUnavailable:
    "views.attentionSource.SandboxProviderUnavailable",
  SandboxRecoveryBindingFailure:
    "views.attentionSource.SandboxRecoveryBindingFailure",
  SandboxPolicyDecisionRequired:
    "views.attentionSource.SandboxPolicyDecisionRequired",
  ProcessExecutionUnavailable:
    "views.attentionSource.ProcessExecutionUnavailable",
  F18VerificationSignalReconciliation:
    "views.attentionSource.F18VerificationSignalReconciliation",
  VerificationSignalReconciliation:
    "views.attentionSource.VerificationSignalReconciliation",
  SubmittedDecisionBindingFailure:
    "views.attentionSource.SubmittedDecisionBindingFailure",
  TerminalProviderFailure: "views.attentionSource.TerminalProviderFailure",
  TerminalProviderFailureIntegrity:
    "views.attentionSource.TerminalProviderFailureIntegrity",
  ConversationNeedsAttention:
    "views.attentionSource.ConversationNeedsAttention",
  WorkEpisodeBlocked: "views.attentionSource.WorkEpisodeBlocked",
  VerifierOrphan: "views.attentionSource.VerifierOrphan",
  VacantProducer: "views.attentionSource.VacantProducer",
} as const satisfies Record<
  AttentionSource | CanonicalAttentionCode,
  MessageKey
>;

export const ATTENTION_SOURCES_LIST: ReadonlyArray<
  AttentionSource | CanonicalAttentionCode
> = Object.keys(ATTENTION_SOURCE_MAP) as ReadonlyArray<
  AttentionSource | CanonicalAttentionCode
>;

export const ATTENTION_SOURCE_LABEL_MAP: Readonly<Record<string, MessageKey>> =
  {
    ...ATTENTION_SOURCE_MAP,
    ReconciliationEscalated: "views.attentionSource.RecoveryEscalation",
    WaitingOnVacantProducer: "views.attentionSource.VacantProducer",
  };

export const TERMINAL_PROVIDER_FAILURE_MAP = {
  AuthenticationFailed: "views.providerFailure.AuthenticationFailed",
  AuthorizationFailed: "views.providerFailure.AuthorizationFailed",
  RateLimited: "views.providerFailure.RateLimited",
  QuotaExceeded: "views.providerFailure.QuotaExceeded",
  ProviderUnavailable: "views.providerFailure.ProviderUnavailable",
  TransportFailed: "views.providerFailure.TransportFailed",
  StreamInterrupted: "views.providerFailure.StreamInterrupted",
  RequestRejected: "views.providerFailure.RequestRejected",
  ContextLimitExceeded: "views.providerFailure.ContextLimitExceeded",
  ProtocolViolation: "views.providerFailure.ProtocolViolation",
  UnknownProviderFailure: "views.providerFailure.UnknownProviderFailure",
} as const satisfies Record<TerminalProviderFailureCode, MessageKey>;

export const TERMINAL_PROVIDER_FAILURE_INTEGRITY_MAP = {
  ReadmissionTargetMissing:
    "views.providerFailureIntegrity.ReadmissionTargetMissing",
  ReadmissionTargetScopeMismatch:
    "views.providerFailureIntegrity.ReadmissionTargetScopeMismatch",
  ReadmissionTargetRevisionMismatch:
    "views.providerFailureIntegrity.ReadmissionTargetRevisionMismatch",
  SourceExecutionMissing:
    "views.providerFailureIntegrity.SourceExecutionMissing",
  SourceExecutionNonUnique:
    "views.providerFailureIntegrity.SourceExecutionNonUnique",
  SourceEpisodeStateMissing:
    "views.providerFailureIntegrity.SourceEpisodeStateMissing",
  SourceEpisodeStateNonUnique:
    "views.providerFailureIntegrity.SourceEpisodeStateNonUnique",
  EpisodeMalformed: "views.providerFailureIntegrity.EpisodeMalformed",
  EpisodeVersionUnsupported:
    "views.providerFailureIntegrity.EpisodeVersionUnsupported",
  SourceFactEventMismatch:
    "views.providerFailureIntegrity.SourceFactEventMismatch",
  SourceEventExecutionMismatch:
    "views.providerFailureIntegrity.SourceEventExecutionMismatch",
  SourceProjectMismatch: "views.providerFailureIntegrity.SourceProjectMismatch",
  SourceWorkspaceMismatch:
    "views.providerFailureIntegrity.SourceWorkspaceMismatch",
  WorkMissing: "views.providerFailureIntegrity.WorkMissing",
  WorkScopeMismatch: "views.providerFailureIntegrity.WorkScopeMismatch",
  FutureWorkRevision: "views.providerFailureIntegrity.FutureWorkRevision",
  SettlementMalformed: "views.providerFailureIntegrity.SettlementMalformed",
  SourceSettlementStepMissing:
    "views.providerFailureIntegrity.SourceSettlementStepMissing",
  SourceSettlementStepNonUnique:
    "views.providerFailureIntegrity.SourceSettlementStepNonUnique",
  SourceSettlementMismatch:
    "views.providerFailureIntegrity.SourceSettlementMismatch",
  SourceProviderTurnMissing:
    "views.providerFailureIntegrity.SourceProviderTurnMissing",
  SourceProviderTurnNonUnique:
    "views.providerFailureIntegrity.SourceProviderTurnNonUnique",
  SourceProviderTurnMismatch:
    "views.providerFailureIntegrity.SourceProviderTurnMismatch",
  SourceProviderAttemptMissing:
    "views.providerFailureIntegrity.SourceProviderAttemptMissing",
  SourceProviderAttemptNonUnique:
    "views.providerFailureIntegrity.SourceProviderAttemptNonUnique",
  SourceProviderAttemptMismatch:
    "views.providerFailureIntegrity.SourceProviderAttemptMismatch",
  SourceManifestMissing: "views.providerFailureIntegrity.SourceManifestMissing",
  SourceManifestMismatch:
    "views.providerFailureIntegrity.SourceManifestMismatch",
  FailureTaxonomyUnsupported:
    "views.providerFailureIntegrity.FailureTaxonomyUnsupported",
  FailureOccurrenceTimeInvalid:
    "views.providerFailureIntegrity.FailureOccurrenceTimeInvalid",
} as const satisfies Record<TerminalProviderFailureIntegrityCode, MessageKey>;

export const PROVIDER_FAILURE_CODE_MAP: Readonly<Record<string, MessageKey>> = {
  ...TERMINAL_PROVIDER_FAILURE_MAP,
  ...TERMINAL_PROVIDER_FAILURE_INTEGRITY_MAP,
};

export const CONVERSATION_ATTENTION_REASON_MAP: Readonly<
  Record<string, MessageKey>
> = {
  ...PROVIDER_FAILURE_CODE_MAP,
  DeterministicFailure: "views.conversationTab.reasons.deterministicFailure",
  DeterministicModelFailure:
    "views.conversationTab.reasons.deterministicFailure",
  ContextBlocked: "views.conversationTab.reasons.contextBlocked",
  ReconciliationRequired:
    "views.conversationTab.reasons.reconciliationRequired",
  RetryBudgetExhausted: "views.conversationTab.reasons.retryBudgetExhausted",
};

export const SANDBOX_POLICY_STATUS_MAP = {
  Committed: "views.sandboxPolicy.status.Committed",
  Unavailable: "views.sandboxPolicy.status.Unavailable",
  NeedsDecision: "views.sandboxPolicy.status.NeedsDecision",
} as const satisfies Record<SandboxPolicyStatus, MessageKey>;

export const SANDBOX_POLICY_KIND_MAP = {
  OsEnforced: "views.sandboxPolicy.kind.OsEnforced",
  TrustedLocalUnconfinedV1: "views.sandboxPolicy.kind.TrustedLocalUnconfinedV1",
} as const satisfies Record<SandboxPolicyKind, MessageKey>;

export const SANDBOX_POLICY_PROFILE_MAP = {
  ReadOnly: "views.sandboxPolicy.profile.ReadOnly",
  WorkspaceWrite: "views.sandboxPolicy.profile.WorkspaceWrite",
  FullAccess: "views.sandboxPolicy.profile.FullAccess",
} as const satisfies Record<SandboxPolicyProfile, MessageKey>;

export const SANDBOX_NETWORK_MODE_MAP = {
  Disabled: "views.sandboxPolicy.networkMode.Disabled",
  Restricted: "views.sandboxPolicy.networkMode.Restricted",
  Enabled: "views.sandboxPolicy.networkMode.Enabled",
} as const satisfies Record<SandboxNetworkMode, MessageKey>;

export const SANDBOX_NETWORK_BOUNDARY_MAP = {
  Unconfined: "views.sandboxPolicy.networkBoundary.Unconfined",
} as const satisfies Record<SandboxNetworkBoundary, MessageKey>;

export const SANDBOX_CANDIDATE_REASON_MAP = {
  InitialDecision: "views.sandboxPolicy.candidateReason.InitialDecision",
  RefreshStaleCommittedPolicy:
    "views.sandboxPolicy.candidateReason.RefreshStaleCommittedPolicy",
} as const satisfies Record<SandboxCandidateReason, MessageKey>;

export const SANDBOX_CANDIDATE_KIND_MAP = {
  OsEnforced: "views.sandboxPolicy.kind.OsEnforced",
  TrustedLocalUnconfinedV1: "views.sandboxPolicy.kind.TrustedLocalUnconfinedV1",
} as const satisfies Record<SandboxCandidateKind, MessageKey>;

export const SANDBOX_CANDIDATE_PROFILE_MAP = {
  ReadOnly: "views.sandboxPolicy.profile.ReadOnly",
  WorkspaceWrite: "views.sandboxPolicy.profile.WorkspaceWrite",
} as const satisfies Record<SandboxCandidateProfile, MessageKey>;

export const SANDBOX_CANDIDATE_NETWORK_MODE_MAP = {
  Disabled: "views.sandboxPolicy.networkMode.Disabled",
  Restricted: "views.sandboxPolicy.networkMode.Restricted",
  Enabled: "views.sandboxPolicy.networkMode.Enabled",
} as const satisfies Record<SandboxCandidateNetworkMode, MessageKey>;

export const WORKSPACE_SANDBOX_AUTH_STATE_MAP = {
  Granted: "views.sandboxAuth.Granted",
  Revoked: "views.sandboxAuth.Revoked",
} as const satisfies Record<WorkspaceSandboxAuthState, MessageKey>;

export const WORKSPACE_SANDBOX_AUTH_PROFILE_MAP = {
  ReadOnly: "views.sandboxPolicy.profile.ReadOnly",
  WorkspaceWrite: "views.sandboxPolicy.profile.WorkspaceWrite",
} as const satisfies Record<WorkspaceSandboxAuthProfile, MessageKey>;

export const WORKSPACE_SANDBOX_AUTH_ORIGIN_MAP = {
  Human: "views.sandboxAuth.Human",
  SystemInitialization: "views.sandboxAuth.SystemInitialization",
  Parent: "views.sandboxAuth.Parent",
} as const satisfies Record<WorkspaceSandboxAuthOrigin, MessageKey>;

export const BLOCKED_ACTION_DENIAL_MAP = {
  InvocationAuthorityDenied: "views.blockedAction.InvocationAuthorityDenied",
  ApprovalRejected: "views.blockedAction.ApprovalRejected",
  ApprovalNotFound: "views.blockedAction.ApprovalNotFound",
  ApprovalMismatch: "views.blockedAction.ApprovalMismatch",
  ApprovalExpired: "views.blockedAction.ApprovalExpired",
  ApprovalConsumedByOtherInvocation:
    "views.blockedAction.ApprovalConsumedByOtherInvocation",
  ResourceResolutionDenied: "views.blockedAction.ResourceResolutionDenied",
  ResourceAdmissionDenied: "views.blockedAction.ResourceAdmissionDenied",
  ApprovalNoLongerAuthorized: "views.blockedAction.ApprovalNoLongerAuthorized",
  ProcessExecutionDisabled: "views.blockedAction.ProcessExecutionDisabled",
  NativeOsTupleUnavailable: "views.blockedAction.NativeOsTupleUnavailable",
  HandlerRejected: "views.blockedAction.HandlerRejected",
  NeedClarification: "views.blockedAction.NeedClarification",
  NeedDecision: "views.blockedAction.NeedDecision",
  NeedAuthority: "views.blockedAction.NeedAuthority",
  ContractConflict: "views.blockedAction.ContractConflict",
  TrialExhausted: "views.blockedAction.TrialExhausted",
} as const satisfies Record<BlockedActionDenialCategory, MessageKey>;

export const BLOCKED_ACTION_KIND_MAP = {
  Executable: "views.blockedAction.Executable",
  P4NoEffectDenied: "views.blockedAction.P4NoEffectDenied",
  CognitiveEscalation: "views.blockedAction.CognitiveEscalation",
} as const satisfies Record<BlockedActionKind, MessageKey>;

export const SIDE_EFFECT_SEMANTICS_MAP = {
  ReadOnly: "views.sideEffect.ReadOnly",
  Idempotent: "views.sideEffect.Idempotent",
  Reconcilable: "views.sideEffect.Reconcilable",
  NonIdempotent: "views.sideEffect.NonIdempotent",
} as const satisfies Record<SideEffectSemantics, MessageKey>;

export const INBOX_ENTRY_KIND_MAP = {
  Message: "views.inboxKind.Message",
  WorkBlocked: "views.inboxKind.WorkBlocked",
  SpecialistSettled: "views.inboxKind.SpecialistSettled",
  HumanInput: "views.inboxKind.HumanInput",
  Governance: "views.inboxKind.Governance",
  HumanConversation: "views.inboxKind.HumanConversation",
} as const satisfies Record<InboxEntryKind, MessageKey>;

export const INBOX_PRESENTATION_KIND_MAP: Readonly<Record<string, MessageKey>> =
  {
    ...INBOX_ENTRY_KIND_MAP,
    ControlApproval: "views.inboxKind.ControlApproval",
    WorkAcceptance: "views.inboxKind.WorkAcceptance",
  };

export const CONVERSATION_RESPONSE_STATE_MAP = {
  Queued: "views.conversationState.Queued",
  Running: "views.conversationState.Running",
  RetryScheduled: "views.conversationState.RetryScheduled",
  NeedsAttention: "views.conversationState.NeedsAttention",
  Answered: "views.conversationState.Answered",
  Cancelled: "views.conversationState.Cancelled",
} as const satisfies Record<ConversationResponseState, MessageKey>;

export const USAGE_GROUP_BY_MAP = {
  workspace: "views.usageGroupBy.workspace",
  subtree: "views.usageGroupBy.subtree",
  project: "views.usageGroupBy.project",
} as const satisfies Record<UsageGroupBy, MessageKey>;

export const USAGE_UNKNOWN_REASON_MAP = {
  PricingUnavailable: "views.usageUnknownReason.PricingUnavailable",
  UsageUnavailable: "views.usageUnknownReason.UsageUnavailable",
  PartialUsage: "views.usageUnknownReason.PartialUsage",
} as const satisfies Record<UsageUnknownReason, MessageKey>;

export const PROBLEM_CATEGORY_MAP = {
  unauthenticated: "problems.categories.unauthenticated",
  forbidden: "problems.categories.forbidden",
  "not-found": "problems.categories.notFound",
  "invalid-request": "problems.categories.invalidRequest",
  stale: "problems.categories.stale",
  unavailable: "problems.categories.unavailable",
} as const satisfies Record<ProblemCategory, MessageKey>;

export const RESOURCE_ADDRESS_TAG_MAP = {
  FileTree: "views.resourceAddress.FileTree",
  GitWorktree: "views.resourceAddress.GitWorktree",
  DatabaseNamespace: "views.resourceAddress.DatabaseNamespace",
  ExternalResource: "views.resourceAddress.ExternalResource",
} as const satisfies Record<ResourceAddressTag, MessageKey>;

export const COMMAND_CAPABILITY_MAP = {
  CreateProject: "governance.capabilities.CreateProject",
  RenameProject: "governance.capabilities.RenameProject",
  CloseProject: "governance.capabilities.CloseProject",
  RecordDecision: "governance.capabilities.RecordDecision",
  ResolveApproval: "governance.capabilities.ResolveApproval",
  ResolveControlApproval: "governance.capabilities.ResolveControlApproval",
  ResolveExecutableApproval:
    "governance.capabilities.ResolveExecutableApproval",
  SteerWork: "governance.capabilities.SteerWork",
  CancelWork: "governance.capabilities.CancelWork",
  AcceptWorkOutcome: "governance.capabilities.AcceptWorkOutcome",
  StopExecution: "governance.capabilities.StopExecution",
  GrantPermission: "governance.capabilities.GrantPermission",
  DecideSandboxPolicy: "governance.capabilities.DecideSandboxPolicy",
  AuthorizeWorkspaceSandbox:
    "governance.capabilities.AuthorizeWorkspaceSandbox",
  RevokeWorkspaceSandboxAuthorization:
    "governance.capabilities.RevokeWorkspaceSandboxAuthorization",
  RevokePermission: "governance.capabilities.RevokePermission",
  SubmitHumanMessage: "governance.capabilities.SubmitHumanMessage",
  ResumeConversationResponse:
    "governance.capabilities.ResumeConversationResponse",
  CancelConversationResponse:
    "governance.capabilities.CancelConversationResponse",
  RetryVerification: "governance.capabilities.RetryVerification",
  RetryWorkExecution: "governance.capabilities.RetryWorkExecution",
  ResolveOutcomeUnknownAction:
    "governance.capabilities.ResolveOutcomeUnknownAction",
  SetWorkspacePermissionMode:
    "governance.capabilities.SetWorkspacePermissionMode",
} as const satisfies Record<HumanActionableCommand, MessageKey>;

export const WORKSPACE_TAB_MAP = {
  overview: "views.tabs.overview",
  dependencies: "views.tabs.dependencies",
  verification: "views.tabs.verification",
  transcript: "views.tabs.transcript",
  inbox: "views.tabs.inbox",
  conversation: "views.tabs.conversation",
} as const satisfies Record<WorkspaceTab, MessageKey>;

export const TRANSCRIPT_EVENT_KIND_MAP: Readonly<Record<string, MessageKey>> = {
  Message: "views.transcript.events.Message",
  HumanInput: "views.transcript.events.HumanInput",
  SpecialistSettled: "views.transcript.events.SpecialistSettled",
  ToolCall: "views.transcript.events.ToolCall",
  ToolResult: "views.transcript.events.ToolResult",
  ControlResult: "views.transcript.events.ControlResult",
  Observation: "views.transcript.events.Observation",
};

export interface ResolvedEnum {
  readonly known: boolean;
  readonly label: string;
  readonly raw: string;
}

export function resolveEnumLabel(
  map: Readonly<Record<string, MessageKey>>,
  rawValue: string,
  t: TranslateFn,
): ResolvedEnum {
  if (Object.hasOwn(map, rawValue)) {
    const key = map[rawValue];
    if (key !== undefined) {
      return { known: true, label: t(key), raw: rawValue };
    }
  }
  return { known: false, label: t("views.unknownStatus"), raw: rawValue };
}

export const presentEnum = resolveEnumLabel;

import type {
  AcceptanceId,
  Actor,
  CommandId,
  DeliverableId,
  DependencyId,
  DependencyLifecycle,
  EventTypeName,
  EvidenceId,
  ExecutionId,
  InboxEntry,
  ProducerBinding,
  ProjectId,
  ResourceBoundary,
  ResponsibilityDefinition,
  ResponsibilityScope,
  SandboxPolicyCandidateReadV2,
  SandboxPolicyPreconditionsV1,
  SandboxPolicyStatusViewV1,
  SessionId,
  Sha256,
  TerminalActionDenial,
  UsageCost,
  VerificationId,
  VerificationVerdict,
  WorkId,
  WorkLifecycle,
  WorkRevision,
  WorkspaceId,
  WorkspaceIsolationRoot,
  WorkspacePermissionMode,
  WorkspaceStatusLabel,
} from "@arbor/domain";

// --- shared cores (P10 `05` §1 frozen shapes; rendering detail is P12) ---

export interface ExecutionSummary {
  readonly executionId: ExecutionId;
  readonly admittedAt: string;
  readonly sandboxPolicy?: SandboxPolicyStatusViewV1;
}

export type WorkPlanItemStatus =
  | "Pending"
  | "InProgress"
  | "Completed"
  | "Blocked";

export interface WorkPlanItemView {
  readonly itemId: string;
  readonly text: string;
  readonly status: WorkPlanItemStatus;
}

export interface WorkPlanView {
  readonly workId: WorkId;
  readonly targetWorkRevision: WorkRevision;
  readonly revision: number;
  readonly items: ReadonlyArray<WorkPlanItemView>;
  readonly updatedAt: string;
}

export interface CurrentWorkSummary {
  readonly workId?: WorkId | undefined;
  readonly objective: string;
  readonly status: WorkLifecycle;
  /** Canonical Work.revision; required whenever a current work summary exists. */
  readonly revision: WorkRevision;
  readonly activeExecution?: ExecutionSummary | undefined;
  readonly plan?: WorkPlanView | undefined;
}

/** Subtree attention bubbling — aggregated deduplicated fact counts by
 * severity over descendants (P10 `02` §2). */
export interface SubtreeAttention {
  readonly attention: number;
  readonly actionRequired: number;
}

export interface UsageSummary {
  readonly tokens: number;
  /** P12 `04` TR-5: the `UsageCost` ADT — `Unknown` is preserved, never `0`. */
  readonly cost: UsageCost;
  readonly turns: number;
}

/**
 * Legacy UI-compatible attention fact sources (P10 `02` §1).
 * @deprecated Prefer `CanonicalAttentionCode` / `CANONICAL_ATTENTION_CODES`
 * (or `CanonicalAttentionSource` / `CANONICAL_ATTENTION_SOURCES`) for
 * canonical backend and `/api/v1/*` contracts. Retained for existing `/views/*`
 * and `apps/web` compatibility.
 */
export type AttentionSource =
  | "DependencyUnfulfillable"
  | "Deadlock"
  | "RuntimeSafetyEnvelope"
  | "RecoveryEscalation"
  | "AssignWorkTargetBindingFailure"
  | "DeliverReplayFailure"
  | "WorkspaceResourceActivationPending"
  | "ToolObservationReplayEvidenceFailure"
  | "LegacyAdoptionEvidenceInsufficient"
  | "SandboxProviderUnavailable"
  | "SandboxRecoveryBindingFailure"
  | "SandboxPolicyDecisionRequired"
  | "ProcessExecutionUnavailable"
  | "F18VerificationSignalReconciliation"
  | "SubmittedDecisionBindingFailure"
  | "TerminalProviderFailure"
  | "TerminalProviderFailureIntegrity"
  | "ConversationNeedsAttention"
  | "WorkEpisodeBlocked"
  | "VerifierOrphan"
  | "VacantProducer";

/**
 * Legacy UI-compatible attention source list.
 * @deprecated Prefer `CANONICAL_ATTENTION_CODES` / `CANONICAL_ATTENTION_SOURCES`.
 */
export const ATTENTION_SOURCES: ReadonlyArray<AttentionSource> = [
  "DependencyUnfulfillable",
  "Deadlock",
  "RuntimeSafetyEnvelope",
  "RecoveryEscalation",
  "AssignWorkTargetBindingFailure",
  "DeliverReplayFailure",
  "ToolObservationReplayEvidenceFailure",
  "LegacyAdoptionEvidenceInsufficient",
  "SandboxProviderUnavailable",
  "SandboxRecoveryBindingFailure",
  "SandboxPolicyDecisionRequired",
  "ProcessExecutionUnavailable",
  "F18VerificationSignalReconciliation",
  "TerminalProviderFailure",
  "TerminalProviderFailureIntegrity",
  "ConversationNeedsAttention",
  "VerifierOrphan",
  "VacantProducer",
];

/** Normalizes legacy persisted/emitted AttentionSource identifiers at read boundaries. */
export const normalizeAttentionSource = (source: string): string =>
  source === "F18VerificationSignalReconciliation"
    ? "VerificationSignalReconciliation"
    : source;

/** SD §12.3 severities; Normal is the absence of facts, never a row. */
export type AttentionSeverity = "Attention" | "ActionRequired";

export type InboxEntryKind = InboxEntry["kind"];

export interface InboxUnconsumedEntry {
  readonly entryKey: string;
  readonly kind: InboxEntryKind;
  readonly summary: string;
  readonly watermark: number;
  readonly target?:
    | ExecutableApprovalInboxTarget
    | RetryVerificationUnboundLegacyInboxTarget
    | undefined;
}

export interface RetryVerificationUnboundLegacyInboxTarget {
  readonly kind: "RetryVerificationUnboundLegacy";
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly sourceWorkId: WorkId;
  readonly sourceVerificationId: VerificationId;
  readonly disposition: "UnboundLegacy";
  readonly reasonCode: "OriginEvidenceIncomplete";
  readonly createdAt: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface PendingWorkRef {
  readonly workId: WorkId;
  readonly objective: string;
}

export interface AuditTimelineEntry {
  readonly sequence: number;
  readonly eventType: EventTypeName;
  readonly at: string;
}

export interface CriterionResult {
  readonly criterionId: string;
  readonly requirement: string;
  readonly required: boolean;
  readonly verdict: VerificationVerdict;
}

export interface AcceptanceView {
  readonly acceptanceId: AcceptanceId;
  readonly actor: Actor;
  readonly acceptedAt: string;
}

/** Frozen Verification identity is never partially present on the wire. */
export type VerificationIdentity =
  | {
      readonly verificationId: VerificationId;
      readonly targetWorkRevision: WorkRevision;
    }
  | {
      readonly verificationId?: undefined;
      readonly targetWorkRevision?: undefined;
    };

export interface VerificationEvidenceDetail {
  readonly evidenceId: EvidenceId;
  readonly criterionId: string;
  readonly kind: string;
  readonly recordedAt: string;
  readonly toolName?: string | undefined;
  readonly status?: string | undefined;
  readonly commandPreview?: string | undefined;
  readonly excerpt?: string | undefined;
  readonly truncated?: boolean | undefined;
}

export type VerificationView = VerificationIdentity & {
  readonly verdict?: VerificationVerdict | undefined;
  readonly criteriaResults: ReadonlyArray<CriterionResult>;
  readonly evidenceRefs: ReadonlyArray<EvidenceId>;
  readonly summary?: string | undefined;
  readonly evidenceDetails?:
    | ReadonlyArray<VerificationEvidenceDetail>
    | undefined;
  readonly acceptance?: AcceptanceView | undefined;
};

export interface DependencyRow {
  readonly dependencyId: DependencyId;
  readonly consumerWorkId: WorkId;
  readonly binding: ProducerBinding;
  readonly state: DependencyLifecycle;
  readonly satisfiedBy?: DeliverableId | undefined;
}

// --- per-view request/response cores (P10 `05` §1, frozen) ---

export interface TreeViewReq {
  readonly projectId: ProjectId;
  readonly depth?: number | undefined;
}

export interface TreeViewNode {
  readonly workspaceId: WorkspaceId;
  /** Server-projected responsibility parent; the browser must not infer it. */
  readonly parentWorkspaceId: WorkspaceId | null;
  readonly name: string;
  readonly status: WorkspaceStatusLabel;
  /** Concise single-line summary of workspace responsibility purpose. */
  readonly responsibilitySummary?: string | undefined;
  /** Live execution presence projected directly from activeMainExecution before
   * attention overlay, so conversation execution stays visible even when
   * attention > 0 and currentWork is absent. */
  readonly isExecuting?: boolean;
  /** Calm non-alert Semantic-CPU SUSPENDED_WAIT_EXTERNAL indicator (never sets Attention). */
  readonly waitingExternal?: boolean | undefined;
  readonly waitExternalReason?: string | null | undefined;
  readonly currentWork?: CurrentWorkSummary | undefined;
  readonly subtreeAttention: SubtreeAttention;
  readonly usageSummary?: UsageSummary | undefined;
}

export interface TreeViewRes {
  readonly nodes: ReadonlyArray<TreeViewNode>;
}

export interface AttentionReq {
  readonly projectId: ProjectId;
}

export type TerminalProviderFailureIntegrityCode =
  | "ReadmissionTargetMissing"
  | "ReadmissionTargetScopeMismatch"
  | "ReadmissionTargetRevisionMismatch"
  | "SourceExecutionMissing"
  | "SourceExecutionNonUnique"
  | "SourceEpisodeStateMissing"
  | "SourceEpisodeStateNonUnique"
  | "EpisodeMalformed"
  | "EpisodeVersionUnsupported"
  | "SourceFactEventMismatch"
  | "SourceEventExecutionMismatch"
  | "SourceProjectMismatch"
  | "SourceWorkspaceMismatch"
  | "WorkMissing"
  | "WorkScopeMismatch"
  | "FutureWorkRevision"
  | "SettlementMalformed"
  | "SourceSettlementStepMissing"
  | "SourceSettlementStepNonUnique"
  | "SourceSettlementMismatch"
  | "SourceProviderTurnMissing"
  | "SourceProviderTurnNonUnique"
  | "SourceProviderTurnMismatch"
  | "SourceProviderAttemptMissing"
  | "SourceProviderAttemptNonUnique"
  | "SourceProviderAttemptMismatch"
  | "SourceManifestMissing"
  | "SourceManifestMismatch"
  | "FailureTaxonomyUnsupported"
  | "FailureOccurrenceTimeInvalid";

export type TerminalProviderFailureView =
  | {
      readonly kind: "TerminalProviderFailure";
      readonly workId: WorkId;
      readonly workRevision: WorkRevision;
      readonly occurredAt: string;
      readonly failureCode:
        | "AuthenticationFailed"
        | "AuthorizationFailed"
        | "RateLimited"
        | "QuotaExceeded"
        | "ProviderUnavailable"
        | "TransportFailed"
        | "StreamInterrupted"
        | "RequestRejected"
        | "ContextLimitExceeded"
        | "ProtocolViolation"
        | "UnknownProviderFailure";
    }
  | {
      readonly kind: "TerminalProviderFailureIntegrity";
      readonly workId?: WorkId | undefined;
      readonly workRevision?: WorkRevision | undefined;
      readonly occurredAt: string;
      readonly failureCode: TerminalProviderFailureIntegrityCode;
    };

export interface ConversationAttentionView {
  readonly messageId: string;
  readonly jobRevision: number;
  readonly attentionReason: string;
  readonly canResume: boolean;
  readonly canCancel: boolean;
  readonly safeDiagnostic?: string | undefined;
}

export interface OutcomeUnknownAttentionView {
  readonly executionId: string;
  readonly actionId: string;
  readonly invocationRefs: ReadonlyArray<string>;
  readonly workId?: WorkId | undefined;
  readonly workLifecycle?: WorkLifecycle | undefined;
  readonly targetWorkRevision?: number | undefined;
  readonly actionSummary?: string | undefined;
  readonly canUseCanonicalCommand: boolean;
}

export type AttentionRowAction =
  | "RetryVerification"
  | "ResumeConversationResponse"
  | "CancelConversationResponse"
  | "DismissBlocker";

export interface AttentionRow {
  readonly source: AttentionSource;
  readonly severity: AttentionSeverity;
  readonly targetWorkspaceId: WorkspaceId;
  readonly dedupKey: string;
  readonly summaryRef: string;
  readonly occurredAt: string;
  readonly terminalProviderFailure?: TerminalProviderFailureView | undefined;
  readonly conversationAttention?: ConversationAttentionView | undefined;
  readonly outcomeUnknown?: OutcomeUnknownAttentionView | undefined;
  readonly executionId?: string | undefined;
  readonly failureCode?: string;
  readonly safeDiagnostic?: string | undefined;
  /** Present for WorkEpisodeBlocked rows; identifies the open work_blockers row. */
  readonly blockerId?: string | undefined;
  /** Present for verifier-orphan or blocked-work rows; binds any recovery UI to
   * the exact Work/Verification snapshot that produced this Attention. */
  readonly workId?: WorkId;
  readonly verificationId?: VerificationId;
  readonly targetWorkRevision?: number;
  /** Server-resolved actions for this exact row/principal. Absent or empty
   * means no action is currently exposed. */
  readonly availableActions?: ReadonlyArray<AttentionRowAction>;
}

export interface AttentionRes {
  readonly rows: ReadonlyArray<AttentionRow>;
}

export interface WorkspaceDetailReq {
  readonly workspaceId: WorkspaceId;
}

interface WorkspaceDetailResCore {
  readonly workspaceSandboxAuthorization?: {
    readonly expectedAuthorizationRevision: number;
    readonly resourceBoundaryRevision: number;
    readonly workspacePolicyRevision: number;
    readonly current:
      | import("@arbor/domain").WorkspaceSandboxAuthorization
      | null;
  };
  readonly responsibility: ResponsibilityDefinition;
  readonly boundary: ResourceBoundary;
  readonly isolationRoot?: WorkspaceIsolationRoot | undefined;
  readonly responsibilityScope?: ResponsibilityScope | undefined;
  readonly permissionMode?: WorkspacePermissionMode | undefined;
  readonly permissionCeiling?: WorkspacePermissionMode | undefined;
  readonly currentWork?: CurrentWorkSummary | undefined;
  readonly pendingWorks: ReadonlyArray<PendingWorkRef>;
  readonly executionSummary?: ExecutionSummary | undefined;
  readonly dependencies: ReadonlyArray<DependencyRow>;
  readonly inboxUnconsumed: ReadonlyArray<InboxUnconsumedEntry>;
  readonly verification?: VerificationView | undefined;
  readonly auditTimeline: ReadonlyArray<AuditTimelineEntry>;
}

/** Candidate choice and singular preconditions are alternative response
 * shapes; neither is present when policy input is not currently required. */
export type WorkspaceDetailRes = WorkspaceDetailResCore &
  (
    | {
        readonly sandboxPolicyPreconditions?: SandboxPolicyPreconditionsV1;
        readonly sandboxPolicyCandidateRead?: never;
      }
    | {
        readonly sandboxPolicyPreconditions?: never;
        readonly sandboxPolicyCandidateRead?: SandboxPolicyCandidateReadV2;
      }
  );

export interface AcceptedWorkResult {
  readonly acceptanceId: AcceptanceId;
  readonly verificationId: VerificationId;
  readonly targetWorkRevision: WorkRevision;
  readonly verdict: "Pass";
  readonly actor: Actor;
  readonly acceptedAt: string;
}

export interface WorkDetailReq {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId;
}

export interface WorkDetailRes {
  readonly workId: WorkId;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly objective: string;
  readonly why: string;
  readonly completionExpectation: string;
  readonly lifecycle: WorkLifecycle;
  readonly revision: WorkRevision;
  readonly sealedReadOnly?: boolean | undefined;
  readonly acceptedResult?: AcceptedWorkResult | undefined;
  readonly blockedEpisode?: BlockedWorkEpisode | undefined;
  readonly terminalProviderFailure?: TerminalProviderFailureView | undefined;
  readonly outcomeUnknown?: OutcomeUnknownAttentionView | undefined;
  readonly plan?: WorkPlanView | undefined;
}

export type BlockedActionDenialCategory =
  | Extract<
      TerminalActionDenial,
      { readonly _tag: "P4NoEffectDenied" }
    >["reasonCode"]
  | "HandlerRejected"
  | "NeedClarification"
  | "NeedDecision"
  | "NeedAuthority"
  | "ContractConflict"
  | "TrialExhausted";

export interface BlockedWorkEpisode {
  readonly sourceExecutionId: ExecutionId;
  readonly blockers: ReadonlyArray<{
    readonly blockerId: Sha256;
    readonly disposition: "Blocked";
    readonly failedActions: ReadonlyArray<{
      readonly actionId: string;
      readonly actionKind:
        | "Executable"
        | "P4NoEffectDenied"
        | "CognitiveEscalation";
      readonly status: "Denied";
      readonly denialCategory: BlockedActionDenialCategory;
      readonly request: string;
      readonly observationRef: string;
    }>;
    readonly recoveryGuidance: string;
  }>;
}

export interface CurrentWorkReq {
  readonly workspaceId: WorkspaceId;
}

export type CurrentWorkRes = CurrentWorkSummary | null;

export interface VerificationReq {
  readonly workId: WorkId;
}

export type VerificationRes = VerificationView;

export type DependencyReq =
  | { readonly projectId: ProjectId; readonly workspaceId?: undefined }
  | { readonly projectId?: undefined; readonly workspaceId: WorkspaceId };

export interface DependencyRes {
  readonly rows: ReadonlyArray<DependencyRow>;
}

export interface TranscriptReq {
  readonly workspaceId: WorkspaceId;
  readonly sessionId?: SessionId | undefined;
  readonly cursor?: string | undefined;
  readonly limit: number;
  /** Fetch only chronological conversation turns, newest page first. The
   * cursor then points to the oldest turn in that page for upward history
   * loading; omitted preserves the legacy session transcript behavior. */
  readonly conversationOnly?: boolean | undefined;
}

export interface ConversationFailureDiagnostic {
  readonly providerErrorKind?: string;
  readonly safeDiagnostic?: string;
  readonly httpStatus?: number;
  readonly timeoutPhase?: string;
  readonly modelRef?: string;
  readonly providerAttempts?: number;
}

export type ConversationResponseStatus =
  | { readonly state: "Queued"; readonly revision: number }
  | {
      readonly state: "Running";
      readonly revision: number;
      readonly executionId: string;
      readonly attemptNo: number;
      readonly verifying?: boolean;
      readonly verificationId?: string;
      readonly verificationReworkCount?: number;
    }
  | {
      readonly state: "RetryScheduled";
      readonly revision: number;
      readonly nextEligibleAt: string;
      readonly safeReason: string;
      readonly safeDiagnostic?: string | undefined;
      readonly diagnostic?: ConversationFailureDiagnostic;
    }
  | {
      readonly state: "NeedsAttention";
      readonly revision: number;
      readonly reason: string;
      readonly canResume: true;
      readonly safeDiagnostic?: string | undefined;
      readonly diagnostic?: ConversationFailureDiagnostic;
    }
  | {
      readonly state: "Answered";
      readonly revision: number;
      readonly executionId: string;
      readonly verificationId?: string;
      readonly verificationVerdict?: "Pass" | "Fail" | "Unknown";
      readonly verificationReworkCount?: number;
    }
  | {
      readonly state: "Cancelled";
      readonly revision: number;
      readonly reason: string;
    };

export interface ToolProposalDetails {
  readonly proposalId?: string;
  readonly proposalState?: string;
  readonly childWorkspaceId?: string;
  readonly createdWorkspaceId?: string;
  readonly workspaceName?: string;
  readonly purpose?: string;
  readonly ownedResponsibilities?: ReadonlyArray<string>;
  readonly includes?: ReadonlyArray<string>;
  readonly excludes?: ReadonlyArray<string>;
  readonly rationale?: string;
  readonly initialPrompt?: string;
  readonly formationDepthHint?: "Single" | "Recursive";
  readonly plannedSubdivisions?: ReadonlyArray<string>;
}

export type ConversationTurnTraceStep =
  | { readonly kind: "thinking"; readonly text: string }
  | { readonly kind: "tool"; readonly toolIndex: number };

export interface InlineToolEventSummary {
  readonly callId?: string;
  readonly toolName: string;
  readonly status: "running" | "done" | "error";
  readonly durationMs?: number;
  readonly summary?: string;
  readonly argumentsPreview?: string;
  readonly resultPreview?: string;
  readonly filePath?: string;
  readonly exitCode?: number | null;
  readonly proposalDetails?: ToolProposalDetails;
}

export interface ConversationToolCallTrace {
  readonly callId: string;
  readonly toolName: string;
  readonly status: "running" | "done" | "error";
  readonly summary?: string;
  readonly argumentsPreview?: string;
  readonly durationMs?: number;
  readonly resultPreview?: string;
  readonly filePath?: string;
  readonly exitCode?: number | null;
  readonly proposalDetails?: ToolProposalDetails;
}

export interface ConversationTurnTrace {
  readonly hasReasoning: boolean;
  readonly reasoningText?: string;
  readonly reasoningDurationMs?: number;
  readonly reasoningTokens?: number;
  readonly toolCalls: ReadonlyArray<ConversationToolCallTrace>;
  readonly steps?: ReadonlyArray<ConversationTurnTraceStep>;
}

export type HumanConversationSenderKind =
  | "Human"
  | "ParentWorkspace"
  | "human"
  | "parent_workspace"
  | "child_report"
  | "system";

/** P14 `03` §1 (DID v1.16 G-C): conversation turns + the legacy session-entry
 * arm. Bounded bodies; the browser reads this shape only (no streaming). */
export type TranscriptEntry =
  | {
      readonly kind: "HumanConversationTurn";
      readonly messageId: string;
      readonly body: string;
      readonly occurredAt: string;
      readonly responseStatus?: ConversationResponseStatus;
      readonly senderKind?: HumanConversationSenderKind;
      readonly senderLabel?: string;
      readonly humanPrincipal?: string;
    }
  | {
      readonly kind: "AssistantConversationTurn";
      readonly executionId: string;
      readonly body: string;
      readonly occurredAt: string;
      /** The human message this answer settles (additive; lets streaming
       * previews correlate with the authoritative turn). */
      readonly messageId?: string;
      readonly trace?: ConversationTurnTrace;
      readonly verificationId?: string;
      readonly verificationVerdict?: "Pass" | "Fail" | "Unknown";
      readonly verificationReworkCount?: number;
    }
  | {
      readonly kind: string;
      readonly summaryRef: string;
      readonly at: string;
    };

export type ProjectDirectoryResourceSource =
  | {
      readonly _tag: "Profile";
      readonly resourceProfileRef: string;
      readonly version: string;
    }
  | { readonly _tag: "ConversationOnly" }
  | { readonly _tag: "LegacyUnknown" };

export interface ProjectDirectoryItem {
  readonly projectId: string;
  readonly name: string;
  readonly lifecycle: "Open" | "Closed";
  readonly rootWorkspaceId: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly resourceSource: ProjectDirectoryResourceSource;
  readonly directoryPath?: string | null;
  readonly lastActivityAt?: string | null;
  readonly activeWorkspaceCount?: number;
  readonly pendingAttentionCount?: number;
}

export interface ProjectDirectoryRes {
  readonly projects: ReadonlyArray<ProjectDirectoryItem>;
}

export interface TranscriptRes {
  readonly entries: ReadonlyArray<TranscriptEntry>;
  readonly nextCursor?: string | undefined;
}

export type UsageGroupBy = "workspace" | "subtree" | "project";

export interface UsageReq {
  readonly projectId: ProjectId;
  readonly groupBy: UsageGroupBy;
}

export interface UsageRow {
  readonly workspaceId: WorkspaceId;
  readonly tokens: number;
  /** P12 `04` TR-5: the `UsageCost` ADT — `Unknown` is preserved, never `0`. */
  readonly cost: UsageCost;
  readonly turns: number;
}

export interface UsageRes {
  readonly rows: ReadonlyArray<UsageRow>;
}

export interface InboxViewReq {
  readonly workspaceId: WorkspaceId;
}

/** Read-only, route-specific review details for an Executable approval.
 * This display projection is not authority and must never be posted back as a
 * decision binding. Control approvals retain their separate `cap:` route. */
export interface ExecutableApprovalInboxTarget {
  readonly kind: "ExecutableApproval";
  readonly approvalId: string;
  readonly revision: number;
  readonly executionId: string;
  readonly toolName: string;
  readonly toolVersion: string;
  /** Bounded preview produced from validated arguments and the exact tool
   * version schema. Free-form values and paths are redacted. */
  readonly validatedArgumentsPreview: string;
  readonly targetResourceSpaceIds: ReadonlyArray<string>;
  readonly capabilities: ReadonlyArray<string>;
  readonly sideEffectSemantics:
    | "ReadOnly"
    | "Idempotent"
    | "Reconcilable"
    | "NonIdempotent";
  readonly expiresAt: string;
  readonly actionDigest: string;
  readonly inspectable?: boolean | undefined;
  readonly command?: string | undefined;
  readonly cwd?: string | undefined;
  readonly outboundTargets?: ReadonlyArray<string> | undefined;
  readonly riskTags?: ReadonlyArray<string> | undefined;
  readonly maskedSummary?: string | undefined;
}

export interface InboxViewRes {
  readonly unconsumed: ReadonlyArray<InboxUnconsumedEntry>;
}

// --- ViewId ↔ request/response pairing (compile-time exhaustive) ---

export interface ViewRequestMap {
  readonly "responsibility-tree": TreeViewReq;
  readonly attention: AttentionReq;
  readonly "workspace-detail": WorkspaceDetailReq;
  readonly "work-detail": WorkDetailReq;
  readonly "current-work": CurrentWorkReq;
  readonly verification: VerificationReq;
  readonly "dependency-view": DependencyReq;
  readonly transcript: TranscriptReq;
  readonly usage: UsageReq;
  readonly "inbox-view": InboxViewReq;
}

export interface ViewResponseMap {
  readonly "responsibility-tree": TreeViewRes;
  readonly attention: AttentionRes;
  readonly "workspace-detail": WorkspaceDetailRes;
  readonly "work-detail": WorkDetailRes;
  readonly "current-work": CurrentWorkRes;
  readonly verification: VerificationRes;
  readonly "dependency-view": DependencyRes;
  readonly transcript: TranscriptRes;
  readonly usage: UsageRes;
  readonly "inbox-view": InboxViewRes;
}

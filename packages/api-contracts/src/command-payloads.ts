/**
 * Typed external human-actionable command payload contracts and receipt view.
 *
 * Shared between `apps/web` and backend transports so command payload drift
 * (extra/missing fields, wrong shapes) is caught at compile time.
 */

export interface CommandReceiptView {
  readonly commandId: string;
  readonly resolution: "Committed" | "TerminalRejected";
  readonly result?: unknown;
  readonly rejection?: string;
  readonly rejectionReason?: string;
}

export type ReasoningEffortPayload =
  | "none"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

export interface SessionPrimaryPayload {
  readonly sessionId: string;
  readonly contextEpoch: number;
}

export interface ResponsibilityDefinitionPayload {
  readonly purpose: string;
  readonly ownedResponsibilities: ReadonlyArray<string>;
  readonly obligations: ReadonlyArray<string>;
  readonly includes: ReadonlyArray<string>;
  readonly excludes: ReadonlyArray<string>;
  readonly interfaces: ReadonlyArray<string>;
}

export interface VerificationMissionCriterionPayload {
  readonly criterionId: string;
  readonly requirement: string;
  readonly required: boolean;
}

export interface VerificationMissionPayload {
  readonly goal: string;
  readonly criteria: ReadonlyArray<VerificationMissionCriterionPayload>;
  readonly riskRequirements: ReadonlyArray<string>;
}

export interface WorkContractSnapshotPayload {
  readonly objective: string;
  readonly why: string;
  readonly constraints: ReadonlyArray<string>;
  readonly completionExpectation: string;
  readonly verificationMission: VerificationMissionPayload;
}

export type SteerOperationPayload =
  | {
      readonly kind: "DirectionGuidance";
      readonly guidance: string;
    }
  | {
      readonly kind: "ContractAmendment";
      readonly amendment: WorkContractSnapshotPayload;
    };

export type WorkInterventionProvenancePayload =
  | { readonly source: "HumanInput" }
  | {
      readonly source: "ParentWorkspace";
      readonly parentWorkspaceId: string;
    };

export type ResourceAddressPayload =
  | { readonly _tag: "FileTree"; readonly path: string }
  | {
      readonly _tag: "GitWorktree";
      readonly path: string;
      readonly repositoryRef?: string | undefined;
      readonly branch?: string | undefined;
    }
  | { readonly _tag: "DatabaseNamespace"; readonly namespace: string }
  | { readonly _tag: "ExternalResource"; readonly address: string };

export interface ResourceBoundaryPayload {
  readonly basisResponsibilityRevision: number;
  readonly addresses: ReadonlyArray<ResourceAddressPayload>;
}

export type ProjectResourceSelectionPayload =
  | {
      readonly _tag: "Profile";
      readonly resourceProfileRef: string;
      readonly version: string;
    }
  | { readonly _tag: "ConversationOnly" };

export interface ResponsibilityBoundAgentBindingPayload {
  readonly _tag: "ResponsibilityBoundAgentBinding";
  readonly workspaceId: string;
}

export interface ChildWorkspaceProposalPayload {
  readonly name: string;
  readonly responsibilityDraft: ResponsibilityDefinitionPayload;
  readonly resourceBoundaryDraft: ResourceBoundaryPayload;
  readonly responsibilityScope?:
    | {
        readonly allowedWriteGlobs: ReadonlyArray<string>;
      }
    | undefined;
  readonly resourceOwnershipDelegation?:
    | {
        readonly addresses: ReadonlyArray<ResourceAddressPayload>;
      }
    | undefined;
  readonly rationale: string;
  readonly initialPrompt?: string | undefined;
  readonly initialWork?: WorkContractSnapshotPayload | undefined;
  readonly formationDepthHint?: "Single" | "Recursive" | undefined;
  readonly plannedSubdivisions?: ReadonlyArray<string> | undefined;
}

export type ExecutionEpisodeBindingPayload =
  | {
      readonly _tag: "WorkEpisode";
      readonly workId: string;
      readonly targetWorkRevision: number;
    }
  | {
      readonly _tag: "ConversationResponseEpisode";
      readonly messageId: string;
      readonly responseJobRevision: number;
    }
  | {
      readonly _tag: "InboxEpisode";
      readonly entryKey: string;
      readonly inputKind: string;
    }
  | {
      readonly _tag: "DecisionEpisode";
      readonly decisionId: string;
      readonly decisionKind: "SelectCurrentWork";
      readonly requestRevision: number;
    };

export type SandboxPolicySelectionPayload =
  | {
      readonly kind: "OsEnforced";
      readonly policy: {
        readonly version: 1;
        readonly mode: "Disabled" | "Restricted" | "Enabled";
        readonly destinations: ReadonlyArray<string>;
      };
    }
  | {
      readonly kind: "TrustedLocalUnconfinedV1";
      readonly version: 1;
    };

export interface HumanActionableCommandPayloadMap {
  readonly CreateProject: {
    readonly name: string;
    readonly revision: number;
    readonly projectPolicy: Readonly<Record<string, unknown>>;
    readonly projectPolicyRevision: number;
    readonly defaultConfiguration: Readonly<Record<string, unknown>>;
    readonly environmentRef: string;
    readonly rootWorkspaceId: string;
    readonly primarySession: SessionPrimaryPayload;
    readonly rootWorkspace: {
      readonly name: string;
      readonly responsibilityDefinition: ResponsibilityDefinitionPayload;
      readonly responsibilityRevision: number;
      readonly resourceSelection: ProjectResourceSelectionPayload;
      readonly agentBinding: ResponsibilityBoundAgentBindingPayload;
      readonly workspacePolicy: Readonly<Record<string, unknown>>;
      readonly workspacePolicyRevision: number;
      readonly revision: number;
    };
  };
  readonly RenameProject: {
    readonly name: string;
    readonly expectedRevision: number;
  };
  readonly CloseProject: {
    readonly expectedRevision: number;
    readonly confirmed: true;
  };
  readonly RecordDecision: {
    readonly proposalId: string;
    readonly expectedProposalRevision: number;
    readonly outcome:
      | { readonly _tag: "Approve" }
      | { readonly _tag: "Reject" }
      | {
          readonly _tag: "Modify";
          readonly proposal: ChildWorkspaceProposalPayload;
        };
  };
  readonly ResolveApproval: {
    readonly approvalId: string;
    readonly expectedRevision: number;
    readonly decision:
      | "ApproveOnce"
      | "ApproveAndRemember"
      | "RejectWithFeedback";
    readonly reason: string | null;
    readonly rememberPatternMode?: "Exact" | "Prefix" | undefined;
    readonly rememberExpiresAt?: string | null | undefined;
  };
  readonly ResolveControlApproval: {
    readonly approvalId: string;
    readonly expectedRevision: number;
    readonly decision: "Approve" | "Reject";
    readonly reason: string | null;
    readonly rememberForWorkspace?: boolean | undefined;
  };
  readonly ResolveExecutableApproval: {
    readonly approvalId: string;
    readonly expectedRevision: number;
    readonly decision: "Approve" | "Reject";
    readonly reason: string | null;
    readonly rememberForWorkspace?: boolean | undefined;
    readonly rememberPatternMode?: "Exact" | "Prefix" | undefined;
  };
  readonly SteerWork: {
    readonly workId: string;
    readonly workspaceId: string;
    readonly steer: {
      readonly severity: "Normal" | "Critical";
      readonly urgency?: "Normal" | "Critical" | undefined;
      readonly guidance?: string | undefined;
      readonly scope?: "Direction" | "Constraint" | undefined;
      readonly operation?: SteerOperationPayload | undefined;
    };
    readonly expectedWorkRevision: number;
    readonly provenance: WorkInterventionProvenancePayload;
    readonly reasoningEffort?: ReasoningEffortPayload | undefined;
  };
  readonly CancelWork: {
    readonly workId: string;
    readonly workspaceId: string;
    readonly expectedWorkRevision: number;
    readonly reason: string;
    readonly provenance: WorkInterventionProvenancePayload;
    readonly reasoningEffort?: ReasoningEffortPayload | undefined;
  };
  readonly AcceptWorkOutcome: {
    readonly acceptanceId: string;
    readonly workId: string;
    readonly targetWorkRevision: number;
    readonly verificationId: string;
    readonly changeset?:
      | {
          readonly baseSnapshotRef: string;
          readonly headSnapshotRef: string;
          readonly changedPaths: ReadonlyArray<string>;
          readonly diffBlobRef: string;
          readonly withinResponsibilityScope: boolean;
          readonly outOfScopePaths: ReadonlyArray<string>;
        }
      | undefined;
    readonly allowOutOfScopeIntegration?: boolean | undefined;
  };
  readonly StopExecution: {
    readonly executionId: string;
  };
  readonly GrantPermission: {
    readonly permissionGrantId: string;
    readonly issuer: string;
    readonly subject:
      | { readonly _tag: "HumanPrincipal"; readonly principal: string }
      | { readonly _tag: "WorkspaceAgent"; readonly workspaceId: string }
      | { readonly _tag: "Execution"; readonly executionId: string };
    readonly capability: string;
    readonly target: string;
    readonly expiresAt: string | null;
  };
  readonly DecideSandboxPolicy: {
    readonly projectId: string;
    readonly workspaceId: string;
    readonly executionId: string;
    readonly episodeBinding: ExecutionEpisodeBindingPayload;
    readonly expectedEpisodeRevision: number;
    readonly expectedPolicyRevision: number;
    readonly expectedWorkspaceRevision: number;
    readonly expectedResourceBoundaryRevision: number;
    readonly expectedSandboxHandleBindingDigest: string;
    readonly expectedAuthorityBundleRevision: number;
    readonly expectedAuthorityBundleDigest: string;
    readonly expectedOperatorConfigRevision: number;
    readonly expectedOperatorConfigDigest: string;
    readonly expectedProviderRegistryRevision?: number | undefined;
    readonly expectedProviderRegistryDigest?: string | undefined;
    readonly profile: "ReadOnly" | "WorkspaceWrite" | "FullAccess";
    readonly providerId: string;
    readonly providerVersion?: string | undefined;
    readonly capabilityRevision?: number | undefined;
    readonly networkPolicy: SandboxPolicySelectionPayload;
    readonly decisionExpiresAt: string;
  };
  readonly AuthorizeWorkspaceSandbox: {
    readonly workspaceId: string;
    readonly expectedAuthorizationRevision: number;
    readonly expectedResourceBoundaryRevision: number;
    readonly expectedWorkspacePolicyRevision: number;
    readonly profile: "ReadOnly" | "WorkspaceWrite";
    readonly providerId: string;
    readonly networkPolicy: {
      readonly version: 1;
      readonly mode: "Disabled" | "Restricted" | "Enabled";
      readonly destinations: ReadonlyArray<string>;
    };
    readonly sshAgentForwarding?: boolean | undefined;
    readonly expiresAt: string | null;
    readonly source:
      | { readonly kind: "Human" }
      | {
          readonly kind: "Parent";
          readonly expectedParentAuthorizationRevision: number;
        };
  };
  readonly RevokeWorkspaceSandboxAuthorization: {
    readonly workspaceId: string;
    readonly expectedAuthorizationRevision: number;
  };
  readonly SetWorkspacePermissionMode: {
    readonly workspaceId: string;
    readonly permissionMode: "Plan" | "Ask" | "Bypass";
    readonly expectedRevision?: number | undefined;
    readonly reason?: string | null | undefined;
  };
  readonly RevokeWorkspacePermissionRule: {
    readonly workspaceId: string;
    readonly ruleId: string;
  };
  readonly RevokePermission: {
    readonly permissionGrantId: string;
  };
  readonly SubmitHumanMessage: {
    readonly messageId: string;
    readonly targetWorkspaceId: string;
    readonly bodyRef: string;
    readonly reasoningEffort?: ReasoningEffortPayload | undefined;
  };
  readonly ResumeConversationResponse: {
    readonly messageId: string;
    readonly expectedJobRevision: number;
  };
  readonly CancelConversationResponse: {
    readonly messageId: string;
    readonly expectedJobRevision: number;
  };
  readonly RetryVerification: {
    readonly workId: string;
    readonly verificationId: string;
    readonly expectedWorkRevision: number;
    readonly summaryContent: string;
    readonly successorVerificationId: string;
    readonly verifierExecutionId: string;
  };
  readonly RetryWorkExecution: {
    readonly workId: string;
    readonly workspaceId: string;
    readonly expectedWorkRevision: number;
    readonly reason?: string | null | undefined;
  };
  readonly ResolveOutcomeUnknownAction: {
    readonly workId: string;
    readonly executionId: string;
    readonly actionId: string;
    readonly disposition: "MarkCompleted" | "Abandon" | "ReExecute";
    readonly note?: string | null | undefined;
  };
}

export type HumanActionableCommandType = keyof HumanActionableCommandPayloadMap;

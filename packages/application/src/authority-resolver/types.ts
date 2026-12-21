import type {
  ApprovalKind,
  CommandId,
  CommandSubmissionContext,
  ExecutionEpisodeBinding,
  ExecutionId,
  PermissionGrant,
  Principal,
  ProjectId,
  ProjectPolicy,
  SandboxPolicyAuthoritySnapshotV2,
  SandboxPolicyGrantIssuerProvenanceV1,
  SemanticRequestFingerprint,
  ToolInvocationId,
  VerificationId,
  WorkId,
  WorkspaceId,
  WorkspacePermissionMode,
  WorkspacePolicy,
  WorkspaceSandboxAuthorizationSnapshot,
} from "@arbor/domain";
import type {
  InvocationApproval,
  InvocationAuthority,
  RetryVerificationOriginRecord,
  SideEffectSemantics,
} from "@arbor/ports";
import type { Effect } from "effect";
import type { CommandAuthorityFact } from "../authority.js";
import type { GatewayEnvelope } from "../gateway.js";

/** The principal proven at the transport/composition boundary (DID §4.1);
 * never model-supplied. Distinct name from the domain `Principal` only to
 * mark provenance. */
export type AuthenticatedPrincipal = Principal;

/** Project/workspace/work/execution state snapshot. Declared input, not a
 * live I/O port. */
export interface CanonicalWorkspaceSnapshot {
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId;
  readonly parentWorkspaceId: WorkspaceId | null;
  readonly lifecycle?: "Active" | "Retired";
  readonly revision?: number;
}

export interface CanonicalExecutionSnapshot {
  readonly executionId: ExecutionId;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly status?: "Active" | "Settled";
  readonly episodeRevision?: number;
  readonly episodeBinding?: ExecutionEpisodeBinding;
}

export interface CanonicalWorkSnapshot {
  readonly workId: string;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly lifecycle: "Open" | "Completed" | "Cancelled";
  readonly revision?: number;
}

export interface CanonicalRetryVerificationSnapshot {
  readonly verificationId: VerificationId;
  readonly workId: WorkId;
  readonly targetWorkRevision: number;
  readonly state: "Open" | "Concluded";
  readonly ownerWorkspaceId: WorkspaceId;
  readonly verifierExecutions: ReadonlyArray<{
    readonly executionId: ExecutionId;
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly status: "Active" | "Settled" | "Missing";
    readonly executionBound: boolean;
    readonly boundToVerification: boolean;
  }>;
}

export interface CanonicalAuthorityFacts {
  readonly projectId: ProjectId;
  readonly project?: { readonly rootWorkspaceId: WorkspaceId };
  readonly workspace?: CanonicalWorkspaceSnapshot;
  readonly execution?: CanonicalExecutionSnapshot;
  readonly work?: CanonicalWorkSnapshot;
  readonly retryVerification?: CanonicalRetryVerificationSnapshot;
  readonly retryVerificationOrigin?: RetryVerificationOriginRecord;
  readonly executableApproval?: {
    readonly approvalId: string;
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly executionId: ExecutionId;
    readonly state: string;
    readonly revision: number;
  };
  readonly approval?: {
    readonly approvalId: string;
    readonly routeKind: "Control" | "Executable" | "Domain";
    readonly approvalKind: ApprovalKind;
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly executionId: ExecutionId | null;
    readonly state: string;
    readonly revision: number;
  };
  readonly workspacePermission?: {
    readonly workspaceId: WorkspaceId;
    readonly effectiveMode: WorkspacePermissionMode;
    readonly parentEffectiveCeiling: WorkspacePermissionMode;
    readonly humanLocked: boolean;
    readonly sandboxRevoked: boolean;
  };
}

/** Parent/child/user override facts (SD §8.1 authority model).
 * `authenticatedHumans` are the final governance source (Human Override);
 * `directParentOf` are the direct parent->child governance edges. */
export interface ParentUserGovernanceFacts {
  readonly authenticatedHumans: ReadonlyArray<Principal>;
  readonly directParentOf: ReadonlyArray<{
    readonly workspaceId: WorkspaceId;
    readonly parentPrincipal: Principal;
  }>;
}

export interface AuthorityDecisionInput {
  readonly principal: AuthenticatedPrincipal;
  readonly submissionContext: CommandSubmissionContext;
  readonly envelope: GatewayEnvelope<unknown>;
  readonly semanticRequestFingerprint: SemanticRequestFingerprint;
  readonly canonicalFacts: CanonicalAuthorityFacts;
  /** Active grants only, loaded by the composition root from the grant store
   * (`state = 'Active'`); a revoked grant is never loaded. */
  readonly grants: ReadonlyArray<PermissionGrant>;
  readonly governance: ParentUserGovernanceFacts;
  readonly policy: ProjectPolicy | WorkspacePolicy;
  /** Startup-only snapshot from the OS-protected trusted host source.
   * Missing means sandbox issuer authority is unavailable. */
  readonly sandboxPolicyGrantIssuerConfigSnapshot?: SandboxPolicyAuthoritySnapshotV2;
  /** Composition/Resolver trusted instant. Sandbox-specific CAPA checks never
   * use caller-controlled CommandEnvelope.issuedAt. */
  readonly sandboxPolicyAuthorityNow?: string;
  /** Exact immutable provenance loaded by the composition root for the one
   * resolver-selected CAPA grant; never caller-provided. */
  readonly sandboxPolicyGrantIssuerProvenance?: SandboxPolicyGrantIssuerProvenanceV1;
  /** Current-head ancestor snapshot, read under one canonical transaction.
   * This is trusted composition input, never external/model wire data. */
  readonly workspaceSandboxAuthorizationSnapshot?: WorkspaceSandboxAuthorizationSnapshot;
  readonly workspaceSandboxAuthorizationNow?: string;
  /** Host provenance only; this input confers no legacy human issuer authority. */
  readonly workspaceSandboxPolicyHostSnapshot?: Pick<
    SandboxPolicyAuthoritySnapshotV2,
    | "authorityBundleRevision"
    | "authorityBundleDigest"
    | "providerRegistryRevision"
    | "providerRegistryDigest"
    | "operatorConfigRevision"
    | "operatorConfigDigest"
  >;
}

/** Invocation-scoped facts for producing `InvocationAuthority` and
 * `InvocationApproval`. */
export interface InvocationDecisionInput {
  readonly principal: AuthenticatedPrincipal;
  readonly projectId?: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId;
  readonly intent: {
    readonly toolName: string;
    readonly toolVersion: string;
    readonly argumentsJson: string;
    readonly actionDigest: string;
    readonly sideEffectSemantics?: SideEffectSemantics;
    readonly requestedCapabilities: ReadonlyArray<string>;
    readonly resolvedRegions: ReadonlyArray<string>;
  };
  readonly controlBasisDigest: string;
  readonly grants: ReadonlyArray<PermissionGrant>;
  /** Current effective Workspace authorization projected by composition.
   * This is standing capability, not a synthetic PermissionGrant and not an
   * exact-action approval. */
  readonly workspaceAuthorizationCapabilities?: ReadonlyArray<string>;
  readonly workspacePermissionMode?: WorkspacePermissionMode;
  readonly governance: ParentUserGovernanceFacts;
  readonly policy: ProjectPolicy | WorkspacePolicy;
  readonly delegationDepth: number;
  readonly approvalIdentity?: {
    readonly logicalStepNo: number;
    readonly repairAttempt: number;
    readonly actionIndex: number;
    readonly logicalActionId: string;
    readonly callRef: string;
    readonly toolInvocationId: ToolInvocationId;
  };
  /** Canonical runtime role projected from durable execution binding. */
  readonly executionRole?: "Verifier" | "ReadOnlySubagent";
  readonly now: string;
}

export type AuthorityResolutionError =
  | {
      readonly _tag: "NoApplicableGrant";
      readonly principal: AuthenticatedPrincipal;
      readonly commandType: string;
      readonly commandId: CommandId;
    }
  | {
      readonly _tag: "GrantScopeInsufficient";
      readonly principal: AuthenticatedPrincipal;
      readonly commandType: string;
      readonly requiredScope: string;
    }
  | {
      readonly _tag: "GovernanceOverrideDenied";
      readonly principal: AuthenticatedPrincipal;
      readonly targetWorkspaceId: WorkspaceId;
    }
  | {
      readonly _tag: "ApprovalIntentMismatch";
      readonly expected: string;
      readonly actual: string;
    }
  | {
      readonly _tag: "UnsupportedOrigin";
      readonly submissionOrigin: string;
      readonly commandType: string;
    };

export type InvocationResolutionError =
  | {
      readonly _tag: "NoApplicableGrant";
      readonly principal: AuthenticatedPrincipal;
      readonly toolName: string;
    }
  | {
      readonly _tag: "GrantScopeInsufficient";
      readonly principal: AuthenticatedPrincipal;
      readonly requiredScope: string;
    }
  | {
      readonly _tag: "CapabilityCeilingExceeded";
      readonly requested: ReadonlyArray<string>;
      readonly allowed: ReadonlyArray<string>;
    }
  | {
      readonly _tag: "DelegationCeilingExceeded";
      readonly delegationDepth: number;
      readonly ceiling: number;
    }
  | {
      readonly _tag: "GovernanceOverrideDenied";
      readonly principal: AuthenticatedPrincipal;
      readonly targetWorkspaceId: WorkspaceId;
    }
  | {
      readonly _tag: "ApprovalIntentMismatch";
      readonly expected: string;
      readonly actual: string;
    };

export interface AuthorityResolverPortService {
  /** Command / runtime authority facts (envelope-scoped). */
  readonly resolve: (
    input: AuthorityDecisionInput,
  ) => Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never>;

  /** Production plane: the tool-invocation authority fact. */
  readonly resolveInvocation: (
    input: InvocationDecisionInput,
  ) => Effect.Effect<InvocationAuthority, InvocationResolutionError, never>;

  /** Production plane: the Exact-Intent approval record
   * (produced here, NEVER consumed). */
  readonly resolveApproval: (
    input: InvocationDecisionInput,
  ) => Effect.Effect<InvocationApproval, InvocationResolutionError, never>;
}

export type AuthOutcome = "Granted" | "WrongTarget" | "Denied";

export type AuthorizeCommandFn = (
  input: AuthorityDecisionInput,
  capability: string,
  target: string | null,
) => AuthOutcome;

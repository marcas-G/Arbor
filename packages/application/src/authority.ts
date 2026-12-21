import type {
  ApprovalKind,
  CommandId,
  DeliverableId,
  DependencyId,
  ExecutionEpisodeBinding,
  ExecutionId,
  FormationProposalId,
  LeaseGeneration,
  PermissionGrant,
  PermissionGrantId,
  PluginId,
  PluginVersion,
  Principal,
  ProjectId,
  SandboxPolicyGrantIssuerProvenanceV1,
  SemanticRequestFingerprint,
  VerificationId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { Option } from "effect";

export interface ApprovalDecisionAuthority {
  readonly _tag: "ApprovalDecisionAuthority";
  readonly principal: Principal;
  readonly commandId: CommandId;
  readonly semanticRequestFingerprint: SemanticRequestFingerprint;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId | null;
  readonly approvalId: string;
  readonly expectedRevision: number;
  readonly approvalKind: ApprovalKind;
}

export type VerifiedCommandAuthority =
  | {
      readonly _tag: "CreateProjectAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
    }
  | {
      /** P15: exact project-scoped governance authority for rename/archive. */
      readonly _tag: "ProjectGovernanceAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly commandType: "RenameProject" | "CloseProject";
    }
  | {
      readonly _tag: "CreateChildWorkspaceAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly parentWorkspaceId: WorkspaceId;
    }
  | {
      readonly _tag: "AssignWorkAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
    }
  | {
      /** Trusted local-admin maintenance face for shrink-to-empty only. */
      readonly _tag: "UpdateResourceBoundaryAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
    }
  | {
      /** DID §1.4 / §8.18A; P5 `01` §3.1. The caller must forward the scheduler
       * evaluator's exact `workId`; the handler applies, never selects. */
      readonly _tag: "SelectCurrentWorkAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
    }
  | {
      /** P6 `01` §4.2 / `03` §3 (D1): human-only formation decisions; the
       * principal must be an authenticated human (`user:` prefix by P1
       * convention). Agents cannot decide formation proposals. */
      readonly _tag: "RecordDecisionAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly proposalId: FormationProposalId;
    }
  | {
      /** P6 `02` §3: sender identity is bound by the authority fact, never
       * free-typed by the model. */
      readonly _tag: "SendMessageAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly senderWorkspaceId: WorkspaceId;
    }
  | {
      readonly _tag: "ControlApprovalDecisionAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly approvalId: string;
    }
  | {
      readonly _tag: "ExecutableApprovalDecisionAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly approvalId: string;
      readonly workspaceId: WorkspaceId;
      readonly executionId: ExecutionId;
      readonly expectedRevision: number;
    }
  | ApprovalDecisionAuthority
  | {
      /** P14 `01` §1 / v2.0 unified conversation: human chat-turn submission
       * (External) or internal direct-parent delegation (`System` /
       * `ExecutionOrigin`) targeting an active project workspace. */
      readonly _tag: "SubmitHumanMessageAuthority";
      readonly submissionOrigin?: "External" | "System" | "ExecutionOrigin";
      readonly senderWorkspaceId?: WorkspaceId;
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly messageId: string;
    }
  | {
      readonly _tag: "ConversationResponseAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly commandKind:
        | "ResumeConversationResponse"
        | "CancelConversationResponse";
      readonly messageId: string;
    }
  | {
      /** P6 `04` §2: steer authority (human or structurally-entitled parent). */
      readonly _tag: "SteerWorkAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly workId: WorkId;
    }
  | {
      readonly _tag: "CancelWorkAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly workId: WorkId;
    }
  | {
      /** P7 `01` §2. */
      readonly _tag: "DeclareDependencyAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly consumerWorkId: WorkId;
    }
  | {
      /** P7 `01` §3. */
      readonly _tag: "ProduceDeliverableAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly sourceWorkspaceId: WorkspaceId;
      readonly sourceWorkId: WorkId;
    }
  | {
      /** P7 `01` §4 — exact-bound (v1.10 G6): source is exactly two-valued;
       * request ≠ satisfaction, the matcher stays authoritative. */
      readonly _tag: "SatisfyDependencyAuthority";
      readonly source:
        | {
            readonly _tag: "ConsumerExecution";
            readonly workspaceId: WorkspaceId;
            readonly executionId: ExecutionId;
          }
        | { readonly _tag: "P7Coordinator" };
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly dependencyId: DependencyId;
      readonly deliverableId: DeliverableId;
    }
  | {
      /** P7 `01` §5. */
      readonly _tag: "WithdrawDependencyAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly dependencyId: DependencyId;
    }
  | {
      /** P7 `01` §6. */
      readonly _tag: "MarkDependencyUnfulfillableAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly dependencyId: DependencyId;
    }
  | {
      /** P7 `01` §7. */
      readonly _tag: "ReviseDependencyContractAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly dependencyId: DependencyId;
    }
  | {
      /** P8 `01` §1/§6: consumer System or Parent governance chain may
       * start a verification for the Workspace owning `workId`. */
      readonly _tag: "StartVerificationAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly workId: WorkId;
    }
  | {
      /** v3.1 unified workspace-level verification (`DeliveryGate` or
       * `HumanManual`), binding `work_id = NULL` on `verifications`. */
      readonly _tag: "StartWorkspaceVerificationAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly triggerKind: "DeliveryGate" | "HumanManual";
    }
  | {
      /** P8 `01` §6: Parent Workspace governance chain accepting an
       * outcome (Root milestone = explicit human — SD §9.7). */
      readonly _tag: "AcceptanceAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly workId: WorkId;
      readonly verificationId: VerificationId;
    }
  | {
      /** P8 `01` §3 Orphaned path: the explicit governance face that concludes
       * an orphaned Open Verification as Unknown(Orphaned) — distinct from
       * AcceptanceAuthority (AcceptWorkOutcome) to keep the two semantic
       * surfaces separate. */
      readonly _tag: "OrphanConclusionAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly verificationId: VerificationId;
    }
  | {
      /** P8 RetryVerification: authenticated human authority is exact-bound
       * to the stale Open source and the preallocated successor identities. */
      readonly _tag: "RetryVerificationAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly currentOwnerId: WorkspaceId;
      readonly workId: WorkId;
      readonly expectedWorkRevision: number;
      readonly verificationId: VerificationId;
      readonly settledVerifierExecutionIds: ReadonlyArray<ExecutionId>;
    }
  | {
      /** P8 replay is Resolver-only and cannot authorize handler execution. */
      readonly _tag: "RetryVerificationReplayOnlyAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly currentOwnerId: WorkspaceId;
      readonly workId: WorkId;
      readonly verificationId: VerificationId;
    }
  | {
      /** P8 `01` §6: deterministic consumer (System origin, causationRef =
       * the WorkOutcomeAccepted event) or explicit submitter. */
      readonly _tag: "CompleteWorkAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly workId: WorkId;
    }
  | {
      /** P8 `01` §2/§3 (B-1): the verifier-only pair —
       * RecordVerificationEvidence and ConcludeVerification are the
       * Verifier's entire canonical mutation face. Exact-bound to one
       * Verification and one of its Verifier Executions; any other
       * submitter is `AuthorityDenied` (L2). */
      readonly _tag: "VerifierExecutionAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly verificationId: VerificationId;
      readonly executionId: ExecutionId;
    }
  | {
      /** P11 `09` §1: governance-bound worktree materialization for the
       * target Workspace (SD §11.3 modes are configuration). */
      readonly _tag: "CreateWorktreeAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly targetWorkspaceId: WorkspaceId;
      readonly worktreeId: string;
    }
  | {
      /** P11 `09` §1/§3: worktree retirement (terminal; §1.4A release-first
       * vocabulary — cleanup after retirement is a governance suggestion,
       * files are never auto-deleted). */
      readonly _tag: "RetireWorktreeAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly worktreeId: string;
    }
  | {
      /** P12 `01` §5.1 (RG-09, N-04): Project-tool explicit registration.
       * Project-scoped: no workspace target. Exact-match binding on the
       * envelope `projectId` + the plugin identity (`pluginId`/
       * `pluginVersion`/`contentHash`); production of this variant is owned
       * by `02` §3 (this declares the shape). */
      readonly _tag: "RegisterProjectToolAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly pluginId: PluginId;
      readonly pluginVersion: PluginVersion;
      readonly contentHash: string;
    }
  | {
      /** Internal host binding from current standing Workspace authority. */
      readonly _tag: "WorkspaceSandboxPolicyBindingAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly workspaceId: WorkspaceId;
      readonly executionId: ExecutionId;
      readonly episodeBinding: ExecutionEpisodeBinding;
      readonly episodeRevision: number;
      readonly workspaceAuthorizationRevision: number;
      readonly authorityBundleRevision: number;
      readonly authorityBundleDigest: string;
      readonly providerRegistryRevision: number;
      readonly providerRegistryDigest: string;
      readonly operatorConfigRevision: number;
      readonly operatorConfigDigest: string;
    }
  | {
      /** P12-produced exact human CAPA binding for the V21 sandbox decision.
       * The command handler independently re-reads Grant and provenance in
       * the Gateway transaction before any durable write. */
      readonly _tag: "SandboxPolicyDecisionAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly workspaceId: WorkspaceId;
      readonly executionId: ExecutionId;
      readonly episodeBinding: ExecutionEpisodeBinding;
      readonly episodeRevision: number;
      readonly permissionGrant: PermissionGrant;
      readonly issuerProvenance: SandboxPolicyGrantIssuerProvenanceV1;
      readonly authorityBundleRevision: number;
      readonly authorityBundleDigest: string;
      readonly providerRegistryRevision: number;
      readonly providerRegistryDigest: string;
      readonly operatorConfigRevision: number;
      readonly operatorConfigDigest: string;
    }
  | {
      /** P12 `02` §5 (G2): `GrantPermission` governance command. The variant
       * is the authority surface the resolver produces and the handler
       * exact-matches; `put` is the only durable writer (CI-1). */
      readonly _tag: "GrantPermissionAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly permissionGrantId: PermissionGrantId;
      /** Persistent tool permission: current governance-bound Workspace CAS. */
      readonly workspacePermissionBinding?: {
        readonly workspaceId: WorkspaceId;
        readonly workspaceRevision: number;
      };
      /** Present only when this exact GrantPermission issues a sandbox policy
       * decision Grant under the current P5 operator snapshot. */
      readonly sandboxPolicyIssuerBinding?: {
        readonly executionId: ExecutionId;
        readonly operatorConfigRevision: number;
        readonly operatorConfigDigest: string;
        readonly authorityBundleRevision: number;
        readonly authorityBundleDigest: string;
        readonly providerRegistryRevision: number;
        readonly providerRegistryDigest: string;
      };
    }
  | {
      /** P12 `02` §5 (G2): `RevokePermission` governance command. The variant
       * is the authority surface the resolver produces and the handler
       * exact-matches; `revoke` is the only durable writer (CI-1). */
      readonly _tag: "RevokePermissionAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly permissionGrantId: PermissionGrantId;
    }
  | {
      readonly _tag: "SetWorkspacePermissionModeAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly workspaceId: WorkspaceId;
    }
  | {
      readonly _tag: "RevokeWorkspacePermissionRuleAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly workspaceId: WorkspaceId;
      readonly ruleId: string;
    }
  | {
      readonly _tag: "ResolveOutcomeUnknownAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly workId: WorkId;
      readonly executionId: ExecutionId;
      readonly actionId: string;
    };

/**
 * P2 command-specific runtime authority facts (P2 `01` §2). P12 `02` §4
 * (TR-8 / P2 `00` R1 + DID §4.1) widens the External human/parent path:
 * `AdmitExecutionAuthority` / `StopExecutionAuthority` now also carry
 * `submissionOrigin: "External"`, resolved by the P12 Authority Resolver.
 * `SettleExecutionAuthority` is unchanged (ExecutionOrigin | RecoveryController)
 * and is never produced by the resolver.
 */
export type VerifiedRuntimeCommandAuthority =
  | {
      /** P6 `01` §3: specialist spawn admits from an execution origin (the
       * directive handler forwards the owning execution); P2 worker dispatch
       * keeps the System origin; P12 `02` §4 adds the External human/parent
       * path. */
      readonly _tag: "AdmitExecutionAuthority";
      readonly submissionOrigin: "System" | "ExecutionOrigin" | "External";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly commandKind: "AdmitExecution";
      readonly workspaceId: WorkspaceId;
      readonly bindingKind: "WorkspaceMain" | "ExecutionBound";
    }
  | {
      readonly _tag: "StopExecutionAuthority";
      readonly submissionOrigin: "System" | "ExecutionOrigin" | "External";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly commandKind: "StopExecution";
      readonly executionId: ExecutionId;
    }
  | {
      readonly _tag: "SettleExecutionAuthority";
      readonly submissionOrigin: "ExecutionOrigin" | "RecoveryController";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly commandKind: "SettleExecution";
      readonly executionId: ExecutionId;
      readonly fencingGeneration?: LeaseGeneration;
    };

/** P7 `01` §4 (G6): the exactly-two-valued satisfaction authority sources. */
export const SATISFY_AUTHORITY_SOURCES = [
  { _tag: "ConsumerExecution" },
  { _tag: "P7Coordinator" },
] as const;

export type SatisfyAuthoritySource =
  (typeof SATISFY_AUTHORITY_SOURCES)[number]["_tag"];

export type CommandAuthorityFact =
  | VerifiedCommandAuthority
  | VerifiedRuntimeCommandAuthority
  | {
      readonly _tag: "WorkspaceSandboxAuthorizationAuthority";
      readonly principal: Principal;
      readonly commandId: CommandId;
      readonly semanticRequestFingerprint: SemanticRequestFingerprint;
      readonly projectId: ProjectId;
      readonly workspaceId: WorkspaceId;
      readonly commandKind:
        | "AuthorizeWorkspaceSandbox"
        | "RevokeWorkspaceSandboxAuthorization";
      readonly source:
        | { readonly kind: "Human" }
        | {
            readonly kind: "Parent";
            readonly parentWorkspaceId: WorkspaceId;
            readonly parentAuthorizationRevision: number;
            readonly parentExecutionId: ExecutionId;
          };
    };

/**
 * Stop-admission policy (P2 `01` §3). An explicit ADT, never a boolean.
 * `Unclassified` is valid only for System / RecoveryController origins.
 */
export type StopAdmission =
  | { readonly _tag: "NormalExecutionMutation" }
  | { readonly _tag: "QuiescenceControlMutation" }
  | { readonly _tag: "StopControl" }
  | { readonly _tag: "Unclassified" };

export interface CommandAuthorityRule<C> {
  readonly tag: CommandAuthorityFact["_tag"];
  /** P8 `01` §3 dual-face admission (the Orphaned governance path, G5):
   * when present, `validateCommandAuthority` admits any tag in
   * `[tag, ...alsoTags]` and `targetMatches` decides the payload pairing.
   * Absent = single-face (every pre-P8 rule). */
  readonly alsoTags?: ReadonlyArray<CommandAuthorityFact["_tag"]>;
  readonly targetMatches: (
    authority: CommandAuthorityFact,
    payload: C,
  ) => boolean;
}

export interface CommandAuthorityFacts<C> {
  readonly principal: Principal;
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly semanticRequestFingerprint: SemanticRequestFingerprint;
  readonly submissionOrigin: string;
  readonly payload: C;
}

const submissionOriginOf = (authority: CommandAuthorityFact): string | null =>
  "submissionOrigin" in authority && authority.submissionOrigin !== undefined
    ? authority.submissionOrigin
    : null;

/**
 * Deterministic exact-match validation (`01` §2A / P2 `01` §4).
 * `None` = authorized; `Some(reason)` = `AuthorityDenied`.
 */
export const validateCommandAuthority = <C>(
  authority: CommandAuthorityFact,
  rule: CommandAuthorityRule<C>,
  facts: CommandAuthorityFacts<C>,
): Option.Option<string> => {
  const allowedTags: ReadonlyArray<CommandAuthorityFact["_tag"]> =
    rule.alsoTags === undefined ? [rule.tag] : [rule.tag, ...rule.alsoTags];
  if (!allowedTags.includes(authority._tag)) {
    return Option.some(
      `authority kind mismatch: expected ${allowedTags.join(" | ")}`,
    );
  }
  if (authority.principal !== facts.principal) {
    return Option.some("authority principal mismatch");
  }
  if (authority.commandId !== facts.commandId) {
    return Option.some("authority commandId mismatch");
  }
  if (
    authority.semanticRequestFingerprint !== facts.semanticRequestFingerprint
  ) {
    return Option.some("authority fingerprint mismatch");
  }
  if (authority.projectId !== facts.projectId) {
    return Option.some("authority projectId mismatch");
  }
  const origin = submissionOriginOf(authority);
  if (origin !== null && origin !== facts.submissionOrigin) {
    return Option.some("authority submission origin mismatch");
  }
  if (!rule.targetMatches(authority, facts.payload)) {
    return Option.some("authority target mismatch");
  }
  return Option.none();
};

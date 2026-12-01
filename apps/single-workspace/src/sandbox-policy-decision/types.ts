import type { SandboxPolicyPreparationAuthority } from "@arbor/application";
import type {
  CanonicalResourceRegion,
  EffectivePolicySummaryV1,
  EffectivePolicySummaryV2,
  Execution,
  ResourceAddress,
  SandboxAuthorityBundleSnapshotCurrent,
  SandboxPolicyPreconditionsV1,
  SandboxProfile,
  Workspace,
} from "@arbor/domain";
import type {
  ClockService,
  EnvironmentResolverService,
  ExecutionRepositoryError,
  ExecutionRepositoryService,
  ResourceOwnershipClaimRecord,
  ResourceOwnershipRepositoryError,
  ResourceOwnershipRepositoryService,
  SandboxPolicyDecisionStoreError,
  SandboxPolicyDecisionStoreService,
  SandboxPolicyPreIntentRequirementV1,
  SandboxPolicyRequirementReadPortService,
  TransactionOperationalFailure,
  TransactionPortService,
  WorkspaceRepositoryError,
  WorkspaceRepositoryService,
  WorktreeRecord,
  WorktreeStoreError,
  WorktreeStoreService,
} from "@arbor/ports";
import type { WindowsNativeQualificationIo } from "@arbor/sandbox-windows";
import { Effect, type Option } from "effect";

export type DecisionAuthority = SandboxPolicyPreparationAuthority;

export type SandboxPolicyPreparationReasonCode =
  | "AuthoritySnapshotUnavailable"
  | "WorkspaceProjectMismatch"
  | "WorkspaceInactive"
  | "ExecutionProjectMismatch"
  | "ExecutionWorkspaceMismatch"
  | "ExecutionInactive"
  | "EpisodeMissingOrMismatch"
  | "AuthorityBundleRevisionMismatch"
  | "AuthorityBundleDigestMismatch"
  | "AuthorityOperatorRevisionMismatch"
  | "AuthorityOperatorDigestMismatch"
  | "OsProviderTupleUnavailable"
  | "WindowsQualificationEvidenceUnavailable";

export type SandboxPolicyDecisionPreparationQualificationProbe = (event: {
  readonly stage:
    | "Capture"
    | "Authority"
    | "Selection"
    | "PrimaryWorktree"
    | "CompleteBoundary"
    | "PrimaryWorktreeObservation"
    | "BoundaryMaterialization"
    | "Limits"
    | "CurrentPreconditions";
  readonly result: "Pass" | "Failure";
  readonly errorTag?: string;
  readonly repository?: string;
  readonly operation?: string;
  readonly reasonCode?: string;
}) => Promise<void>;

export interface SandboxPolicyDecisionPreparationDependencies {
  readonly transaction: TransactionPortService;
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly executions: Pick<
    ExecutionRepositoryService,
    "findById" | "findEpisodeRevision"
  >;
  readonly decisions: Pick<
    SandboxPolicyDecisionStoreService,
    "findCurrentForExecution"
  >;
  readonly requirements: Pick<
    SandboxPolicyRequirementReadPortService,
    "findPendingByExecution" | "comparePreIntentSource"
  >;
  readonly ownership: Pick<
    ResourceOwnershipRepositoryService,
    "listActiveByWorkspace"
  >;
  readonly worktrees: Pick<WorktreeStoreService, "findByWorkspace">;
  readonly environmentResolver: Pick<EnvironmentResolverService, "observe">;
  readonly clock: Pick<ClockService, "now">;
  readonly authoritySnapshot: SandboxAuthorityBundleSnapshotCurrent | undefined;
  /** Test-only filesystem seam. Production uses the verifier's fixed paths. */
  readonly qualificationIo?: WindowsNativeQualificationIo;
  /** Process-local qualification observer. It is absent in production and
   * never participates in a decision, persistence, or wire contract. */
  readonly qualificationProbe?: SandboxPolicyDecisionPreparationQualificationProbe;
}

export interface CapturedInputs {
  readonly workspace: Workspace;
  readonly execution: Execution;
  readonly episodeRevision: number;
  readonly latestPolicyRevision: number;
  readonly ownershipClaims: ReadonlyArray<ResourceOwnershipClaimRecord>;
  readonly worktrees: ReadonlyArray<WorktreeRecord>;
}

export interface CurrentSourceRows {
  readonly workspace: Option.Option<Workspace>;
  readonly execution: Option.Option<Execution>;
  readonly episodeRevision: Option.Option<number>;
  readonly latestPolicyRevision: number;
  readonly ownershipClaims: ReadonlyArray<ResourceOwnershipClaimRecord>;
  readonly worktrees: ReadonlyArray<WorktreeRecord>;
}

export type CurrentSourceReadError =
  | WorkspaceRepositoryError
  | ExecutionRepositoryError
  | SandboxPolicyDecisionStoreError
  | ResourceOwnershipRepositoryError
  | WorktreeStoreError;

export interface PreparedInputs {
  readonly captured: CapturedInputs;
  readonly boundary: Workspace["resourceBoundary"];
  readonly resolvedRegions: ReadonlyArray<CanonicalResourceRegion>;
  readonly primaryAddress: ResourceAddress;
  readonly primaryRegion: CanonicalResourceRegion;
  readonly summary: EffectivePolicySummaryV1 | EffectivePolicySummaryV2;
  readonly kind: SandboxPolicyPreconditionsV1["kind"];
  readonly profile: SandboxProfile;
  readonly preIntentRequirement?: SandboxPolicyPreIntentRequirementV1;
}

export const operationalFailure = (
  cause: string,
): TransactionOperationalFailure => ({
  _tag: "TransactionOperationalFailure",
  cause,
});

export const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : "sandbox policy preparation failed";

export const isTransactionOperationalFailure = (
  cause: unknown,
): cause is TransactionOperationalFailure =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  cause._tag === "TransactionOperationalFailure";

export type QualificationProbeFn = (
  stage: Parameters<SandboxPolicyDecisionPreparationQualificationProbe>[0]["stage"],
  result: "Pass" | "Failure",
  error?: unknown,
  reasonCode?: string,
) => Effect.Effect<void>;

export const makeProbeReporter =
  (
    qualificationProbe:
      | SandboxPolicyDecisionPreparationQualificationProbe
      | undefined,
  ): QualificationProbeFn =>
  (stage, result, error, reasonCode) =>
    qualificationProbe === undefined
      ? Effect.void
      : Effect.promise(async () => {
          const record =
            typeof error === "object" && error !== null
              ? (error as Record<string, unknown>)
              : undefined;
          const nested =
            typeof record?.cause === "object" && record.cause !== null
              ? (record.cause as Record<string, unknown>)
              : undefined;
          const safeIdentifier = (value: unknown): string | undefined =>
            typeof value === "string" &&
            /^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/u.test(value)
              ? value
              : undefined;
          const errorTag =
            safeIdentifier(record?._tag) ?? safeIdentifier(nested?._tag);
          const failureCode = safeIdentifier(record?.reason);
          const reportedReasonCode = reasonCode ?? failureCode;
          const repository =
            safeIdentifier(record?.repository) ??
            safeIdentifier(nested?.repository);
          const operation =
            safeIdentifier(record?.operation) ??
            safeIdentifier(nested?.operation);
          try {
            await qualificationProbe({
              stage,
              result,
              ...(errorTag === undefined ? {} : { errorTag }),
              ...(repository === undefined ? {} : { repository }),
              ...(operation === undefined ? {} : { operation }),
              ...(reportedReasonCode === undefined
                ? {}
                : { reasonCode: reportedReasonCode }),
            });
          } catch {
            // Qualification observers never change policy preparation.
          }
        });

import { Schema } from "effect";
import type { DomainError } from "./errors.js";
import type {
  ArtifactId,
  DeliverableId,
  EvidenceId,
  ExecutionId,
  VerificationId,
  WorkId,
  WorkspaceId,
} from "./ids.js";
import type { WorkRevision } from "./ordinals.js";
import type { DomainResult } from "./result.js";
import { err, ok } from "./result.js";

/** v1.11 G1 (M-2): structured criteria — required/optional distinction. */
export const VerificationCriterion = Schema.Struct({
  criterionId: Schema.String,
  requirement: Schema.String,
  required: Schema.Boolean,
});

export const VerificationMission = Schema.Struct({
  goal: Schema.String,
  criteria: Schema.Array(VerificationCriterion),
  riskRequirements: Schema.Array(Schema.String),
  preflightCommands: Schema.optional(Schema.Array(Schema.String)),
});

export type VerificationCriterionType = Schema.Schema.Type<
  typeof VerificationCriterion
>;

export type VerificationMission = Schema.Schema.Type<
  typeof VerificationMission
>;

export const VerificationVerdict = Schema.Literals(["Pass", "Fail", "Unknown"]);

export type VerificationVerdict = Schema.Schema.Type<
  typeof VerificationVerdict
>;

export const VerificationTriggerKind = Schema.Literals([
  "WorkCompletion",
  "DeliveryGate",
  "HumanManual",
]);

export type VerificationTriggerKind = Schema.Schema.Type<
  typeof VerificationTriggerKind
>;

export const VerificationTier = Schema.Literals(["Fast", "Standard"]);

export type VerificationTier = Schema.Schema.Type<typeof VerificationTier>;

export type ConclusionReason = "Orphaned";

export type VerificationSnapshotStatus =
  | "Pending"
  | "Available"
  | "NotApplicableOrphaned"
  | "UnavailableLegacy";

export interface VerificationCriterionResult {
  readonly criterionId: string;
  readonly requirement: string;
  readonly required: boolean;
  readonly verdict: VerificationVerdict;
  readonly evidenceRefs: ReadonlyArray<EvidenceId>;
}

/** v1.11 G1: required-qualified deterministic aggregation (SD §9.6). */
export const aggregateVerdict = (
  results: ReadonlyArray<{
    readonly required: boolean;
    readonly verdict: VerificationVerdict;
  }>,
): VerificationVerdict => {
  if (results.some((result) => result.required && result.verdict === "Fail")) {
    return "Fail";
  }
  if (
    results.some((result) => result.required && result.verdict === "Unknown")
  ) {
    return "Unknown";
  }
  return "Pass";
};

export type VerificationState =
  | { readonly status: "Open" }
  | {
      readonly status: "Concluded";
      readonly verdict: VerificationVerdict;
      /** v1.11 G5: only ever "Orphaned", and only with verdict Unknown. */
      readonly conclusionReason?: ConclusionReason;
    };

export interface Verification {
  readonly verificationId: VerificationId;
  /** `null` for workspace-level verifications (`DeliveryGate` / `HumanManual`). */
  readonly workId: WorkId | null;
  /** Persisted G4 owner snapshot; absent only in legacy/in-memory fixtures. */
  readonly ownerWorkspaceId?: WorkspaceId;
  readonly targetWorkRevision: WorkRevision;
  readonly missionSnapshot: VerificationMission;
  readonly criteriaResults: ReadonlyArray<VerificationCriterionResult> | null;
  readonly snapshotStatus: VerificationSnapshotStatus;
  readonly targetDeliverables: ReadonlyArray<DeliverableId>;
  readonly targetArtifactVersions: ReadonlyArray<ArtifactId>;
  readonly targetEnvironmentRevision: string | null;
  readonly environmentSnapshotRef: string | null;
  readonly evidenceRefs: ReadonlyArray<EvidenceId>;
  readonly verificationExecutionIds: ReadonlyArray<ExecutionId>;
  /** Durable BlobRef for the verifier-authored conclusion summary. */
  readonly summaryRef: string | null;
  readonly state: VerificationState;
  readonly triggerKind?: VerificationTriggerKind;
  readonly verificationTier?: VerificationTier;
  readonly sourceExecutionId?: ExecutionId | null;
  readonly changesetDigest?: string | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface StartVerificationInput {
  readonly verificationId: VerificationId;
  readonly workId: WorkId | null;
  readonly ownerWorkspaceId?: WorkspaceId;
  readonly targetWorkRevision: WorkRevision;
  readonly missionSnapshot: VerificationMission;
  readonly targetDeliverables?: ReadonlyArray<DeliverableId>;
  readonly targetArtifactVersions?: ReadonlyArray<ArtifactId>;
  readonly targetEnvironmentRevision?: string | null;
  readonly environmentSnapshotRef?: string | null;
  readonly verificationExecutionIds?: ReadonlyArray<ExecutionId>;
  readonly triggerKind?: VerificationTriggerKind;
  readonly verificationTier?: VerificationTier;
  readonly sourceExecutionId?: ExecutionId | null;
  readonly changesetDigest?: string | null;
}

export const startVerification = (
  input: StartVerificationInput,
): Verification => ({
  verificationId: input.verificationId,
  workId: input.workId,
  ...(input.ownerWorkspaceId === undefined
    ? {}
    : { ownerWorkspaceId: input.ownerWorkspaceId }),
  targetWorkRevision: input.targetWorkRevision,
  missionSnapshot: input.missionSnapshot,
  targetDeliverables: input.targetDeliverables ?? [],
  targetArtifactVersions: input.targetArtifactVersions ?? [],
  targetEnvironmentRevision: input.targetEnvironmentRevision ?? null,
  environmentSnapshotRef: input.environmentSnapshotRef ?? null,
  evidenceRefs: [],
  verificationExecutionIds: input.verificationExecutionIds ?? [],
  summaryRef: null,
  criteriaResults: null,
  snapshotStatus: "Pending",
  state: { status: "Open" },
  ...(input.triggerKind === undefined
    ? {}
    : { triggerKind: input.triggerKind }),
  ...(input.verificationTier === undefined
    ? {}
    : { verificationTier: input.verificationTier }),
  ...(input.sourceExecutionId === undefined
    ? {}
    : { sourceExecutionId: input.sourceExecutionId }),
  ...(input.changesetDigest === undefined
    ? {}
    : { changesetDigest: input.changesetDigest }),
});

const concludedError = (): DomainError => ({
  _tag: "TerminalLifecycleMutation",
  entity: "Verification",
  lifecycle: "Concluded",
});

export const recordVerificationEvidence = (
  verification: Verification,
  evidenceId: EvidenceId,
): DomainResult<Verification> => {
  if (verification.state.status !== "Open") {
    return err(concludedError());
  }
  return ok({
    ...verification,
    evidenceRefs: [...verification.evidenceRefs, evidenceId],
  });
};

export const concludeVerification = (
  verification: Verification,
  verdict: VerificationVerdict,
  summaryRef: string,
  conclusionReason: ConclusionReason | undefined,
  criteriaResults: ReadonlyArray<VerificationCriterionResult>,
): DomainResult<Verification> => {
  if (verification.state.status !== "Open") {
    return err(concludedError());
  }
  if (conclusionReason === "Orphaned" && verdict !== "Unknown") {
    return err({
      _tag: "AuthorityDenied",
      reason:
        "conclusionReason Orphaned pairs only with verdict Unknown (v1.11 G5)",
    });
  }
  if (summaryRef.trim().length === 0) {
    return err({
      _tag: "AuthorityDenied",
      reason: "concluded Verification requires a non-empty summaryRef",
    });
  }
  return ok({
    ...verification,
    summaryRef,
    criteriaResults,
    snapshotStatus:
      conclusionReason === "Orphaned" ? "NotApplicableOrphaned" : "Available",
    state:
      conclusionReason === undefined
        ? { status: "Concluded", verdict }
        : { status: "Concluded", verdict, conclusionReason },
  });
};

export const isVerificationOpen = (verification: Verification): boolean =>
  verification.state.status === "Open";

export const isVerificationConcluded = (verification: Verification): boolean =>
  verification.state.status === "Concluded";

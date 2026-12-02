import type { Acceptance } from "./dependency.js";
import type { ProjectId, WorkId, WorkspaceId } from "./ids.js";
import { incrementOrdinal, WorkRevision } from "./ordinals.js";
import type { DomainResult } from "./result.js";
import { err, ok } from "./result.js";
import type { Verification, VerificationMission } from "./verification.js";

export type WorkLifecycle = "Open" | "Completed" | "Cancelled";

export type SealedRecordReasonCode =
  | "WorkIntegrityCorrupted"
  | "OriginEvidenceMissing"
  | "ProjectDirectoryUnbound"
  | "SchemaUpgradeIncompatible";

export interface WorkSealing {
  readonly sealedReadOnly: true;
  readonly reasonCode: SealedRecordReasonCode;
  readonly sealedAt: string;
  readonly auditSummary: string;
  readonly replacedByWorkId?: WorkId | null;
}

export interface Provenance {
  readonly predecessorWorkId: WorkId | null;
  readonly reason: string;
}

export interface Work {
  readonly workId: WorkId;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly objective: string;
  readonly why: string;
  readonly constraints: ReadonlyArray<string>;
  readonly completionExpectation: string;
  readonly verificationMission: VerificationMission;
  readonly provenance: Provenance;
  readonly lifecycle: WorkLifecycle;
  readonly revision: WorkRevision;
  readonly sealing?: WorkSealing;
}

export interface AssignWorkInput {
  readonly workId: WorkId;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly objective: string;
  readonly why: string;
  readonly constraints: ReadonlyArray<string>;
  readonly completionExpectation: string;
  readonly verificationMission: VerificationMission;
  readonly provenance: Provenance;
  readonly revision: WorkRevision;
  readonly authorized: boolean;
  readonly workspaceAcceptsWork: boolean;
}

export const assignWork = (input: AssignWorkInput): DomainResult<Work> => {
  if (!input.workspaceAcceptsWork) {
    return err({
      _tag: "RetirePreconditionFailed",
      workspaceId: input.workspaceId,
      reason: "workspace does not accept new work",
    });
  }
  if (!input.authorized) {
    return err({
      _tag: "AuthorityDenied",
      reason: "AssignWork requires authority",
    });
  }
  return ok({
    workId: input.workId,
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    objective: input.objective,
    why: input.why,
    constraints: input.constraints,
    completionExpectation: input.completionExpectation,
    verificationMission: input.verificationMission,
    provenance: input.provenance,
    lifecycle: "Open",
    revision: input.revision,
  });
};

const terminalError = () => ({
  _tag: "TerminalLifecycleMutation" as const,
  entity: "Work",
  lifecycle: "terminal",
});

const sealedWorkError = () => ({
  _tag: "TerminalLifecycleMutation" as const,
  entity: "Work",
  lifecycle: "SealedReadOnly",
});

export const isWorkSealed = (work: Work): boolean =>
  work.sealing?.sealedReadOnly === true;

export const isWorkExecutable = (work: Work): boolean =>
  work.lifecycle === "Open" && !isWorkSealed(work);

export interface RefineWorkInput {
  readonly authorized: boolean;
  readonly weakensProtectedRequirements: boolean;
  readonly objective?: string;
  readonly completionExpectation?: string;
  readonly verificationMission?: VerificationMission;
}

export const refineWork = (
  work: Work,
  input: RefineWorkInput,
): DomainResult<Work> => {
  if (isWorkSealed(work)) {
    return err(sealedWorkError());
  }
  if (work.lifecycle !== "Open") {
    return err(terminalError());
  }
  if (!input.authorized) {
    return err({
      _tag: "AuthorityDenied",
      reason: "RefineWork requires authority",
    });
  }
  if (input.weakensProtectedRequirements) {
    return err({
      _tag: "AuthorityDenied",
      reason:
        "producer cannot weaken protected Objective / CompletionExpectation / VerificationMission",
    });
  }
  return ok({
    ...work,
    objective: input.objective ?? work.objective,
    completionExpectation:
      input.completionExpectation ?? work.completionExpectation,
    verificationMission: input.verificationMission ?? work.verificationMission,
    revision: incrementOrdinal(WorkRevision)(work.revision),
  });
};

export interface SteerWorkInput extends RefineWorkInput {}

export const steerWork = (
  work: Work,
  input: SteerWorkInput,
): DomainResult<Work> => refineWork(work, input);

/** Complete normative contract carried by a human ContractAmendment. */
export type WorkContractSnapshot = Pick<
  Work,
  | "objective"
  | "why"
  | "constraints"
  | "completionExpectation"
  | "verificationMission"
>;

export interface DirectionGuidanceInput {
  readonly authorized: boolean;
  /** BE-P1-04: v2.0 DirectionGuidance preserves WorkRevision by default so
   * guidance does not invalidate blockers or in-flight verification. Legacy
   * v1 callers may set `advanceRevision: true` for backward compatibility. */
  readonly advanceRevision?: boolean;
}

export interface ContractAmendmentInput {
  readonly authorized: boolean;
  readonly contract: WorkContractSnapshot;
}

const revisionAdvanceDenied = () =>
  err({
    _tag: "AuthorityDenied" as const,
    reason: "human Work revision requires exact route authority",
  });

/** BE-P1-04: A method/context-only steer preserves both the contract and
 * WorkRevision by default (non-invalidating). */
export const directionGuideWork = (
  work: Work,
  input: DirectionGuidanceInput,
): DomainResult<Work> => {
  if (isWorkSealed(work)) return err(sealedWorkError());
  if (work.lifecycle !== "Open") return err(terminalError());
  if (!input.authorized) return revisionAdvanceDenied();
  return ok(
    input.advanceRevision === true
      ? {
          ...work,
          revision: incrementOrdinal(WorkRevision)(work.revision),
        }
      : work,
  );
};

/** An explicit human amendment replaces every normative Work contract field. */
export const amendWorkContract = (
  work: Work,
  input: ContractAmendmentInput,
): DomainResult<Work> => {
  if (isWorkSealed(work)) return err(sealedWorkError());
  if (work.lifecycle !== "Open") return err(terminalError());
  if (!input.authorized) return revisionAdvanceDenied();
  return ok({
    ...work,
    ...input.contract,
    revision: incrementOrdinal(WorkRevision)(work.revision),
  });
};

const evidenceMismatch = (workId: WorkId) => ({
  _tag: "VerificationAcceptanceMismatch" as const,
  workId,
});

export const completeWork = (
  work: Work,
  verification: Verification,
  acceptance: Acceptance,
): DomainResult<Work> => {
  if (isWorkSealed(work)) {
    return err(sealedWorkError());
  }
  if (work.lifecycle !== "Open") {
    return err(terminalError());
  }
  if (verification.workId !== work.workId) {
    return err(evidenceMismatch(work.workId));
  }
  if (verification.targetWorkRevision !== work.revision) {
    return err(evidenceMismatch(work.workId));
  }
  if (
    verification.state.status !== "Concluded" ||
    verification.state.verdict !== "Pass"
  ) {
    return err(evidenceMismatch(work.workId));
  }
  if (acceptance.workId !== work.workId) {
    return err(evidenceMismatch(work.workId));
  }
  if (acceptance.targetWorkRevision !== work.revision) {
    return err(evidenceMismatch(work.workId));
  }
  if (acceptance.verificationId !== verification.verificationId) {
    return err(evidenceMismatch(work.workId));
  }
  return ok({ ...work, lifecycle: "Completed" });
};

export interface CancelWorkInput {
  readonly authorized: boolean;
}

export const cancelWork = (
  work: Work,
  input: CancelWorkInput,
): DomainResult<Work> => {
  if (isWorkSealed(work)) {
    return err(sealedWorkError());
  }
  if (work.lifecycle !== "Open") {
    return err(terminalError());
  }
  if (!input.authorized) {
    return err({
      _tag: "AuthorityDenied",
      reason: "CancelWork requires governance authority",
    });
  }
  return ok({ ...work, lifecycle: "Cancelled" });
};

export interface SealWorkReadOnlyInput {
  readonly authorized: boolean;
  readonly reasonCode: SealedRecordReasonCode;
  readonly sealedAt: string;
  readonly auditSummary: string;
}

export const sealWorkReadOnly = (
  work: Work,
  input: SealWorkReadOnlyInput,
): DomainResult<Work> => {
  if (isWorkSealed(work)) {
    return err(sealedWorkError());
  }
  if (!input.authorized) {
    return err({
      _tag: "AuthorityDenied",
      reason: "SealWorkReadOnly requires governance authority",
    });
  }
  if (
    input.sealedAt.trim().length === 0 ||
    input.auditSummary.trim().length === 0
  ) {
    return err({
      _tag: "AuthorityDenied",
      reason: "SealWorkReadOnly requires sealedAt and auditSummary",
    });
  }
  return ok({
    ...work,
    sealing: {
      sealedReadOnly: true,
      reasonCode: input.reasonCode,
      sealedAt: input.sealedAt,
      auditSummary: input.auditSummary,
    },
  });
};

export interface CreateReplacementWorkInput {
  readonly newWorkId: WorkId;
  readonly objective?: string;
  readonly revision: WorkRevision;
  readonly authorized: boolean;
  readonly workspaceAcceptsWork: boolean;
  readonly confirmFromSealed: boolean;
  readonly reason?: string;
}

export const createReplacementWork = (
  sealedWork: Work,
  input: CreateReplacementWorkInput,
): DomainResult<Work> => {
  if (!isWorkSealed(sealedWork)) {
    return err({
      _tag: "AuthorityDenied",
      reason: "CreateReplacementWork requires a sealed predecessor Work",
    });
  }
  if (!input.authorized || !input.confirmFromSealed) {
    return err({
      _tag: "AuthorityDenied",
      reason:
        "CreateReplacementWork requires governance authority and explicit confirmation",
    });
  }
  if (!input.workspaceAcceptsWork) {
    return err({
      _tag: "RetirePreconditionFailed",
      workspaceId: sealedWork.workspaceId,
      reason: "workspace does not accept new work",
    });
  }
  const { sealing: _discarded, ...rest } = sealedWork;
  return ok({
    ...rest,
    workId: input.newWorkId,
    objective: input.objective ?? sealedWork.objective,
    provenance: {
      predecessorWorkId: sealedWork.workId,
      reason: input.reason ?? "replacement-from-sealed",
    },
    lifecycle: "Open",
    revision: input.revision,
  });
};

export const isWorkOpen = (work: Work): boolean => work.lifecycle === "Open";

export const isWorkTerminal = (work: Work): boolean =>
  work.lifecycle !== "Open";

export const isWorkCurrent = (
  work: Work,
  currentWorkId: WorkId | null,
): boolean => currentWorkId !== null && currentWorkId === work.workId;

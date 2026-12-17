import type { DomainError } from "./errors.js";
import type { ExecutionSettlement } from "./execution.js";
import type { ExecutionId, FormationProposalId, WorkspaceId } from "./ids.js";
import type {
  ResourceAddress,
  ResourceBoundary,
  ResponsibilityDefinition,
  ResponsibilityScope,
} from "./resources.js";
import type { DomainResult } from "./result.js";
import { err, ok } from "./result.js";
import type { VerificationMission } from "./verification.js";

/** P6 `01` §2. Model-visible formation proposal payload (fills the P3 `03`
 * name-only slot). */
export interface ChildWorkspaceProposal {
  readonly name: string;
  readonly responsibilityDraft: ResponsibilityDefinition;
  readonly resourceBoundaryDraft: ResourceBoundary;
  /** v2.0 deliverable write scope for the Child Workspace. */
  readonly responsibilityScope?: ResponsibilityScope | undefined;
  /** @deprecated Legacy S3 ownership carve-out intent; retired for new writes in v2.0. */
  readonly resourceOwnershipDelegation?:
    | ResourceOwnershipDelegation
    | undefined;
  readonly rationale: string;
  /** Initial child directive; automatically wrapped into an initial structured
   * Work contract (WorkEpisode) when explicit `initialWork` is omitted (V3.1-D1). */
  readonly initialPrompt?: string | undefined;
  /** Employer-controlled independent verification requirement for this child
   * Workspace before parent merge (V3.1-D2). Defaults to `false` (fine-grained
   * children run local self-tests and merge into Parent for unified verification;
   * set `true` for major/high-risk children requiring independent child PASS). */
  readonly requireVerification?: boolean | undefined;
  readonly initialWork?:
    | {
        readonly objective: string;
        readonly why: string;
        readonly constraints: ReadonlyArray<string>;
        readonly completionExpectation: string;
        readonly verificationMission: VerificationMission;
      }
    | undefined;
  readonly formationDepthHint?: "Single" | "Recursive" | undefined;
  /** Concise labels/descriptions of planned L2+ child domains when formationDepthHint === "Recursive". */
  readonly plannedSubdivisions?: ReadonlyArray<string> | undefined;
}

/** Bounded explicit ownership delegation carried by a formation proposal.
 * The addresses must be an exact subset of resourceBoundaryDraft.addresses. */
export interface ResourceOwnershipDelegation {
  readonly addresses: ReadonlyArray<ResourceAddress>;
}

/** v2.0 strictly read-only tool & capability bounds for ReadOnlySubagent (spawn_agent). */
export const READ_ONLY_SUBAGENT_ALLOWED_TOOLS = [
  "read@2",
  "list@2",
  "glob@1",
  "grep@1",
  "fetch@1",
  "websearch@1",
] as const;

export const READ_ONLY_SUBAGENT_ALLOWED_CAPABILITIES = [
  "fs:read",
  "net:read",
] as const;

export type ReadOnlySubagentCapability =
  (typeof READ_ONLY_SUBAGENT_ALLOWED_CAPABILITIES)[number];

export const READ_ONLY_SUBAGENT_MOUNT_ACCESS = "ReadOnly" as const;

/** v2.0 temporary read-only subagent spawn payload (`spawn_agent`). */
export interface ReadOnlySubagentSpec {
  readonly mission: string;
  readonly constraints: ReadonlyArray<string>;
  readonly skillIds: ReadonlyArray<string>;
  readonly agentProfile?: string;
  readonly mountAccess: typeof READ_ONLY_SUBAGENT_MOUNT_ACCESS;
  readonly allowedCapabilities: ReadonlyArray<ReadOnlySubagentCapability>;
}

export const validateReadOnlySubagentSpec = (
  raw: unknown,
): DomainResult<ReadOnlySubagentSpec> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err({
      _tag: "AuthorityDenied",
      reason: "ReadOnlySubagent spec must be an object",
    });
  }
  const record = raw as Readonly<Record<string, unknown>>;
  if (
    typeof record.mission !== "string" ||
    record.mission.trim().length === 0
  ) {
    return err({
      _tag: "AuthorityDenied",
      reason: "ReadOnlySubagent requires a non-empty mission",
    });
  }
  if (
    record.mountAccess !== undefined &&
    record.mountAccess !== READ_ONLY_SUBAGENT_MOUNT_ACCESS
  ) {
    return err({
      _tag: "AuthorityDenied",
      reason: "ReadOnlySubagent requires ReadOnly mountAccess (--ro-bind)",
    });
  }
  const requestedCapabilities = record.allowedCapabilities;
  let allowedCapabilities: ReadonlyArray<ReadOnlySubagentCapability> =
    READ_ONLY_SUBAGENT_ALLOWED_CAPABILITIES;
  if (requestedCapabilities !== undefined) {
    if (!Array.isArray(requestedCapabilities)) {
      return err({
        _tag: "AuthorityDenied",
        reason: "ReadOnlySubagent allowedCapabilities must be an array",
      });
    }
    for (const cap of requestedCapabilities) {
      if (cap !== "fs:read" && cap !== "net:read") {
        return err({
          _tag: "AuthorityDenied",
          reason: `ReadOnlySubagent forbids capability ${String(cap)} (write/shell tools are prohibited)`,
        });
      }
    }
    allowedCapabilities =
      requestedCapabilities as ReadonlyArray<ReadOnlySubagentCapability>;
  }
  const constraints = Array.isArray(record.constraints)
    ? record.constraints.filter((c): c is string => typeof c === "string")
    : [];
  const skillIds = Array.isArray(record.skillIds)
    ? record.skillIds.filter((s): s is string => typeof s === "string")
    : [];
  let agentProfile: string | undefined;
  if (record.agentProfile !== undefined) {
    if (
      typeof record.agentProfile !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(record.agentProfile.trim())
    ) {
      return err({
        _tag: "AuthorityDenied",
        reason: "ReadOnlySubagent agentProfile must be a valid profile name",
      });
    }
    agentProfile = record.agentProfile.trim();
  }
  return ok({
    mission: record.mission,
    constraints,
    skillIds,
    ...(agentProfile !== undefined ? { agentProfile } : {}),
    mountAccess: READ_ONLY_SUBAGENT_MOUNT_ACCESS,
    allowedCapabilities,
  });
};

/** @deprecated Retired in v2.0; use `ReadOnlySubagentSpec` (`spawn_agent`). */
export interface SpecialistSpec {
  readonly mission: string;
  readonly constraints: ReadonlyArray<string>;
  readonly skillIds: ReadonlyArray<string>;
}

/** P6 `01` §4.1 (D1). Governance entity with exact-revision decisions. */
export type FormationProposalState = "Pending" | "Approved" | "Rejected";

export interface FormationProposalRecord {
  readonly proposalId: FormationProposalId;
  readonly parentWorkspaceId: WorkspaceId;
  readonly proposal: ChildWorkspaceProposal;
  readonly revision: number;
  readonly state: FormationProposalState;
}

export type FormationProposalDecisionOutcome =
  | { readonly _tag: "Approve" }
  | { readonly _tag: "Reject" }
  | { readonly _tag: "Modify"; readonly proposal: ChildWorkspaceProposal };

export interface FormationProposalDecision {
  readonly expectedProposalRevision: number;
  readonly outcome: FormationProposalDecisionOutcome;
}

/** The governance fact an approval produces — and all it produces (D1). */
export interface FormationGovernanceFact {
  readonly proposalId: FormationProposalId;
  readonly proposalRevision: number;
  readonly decision: "Approve" | "Reject" | "Modify";
}

export const admitFormationProposal = (input: {
  readonly proposalId: FormationProposalId;
  readonly parentWorkspaceId: WorkspaceId;
  readonly proposal: ChildWorkspaceProposal;
}): FormationProposalRecord => ({
  proposalId: input.proposalId,
  parentWorkspaceId: input.parentWorkspaceId,
  proposal: input.proposal,
  revision: 1,
  state: "Pending",
});

const terminalRejection = (): DomainError => ({
  _tag: "TerminalLifecycleMutation",
  entity: "FormationProposal",
  lifecycle: "Approved",
});

/** P6 `01` §4.2 (D1): decisions bind the exact proposal revision; approve is a
 * governance fact only; modify supersedes content (supersede, no in-place
 * history rewrite — DID §12.10). */
export const decideFormationProposal = (
  record: FormationProposalRecord,
  decision: FormationProposalDecision,
): DomainResult<{
  readonly record: FormationProposalRecord;
  readonly fact: FormationGovernanceFact;
}> => {
  if (record.revision !== decision.expectedProposalRevision) {
    return err({
      _tag: "RevisionConflict",
      expected: decision.expectedProposalRevision,
      actual: record.revision,
    });
  }
  if (record.state !== "Pending") {
    return err(terminalRejection());
  }
  switch (decision.outcome._tag) {
    case "Modify":
      return ok({
        record: {
          ...record,
          proposal: decision.outcome.proposal,
          revision: record.revision + 1,
          state: "Pending",
        },
        fact: {
          proposalId: record.proposalId,
          proposalRevision: record.revision,
          decision: "Modify",
        },
      });
    case "Approve":
    case "Reject":
      return ok({
        record: {
          ...record,
          state: decision.outcome._tag === "Approve" ? "Approved" : "Rejected",
        },
        fact: {
          proposalId: record.proposalId,
          proposalRevision: record.revision,
          decision: decision.outcome._tag,
        },
      });
  }
};

/** P6 `01` §3 (D3). Deterministic settlement fingerprint derived from the
 * settlement ADT discriminant and payload — never from model text. */
export const settlementFingerprint = (
  settlement: ExecutionSettlement,
): string => {
  const stable = (value: unknown): string =>
    typeof value === "object" && value !== null
      ? Object.keys(value as Record<string, unknown>)
          .sort()
          .map(
            (key) =>
              `${key}:${stable((value as Record<string, unknown>)[key])}`,
          )
          .join(",")
      : String(value);
  return stable(settlement);
};

/** v2.0 observation emitted when a ReadOnlySubagent Execution settles;
 * enters ONLY the parent Workspace Inbox projection. */
export interface ReadOnlySubagentSettled {
  readonly _tag: "ReadOnlySubagentSettled";
  readonly subagentExecutionId: ExecutionId;
  readonly settlementFingerprint: string;
  readonly summary: string;
}

/** Replay-safe dedup key for ReadOnlySubagent settlement. */
export const readOnlySubagentSettlementEntryKey = (
  subagentExecutionId: ExecutionId,
  fingerprint: string,
): string => `sub:${subagentExecutionId}:${fingerprint}`;

/** @deprecated Retired for new writes in v2.0; use `ReadOnlySubagentSettled`. */
export interface SpecialistSettled {
  readonly _tag: "SpecialistSettled";
  readonly specialistExecutionId: ExecutionId;
  readonly settlementFingerprint: string;
  readonly summary: string;
}

/** @deprecated Retired for new writes in v2.0; use `readOnlySubagentSettlementEntryKey`. */
export const specialistSettlementEntryKey = (
  specialistExecutionId: ExecutionId,
  fingerprint: string,
): string => `spc:${specialistExecutionId}:${fingerprint}`;

/** P6 `02` §6. The two minimally routed governance request kinds; every other
 * kind keeps the P5 observation-only behavior. */
export type GovernanceRequest =
  | {
      readonly _tag: "FormationApproval";
      readonly proposalId: FormationProposalId;
      readonly proposalRevision: number;
    }
  | {
      readonly _tag: "DecisionRequest";
      readonly question: string;
      readonly correlationId?: string | undefined;
    };

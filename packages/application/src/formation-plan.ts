import { createHash } from "node:crypto";
import {
  Actor,
  type ChildWorkspaceProposal,
  CommandId,
  ContextEpochNumber,
  FormationProposalId,
  type FormationProposalRecord,
  MessageId,
  makeWorkspacePolicy,
  Principal,
  type ProjectId,
  parse,
  type ResourceAddress,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  type ResponsibilityScope,
  Revision,
  responsibilityBound,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import type { PendingDomainEvent } from "@arbor/ports";
import type { VerifiedCommandAuthority } from "./authority.js";
import { semanticRequestFingerprint } from "./fingerprint.js";

/** Deterministic uuid-v7-shaped id from a seed (P6 `01` §4.2/§4.3). */
const deterministicUuid = (seed: string): string => {
  const digest = createHash("sha256").update(seed).digest("hex");
  const hex = (offset: number, length: number) =>
    digest.slice(offset, offset + length);
  return [
    hex(0, 8),
    hex(8, 4),
    `7${hex(13, 3)}`,
    `8${hex(17, 3)}`,
    hex(20, 12),
  ].join("-");
};

/** Salted deterministic uuid-v7 for caller-preallocated ids. */
export const newUuid7 = (salt: string, seed: string): string =>
  deterministicUuid(`${salt}:${seed}`);

/** Fresh caller-preallocated FormationProposalId (uuid v7 shape). */
export const newFormationProposalId = (seed: string): FormationProposalId => {
  const rand = createHash("sha256").update(seed).digest("hex");
  const uuid = [
    rand.slice(0, 8),
    rand.slice(8, 12),
    `7${rand.slice(0, 3)}`,
    `8${rand.slice(3, 6)}`,
    rand.slice(6, 18),
  ].join("-");
  return parse(FormationProposalId)(`fpr_${uuid}`);
};

export interface FormationIds {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly workId: WorkId;
  readonly createCommandId: CommandId;
  readonly assignCommandId: CommandId;
  readonly initialPromptMessageId: MessageId;
  readonly initialPromptCommandId: CommandId;
}

/** Deterministic identity set for a formation plan (caller-preallocated). */
export const deriveFormationIds = (
  proposalId: FormationProposalId,
  revision: number,
): FormationIds => {
  const uuid = proposalId.slice("fpr_".length);
  const cmd = (salt: string) =>
    parse(CommandId)(
      `cmd_${deterministicUuid(`formation:${salt}:${proposalId}:${revision}`)}`,
    );
  return {
    workspaceId: parse(WorkspaceId)(`ws_${uuid}`),
    sessionId: parse(SessionId)(`ses_${uuid}`),
    workId: parse(WorkId)(`wrk_${uuid}`),
    createCommandId: cmd("create"),
    assignCommandId: cmd("assign"),
    initialPromptMessageId: parse(MessageId)(
      `msg_${deterministicUuid(`formation:initial-prompt-msg:${proposalId}:${revision}`)}`,
    ),
    initialPromptCommandId: cmd("initial-prompt"),
  };
};

export interface FormationCreatePlan {
  readonly payload: {
    readonly parentWorkspaceId: WorkspaceId;
    readonly workspaceId: WorkspaceId;
    readonly primarySession: {
      readonly sessionId: SessionId;
      readonly contextEpoch: ContextEpochNumber;
    };
    readonly name: string;
    readonly responsibilityDefinition: ChildWorkspaceProposal["responsibilityDraft"];
    readonly responsibilityRevision: ResponsibilityRevision;
    readonly resourceBoundary: ChildWorkspaceProposal["resourceBoundaryDraft"];
    readonly resourceBoundaryRevision: ResourceBoundaryRevision;
    readonly agentBinding: ReturnType<typeof responsibilityBound>;
    readonly workspacePolicy: ReturnType<typeof makeWorkspacePolicy>;
    readonly workspacePolicyRevision: Revision;
    readonly revision: Revision;
    readonly responsibilityScope?: ResponsibilityScope;
    readonly ownershipDelegationApproval?: FormationDelegationApproval;
  };
  readonly authority: VerifiedCommandAuthority;
}

export interface FormationDelegationApproval {
  readonly delegationSourceId: string;
  readonly formationProposalId: FormationProposalId;
  readonly formationProposalRevision: number;
  readonly addresses: ReadonlyArray<ResourceAddress>;
  readonly approvedBy: Actor;
  readonly causedByCommandId: CommandId;
  readonly parentWorkspaceId: WorkspaceId;
  readonly expectedParentWorkspaceRevision: Revision;
  readonly expectedChildWorkspaceRevision: Revision;
  readonly expectedParentBoundaryRevision: ResourceBoundaryRevision;
  readonly expectedParentOwnershipRevision: number;
  readonly expectedChildOwnershipRevision: number;
}

export const formationCreatePlan = (args: {
  readonly snapshot: FormationProposalRecord;
  readonly ids: FormationIds;
  readonly projectId: ProjectId;
  readonly actor: PendingDomainEvent["actor"];
  readonly principal: Principal;
  readonly ownershipDelegationApproval?: FormationDelegationApproval;
}): FormationCreatePlan => {
  const payload = {
    parentWorkspaceId: args.snapshot.parentWorkspaceId,
    workspaceId: args.ids.workspaceId,
    primarySession: {
      sessionId: args.ids.sessionId,
      contextEpoch: parse(ContextEpochNumber)(0),
    },
    name: args.snapshot.proposal.name,
    responsibilityDefinition: args.snapshot.proposal.responsibilityDraft,
    responsibilityRevision: parse(ResponsibilityRevision)(1),
    // The created child's boundary is based on ITS OWN responsibility
    // revision (1) — the draft's provisional basis (0, model-supplied) is
    // normalized here so the payload passes the basis-revision precondition
    // (the ceiling subset was already validated against the PARENT boundary
    // at admission and re-checked in the consumer).
    resourceBoundary: {
      ...args.snapshot.proposal.resourceBoundaryDraft,
      basisResponsibilityRevision: parse(ResponsibilityRevision)(1),
    },
    resourceBoundaryRevision: parse(ResourceBoundaryRevision)(1),
    agentBinding: responsibilityBound(args.ids.workspaceId),
    workspacePolicy: makeWorkspacePolicy(),
    workspacePolicyRevision: parse(Revision)(0),
    revision: parse(Revision)(0),
    ...(args.snapshot.proposal.responsibilityScope === undefined
      ? {}
      : { responsibilityScope: args.snapshot.proposal.responsibilityScope }),
    ...(args.ownershipDelegationApproval === undefined
      ? {}
      : { ownershipDelegationApproval: args.ownershipDelegationApproval }),
  };
  return {
    payload,
    authority: {
      _tag: "CreateChildWorkspaceAuthority",
      principal: args.principal,
      commandId: args.ids.createCommandId,
      semanticRequestFingerprint: semanticRequestFingerprint({
        commandType: "CreateChildWorkspace",
        projectId: args.projectId,
        actor: args.actor,
        schemaVersion: "1",
        payload,
      }),
      projectId: args.projectId,
      parentWorkspaceId: args.snapshot.parentWorkspaceId,
    },
  };
};

export interface FormationAssignPlan {
  readonly payload: {
    readonly workId: WorkId;
    readonly workspaceId: WorkspaceId;
    readonly expectedWorkspaceRevision: Revision;
    readonly objective: string;
    readonly why: string;
    readonly constraints: ReadonlyArray<string>;
    readonly completionExpectation: string;
    readonly verificationMission: {
      readonly goal: string;
      readonly criteria: ReadonlyArray<{
        criterionId: string;
        requirement: string;
        required: boolean;
      }>;
      readonly riskRequirements: ReadonlyArray<string>;
    };
    readonly provenance: { predecessorWorkId: null; reason: string };
    readonly revision: WorkRevision;
  };
  readonly authority: VerifiedCommandAuthority;
}

/** DID v1.26 VDC: formation preserves the Parent-authored verification
 * mission exactly; Runtime must never invent acceptance criteria. */
export const formationAssignPlan = (args: {
  readonly snapshot: FormationProposalRecord;
  readonly ids: FormationIds;
  readonly projectId: ProjectId;
  readonly actor: PendingDomainEvent["actor"];
  readonly principal: Principal;
}): FormationAssignPlan | null => {
  const initialWork = args.snapshot.proposal.initialWork;
  if (initialWork === undefined) {
    return null;
  }
  const payload = {
    workId: args.ids.workId,
    workspaceId: args.ids.workspaceId,
    expectedWorkspaceRevision: parse(Revision)(0),
    objective: initialWork.objective,
    why: initialWork.why,
    constraints: initialWork.constraints,
    completionExpectation: initialWork.completionExpectation,
    verificationMission: initialWork.verificationMission,
    provenance: {
      predecessorWorkId: null,
      reason: `formation:${args.snapshot.proposalId}`,
    },
    revision: parse(WorkRevision)(0),
  };
  return {
    payload,
    authority: {
      _tag: "AssignWorkAuthority",
      principal: args.principal,
      commandId: args.ids.assignCommandId,
      semanticRequestFingerprint: semanticRequestFingerprint({
        commandType: "AssignWork",
        projectId: args.projectId,
        actor: args.actor,
        schemaVersion: "1",
        payload,
      }),
      projectId: args.projectId,
      targetWorkspaceId: args.ids.workspaceId,
    },
  };
};

export interface FormationInitialPromptPlan {
  readonly payload: {
    readonly messageId: MessageId;
    readonly targetWorkspaceId: WorkspaceId;
    readonly bodyRef: string;
  };
  readonly principal: Principal;
  readonly actor: PendingDomainEvent["actor"];
  readonly authority: VerifiedCommandAuthority;
}

/** Unified conversation formation kickoff: when `initialPrompt` is present and
 * legacy `initialWork` is omitted, dispatches the parent's initial directive
 * directly into the new Child Workspace's unified conversation stream with
 * `workspace:<parentWorkspaceId>` provenance. */
export const formationInitialPromptPlan = (args: {
  readonly snapshot: FormationProposalRecord;
  readonly ids: FormationIds;
  readonly projectId: ProjectId;
}): FormationInitialPromptPlan | null => {
  if (args.snapshot.proposal.initialWork !== undefined) {
    return null;
  }
  const initialPrompt = args.snapshot.proposal.initialPrompt;
  if (typeof initialPrompt !== "string" || initialPrompt.trim().length === 0) {
    return null;
  }
  const parentIdentity = `workspace:${String(args.snapshot.parentWorkspaceId)}`;
  const principal = parse(Principal)(parentIdentity);
  const actor = parse(Actor)(parentIdentity);
  const payload = {
    messageId: args.ids.initialPromptMessageId,
    targetWorkspaceId: args.ids.workspaceId,
    bodyRef: initialPrompt,
  };
  return {
    payload,
    principal,
    actor,
    authority: {
      _tag: "SubmitHumanMessageAuthority",
      submissionOrigin: "System",
      senderWorkspaceId: args.snapshot.parentWorkspaceId,
      principal,
      commandId: args.ids.initialPromptCommandId,
      semanticRequestFingerprint: semanticRequestFingerprint({
        commandType: "SubmitHumanMessage",
        projectId: args.projectId,
        actor,
        schemaVersion: "1",
        payload,
      }),
      projectId: args.projectId,
      targetWorkspaceId: args.ids.workspaceId,
      messageId: args.ids.initialPromptMessageId,
    },
  };
};

/** P6 `01` §4: deterministic depth computation — pure structure, no model.
 * `FirstLayer` means the proposer IS the root workspace (S1.4 step 4). */
export type FormationPath = "FirstLayer" | "DeepLayer";

export const formationPathOf = (parent: {
  readonly parentWorkspaceId: WorkspaceId | null;
}): FormationPath =>
  parent.parentWorkspaceId === null ? "FirstLayer" : "DeepLayer";

/** Structural validation for the model-supplied proposal payload (P3 `03`
 * leaves `spec: unknown`; P6 owns the shape). */
export const isChildWorkspaceProposal = (
  value: unknown,
): value is ChildWorkspaceProposal => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const addressKey = (address: unknown): string | null => {
    if (
      typeof address !== "object" ||
      address === null ||
      Array.isArray(address)
    )
      return null;
    const item = address as Record<string, unknown>;
    const hasOnly = (...keys: ReadonlyArray<string>) =>
      Object.keys(item).every((key) => keys.includes(key));
    switch (item._tag) {
      case "FileTree":
        return typeof item.path === "string" &&
          item.path.length > 0 &&
          item.path.length <= 4096 &&
          hasOnly("_tag", "path")
          ? `FileTree:${item.path}`
          : null;
      case "GitWorktree":
        return typeof item.path === "string" &&
          item.path.length > 0 &&
          item.path.length <= 4096 &&
          (item.repositoryRef === undefined ||
            (typeof item.repositoryRef === "string" &&
              item.repositoryRef.length <= 4096)) &&
          (item.branch === undefined ||
            (typeof item.branch === "string" && item.branch.length <= 4096)) &&
          hasOnly("_tag", "path", "repositoryRef", "branch")
          ? `GitWorktree:${item.path}:${String(item.repositoryRef ?? "")}:${String(item.branch ?? "")}`
          : null;
      case "DatabaseNamespace":
        return typeof item.namespace === "string" &&
          item.namespace.length > 0 &&
          item.namespace.length <= 4096 &&
          hasOnly("_tag", "namespace")
          ? `DatabaseNamespace:${item.namespace}`
          : null;
      case "ExternalResource":
        return typeof item.address === "string" &&
          item.address.length > 0 &&
          item.address.length <= 4096 &&
          hasOnly("_tag", "address")
          ? `ExternalResource:${item.address}`
          : null;
      default:
        return null;
    }
  };
  const validOwnershipDelegation = (() => {
    if (candidate.resourceOwnershipDelegation === undefined) return true;
    if (
      typeof candidate.resourceOwnershipDelegation !== "object" ||
      candidate.resourceOwnershipDelegation === null ||
      Array.isArray(candidate.resourceOwnershipDelegation)
    ) {
      return false;
    }
    const delegation = candidate.resourceOwnershipDelegation as Record<
      string,
      unknown
    >;
    if (
      Object.keys(delegation).some((key) => key !== "addresses") ||
      !Array.isArray(delegation.addresses) ||
      delegation.addresses.length === 0 ||
      delegation.addresses.length > 16
    ) {
      return false;
    }
    const delegationKeys = delegation.addresses.map(addressKey);
    return (
      delegationKeys.every((key) => key !== null) &&
      new Set(delegationKeys).size === delegationKeys.length
    );
  })();
  const validInitialWork = (() => {
    if (candidate.initialWork === undefined) {
      return true;
    }
    if (
      typeof candidate.initialWork !== "object" ||
      candidate.initialWork === null ||
      Array.isArray(candidate.initialWork)
    ) {
      return false;
    }
    const work = candidate.initialWork as Record<string, unknown>;
    const mission = work.verificationMission;
    if (
      typeof work.objective !== "string" ||
      work.objective.length === 0 ||
      typeof work.why !== "string" ||
      work.why.length === 0 ||
      !Array.isArray(work.constraints) ||
      work.constraints.some((constraint) => typeof constraint !== "string") ||
      typeof work.completionExpectation !== "string" ||
      work.completionExpectation.length === 0 ||
      typeof mission !== "object" ||
      mission === null ||
      Array.isArray(mission)
    ) {
      return false;
    }
    const missionRecord = mission as Record<string, unknown>;
    if (
      typeof missionRecord.goal !== "string" ||
      missionRecord.goal.length === 0 ||
      !Array.isArray(missionRecord.criteria) ||
      missionRecord.criteria.length === 0 ||
      !Array.isArray(missionRecord.riskRequirements) ||
      missionRecord.riskRequirements.some(
        (requirement) => typeof requirement !== "string",
      )
    ) {
      return false;
    }
    const criteria = missionRecord.criteria;
    return (
      criteria.every((criterion) => {
        if (
          typeof criterion !== "object" ||
          criterion === null ||
          Array.isArray(criterion)
        ) {
          return false;
        }
        const record = criterion as Record<string, unknown>;
        return (
          typeof record.criterionId === "string" &&
          record.criterionId.length > 0 &&
          typeof record.requirement === "string" &&
          record.requirement.length > 0 &&
          typeof record.required === "boolean"
        );
      }) &&
      criteria.some(
        (criterion) => (criterion as Record<string, unknown>).required === true,
      )
    );
  })();
  const validInitialPrompt =
    candidate.initialPrompt === undefined ||
    (typeof candidate.initialPrompt === "string" &&
      candidate.initialPrompt.trim().length > 0 &&
      candidate.initialPrompt.length <= 8192);
  const validResponsibilityScope = (() => {
    if (candidate.responsibilityScope === undefined) return true;
    if (
      typeof candidate.responsibilityScope !== "object" ||
      candidate.responsibilityScope === null ||
      Array.isArray(candidate.responsibilityScope)
    ) {
      return false;
    }
    const scope = candidate.responsibilityScope as Record<string, unknown>;
    if (
      Object.keys(scope).some((key) => key !== "allowedWriteGlobs") ||
      !Array.isArray(scope.allowedWriteGlobs) ||
      scope.allowedWriteGlobs.length === 0 ||
      scope.allowedWriteGlobs.length > 64
    ) {
      return false;
    }
    return scope.allowedWriteGlobs.every(
      (glob) =>
        typeof glob === "string" &&
        glob.trim().length > 0 &&
        glob.length <= 512,
    );
  })();
  const validFormationDepthHint =
    candidate.formationDepthHint === undefined ||
    candidate.formationDepthHint === "Single" ||
    candidate.formationDepthHint === "Recursive";
  const validPlannedSubdivisions =
    candidate.plannedSubdivisions === undefined ||
    (Array.isArray(candidate.plannedSubdivisions) &&
      candidate.plannedSubdivisions.length <= 12 &&
      candidate.plannedSubdivisions.every(
        (item) =>
          typeof item === "string" &&
          item.trim().length > 0 &&
          item.length <= 200,
      ));
  return (
    typeof candidate.name === "string" &&
    candidate.name.length > 0 &&
    typeof candidate.rationale === "string" &&
    typeof candidate.responsibilityDraft === "object" &&
    candidate.responsibilityDraft !== null &&
    typeof candidate.resourceBoundaryDraft === "object" &&
    candidate.resourceBoundaryDraft !== null &&
    validInitialPrompt &&
    validInitialWork &&
    validOwnershipDelegation &&
    validResponsibilityScope &&
    validFormationDepthHint &&
    validPlannedSubdivisions
  );
};

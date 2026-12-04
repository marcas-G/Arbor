import {
  type CommandSubmissionContext,
  executionEpisode,
  type ProjectId,
  type Work,
  type Workspace,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  AssignWorkApprovalCommandEvidence,
  AssignWorkCommandEvidence,
  AssignWorkInboxChildEvidence,
  AssignWorkTargetBinding,
  ControlApprovalStoreService,
  ExecutionRepositoryService,
} from "@arbor/ports";
import { sha256Hex } from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr } from "../command-result.js";
import type { GatewayEnvelope } from "../gateway.js";
import { isHumanOriginatedPrincipal } from "../human-intervention.js";
import type {
  AssignWorkDependencies,
  AssignWorkPayload,
} from "./assign-work.js";

const denied = (reason: string) =>
  commandErr({ _tag: "AuthorityDenied" as const, reason });

type ActionApprovalAuthority = Extract<
  NonNullable<AssignWorkApprovalCommandEvidence["authority"]>,
  { readonly _tag: "ActionApproval" }
>;

export const verifyCurrentWorkspaceApprovalEvidence = (
  dependencies: AssignWorkDependencies,
  envelope: GatewayEnvelope<AssignWorkPayload>,
  context: CommandSubmissionContext,
  currentWorkspace: Workspace,
  approvalEvidence: AssignWorkApprovalCommandEvidence,
) =>
  Effect.gen(function* () {
    const payload = envelope.payload;
    if (
      context._tag !== "ExecutionOrigin" ||
      dependencies.executions === undefined ||
      dependencies.approvals === undefined ||
      dependencies.clock === undefined ||
      approvalEvidence.commandId !== envelope.commandId ||
      approvalEvidence.projectId !== envelope.projectId ||
      approvalEvidence.executionId !== context.executionId ||
      approvalEvidence.workspaceId !== currentWorkspace.workspaceId ||
      approvalEvidence.action._tag !== "AssignWork" ||
      (approvalEvidence.action.targetWorkspaceRef !== undefined &&
        approvalEvidence.action.targetWorkspaceRef !== "current") ||
      (approvalEvidence.action.targetWorkspaceId !== undefined &&
        approvalEvidence.action.targetWorkspaceId !== payload.workspaceId) ||
      approvalEvidence.action.objective !== payload.objective ||
      approvalEvidence.action.why !== payload.why ||
      JSON.stringify(approvalEvidence.action.constraints) !==
        JSON.stringify(payload.constraints) ||
      approvalEvidence.action.completionExpectation !==
        payload.completionExpectation ||
      JSON.stringify(approvalEvidence.action.verificationMission) !==
        JSON.stringify(payload.verificationMission) ||
      approvalEvidence.action.reason !== payload.provenance.reason ||
      approvalEvidence.authority.actionDigest !==
        sha256Hex(
          JSON.stringify({
            stableActionId: "core.control.assign-work",
            action: approvalEvidence.action,
          }),
        )
    ) {
      return {
        ok: false as const,
        error: denied(
          "current-Workspace AssignWork approval evidence is incomplete or mismatched",
        ),
      };
    }
    const execution = yield* dependencies.executions.findById(
      approvalEvidence.executionId,
    );
    const authority = approvalEvidence.authority;
    const approval = yield* dependencies.approvals.findById(
      authority.approvalId,
    );
    const approvalCheckedAt = yield* dependencies.clock.now();
    if (
      Option.isNone(execution) ||
      execution.value.projectId !== envelope.projectId ||
      execution.value.workspaceId !== currentWorkspace.workspaceId ||
      Option.isNone(approval) ||
      approval.value.state !== "Approved" ||
      approval.value.bindingProven !== true ||
      approval.value.revision !== authority.approvalRevision ||
      approval.value.projectId !== authority.projectId ||
      approval.value.workspaceId !== authority.workspaceId ||
      approval.value.executionId !== authority.executionId ||
      authority.projectId !== envelope.projectId ||
      authority.workspaceId !== currentWorkspace.workspaceId ||
      authority.executionId !== approvalEvidence.executionId ||
      authority.stableActionId !== "core.control.assign-work" ||
      approval.value.stableActionId !== authority.stableActionId ||
      approval.value.actionDigest !== authority.actionDigest ||
      approval.value.targetRef !== currentWorkspace.workspaceId ||
      authority.targetRef !== currentWorkspace.workspaceId ||
      approval.value.controlBasisDigest !== authority.controlBasisDigest ||
      approval.value.expiresAt !== authority.expiresAt ||
      Date.parse(approvalCheckedAt) >= Date.parse(authority.expiresAt)
    ) {
      return {
        ok: false as const,
        error: denied(
          "current-Workspace AssignWork ActionApproval changed before Command commit",
        ),
      };
    }
    return {
      ok: true as const,
      approvalAuthority: authority as ActionApprovalAuthority,
      approvalCheckedAt,
    };
  });

type ParentChildAuthorityEvidenceScope = Pick<
  AssignWorkCommandEvidence,
  "parentWorkspaceId" | "targetWorkspaceRef" | "executionId"
>;

const verifyPermissionGrantAuthority = (
  dependencies: AssignWorkDependencies,
  envelope: GatewayEnvelope<AssignWorkPayload>,
  evidence: ParentChildAuthorityEvidenceScope,
  authority: Extract<
    AssignWorkCommandEvidence["authority"],
    { readonly _tag: "PermissionGrant" }
  >,
) =>
  Effect.gen(function* () {
    if (dependencies.grants === undefined || dependencies.clock === undefined) {
      return {
        ok: false as const,
        error: denied(
          "AssignWork PermissionGrant changed before Command commit",
        ),
      };
    }
    const grant = yield* dependencies.grants.findById(
      authority.permissionGrantId,
    );
    // The handler runs inside the Gateway transaction. Sample only after
    // the authority read so repository latency cannot cross expiry.
    const authorityCheckedAt = yield* dependencies.clock.now();
    const grantMatches =
      Option.isSome(grant) &&
      grant.value.state === "Active" &&
      grant.value.revision === authority.permissionGrantRevision &&
      authority.projectId === envelope.projectId &&
      authority.targetRef === evidence.targetWorkspaceRef &&
      authority.capability === "core.control.assign-work" &&
      grant.value.capability === authority.capability &&
      grant.value.target === authority.targetRef &&
      grant.value.validFrom === authority.validFrom &&
      (grant.value.expiresAt ?? null) === authority.expiresAt &&
      Date.parse(authority.validFrom) <= Date.parse(authorityCheckedAt) &&
      (authority.expiresAt === null ||
        Date.parse(authorityCheckedAt) < Date.parse(authority.expiresAt)) &&
      ((authority.subjectKind === "WorkspaceAgent" &&
        grant.value.subject?._tag === "WorkspaceAgent" &&
        grant.value.subject.workspaceId === authority.subjectRef &&
        authority.subjectRef === evidence.parentWorkspaceId) ||
        (authority.subjectKind === "Execution" &&
          grant.value.subject?._tag === "Execution" &&
          grant.value.subject.executionId === authority.subjectRef &&
          authority.subjectRef === evidence.executionId));
    if (!grantMatches) {
      return {
        ok: false as const,
        error: denied(
          "AssignWork PermissionGrant changed before Command commit",
        ),
      };
    }
    return { ok: true as const, authorityCheckedAt };
  });

const verifyActionApprovalAuthority = (
  dependencies: AssignWorkDependencies,
  envelope: GatewayEnvelope<AssignWorkPayload>,
  evidence: ParentChildAuthorityEvidenceScope,
  authority: ActionApprovalAuthority,
) =>
  Effect.gen(function* () {
    if (
      dependencies.approvals === undefined ||
      dependencies.clock === undefined
    ) {
      return {
        ok: false as const,
        error: denied(
          "AssignWork ActionApproval changed before Command commit",
        ),
      };
    }
    const approval = yield* dependencies.approvals.findById(
      authority.approvalId,
    );
    const authorityCheckedAt = yield* dependencies.clock.now();
    if (
      Option.isNone(approval) ||
      approval.value.state !== "Approved" ||
      approval.value.bindingProven !== true ||
      approval.value.revision !== authority.approvalRevision ||
      approval.value.projectId !== authority.projectId ||
      approval.value.workspaceId !== authority.workspaceId ||
      approval.value.executionId !== authority.executionId ||
      authority.projectId !== envelope.projectId ||
      authority.workspaceId !== evidence.parentWorkspaceId ||
      authority.executionId !== evidence.executionId ||
      approval.value.stableActionId !== authority.stableActionId ||
      authority.stableActionId !== "core.control.assign-work" ||
      approval.value.actionDigest !== authority.actionDigest ||
      approval.value.targetRef !== evidence.targetWorkspaceRef ||
      authority.targetRef !== evidence.targetWorkspaceRef ||
      approval.value.controlBasisDigest !== authority.controlBasisDigest ||
      approval.value.expiresAt !== authority.expiresAt ||
      Date.parse(authorityCheckedAt) >= Date.parse(authority.expiresAt)
    ) {
      return {
        ok: false as const,
        error: denied(
          "AssignWork ActionApproval changed before Command commit",
        ),
      };
    }
    return { ok: true as const, authorityCheckedAt };
  });

export const verifyParentAssignWorkEvidence = (
  dependencies: AssignWorkDependencies,
  envelope: GatewayEnvelope<AssignWorkPayload>,
  context: CommandSubmissionContext,
  currentWorkspace: Workspace,
  evidence: AssignWorkCommandEvidence,
) =>
  Effect.gen(function* () {
    const payload = envelope.payload;
    if (
      context._tag !== "ExecutionOrigin" ||
      dependencies.executions === undefined ||
      dependencies.bindings === undefined ||
      dependencies.grants === undefined ||
      dependencies.approvals === undefined ||
      evidence.commandId !== envelope.commandId ||
      evidence.projectId !== envelope.projectId ||
      evidence.executionId !== context.executionId ||
      evidence.target.targetWorkspaceId !== payload.workspaceId ||
      evidence.action._tag !== "AssignWork" ||
      evidence.action.targetWorkspaceRef !== evidence.targetWorkspaceRef ||
      evidence.action.objective !== payload.objective ||
      evidence.action.why !== payload.why ||
      JSON.stringify(evidence.action.constraints) !==
        JSON.stringify(payload.constraints) ||
      evidence.action.completionExpectation !== payload.completionExpectation ||
      JSON.stringify(evidence.action.verificationMission) !==
        JSON.stringify(payload.verificationMission) ||
      evidence.action.reason !== payload.provenance.reason ||
      evidence.parentWorkId !== payload.provenance.predecessorWorkId ||
      payload.provenance.predecessorWorkId === null
    ) {
      return {
        ok: false as const,
        error: denied(
          "AssignWork trusted target evidence is incomplete or mismatched",
        ),
      };
    }
    const targetResolution = evidence.target;
    const execution = yield* dependencies.executions.findById(
      evidence.executionId,
    );
    const parentResult = yield* dependencies.workspaces.findById(
      evidence.parentWorkspaceId,
    );
    const parentWorkId = payload.provenance.predecessorWorkId;
    if (
      Option.isNone(parentResult) ||
      Option.isNone(execution) ||
      execution.value.projectId !== envelope.projectId ||
      execution.value.workspaceId !== evidence.parentWorkspaceId ||
      parentResult.value.lifecycle !== "Active" ||
      parentResult.value.projectId !== envelope.projectId ||
      parentResult.value.currentWorkId !== parentWorkId ||
      parentWorkId === null ||
      payload.workspaceId !== targetResolution.targetWorkspaceId ||
      currentWorkspace.parentWorkspaceId !== evidence.parentWorkspaceId ||
      targetResolution.projectId !== envelope.projectId ||
      targetResolution.refEncodingVersion !== 1 ||
      targetResolution.targetWorkspaceRevision !==
        payload.expectedWorkspaceRevision
    ) {
      return {
        ok: false as const,
        error: denied(
          "AssignWork target resolution no longer matches current Parent placement",
        ),
      };
    }
    const parentWorkResult = yield* dependencies.works.findById(parentWorkId);
    if (
      Option.isNone(parentWorkResult) ||
      parentWorkResult.value.projectId !== envelope.projectId ||
      parentWorkResult.value.workspaceId !== evidence.parentWorkspaceId
    ) {
      return {
        ok: false as const,
        error: denied("AssignWork Parent Work binding is unavailable"),
      };
    }
    if (dependencies.clock === undefined) {
      return {
        ok: false as const,
        error: denied("AssignWork commit-time Clock service is unavailable"),
      };
    }
    const authority = evidence.authority;
    if (
      authority.actionDigest !==
      sha256Hex(
        JSON.stringify({
          stableActionId: "core.control.assign-work",
          action: evidence.action,
        }),
      )
    ) {
      return {
        ok: false as const,
        error: denied(
          "AssignWork action digest does not match its trusted payload",
        ),
      };
    }
    const authResult =
      authority._tag === "PermissionGrant"
        ? yield* verifyPermissionGrantAuthority(
            dependencies,
            envelope,
            evidence,
            authority,
          )
        : yield* verifyActionApprovalAuthority(
            dependencies,
            envelope,
            evidence,
            authority,
          );
    if (!authResult.ok) return authResult;
    const binding: AssignWorkTargetBinding = {
      schemaVersion: 1,
      commandId: envelope.commandId,
      projectId: envelope.projectId,
      executionId: evidence.executionId,
      providerTurnId: evidence.providerTurnId,
      logicalActionId: evidence.logicalActionId,
      callRef: evidence.callRef,
      parentWorkspaceId: evidence.parentWorkspaceId,
      parentWorkId,
      parentWorkRevisionAtCommand: Number(
        (parentWorkResult.value as Work).revision,
      ),
      targetWorkspaceRef: evidence.targetWorkspaceRef,
      targetRefEncodingVersion: targetResolution.refEncodingVersion,
      parentWorkspaceRevisionAtCommand: Number(parentResult.value.revision),
      targetWorkspaceRevisionAtResolution:
        targetResolution.targetWorkspaceRevision,
      targetWorkspaceId: payload.workspaceId,
      targetLifecycleAtCommit: "Active",
      workId: payload.workId,
      predecessorWorkId: parentWorkId,
      workProvenanceJson: JSON.stringify(payload.provenance),
      authority,
      authorityCheckedAt: authResult.authorityCheckedAt,
    };
    return { ok: true as const, binding };
  });

export const verifyInboxChildAssignWorkEvidence = (
  dependencies: AssignWorkDependencies,
  envelope: GatewayEnvelope<AssignWorkPayload>,
  context: CommandSubmissionContext,
  currentWorkspace: Workspace,
  evidence: AssignWorkInboxChildEvidence,
) =>
  Effect.gen(function* () {
    const payload = envelope.payload;
    if (
      context._tag !== "ExecutionOrigin" ||
      dependencies.executions === undefined ||
      dependencies.grants === undefined ||
      dependencies.approvals === undefined ||
      dependencies.clock === undefined ||
      evidence.commandId !== envelope.commandId ||
      evidence.projectId !== envelope.projectId ||
      evidence.executionId !== context.executionId ||
      evidence.target.targetWorkspaceId !== payload.workspaceId ||
      evidence.action._tag !== "AssignWork" ||
      evidence.action.targetWorkspaceRef !== evidence.targetWorkspaceRef ||
      evidence.action.objective !== payload.objective ||
      evidence.action.why !== payload.why ||
      JSON.stringify(evidence.action.constraints) !==
        JSON.stringify(payload.constraints) ||
      evidence.action.completionExpectation !== payload.completionExpectation ||
      JSON.stringify(evidence.action.verificationMission) !==
        JSON.stringify(payload.verificationMission) ||
      evidence.action.reason !== payload.provenance.reason ||
      payload.provenance.predecessorWorkId !== null
    ) {
      return {
        ok: false as const,
        error: denied(
          "Parent non-Work direct-child AssignWork evidence is incomplete or mismatched",
        ),
      };
    }
    const targetResolution = evidence.target;
    const execution = yield* dependencies.executions.findById(
      evidence.executionId,
    );
    const parentResult = yield* dependencies.workspaces.findById(
      evidence.parentWorkspaceId,
    );
    const episode = Option.isSome(execution)
      ? executionEpisode(execution.value)
      : undefined;
    const episodeKeyMatches =
      (episode?._tag === "InboxEpisode" &&
        episode.entryKey === evidence.inboxEntryKey) ||
      (episode?._tag === "ConversationResponseEpisode" &&
        `conv:${episode.messageId}` === evidence.inboxEntryKey);
    if (
      Option.isNone(parentResult) ||
      Option.isNone(execution) ||
      execution.value.projectId !== envelope.projectId ||
      execution.value.workspaceId !== evidence.parentWorkspaceId ||
      execution.value.state.status !== "Active" ||
      !episodeKeyMatches ||
      parentResult.value.lifecycle !== "Active" ||
      parentResult.value.projectId !== envelope.projectId ||
      payload.workspaceId !== targetResolution.targetWorkspaceId ||
      currentWorkspace.parentWorkspaceId !== evidence.parentWorkspaceId ||
      targetResolution.projectId !== envelope.projectId ||
      targetResolution.refEncodingVersion !== 1 ||
      targetResolution.targetWorkspaceRevision !==
        payload.expectedWorkspaceRevision
    ) {
      return {
        ok: false as const,
        error: denied(
          "Parent non-Work direct-child AssignWork target or execution no longer matches",
        ),
      };
    }
    const authority = evidence.authority;
    if (
      authority.actionDigest !==
      sha256Hex(
        JSON.stringify({
          stableActionId: "core.control.assign-work",
          action: evidence.action,
        }),
      )
    ) {
      return {
        ok: false as const,
        error: denied(
          "AssignWork action digest does not match its trusted payload",
        ),
      };
    }
    const authResult =
      authority._tag === "PermissionGrant"
        ? yield* verifyPermissionGrantAuthority(
            dependencies,
            envelope,
            evidence,
            authority,
          )
        : yield* verifyActionApprovalAuthority(
            dependencies,
            envelope,
            evidence,
            authority,
          );
    if (!authResult.ok) return authResult;
    return {
      ok: true as const,
      authority,
      authorityCheckedAt: authResult.authorityCheckedAt,
    };
  });

export const consumeAssignWorkApproval = (
  approvals: Pick<ControlApprovalStoreService, "consumeApproved"> | undefined,
  authority: ActionApprovalAuthority,
  consumedAt: string | undefined,
  consumedBy: GatewayEnvelope<AssignWorkPayload>["commandId"],
  unavailableReason: string,
  notConsumableReason: string,
) =>
  Effect.gen(function* () {
    if (approvals === undefined || consumedAt === undefined) {
      return { ok: false as const, error: denied(unavailableReason) };
    }
    const consumed = yield* approvals.consumeApproved({
      approvalId: authority.approvalId,
      expectedRevision: authority.approvalRevision,
      actionDigest: authority.actionDigest,
      controlBasisDigest: authority.controlBasisDigest,
      consumedAt,
      consumedBy,
    });
    if (consumed === undefined || Option.isNone(consumed)) {
      return { ok: false as const, error: denied(notConsumableReason) };
    }
    return { ok: true as const };
  });

const resolveWorkspaceIsolationTreePath = (ws: Workspace): string | null => {
  if (ws.isolationRoot?._tag === "ProjectRootDirect") {
    return ws.isolationRoot.hostRealPath;
  }
  if (ws.isolationRoot?._tag === "IsolatedGitWorktree") {
    return ws.isolationRoot.worktreePath;
  }
  if (ws.isolationRoot?._tag === "IsolatedSnapshotCopy") {
    return ws.isolationRoot.copyPath;
  }
  const addresses = Array.isArray(ws.resourceBoundary?.addresses)
    ? ws.resourceBoundary.addresses
    : [];
  const addr = addresses.find(
    (entry) => entry._tag === "FileTree" || entry._tag === "GitWorktree",
  );
  return addr?.path ?? null;
};

/** Synchronize an isolated Child Workspace's baseline/tree with its direct
 * Parent Workspace so upstream integrations are visible before child Work or
 * Parent Guidance resumes. */
export const syncChildBaselineFromParent = (
  workspaces: Pick<AssignWorkDependencies["workspaces"], "findById">,
  isolationSynchronizer:
    | {
        readonly syncFromParent: (input: {
          readonly workspaceId: Workspace["workspaceId"];
          readonly parentRootPath: string;
          readonly childTreePath: string;
        }) => Effect.Effect<void>;
      }
    | undefined,
  childWorkspace: Workspace,
) =>
  Effect.gen(function* () {
    if (
      isolationSynchronizer === undefined ||
      childWorkspace.parentWorkspaceId === null
    ) {
      return;
    }
    const parentOpt = yield* workspaces.findById(
      childWorkspace.parentWorkspaceId,
    );
    if (Option.isNone(parentOpt)) return;
    const parentRootPath = resolveWorkspaceIsolationTreePath(parentOpt.value);
    const childTreePath = resolveWorkspaceIsolationTreePath(childWorkspace);
    if (parentRootPath !== null && childTreePath !== null) {
      yield* isolationSynchronizer.syncFromParent({
        workspaceId: childWorkspace.workspaceId,
        parentRootPath,
        childTreePath,
      });
    }
  });

/** Authorize a ParentWorkspace-provenance command (`SteerWork`, `CancelWork`),
 * supporting Human principals, explicit `workspace:<parentId>` principals, and
 * fenced `ExecutionOrigin` submissions whose active execution owns `parentId`. */
export const authorizeParentWorkspaceOrigin = (input: {
  readonly commandLabel: string;
  readonly projectId: ProjectId;
  readonly targetWorkspaceId: WorkspaceId;
  readonly parentId: WorkspaceId;
  readonly context: CommandSubmissionContext;
  readonly targetWorkspace?: Workspace;
  readonly workspaces?: Pick<AssignWorkDependencies["workspaces"], "findById">;
  readonly executions?: Pick<ExecutionRepositoryService, "findById">;
}) =>
  Effect.gen(function* () {
    if (input.parentId === input.targetWorkspaceId) {
      return denied(
        `${input.commandLabel} ParentWorkspace cannot target the same workspace`,
      );
    }
    if (input.context._tag === "ExecutionOrigin") {
      if (input.executions !== undefined) {
        const execOpt = yield* input.executions.findById(
          input.context.executionId,
        );
        if (
          Option.isNone(execOpt) ||
          execOpt.value.projectId !== input.projectId ||
          execOpt.value.workspaceId !== input.parentId ||
          execOpt.value.state.status !== "Active"
        ) {
          return denied(
            `${input.commandLabel} ParentWorkspace ExecutionOrigin does not own parent workspace`,
          );
        }
      }
    } else {
      const isHumanPrincipal = isHumanOriginatedPrincipal(
        input.context.principal,
      );
      const expectedParentPrincipal = `workspace:${input.parentId}`;
      if (
        !isHumanPrincipal &&
        input.context.principal !== expectedParentPrincipal
      ) {
        return denied(
          `${input.commandLabel} ParentWorkspace requires parent workspace or human principal`,
        );
      }
    }
    if (input.targetWorkspace !== undefined) {
      if (input.targetWorkspace.parentWorkspaceId !== input.parentId) {
        return denied(
          `${input.commandLabel} ParentWorkspace must match the target workspace's direct parent`,
        );
      }
    } else if (input.workspaces !== undefined) {
      const targetWs = yield* input.workspaces.findById(
        input.targetWorkspaceId,
      );
      if (
        Option.isNone(targetWs) ||
        targetWs.value.parentWorkspaceId !== input.parentId
      ) {
        return denied(
          `${input.commandLabel} ParentWorkspace must match the target workspace's direct parent`,
        );
      }
    }
    return null;
  });

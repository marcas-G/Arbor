import {
  assignWork,
  type Revision,
  type VerificationMission,
  type WorkId,
  type WorkRevision,
  type Workspace,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  AssignWorkApprovalCommandEvidence,
  AssignWorkTargetBinding,
  AssignWorkTargetBindingRepositoryService,
  ClockService,
  ControlApprovalStoreService,
  ExecutionRepositoryService,
  PendingDomainEvent,
  PermissionGrantRepositoryService,
  ProjectRepositoryService,
  WorkContractRevisionRepositoryService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import { type CommandHandler, withPostCommitEffect } from "../gateway.js";
import {
  consumeAssignWorkApproval,
  verifyCurrentWorkspaceApprovalEvidence,
  verifyInboxChildAssignWorkEvidence,
  verifyParentAssignWorkEvidence,
} from "./assign-work-helpers.js";

export interface AssignWorkPayload {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly expectedWorkspaceRevision: Revision;
  readonly objective: string;
  readonly why: string;
  readonly constraints: ReadonlyArray<string>;
  readonly completionExpectation: string;
  readonly verificationMission: VerificationMission;
  readonly provenance: {
    readonly predecessorWorkId: WorkId | null;
    readonly reason: string;
  };
  readonly revision: WorkRevision;
}

export interface AssignWorkResult {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly lifecycle: "Open";
  readonly revision: WorkRevision;
}

export interface ChildWorkspaceBaselineSynchronizer {
  readonly syncFromParent: (input: {
    readonly workspaceId: WorkspaceId;
    readonly parentRootPath: string;
    readonly childTreePath: string;
  }) => Effect.Effect<void>;
}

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

export interface AssignWorkDependencies {
  readonly clock?: Pick<ClockService, "now">;
  readonly projects: ProjectRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly works: WorkRepositoryService;
  /** Production composition supplies P52-backed revision history. */
  readonly revisions?: Pick<WorkContractRevisionRepositoryService, "append">;
  readonly executions?: Pick<ExecutionRepositoryService, "findById">;
  readonly bindings?: Pick<AssignWorkTargetBindingRepositoryService, "insert">;
  readonly grants?: Pick<PermissionGrantRepositoryService, "findById">;
  readonly approvals?: Pick<
    ControlApprovalStoreService,
    "findById" | "consumeApproved"
  >;
  readonly isolationSynchronizer?: ChildWorkspaceBaselineSynchronizer;
}

export const makeAssignWorkHandler = (
  dependencies: AssignWorkDependencies,
): CommandHandler<AssignWorkPayload, AssignWorkResult> => ({
  commandType: "AssignWork",
  schemaVersion: "1",
  authority: {
    tag: "AssignWorkAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "AssignWorkAuthority" &&
      authority.targetWorkspaceId === payload.workspaceId,
  },
  stopAdmission: { _tag: "Unclassified" },
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const evidence = envelope.assignWorkEvidence;
      const workspace = yield* dependencies.workspaces.findById(
        payload.workspaceId,
      );
      if (Option.isNone(workspace)) {
        return commandErr({
          _tag: "WorkspaceNotFound",
          workspaceId: payload.workspaceId,
        });
      }
      const currentWorkspace = workspace.value;
      if (currentWorkspace.projectId !== envelope.projectId) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "workspace belongs to another project",
        });
      }

      const project = yield* dependencies.projects.findById(envelope.projectId);
      if (Option.isSome(project) && project.value.lifecycle !== "Open") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Project",
          lifecycle: project.value.lifecycle,
        });
      }
      if (currentWorkspace.lifecycle !== "Active") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Workspace",
          lifecycle: currentWorkspace.lifecycle,
        });
      }
      if (currentWorkspace.revision !== payload.expectedWorkspaceRevision) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.expectedWorkspaceRevision,
          actual: currentWorkspace.revision,
        });
      }

      const approvalEvidence = envelope.assignWorkApprovalEvidence;
      let approvalAuthority:
        | Extract<
            NonNullable<AssignWorkApprovalCommandEvidence["authority"]>,
            { readonly _tag: "ActionApproval" }
          >
        | undefined;
      let approvalCheckedAt: string | undefined;
      if (approvalEvidence !== undefined) {
        const verified = yield* verifyCurrentWorkspaceApprovalEvidence(
          dependencies,
          envelope,
          context,
          currentWorkspace,
          approvalEvidence,
        );
        if (!verified.ok) return verified.error;
        approvalAuthority = verified.approvalAuthority;
        approvalCheckedAt = verified.approvalCheckedAt;
      }

      let binding: AssignWorkTargetBinding | undefined;
      if (evidence !== undefined) {
        const verified = yield* verifyParentAssignWorkEvidence(
          dependencies,
          envelope,
          context,
          currentWorkspace,
          evidence,
        );
        if (!verified.ok) return verified.error;
        binding = verified.binding;
      }

      const inboxChildEvidence = envelope.assignWorkInboxChildEvidence;
      let inboxChildApprovalAuthority:
        | Extract<
            NonNullable<AssignWorkApprovalCommandEvidence["authority"]>,
            { readonly _tag: "ActionApproval" }
          >
        | undefined;
      let inboxChildCheckedAt: string | undefined;
      if (inboxChildEvidence !== undefined) {
        const verified = yield* verifyInboxChildAssignWorkEvidence(
          dependencies,
          envelope,
          context,
          currentWorkspace,
          inboxChildEvidence,
        );
        if (!verified.ok) return verified.error;
        if (verified.authority._tag === "ActionApproval") {
          inboxChildApprovalAuthority = verified.authority;
          inboxChildCheckedAt = verified.authorityCheckedAt;
        }
      }

      const assigned = assignWork({
        workId: payload.workId,
        projectId: envelope.projectId,
        workspaceId: payload.workspaceId,
        objective: payload.objective,
        why: payload.why,
        constraints: payload.constraints,
        completionExpectation: payload.completionExpectation,
        verificationMission: payload.verificationMission,
        provenance: payload.provenance,
        revision: payload.revision,
        authorized: true,
        workspaceAcceptsWork: true,
      });
      if (!assigned.ok) {
        return commandErr(assigned.error);
      }
      if (binding?.authority._tag === "ActionApproval") {
        const consumed = yield* consumeAssignWorkApproval(
          dependencies.approvals,
          binding.authority,
          binding.authorityCheckedAt,
          envelope.commandId,
          "AssignWork ActionApproval store is unavailable",
          "AssignWork ActionApproval was no longer consumable",
        );
        if (!consumed.ok) return consumed.error;
      }
      if (approvalAuthority !== undefined) {
        const consumed = yield* consumeAssignWorkApproval(
          dependencies.approvals,
          approvalAuthority,
          approvalCheckedAt,
          envelope.commandId,
          "current-Workspace AssignWork ActionApproval store is unavailable",
          "current-Workspace AssignWork ActionApproval was no longer consumable",
        );
        if (!consumed.ok) return consumed.error;
      }
      if (inboxChildApprovalAuthority !== undefined) {
        const consumed = yield* consumeAssignWorkApproval(
          dependencies.approvals,
          inboxChildApprovalAuthority,
          inboxChildCheckedAt,
          envelope.commandId,
          "Parent non-Work direct-child AssignWork ActionApproval store is unavailable",
          "Parent non-Work direct-child AssignWork ActionApproval was no longer consumable",
        );
        if (!consumed.ok) return consumed.error;
      }
      let pendingBaselineSync:
        | {
            readonly workspaceId: WorkspaceId;
            readonly parentRootPath: string;
            readonly childTreePath: string;
          }
        | undefined;
      if (
        dependencies.isolationSynchronizer !== undefined &&
        currentWorkspace.parentWorkspaceId !== null
      ) {
        const parentOpt = yield* dependencies.workspaces.findById(
          currentWorkspace.parentWorkspaceId,
        );
        if (Option.isSome(parentOpt)) {
          const parentRootPath = resolveWorkspaceIsolationTreePath(
            parentOpt.value,
          );
          const childTreePath =
            resolveWorkspaceIsolationTreePath(currentWorkspace);
          if (parentRootPath !== null && childTreePath !== null) {
            pendingBaselineSync = {
              workspaceId: currentWorkspace.workspaceId,
              parentRootPath,
              childTreePath,
            };
          }
        }
      }

      yield* dependencies.works.create(assigned.value);
      if (dependencies.revisions !== undefined) {
        yield* dependencies.revisions.append({
          workId: assigned.value.workId,
          workRevision: assigned.value.revision,
          contract: {
            objective: assigned.value.objective,
            why: assigned.value.why,
            constraints: assigned.value.constraints,
            completionExpectation: assigned.value.completionExpectation,
            verificationMission: assigned.value.verificationMission,
          },
          kind: "Initial",
          sourceCommandId: envelope.commandId,
          actor: envelope.actor,
          provenance: assigned.value.provenance,
          recordedAt: envelope.issuedAt,
        });
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "WorkAssigned",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.workspaceId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workId: payload.workId,
            workspaceId: payload.workspaceId,
            projectId: envelope.projectId,
            objective: payload.objective,
          },
        },
      ];

      const outcome = {
        result: {
          workId: payload.workId,
          workspaceId: payload.workspaceId,
          lifecycle: "Open" as const,
          revision: payload.revision,
        },
        events,
        ...(binding === undefined
          ? {}
          : dependencies.bindings === undefined
            ? {}
            : { afterReceipt: dependencies.bindings.insert(binding) }),
      };
      if (
        pendingBaselineSync !== undefined &&
        dependencies.isolationSynchronizer !== undefined
      ) {
        const synchronizer = dependencies.isolationSynchronizer;
        const syncInput = pendingBaselineSync;
        withPostCommitEffect(outcome, synchronizer.syncFromParent(syncInput));
      }
      return commandOk(outcome);
    }),
});

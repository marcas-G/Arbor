import {
  type IncomingDependencyFact,
  incrementOrdinal,
  type ProjectId,
  Revision,
  retireWorkspace,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  DependencyRepositoryService,
  ExecutionRepositoryService,
  PendingDomainEvent,
  ResourceOwnershipRepositoryService,
  WorkRepositoryService,
  WorkspaceLongTermMemoryPortService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import { type CommandHandler, withPostCommitEffect } from "../gateway.js";
import type { WorkspaceIsolationCleaner } from "./create-child-workspace-helpers.js";

// --- RetireChildWorkspace (v2.0 domains/01 §3.3) ----------------------------

export interface RetireChildWorkspacePayload {
  readonly workspaceId: WorkspaceId;
  readonly expectedRevision: Revision;
}

export interface RetireChildWorkspaceResult {
  readonly workspaceId: WorkspaceId;
  readonly parentWorkspaceId: WorkspaceId;
  readonly lifecycle: "Retired";
  readonly revision: Revision;
  readonly isolationCleaned: boolean;
}

export interface RetireChildWorkspaceDependencies {
  readonly workspaces: Pick<
    WorkspaceRepositoryService,
    "findById" | "retireIfRevision" | "hasOpenWork" | "countActiveChildren"
  >;
  readonly executions?: Pick<
    ExecutionRepositoryService,
    "findActiveMainByWorkspace"
  >;
  readonly dependencies?: Pick<
    DependencyRepositoryService,
    "listUnsatisfiedByProject"
  >;
  readonly works?: Pick<WorkRepositoryService, "findById">;
  readonly resourceOwnership?: Pick<
    ResourceOwnershipRepositoryService,
    "listActiveByWorkspace"
  >;
  readonly dataDir?: string;
  readonly isolationCleaner?: WorkspaceIsolationCleaner;
  readonly longTermMemory?: Pick<
    WorkspaceLongTermMemoryPortService,
    "archiveWorkspace"
  >;
}

const collectIncomingDependencies = (
  projectId: ProjectId,
  dependencyRepo: RetireChildWorkspaceDependencies["dependencies"],
  workRepo: RetireChildWorkspaceDependencies["works"],
) =>
  Effect.gen(function* () {
    const incomingDependencies: IncomingDependencyFact[] = [];
    if (dependencyRepo === undefined) {
      return incomingDependencies;
    }
    const unsatisfied =
      yield* dependencyRepo.listUnsatisfiedByProject(projectId);
    for (const dep of unsatisfied) {
      let producerWorkWorkspaceId: WorkspaceId | null = null;
      if (dep.producerBinding._tag === "WorkBound" && workRepo !== undefined) {
        const producerWork = yield* workRepo.findById(
          dep.producerBinding.workId,
        );
        if (Option.isSome(producerWork)) {
          producerWorkWorkspaceId = producerWork.value.workspaceId;
        }
      }
      incomingDependencies.push({
        producerBinding: dep.producerBinding,
        producerWorkWorkspaceId,
        unresolved: true,
        resolvedOrReplacedInSameGovernanceChange: false,
      });
    }
    return incomingDependencies;
  });

export const makeRetireChildWorkspaceHandler = (
  dependencies: RetireChildWorkspaceDependencies,
): CommandHandler<RetireChildWorkspacePayload, RetireChildWorkspaceResult> => ({
  commandType: "RetireChildWorkspace",
  schemaVersion: "1",
  authority: {
    tag: "RetireWorktreeAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "RetireWorktreeAuthority" &&
      authority.worktreeId === payload.workspaceId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.workspaces.findById(
        payload.workspaceId,
      );
      if (Option.isNone(existing)) {
        return commandErr({
          _tag: "WorkspaceNotFound",
          workspaceId: payload.workspaceId,
        });
      }
      const workspace = existing.value;
      if (workspace.projectId !== envelope.projectId) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "workspace belongs to another project",
        });
      }
      const activeMain =
        dependencies.executions === undefined
          ? Option.none()
          : yield* dependencies.executions.findActiveMainByWorkspace(
              workspace.workspaceId,
            );
      const hasOpenWork = yield* dependencies.workspaces.hasOpenWork(
        workspace.workspaceId,
      );
      const activeChildren = yield* dependencies.workspaces.countActiveChildren(
        workspace.workspaceId,
      );
      const activeClaims =
        dependencies.resourceOwnership === undefined
          ? []
          : yield* dependencies.resourceOwnership.listActiveByWorkspace(
              workspace.workspaceId,
            );
      const incomingDependencies = yield* collectIncomingDependencies(
        envelope.projectId,
        dependencies.dependencies,
        dependencies.works,
      );
      const retired = retireWorkspace(workspace, {
        authorized: true,
        expectedRevision: payload.expectedRevision,
        isRoot: workspace.parentWorkspaceId === null,
        hasActiveMainExecution: Option.isSome(activeMain),
        hasOpenWork,
        hasActiveChildWorkspace: activeChildren > 0,
        hasActiveResourceOwnershipClaim: activeClaims.length > 0,
        incomingDependencies,
      });
      if (!retired.ok) {
        return commandErr(retired.error);
      }
      const nextRevision = incrementOrdinal(Revision)(workspace.revision);
      yield* dependencies.workspaces.retireIfRevision(
        workspace.workspaceId,
        workspace.revision,
        nextRevision,
      );
      const shouldCleanIsolation =
        dependencies.isolationCleaner !== undefined &&
        dependencies.dataDir !== undefined;
      const isolationCleaned = shouldCleanIsolation;
      const parentWorkspaceId = workspace.parentWorkspaceId;
      if (parentWorkspaceId === null) {
        return commandErr({
          _tag: "RetirePreconditionFailed",
          workspaceId: workspace.workspaceId,
          reason: "root workspace",
        });
      }
      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "WorkspaceRetired",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: workspace.workspaceId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workspaceId: workspace.workspaceId,
            parentWorkspaceId,
            revision: nextRevision,
            isolationCleaned,
          },
        },
      ];
      const outcome = {
        result: {
          workspaceId: workspace.workspaceId,
          parentWorkspaceId,
          lifecycle: "Retired" as const,
          revision: nextRevision,
          isolationCleaned,
        },
        events,
      };
      const postCommitEffects: Array<Effect.Effect<void, unknown>> = [];
      if (
        shouldCleanIsolation &&
        dependencies.isolationCleaner !== undefined &&
        dependencies.dataDir !== undefined
      ) {
        const cleaner = dependencies.isolationCleaner;
        const dataDir = dependencies.dataDir;
        postCommitEffects.push(
          cleaner.cleanup({
            dataDir,
            workspaceId: workspace.workspaceId,
            ...(workspace.isolationRoot === undefined
              ? {}
              : { isolationRoot: workspace.isolationRoot }),
          }),
        );
      }
      if (dependencies.longTermMemory !== undefined) {
        postCommitEffects.push(
          dependencies.longTermMemory
            .archiveWorkspace(workspace.workspaceId)
            .pipe(Effect.ignore),
        );
      }
      if (postCommitEffects.length > 0) {
        withPostCommitEffect(
          outcome,
          Effect.forEach(postCommitEffects, (eff) => eff, {
            discard: true,
          }).pipe(Effect.ignore),
        );
      }
      return commandOk(outcome);
    }),
});

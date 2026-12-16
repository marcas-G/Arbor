import {
  cancelWork,
  incrementOrdinal,
  isWorkCurrent,
  Revision,
  type WorkId,
  type WorkRevision,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  ExecutionRepositoryService,
  PendingDomainEvent,
  WorkBlockerStoreService,
  WorkRepositoryService,
  WorkspaceRepositoryService,
  WorkWaitStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import { type CommandHandler, withPostCommitEffect } from "../gateway.js";
import { isHumanOriginatedPrincipal } from "../human-intervention.js";
import { authorizeParentWorkspaceOrigin } from "./assign-work-helpers.js";

export type CancelWorkProvenance =
  | { readonly source: "HumanInput" }
  | {
      readonly source: "ParentWorkspace";
      readonly parentWorkspaceId: WorkspaceId;
    };

export interface CancelWorkPayload {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly expectedWorkRevision: WorkRevision;
  readonly reason: string;
  readonly provenance: CancelWorkProvenance;
}

export interface CancelWorkResult {
  readonly workId: WorkId;
  readonly workspaceId: WorkspaceId;
  readonly lifecycle: "Cancelled";
  readonly revision: WorkRevision;
  readonly clearedCurrentWork: boolean;
}

export interface CancelWorkDependencies {
  readonly works: Pick<WorkRepositoryService, "findById" | "cancelIfRevision">;
  readonly workspaces: Pick<
    WorkspaceRepositoryService,
    "findById" | "clearCurrentWorkIfRevision"
  >;
  readonly executions?: Pick<ExecutionRepositoryService, "findById">;
  readonly waits?: Pick<WorkWaitStoreService, "clear">;
  readonly blockers?: Pick<WorkBlockerStoreService, "supersede">;
  readonly onWorkspaceFrontierAdvance?: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<void, unknown>;
}

export const makeCancelWorkHandler = (
  dependencies: CancelWorkDependencies,
): CommandHandler<CancelWorkPayload, CancelWorkResult> => ({
  commandType: "CancelWork",
  schemaVersion: "1",
  authority: {
    tag: "CancelWorkAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "CancelWorkAuthority" &&
      authority.targetWorkspaceId === payload.workspaceId &&
      authority.workId === payload.workId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.works.findById(payload.workId);
      if (Option.isNone(existing)) {
        return commandErr({ _tag: "WorkNotFound", workId: payload.workId });
      }
      const work = existing.value;
      if (work.workspaceId !== payload.workspaceId) {
        return commandErr({ _tag: "WorkNotFound", workId: payload.workId });
      }
      if (work.revision !== payload.expectedWorkRevision) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.expectedWorkRevision,
          actual: work.revision,
        });
      }
      const workspaceOpt = yield* dependencies.workspaces.findById(
        payload.workspaceId,
      );
      if (Option.isNone(workspaceOpt)) {
        return commandErr({
          _tag: "WorkspaceNotFound",
          workspaceId: payload.workspaceId,
        });
      }
      const workspace = workspaceOpt.value;
      const isHumanPrincipal = isHumanOriginatedPrincipal(context.principal);
      if (payload.provenance.source === "ParentWorkspace") {
        const authErr = yield* authorizeParentWorkspaceOrigin({
          commandLabel: "CancelWork",
          projectId: envelope.projectId,
          targetWorkspaceId: payload.workspaceId,
          parentId: payload.provenance.parentWorkspaceId,
          context,
          targetWorkspace: workspace,
          ...(dependencies.executions === undefined
            ? {}
            : { executions: dependencies.executions }),
        });
        if (authErr !== null) return authErr;
      } else if (!isHumanPrincipal) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "CancelWork requires human or direct parent principal",
        });
      }

      const cancelled = cancelWork(work, { authorized: true });
      if (!cancelled.ok) {
        return commandErr(cancelled.error);
      }

      yield* dependencies.works.cancelIfRevision(payload.workId, work.revision);
      let clearedCurrentWork = false;
      if (isWorkCurrent(work, workspace.currentWorkId)) {
        yield* dependencies.workspaces.clearCurrentWorkIfRevision(
          workspace.workspaceId,
          workspace.revision,
          incrementOrdinal(Revision)(workspace.revision),
        );
        clearedCurrentWork = true;
      }
      if (dependencies.waits !== undefined) {
        yield* dependencies.waits.clear(work.workId);
      }
      if (dependencies.blockers !== undefined) {
        yield* dependencies.blockers.supersede(work.workId, work.revision);
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "WorkCancelled",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.workId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            workId: payload.workId,
            workspaceId: payload.workspaceId,
            revision: work.revision,
            reason: payload.reason,
            clearedCurrentWork,
          },
        },
      ];

      const outcome = {
        result: {
          workId: payload.workId,
          workspaceId: payload.workspaceId,
          lifecycle: "Cancelled" as const,
          revision: work.revision,
          clearedCurrentWork,
        },
        events,
      };
      if (dependencies.onWorkspaceFrontierAdvance !== undefined) {
        withPostCommitEffect(
          outcome,
          dependencies
            .onWorkspaceFrontierAdvance(payload.workspaceId)
            .pipe(Effect.ignore),
        );
      }
      return commandOk(outcome);
    }),
});

import type { WorkspaceId } from "@arbor/domain";
import type {
  ClockService,
  PendingDomainEvent,
  WorkspacePermissionStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";

export interface RevokeWorkspacePermissionRulePayload {
  readonly workspaceId: WorkspaceId;
  readonly ruleId: string;
}

export interface RevokeWorkspacePermissionRuleResult {
  readonly workspaceId: WorkspaceId;
  readonly ruleId: string;
  readonly revoked: true;
}

export interface RevokeWorkspacePermissionRuleDependencies {
  readonly workspacePermissions: Pick<
    WorkspacePermissionStoreService,
    "findRuleById" | "revokeRule"
  >;
  readonly clock: Pick<ClockService, "now">;
}

export const makeRevokeWorkspacePermissionRuleHandler = (
  dependencies: RevokeWorkspacePermissionRuleDependencies,
): CommandHandler<
  RevokeWorkspacePermissionRulePayload,
  RevokeWorkspacePermissionRuleResult
> => ({
  commandType: "RevokeWorkspacePermissionRule",
  schemaVersion: "1",
  authority: {
    tag: "RevokeWorkspacePermissionRuleAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "RevokeWorkspacePermissionRuleAuthority" &&
      authority.workspaceId === payload.workspaceId &&
      authority.ruleId === payload.ruleId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope, context) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.workspacePermissions.findRuleById(
        payload.ruleId,
      );
      if (
        Option.isNone(existing) ||
        existing.value.projectId !== envelope.projectId ||
        existing.value.workspaceId !== payload.workspaceId
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "workspace permission rule not found",
        });
      }
      const revokedAt = yield* dependencies.clock.now();
      const revoked = yield* dependencies.workspacePermissions.revokeRule({
        ruleId: payload.ruleId,
        workspaceId: payload.workspaceId,
        revokedAt,
        revokedBy: context.principal,
      });
      if (Option.isNone(revoked)) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "workspace permission rule not found",
        });
      }
      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "WorkspacePermissionRuleRevoked",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.workspaceId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            ruleId: payload.ruleId,
            workspaceId: payload.workspaceId,
          },
        },
      ];
      return commandOk({
        events,
        result: {
          workspaceId: payload.workspaceId,
          ruleId: payload.ruleId,
          revoked: true,
        },
      });
    }),
});

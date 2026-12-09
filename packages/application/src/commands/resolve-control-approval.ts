import type { Principal } from "@arbor/domain";
import type {
  ControlApprovalRecord,
  ControlApprovalStoreService,
  ExecutionRepositoryService,
  InboxProjectionStoreService,
  PendingDomainEvent,
  WorkspacePermissionStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";

export interface ResolveControlApprovalPayload {
  readonly approvalId: string;
  readonly expectedRevision: number;
  readonly decision: "Approve" | "Reject";
  readonly reason: string | null;
  readonly rememberForWorkspace?: boolean | undefined;
}

export interface ResolveControlApprovalResult {
  readonly approvalId: string;
  readonly executionId: string;
  readonly state: "Approved" | "Rejected";
  readonly revision: number;
}

export interface ResolveControlApprovalDependencies {
  readonly approvals: Pick<ControlApprovalStoreService, "findById" | "decide">;
  readonly inbox: Pick<InboxProjectionStoreService, "markConsumed">;
  readonly executions?: Pick<ExecutionRepositoryService, "findById">;
  readonly workspacePermissions?: Pick<
    WorkspacePermissionStoreService,
    "putRule"
  >;
}

export const makeResolveControlApprovalHandler = (
  dependencies: ResolveControlApprovalDependencies,
): CommandHandler<
  ResolveControlApprovalPayload,
  ResolveControlApprovalResult
> => ({
  commandType: "ResolveControlApproval",
  schemaVersion: "1",
  authority: {
    tag: "ControlApprovalDecisionAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "ControlApprovalDecisionAuthority" &&
      authority.approvalId === payload.approvalId,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const existing = yield* dependencies.approvals.findById(
        payload.approvalId,
      );
      if (
        Option.isNone(existing) ||
        existing.value.projectId !== envelope.projectId
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "control approval not found",
        });
      }
      if (
        existing.value.state !== "Pending" ||
        existing.value.revision !== payload.expectedRevision
      ) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.expectedRevision,
          actual: existing.value.revision,
        });
      }
      if (dependencies.executions !== undefined) {
        const execution = yield* dependencies.executions.findById(
          existing.value.executionId,
        );
        if (
          Option.isNone(execution) ||
          execution.value.projectId !== envelope.projectId ||
          execution.value.workspaceId !== existing.value.workspaceId ||
          execution.value.state.status !== "Active" ||
          execution.value.stopRequestedAt !== null
        ) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: "control approval not found",
          });
        }
      }
      const decided = yield* dependencies.approvals.decide({
        approvalId: payload.approvalId,
        expectedRevision: payload.expectedRevision,
        decision: payload.decision,
        decidedAt: envelope.issuedAt,
        decidedBy: String(envelope.actor),
        reason: payload.reason,
      });
      if (Option.isNone(decided)) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.expectedRevision,
          actual: existing.value.revision,
        });
      }
      const record: ControlApprovalRecord = decided.value;
      yield* dependencies.inbox.markConsumed(
        record.workspaceId,
        `cap:${record.approvalId}:${payload.expectedRevision}`,
      );
      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "ControlApprovalResolved",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: record.approvalId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            approvalId: record.approvalId,
            executionId: record.executionId,
            decision: payload.decision,
            revision: record.revision,
          },
        },
      ];
      if (
        payload.decision === "Approve" &&
        payload.rememberForWorkspace === true &&
        record.stableActionId === "core.control.assign-work" &&
        record.targetRef === record.workspaceId &&
        dependencies.workspacePermissions !== undefined
      ) {
        const rule = yield* dependencies.workspacePermissions.putRule({
          ruleId: `wpr_${envelope.commandId}`,
          workspaceId: record.workspaceId,
          projectId: record.projectId,
          toolName: "core.control.assign-work",
          commandPattern: record.targetRef,
          createdAt: envelope.issuedAt,
          createdBy: String(envelope.actor) as Principal,
          revokedAt: null,
          revokedBy: null,
        });
        events.push({
          projectId: envelope.projectId,
          eventType: "WorkspacePermissionRuleRecorded",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: record.workspaceId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            ruleId: rule.ruleId,
            workspaceId: rule.workspaceId,
            toolName: rule.toolName,
            commandPattern: rule.commandPattern,
          },
        });
      }
      return commandOk({
        result: {
          approvalId: record.approvalId,
          executionId: record.executionId,
          state: record.state as "Approved" | "Rejected",
          revision: record.revision,
        },
        events,
      });
    }),
});

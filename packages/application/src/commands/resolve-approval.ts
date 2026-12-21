import {
  type ApprovalDecision,
  type ApprovalKind,
  type ExecutionId,
  isRememberableApprovalKind,
  isValidMcpRememberToolName,
  normalizeRememberedDomain,
  normalizeShellRememberPattern,
  normalizeShellRememberPrefixPattern,
  type Principal,
  type WorkspacePermissionRule,
  type WorkspacePermissionRuleKind,
  type WorkspacePermissionRuleMatchMode,
} from "@arbor/domain";
import type {
  ActionApprovalStoreService,
  ExecutionRepositoryService,
  PendingDomainEvent,
  ToolDefinitionStoreService,
  UnifiedActionApprovalRecord,
  WorkspacePermissionStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";
import { validateInspectableArguments } from "./resolve-executable-approval.js";

export interface ResolveApprovalPayload {
  readonly approvalId: string;
  readonly expectedRevision: number;
  readonly decision: ApprovalDecision;
  readonly reason: string | null;
  readonly rememberPatternMode?: WorkspacePermissionRuleMatchMode | undefined;
  readonly rememberExpiresAt?: string | null | undefined;
}

export interface ResolveApprovalResult {
  readonly approvalId: string;
  readonly approvalKind: ApprovalKind;
  readonly executionId: ExecutionId | null;
  readonly state: "Approved" | "Rejected" | "Expired";
  readonly revision: number;
}

export interface ResolveApprovalDependencies {
  readonly approvals: Pick<ActionApprovalStoreService, "findById" | "decide">;
  readonly executions: Pick<ExecutionRepositoryService, "findById">;
  readonly now: () => Effect.Effect<string>;
  readonly workspacePermissions?: Pick<
    WorkspacePermissionStoreService,
    "putRule"
  >;
  readonly toolDefinitions?: Pick<ToolDefinitionStoreService, "definition">;
  readonly onResolved?: (record: UnifiedActionApprovalRecord) => void;
}

interface BuiltRememberRule {
  readonly ruleKind: WorkspacePermissionRuleKind;
  readonly matchMode: WorkspacePermissionRuleMatchMode;
  readonly targetPattern: string;
  readonly toolName: string;
  readonly commandPattern: string | null;
}

const buildRememberRule = (
  record: UnifiedActionApprovalRecord,
  requestedMatchMode: WorkspacePermissionRuleMatchMode | undefined,
): BuiltRememberRule | null => {
  switch (record.approvalKind) {
    case "Command": {
      if (record.stableActionId !== "shell") return null;
      let rawCommand: unknown;
      try {
        const parsed = JSON.parse(record.argumentsJson) as {
          readonly command?: unknown;
        };
        rawCommand = parsed.command;
      } catch {
        return null;
      }
      if (typeof rawCommand !== "string") return null;
      if (requestedMatchMode === "Prefix") {
        const prefix = normalizeShellRememberPrefixPattern(rawCommand);
        if (prefix !== null) {
          return {
            ruleKind: "Command",
            matchMode: "Prefix",
            targetPattern: prefix,
            toolName: "shell",
            commandPattern: prefix,
          };
        }
      }
      const exact = normalizeShellRememberPattern(rawCommand);
      if (exact === null) return null;
      return {
        ruleKind: "Command",
        matchMode: "Exact",
        targetPattern: exact,
        toolName: "shell",
        commandPattern: exact,
      };
    }
    case "Domain": {
      const domain = normalizeRememberedDomain(
        record.targetDomain ?? record.targetRef,
      );
      if (domain === null) return null;
      return {
        ruleKind: "Domain",
        matchMode: "Exact",
        targetPattern: domain,
        toolName: "network:domain",
        commandPattern: domain,
      };
    }
    case "Tool": {
      if (isValidMcpRememberToolName(record.stableActionId)) {
        return {
          ruleKind: "Tool",
          matchMode: "Exact",
          targetPattern: record.stableActionId,
          toolName: record.stableActionId,
          commandPattern: null,
        };
      }
      if (
        record.stableActionId === "core.control.assign-work" &&
        record.workspaceId !== null &&
        record.targetRef === record.workspaceId
      ) {
        return {
          ruleKind: "Tool",
          matchMode: "Exact",
          targetPattern: record.targetRef,
          toolName: "core.control.assign-work",
          commandPattern: record.targetRef,
        };
      }
      return null;
    }
    case "Scope":
    case "Formation":
      return null;
  }
};

/** Unified v4.0 human decision route for all ActionApproval rows
 * (`Command` | `Domain` | `Tool` | `Scope` | `Formation`).
 *
 * Enforces:
 * - human-only `ApprovalDecisionAuthority` exact match on approvalId + revision
 * - non-rememberable `Scope` and `Formation` approvals fail closed before mutation
 * - `Prefix` match mode is restricted to `Command` approvals
 * - `rememberExpiresAt` must be a valid future ISO timestamp when provided
 * - inspectable arguments for `Executable` approvals on approve decisions
 * - atomic CAS via `ActionApprovalStore.decide`, emitting `ApprovalResolved`
 *   plus compatibility events (`ExecutableApprovalResolved` / `ControlApprovalResolved`)
 *   and optional timed `WorkspacePermissionRule` persistence. */
export const makeResolveApprovalHandler = (
  dependencies: ResolveApprovalDependencies,
): CommandHandler<ResolveApprovalPayload, ResolveApprovalResult> => ({
  commandType: "ResolveApproval",
  schemaVersion: "1",
  authority: {
    tag: "ApprovalDecisionAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "ApprovalDecisionAuthority" &&
      authority.approvalId === payload.approvalId &&
      authority.expectedRevision === payload.expectedRevision,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const decisionAt = yield* dependencies.now();
      const existing = yield* dependencies.approvals.findById(
        payload.approvalId,
      );
      if (
        Option.isNone(existing) ||
        existing.value.projectId !== envelope.projectId ||
        existing.value.workspaceId === null
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "approval not found",
        });
      }
      const recordBefore = existing.value;
      const beforeWorkspaceId = existing.value.workspaceId;
      if (
        recordBefore.state !== "Pending" ||
        recordBefore.revision !== payload.expectedRevision
      ) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.expectedRevision,
          actual: recordBefore.revision,
        });
      }

      if (payload.decision === "ApproveAndRemember") {
        if (!isRememberableApprovalKind(recordBefore.approvalKind)) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: `${recordBefore.approvalKind} approvals cannot be remembered`,
          });
        }
        if (
          payload.rememberPatternMode === "Prefix" &&
          recordBefore.approvalKind !== "Command"
        ) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: `Prefix matching is only supported for Command approvals`,
          });
        }
        if (
          payload.rememberExpiresAt !== undefined &&
          payload.rememberExpiresAt !== null
        ) {
          const parsedExpiresAt = Date.parse(payload.rememberExpiresAt);
          const parsedNow = Date.parse(decisionAt);
          if (
            Number.isNaN(parsedExpiresAt) ||
            (!Number.isNaN(parsedNow) && parsedExpiresAt <= parsedNow)
          ) {
            return commandErr({
              _tag: "AuthorityDenied",
              reason: "rememberExpiresAt must be a future ISO timestamp",
            });
          }
        }
        if (
          recordBefore.approvalKind === "Domain" &&
          normalizeRememberedDomain(
            recordBefore.targetDomain ?? recordBefore.targetRef,
          ) === null
        ) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: "domain approval has no canonical domain to remember",
          });
        }
      }

      if (
        payload.decision !== "RejectWithFeedback" &&
        recordBefore.routeKind === "Executable"
      ) {
        const definitionOption =
          dependencies.toolDefinitions === undefined
            ? Option.none()
            : yield* dependencies.toolDefinitions.definition(
                recordBefore.stableActionId,
                recordBefore.actionVersion,
              );
        if (
          !validateInspectableArguments(
            recordBefore.argumentsJson,
            Option.isSome(definitionOption)
              ? definitionOption.value.inputSchemaJson
              : undefined,
          )
        ) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: "executable approval arguments are not inspectable",
          });
        }
      }

      if (recordBefore.executionId !== null) {
        const execution = yield* dependencies.executions.findById(
          recordBefore.executionId,
        );
        if (
          Option.isNone(execution) ||
          execution.value.projectId !== envelope.projectId ||
          execution.value.workspaceId !== recordBefore.workspaceId ||
          execution.value.state.status !== "Active" ||
          execution.value.stopRequestedAt !== null
        ) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: "approval execution is not active",
          });
        }
      }

      const decided = yield* dependencies.approvals.decide({
        approvalId: payload.approvalId,
        commandId: envelope.commandId,
        expectedRevision: payload.expectedRevision,
        decision: payload.decision,
        decidedAt: decisionAt,
        decidedBy: String(envelope.actor) as Principal,
        reason: payload.reason,
      });
      if (Option.isNone(decided)) {
        return commandErr({
          _tag: "RevisionConflict",
          expected: payload.expectedRevision,
          actual: recordBefore.revision,
        });
      }

      const record = decided.value;
      const resolvedWorkspaceId = record.workspaceId ?? beforeWorkspaceId;
      const resolution = record.state as "Approved" | "Rejected" | "Expired";
      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "ApprovalResolved",
          eventVersion: 1,
          occurredAt: decisionAt,
          aggregateRef: record.approvalId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          ...(record.logicalActionId !== null
            ? { correlationRef: record.logicalActionId }
            : {}),
          payload: {
            approvalId: record.approvalId,
            approvalKind: record.approvalKind,
            workspaceId: resolvedWorkspaceId,
            executionId: record.executionId,
            decision: payload.decision,
            resolution,
            revision: record.revision,
            targetDomain: record.targetDomain,
          },
        },
      ];

      if (
        record.routeKind === "Executable" &&
        record.executionId !== null &&
        record.logicalActionId !== null &&
        record.toolInvocationId !== null
      ) {
        events.push({
          projectId: envelope.projectId,
          eventType: "ExecutableApprovalResolved",
          eventVersion: 1,
          occurredAt: decisionAt,
          aggregateRef: record.approvalId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          correlationRef: record.logicalActionId,
          payload: {
            approvalId: record.approvalId,
            routeKind: "Executable",
            executionId: record.executionId,
            workspaceId: resolvedWorkspaceId,
            logicalActionId: record.logicalActionId,
            toolInvocationId: record.toolInvocationId,
            revision: record.revision,
            resolution,
            ...(resolution === "Expired" ? { reasonCode: "TTLExpired" } : {}),
          },
        });
      } else if (
        record.routeKind === "Control" &&
        record.executionId !== null &&
        (resolution === "Approved" || resolution === "Rejected")
      ) {
        events.push({
          projectId: envelope.projectId,
          eventType: "ControlApprovalResolved",
          eventVersion: 1,
          occurredAt: decisionAt,
          aggregateRef: record.approvalId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            approvalId: record.approvalId,
            executionId: record.executionId,
            decision:
              payload.decision === "RejectWithFeedback" ? "Reject" : "Approve",
            revision: record.revision,
          },
        });
      }

      if (
        payload.decision === "ApproveAndRemember" &&
        resolution === "Approved" &&
        dependencies.workspacePermissions !== undefined
      ) {
        const builtRule = buildRememberRule(
          record,
          payload.rememberPatternMode,
        );
        if (builtRule !== null) {
          const ruleToSave: WorkspacePermissionRule = {
            ruleId: `wpr_${envelope.commandId}`,
            workspaceId: resolvedWorkspaceId,
            projectId: envelope.projectId,
            ruleKind: builtRule.ruleKind,
            matchMode: builtRule.matchMode,
            targetPattern: builtRule.targetPattern,
            toolName: builtRule.toolName,
            commandPattern: builtRule.commandPattern,
            expiresAt: payload.rememberExpiresAt ?? null,
            createdAt: decisionAt,
            createdBy: String(envelope.actor) as Principal,
            revokedAt: null,
            revokedBy: null,
          };
          const saved =
            yield* dependencies.workspacePermissions.putRule(ruleToSave);
          events.push({
            projectId: envelope.projectId,
            eventType: "WorkspacePermissionRuleRecorded",
            eventVersion: 1,
            occurredAt: decisionAt,
            aggregateRef: resolvedWorkspaceId,
            actor: envelope.actor,
            causedByCommandId: envelope.commandId,
            payload: {
              ruleId: saved.ruleId,
              workspaceId: saved.workspaceId,
              toolName: saved.toolName,
              commandPattern: saved.commandPattern,
              ruleKind: saved.ruleKind ?? builtRule.ruleKind,
              matchMode: saved.matchMode ?? builtRule.matchMode,
              targetPattern: saved.targetPattern ?? builtRule.targetPattern,
              expiresAt: saved.expiresAt ?? payload.rememberExpiresAt ?? null,
            },
          });
        }
      }

      dependencies.onResolved?.(record);

      return commandOk({
        events,
        result: {
          approvalId: record.approvalId,
          approvalKind: record.approvalKind,
          executionId: record.executionId,
          state: resolution,
          revision: record.revision,
        },
      });
    }),
});

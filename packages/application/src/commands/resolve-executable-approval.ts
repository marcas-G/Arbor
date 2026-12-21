import {
  isValidMcpRememberToolName,
  normalizeShellRememberPattern,
  normalizeShellRememberPrefixPattern,
  type Principal,
} from "@arbor/domain";
import type {
  ExecutableApprovalStoreService,
  ExecutionRepositoryService,
  PendingDomainEvent,
  ToolDefinitionStoreService,
  WorkspacePermissionStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";

export interface ResolveExecutableApprovalPayload {
  readonly approvalId: string;
  readonly expectedRevision: number;
  readonly decision: "Approve" | "Reject";
  readonly reason: string | null;
  readonly rememberForWorkspace?: boolean;
  readonly rememberPatternMode?: "Exact" | "Prefix";
}

export interface ResolveExecutableApprovalResult {
  readonly approvalId: string;
  readonly executionId: string;
  readonly state: "Approved" | "Rejected" | "Expired";
  readonly revision: number;
}

export interface ResolveExecutableApprovalDependencies {
  readonly approvals: Pick<
    ExecutableApprovalStoreService,
    "findById" | "decide"
  >;
  readonly executions: Pick<ExecutionRepositoryService, "findById">;
  readonly now: () => Effect.Effect<string>;
  readonly workspacePermissions?: Pick<
    WorkspacePermissionStoreService,
    "putRule"
  >;
  readonly toolDefinitions?: Pick<ToolDefinitionStoreService, "definition">;
}

interface ApprovalSchemaNode {
  readonly type?: string | ReadonlyArray<string>;
  readonly required?: ReadonlyArray<string>;
  readonly properties?: Readonly<Record<string, ApprovalSchemaNode>>;
  readonly items?: ApprovalSchemaNode;
  readonly enum?: ReadonlyArray<unknown>;
  readonly additionalProperties?: boolean;
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const hasDangerousOwnKeys = (value: unknown, depth = 0): boolean => {
  if (depth > 16) return true;
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasDangerousOwnKeys(item, depth + 1));
  }
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) return true;
    if (
      hasDangerousOwnKeys((value as Record<string, unknown>)[key], depth + 1)
    ) {
      return true;
    }
  }
  return false;
};

const matchesJsonType = (value: unknown, expected: string): boolean => {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return (
        typeof value === "object" && value !== null && !Array.isArray(value)
      );
    default:
      return false;
  }
};

const matchesApprovalSchema = (
  value: unknown,
  schema: ApprovalSchemaNode,
  depth = 0,
): boolean => {
  if (depth > 16) return false;
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((expected) => matchesJsonType(value, expected))) {
      return false;
    }
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) return false;
  if (Array.isArray(value) && schema.items !== undefined) {
    return value.every((item) =>
      matchesApprovalSchema(
        item,
        schema.items as ApprovalSchemaNode,
        depth + 1,
      ),
    );
  }
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    schema.properties !== undefined
  ) {
    const record = value as Record<string, unknown>;
    if (
      (schema.required ?? []).some(
        (key) => !Object.hasOwn(record, key) || record[key] === undefined,
      )
    ) {
      return false;
    }
    for (const [key, item] of Object.entries(record)) {
      if (!Object.hasOwn(schema.properties, key)) {
        if (schema.additionalProperties === true) continue;
        return false;
      }
      const childSchema = schema.properties[key];
      if (
        childSchema === undefined ||
        !matchesApprovalSchema(item, childSchema, depth + 1)
      ) {
        return false;
      }
    }
  }
  return true;
};

export const validateInspectableArguments = (
  argumentsJson: string,
  inputSchemaJson: string | undefined,
): boolean => {
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(argumentsJson);
  } catch {
    return false;
  }
  if (
    typeof parsedArgs !== "object" ||
    parsedArgs === null ||
    Array.isArray(parsedArgs) ||
    hasDangerousOwnKeys(parsedArgs)
  ) {
    return false;
  }
  if (inputSchemaJson === undefined) return Object.keys(parsedArgs).length > 0;
  let schema: ApprovalSchemaNode;
  try {
    schema = JSON.parse(inputSchemaJson) as ApprovalSchemaNode;
  } catch {
    return false;
  }
  return (
    schema.type === "object" &&
    schema.properties !== undefined &&
    matchesApprovalSchema(parsedArgs, schema)
  );
};

/** P1/P12 human decision route for proven Executable ActionApproval rows.
 * The storage CAS consumes the exact revision's Inbox key and journals the
 * durable same-Execution wake fact in the Gateway transaction. */
export const makeResolveExecutableApprovalHandler = (
  dependencies: ResolveExecutableApprovalDependencies,
): CommandHandler<
  ResolveExecutableApprovalPayload,
  ResolveExecutableApprovalResult
> => ({
  commandType: "ResolveExecutableApproval",
  schemaVersion: "1",
  authority: {
    tag: "ExecutableApprovalDecisionAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "ExecutableApprovalDecisionAuthority" &&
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
        existing.value.projectId !== envelope.projectId
      ) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "executable approval not found",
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
      if (payload.decision === "Approve") {
        const definitionOption =
          dependencies.toolDefinitions === undefined
            ? Option.none()
            : yield* dependencies.toolDefinitions.definition(
                existing.value.toolName,
                existing.value.toolVersion,
              );
        if (
          !validateInspectableArguments(
            existing.value.argumentsJson,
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
          reason: "executable approval not found",
        });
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
          actual: existing.value.revision,
        });
      }
      const events: PendingDomainEvent[] = [];
      if (
        payload.decision === "Approve" &&
        payload.rememberForWorkspace === true &&
        dependencies.workspacePermissions !== undefined
      ) {
        let rememberedToolName: string | null = null;
        let commandText: string | null = null;
        if (existing.value.toolName === "shell") {
          rememberedToolName = "shell";
          try {
            const parsed = JSON.parse(existing.value.argumentsJson) as {
              readonly command?: unknown;
            };
            if (typeof parsed.command === "string") {
              commandText =
                payload.rememberPatternMode === "Prefix"
                  ? (normalizeShellRememberPrefixPattern(parsed.command) ??
                    normalizeShellRememberPattern(parsed.command))
                  : normalizeShellRememberPattern(parsed.command);
            }
          } catch {
            commandText = null;
          }
        } else if (isValidMcpRememberToolName(existing.value.toolName)) {
          rememberedToolName = existing.value.toolName;
          commandText = null;
        }
        if (
          rememberedToolName !== null &&
          (rememberedToolName !== "shell" || commandText !== null)
        ) {
          const rule = yield* dependencies.workspacePermissions.putRule({
            ruleId: `wpr_${envelope.commandId}`,
            workspaceId: existing.value.workspaceId,
            projectId: existing.value.projectId,
            toolName: rememberedToolName,
            commandPattern: commandText,
            createdAt: decisionAt,
            createdBy: String(envelope.actor) as Principal,
            revokedAt: null,
            revokedBy: null,
          });
          events.push({
            projectId: envelope.projectId,
            eventType: "WorkspacePermissionRuleRecorded",
            eventVersion: 1,
            occurredAt: envelope.issuedAt,
            aggregateRef: existing.value.workspaceId,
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
      }
      return commandOk({
        events,
        result: {
          approvalId: decided.value.approvalId,
          executionId: decided.value.executionId,
          state: decided.value.state as "Approved" | "Rejected" | "Expired",
          revision: decided.value.revision,
        },
      });
    }),
});

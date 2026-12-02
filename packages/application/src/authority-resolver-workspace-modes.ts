import {
  type ExecutionId,
  isWorkspacePermissionMode,
  type Principal,
  permissionModeWithinCeiling,
  type WorkId,
  type WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import { Effect } from "effect";
import type { CommandAuthorityFact } from "./authority.js";
import type {
  AuthorityDecisionInput,
  AuthorityResolutionError,
  InvocationDecisionInput,
  InvocationResolutionError,
} from "./authority-resolver.js";

const payloadRecord = (payload: unknown): Record<string, unknown> =>
  typeof payload === "object" && payload !== null
    ? (payload as Record<string, unknown>)
    : {};

const payloadString = (payload: unknown, key: string): string | null => {
  const value = payloadRecord(payload)[key];
  return typeof value === "string" ? value : null;
};

export const checkWorkspacePermissionModeInvocation = (
  input: InvocationDecisionInput,
): Effect.Effect<void, InvocationResolutionError, never> => {
  if (
    input.executionRole === "Verifier" ||
    input.workspacePermissionMode !== "Plan"
  ) {
    return Effect.void;
  }
  const requested = input.intent.requestedCapabilities;
  const nonReadOnlySemantics =
    input.intent.sideEffectSemantics !== undefined &&
    input.intent.sideEffectSemantics !== "ReadOnly";
  const isPlanAllowedCapability = (capability: string): boolean =>
    capability === "fs:read" || capability === "net:read";
  const hasRestrictedCapability = requested.some(
    (capability) => !isPlanAllowedCapability(capability),
  );
  if (nonReadOnlySemantics || hasRestrictedCapability) {
    return Effect.fail({
      _tag: "CapabilityCeilingExceeded",
      requested,
      allowed: requested.filter(isPlanAllowedCapability),
    });
  }
  return Effect.void;
};

export const resolveWorkspacePermissionModeCommandFact = (
  input: AuthorityDecisionInput,
  helpers: {
    readonly isAuthenticatedHuman: (input: {
      readonly principal: Principal;
      readonly governance: AuthorityDecisionInput["governance"];
    }) => boolean;
    readonly governanceAuthorizes: (
      governance: AuthorityDecisionInput["governance"],
      principal: Principal,
      target: string | null,
    ) => boolean;
    readonly denyCommand: (
      input: AuthorityDecisionInput,
      capability: string,
      outcome: "Granted" | "WrongTarget" | "Denied",
    ) => AuthorityResolutionError;
  },
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const commandType = input.envelope.commandType;
  const payload = input.envelope.payload;
  const principal = input.principal;
  const commandId = input.envelope.commandId;
  const semanticRequestFingerprint = input.semanticRequestFingerprint;
  const projectId = input.envelope.projectId;

  if (commandType === "SetWorkspacePermissionMode") {
    const targetWorkspaceId =
      (payloadString(payload, "workspaceId") as WorkspaceId | null) ??
      input.canonicalFacts.workspace?.workspaceId ??
      null;
    const requestedMode = payloadString(payload, "permissionMode");
    const isHuman = helpers.isAuthenticatedHuman(input);
    const isParent = helpers.governanceAuthorizes(
      input.governance,
      principal,
      targetWorkspaceId,
    );
    if (
      targetWorkspaceId === null ||
      !isWorkspacePermissionMode(requestedMode) ||
      (!isHuman && !isParent)
    ) {
      return Effect.fail(
        helpers.denyCommand(input, "SetWorkspacePermissionMode", "Denied"),
      );
    }
    const workspace = input.canonicalFacts.workspace;
    if (
      workspace !== undefined &&
      (workspace.workspaceId !== targetWorkspaceId ||
        workspace.projectId !== projectId ||
        workspace.lifecycle !== "Active")
    ) {
      return Effect.fail(
        helpers.denyCommand(input, "SetWorkspacePermissionMode", "Denied"),
      );
    }
    const modeFact = input.canonicalFacts.workspacePermission;
    if (modeFact !== undefined && modeFact.workspaceId === targetWorkspaceId) {
      if (!isHuman && (modeFact.humanLocked || modeFact.sandboxRevoked)) {
        return Effect.fail({
          _tag: "GovernanceOverrideDenied",
          principal,
          targetWorkspaceId,
        });
      }
      if (
        !permissionModeWithinCeiling(
          requestedMode as WorkspacePermissionMode,
          modeFact.parentEffectiveCeiling,
        )
      ) {
        return Effect.fail({
          _tag: "GovernanceOverrideDenied",
          principal,
          targetWorkspaceId,
        });
      }
    }
    return Effect.succeed({
      _tag: "SetWorkspacePermissionModeAuthority",
      principal,
      commandId,
      semanticRequestFingerprint,
      projectId,
      workspaceId: targetWorkspaceId,
    });
  }

  if (commandType === "RevokeWorkspacePermissionRule") {
    const targetWorkspaceId =
      (payloadString(payload, "workspaceId") as WorkspaceId | null) ??
      input.canonicalFacts.workspace?.workspaceId ??
      null;
    const ruleId = payloadString(payload, "ruleId");
    const isHuman = helpers.isAuthenticatedHuman(input);
    const isParent = helpers.governanceAuthorizes(
      input.governance,
      principal,
      targetWorkspaceId,
    );
    if (
      targetWorkspaceId === null ||
      ruleId === null ||
      ruleId.trim().length === 0 ||
      (!isHuman && !isParent)
    ) {
      return Effect.fail(
        helpers.denyCommand(input, "RevokeWorkspacePermissionRule", "Denied"),
      );
    }
    return Effect.succeed({
      _tag: "RevokeWorkspacePermissionRuleAuthority",
      principal,
      commandId,
      semanticRequestFingerprint,
      projectId,
      workspaceId: targetWorkspaceId,
      ruleId,
    });
  }

  if (input.submissionContext._tag !== "External") {
    return Effect.fail({
      _tag: "UnsupportedOrigin",
      submissionOrigin: input.submissionContext._tag,
      commandType,
    });
  }
  const workId = payloadString(payload, "workId") as WorkId | null;
  const executionId = payloadString(
    payload,
    "executionId",
  ) as ExecutionId | null;
  const actionId = payloadString(payload, "actionId");
  const work = input.canonicalFacts.work;
  const execution = input.canonicalFacts.execution;
  if (
    !helpers.isAuthenticatedHuman(input) ||
    workId === null ||
    executionId === null ||
    actionId === null ||
    actionId.trim().length === 0 ||
    (work !== undefined &&
      (work.workId !== workId || work.projectId !== projectId)) ||
    (execution !== undefined &&
      (execution.executionId !== executionId ||
        execution.projectId !== projectId ||
        (work !== undefined && execution.workspaceId !== work.workspaceId)))
  ) {
    return Effect.fail(
      helpers.denyCommand(input, "ResolveOutcomeUnknownAction", "Denied"),
    );
  }
  return Effect.succeed({
    _tag: "ResolveOutcomeUnknownAuthority",
    principal,
    commandId,
    semanticRequestFingerprint,
    projectId,
    workId,
    executionId,
    actionId,
  });
};

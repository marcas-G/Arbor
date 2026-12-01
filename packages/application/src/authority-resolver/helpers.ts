import type { Principal, ProjectPolicy, WorkspacePolicy } from "@arbor/domain";
import type {
  AuthOutcome,
  AuthorityDecisionInput,
  AuthorityResolutionError,
  InvocationDecisionInput,
  ParentUserGovernanceFacts,
} from "./types.js";

export const payloadRecord = (payload: unknown): Record<string, unknown> =>
  typeof payload === "object" && payload !== null
    ? (payload as Record<string, unknown>)
    : {};

export const payloadString = (payload: unknown, key: string): string | null => {
  const value = payloadRecord(payload)[key];
  return typeof value === "string" ? value : null;
};

export const payloadNumber = (payload: unknown, key: string): number | null => {
  const value = payloadRecord(payload)[key];
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : null;
};

export const isAuthenticatedHuman = (input: {
  readonly principal: Principal;
  readonly governance: ParentUserGovernanceFacts;
}): boolean =>
  input.principal.startsWith("user:") ||
  input.governance.authenticatedHumans.includes(input.principal);

export const governanceAuthorizes = (
  governance: ParentUserGovernanceFacts,
  principal: Principal,
  target: string | null,
): boolean =>
  target !== null &&
  governance.directParentOf.some(
    (edge) => edge.parentPrincipal === principal && edge.workspaceId === target,
  );

export const denyCommand = (
  input: AuthorityDecisionInput,
  capability: string,
  outcome: AuthOutcome,
): AuthorityResolutionError =>
  outcome === "WrongTarget"
    ? {
        _tag: "GrantScopeInsufficient",
        principal: input.principal,
        commandType: input.envelope.commandType,
        requiredScope: capability,
      }
    : {
        _tag: "NoApplicableGrant",
        principal: input.principal,
        commandType: input.envelope.commandType,
        commandId: input.envelope.commandId,
      };

export const readPolicyNumber = (
  policy: ProjectPolicy | WorkspacePolicy,
  key: string,
  fallback: number,
): number => {
  const value = (policy as Readonly<Record<string, unknown>>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
};

export const addSeconds = (now: string, seconds: number): string =>
  new Date(Date.parse(now) + seconds * 1000).toISOString();

export const deterministicApprovalId = (
  input: InvocationDecisionInput,
): string =>
  input.approvalIdentity === undefined
    ? [
        "apr",
        input.principal,
        input.workspaceId,
        input.executionId,
        input.intent.toolName,
        input.intent.toolVersion,
        input.intent.actionDigest,
        input.controlBasisDigest,
        input.intent.resolvedRegions.join(","),
      ].join(":")
    : [
        "eap",
        input.projectId ?? "unknown-project",
        input.executionId,
        input.approvalIdentity.logicalStepNo,
        input.approvalIdentity.repairAttempt,
        input.approvalIdentity.actionIndex,
        input.approvalIdentity.logicalActionId,
        input.approvalIdentity.callRef,
        input.approvalIdentity.toolInvocationId,
      ].join(":");

import type { CommandRejection } from "../rejection.js";
import {
  arrayOf,
  id,
  literal,
  objectWith,
  oneOf,
  recordOf,
  revision,
  stringValue,
  tagged,
  type Validator,
} from "./primitives.js";

const rejectionDecoders = {
  IdempotencyConflict: tagged("IdempotencyConflict", {
    commandId: id("CommandId"),
  }),
  ProjectResourceUnavailable: tagged("ProjectResourceUnavailable", {
    commandId: id("CommandId"),
  }),
  AuthorityDenied: tagged("AuthorityDenied", { reason: stringValue }),
  RevisionConflict: tagged("RevisionConflict", {
    expected: revision,
    actual: revision,
  }),
  InvalidProjectName: tagged("InvalidProjectName", { reason: stringValue }),
  WorkNotOpen: tagged("WorkNotOpen", { workId: id("WorkId") }),
  TerminalLifecycleMutation: tagged("TerminalLifecycleMutation", {
    entity: stringValue,
    lifecycle: stringValue,
  }),
  RetirePreconditionFailed: tagged("RetirePreconditionFailed", {
    workspaceId: id("WorkspaceId"),
    reason: stringValue,
  }),
  ActiveExecutionConflict: tagged("ActiveExecutionConflict", {
    workspaceId: id("WorkspaceId"),
  }),
  VerificationAcceptanceMismatch: tagged("VerificationAcceptanceMismatch", {
    workId: id("WorkId"),
  }),
  DependencyNotSatisfiable: tagged("DependencyNotSatisfiable", {
    dependencyId: id("DependencyId"),
  }),
  PermissionRevoked: tagged("PermissionRevoked", {
    permissionGrantId: id("PermissionGrantId"),
  }),
  WorkPlanInvalid: tagged("WorkPlanInvalid", { reason: stringValue }),
  FencingRejected: tagged("FencingRejected"),
  ExecutionStopping: tagged("ExecutionStopping"),
  WorkspaceNotFound: tagged("WorkspaceNotFound", {
    workspaceId: id("WorkspaceId"),
  }),
  ExecutionNotFound: tagged("ExecutionNotFound", {
    executionId: id("ExecutionId"),
  }),
  WorkNotFound: tagged("WorkNotFound", { workId: id("WorkId") }),
  FormationProposalNotFound: tagged("FormationProposalNotFound", {
    proposalId: id("FormationProposalId"),
  }),
  ResourceExhausted: tagged("ResourceExhausted", { reason: stringValue }),
  DependencyNotFound: tagged("DependencyNotFound", {
    dependencyId: id("DependencyId"),
  }),
  DeliverableNotFound: tagged("DeliverableNotFound", {
    deliverableId: id("DeliverableId"),
  }),
  VerificationAlreadyOpen: tagged("VerificationAlreadyOpen", {
    workId: id("WorkId"),
  }),
  InvalidVerificationMission: tagged("InvalidVerificationMission", {
    reason: stringValue,
  }),
  VerificationNotFound: tagged("VerificationNotFound", {
    verificationId: id("VerificationId"),
  }),
  AcceptanceAlreadyExists: tagged("AcceptanceAlreadyExists", {
    workId: id("WorkId"),
  }),
  WorktreeNotFound: tagged("WorktreeNotFound", { worktreeId: stringValue }),
  WorktreeAlreadyExists: tagged("WorktreeAlreadyExists", {
    worktreeId: stringValue,
  }),
  WorkspaceNotActive: tagged("WorkspaceNotActive", {
    workspaceId: id("WorkspaceId"),
    lifecycle: literal("Retired"),
  }),
  WorktreeAlreadyRetired: tagged("WorktreeAlreadyRetired", {
    worktreeId: stringValue,
  }),
  ActiveClaimsExist: tagged("ActiveClaimsExist", {
    worktreeId: stringValue,
    claimIds: arrayOf(stringValue),
  }),
  StaleSandboxPolicyInputs: tagged("StaleSandboxPolicyInputs", {
    safeDetails: (details) =>
      objectWith(details, {
        field: oneOf(
          "ActionRevision",
          "ExecutableApprovalRevision",
          "EpisodeRevision",
          "PolicyRevision",
          "WorkspaceRevision",
          "ResourceBoundaryRevision",
          "SandboxHandleBindingDigest",
          "AuthorityBundleRevision",
          "OperatorConfigRevision",
          "ProviderRegistryRevision",
        ),
      }),
  }),
  SandboxPolicySummaryTooLarge: tagged("SandboxPolicySummaryTooLarge"),
  SandboxAuthorityUnavailable: tagged("SandboxAuthorityUnavailable"),
  ExecutionTerminal: tagged("ExecutionTerminal"),
  DecisionExpiryInvalid: tagged("DecisionExpiryInvalid"),
} satisfies Record<CommandRejection["_tag"], Validator>;

export const isCommandRejection = (
  value: unknown,
): value is CommandRejection => {
  const record = recordOf(value);
  if (record === undefined || typeof record._tag !== "string") return false;
  if (!Object.hasOwn(rejectionDecoders, record._tag)) return false;
  const validator = rejectionDecoders[record._tag as CommandRejection["_tag"]];
  return validator?.(value) ?? false;
};

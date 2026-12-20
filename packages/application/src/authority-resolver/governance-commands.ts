import type {
  ExecutionId,
  FormationProposalId,
  PermissionGrantId,
  PluginId,
  PluginVersion,
  VerificationId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { Effect } from "effect";
import type { CommandAuthorityFact } from "../authority.js";
import {
  denyCommand,
  governanceAuthorizes,
  isAuthenticatedHuman,
  payloadNumber,
  payloadString,
} from "./helpers.js";
import {
  resolveBindWorkspaceSandboxPolicyCommand,
  resolveDecideSandboxPolicyCommand,
  resolveGrantPermissionCommand,
  resolveWorkspaceSandboxAuthorizationCommand,
} from "./sandbox-commands.js";
import type {
  AuthorityDecisionInput,
  AuthorityResolutionError,
  AuthorizeCommandFn,
} from "./types.js";

export const externalRuntimeFact = (
  input: AuthorityDecisionInput,
  commandType: "AdmitExecution" | "StopExecution",
  authorizeCommand: AuthorizeCommandFn,
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const payload = input.envelope.payload;
  const principal = input.principal;
  const commandId = input.envelope.commandId;
  const semanticRequestFingerprint = input.semanticRequestFingerprint;
  const projectId = input.envelope.projectId;

  if (commandType === "AdmitExecution") {
    const workspaceId =
      input.canonicalFacts.workspace?.workspaceId ??
      (payloadString(payload, "workspaceId") as WorkspaceId | null);
    const outcome = authorizeCommand(input, "AdmitExecution", workspaceId);
    if (outcome !== "Granted" || workspaceId === null) {
      return Effect.fail(denyCommand(input, "AdmitExecution", outcome));
    }
    const bindingKind =
      payloadString(payload, "bindingKind") === "ExecutionBound"
        ? "ExecutionBound"
        : "WorkspaceMain";
    return Effect.succeed({
      _tag: "AdmitExecutionAuthority",
      submissionOrigin: "External",
      principal,
      commandId,
      semanticRequestFingerprint,
      projectId,
      commandKind: "AdmitExecution",
      workspaceId,
      bindingKind,
    });
  }

  const executionId =
    input.canonicalFacts.execution?.executionId ??
    (payloadString(payload, "executionId") as ExecutionId | null);
  const outcome = authorizeCommand(input, "StopExecution", executionId);
  if (outcome !== "Granted" || executionId === null) {
    return Effect.fail(denyCommand(input, "StopExecution", outcome));
  }
  return Effect.succeed({
    _tag: "StopExecutionAuthority",
    submissionOrigin: "External",
    principal,
    commandId,
    semanticRequestFingerprint,
    projectId,
    commandKind: "StopExecution",
    executionId,
  });
};

const isLocalSingleUserHuman = (input: AuthorityDecisionInput): boolean =>
  String(input.principal) === "user:local" &&
  input.governance.authenticatedHumans.includes(input.principal);

const resolveRetryVerificationCommand = (
  input: AuthorityDecisionInput,
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const commandType = input.envelope.commandType;
  const payload = input.envelope.payload;
  const principal = input.principal;
  const commandId = input.envelope.commandId;
  const semanticRequestFingerprint = input.semanticRequestFingerprint;
  const projectId = input.envelope.projectId;

  // Human-only governance: deliberately bypass authorizeCommand so
  // PermissionGrants (including wildcard grants) cannot confer this recovery
  // authority.
  if (input.submissionContext._tag !== "External") {
    return Effect.fail({
      _tag: "UnsupportedOrigin",
      submissionOrigin: input.submissionContext._tag,
      commandType,
    });
  }
  const payloadWorkId = payloadString(payload, "workId") as WorkId | null;
  const verificationId = payloadString(
    payload,
    "verificationId",
  ) as VerificationId | null;
  const expectedRevision = payloadNumber(payload, "expectedWorkRevision");
  const facts = input.canonicalFacts;
  const work = facts.work;
  const retry = facts.retryVerification;
  const ownerWorkspaceId = work?.workspaceId ?? null;
  const origin = facts.retryVerificationOrigin;
  if (origin !== undefined) {
    const source = retry;
    const exactOriginScope =
      origin.commandId === commandId &&
      origin.projectId === projectId &&
      origin.actor === principal &&
      origin.sourceWorkId === payloadWorkId &&
      origin.sourceVerificationId === verificationId &&
      work !== undefined &&
      work.projectId === projectId &&
      work.workId === origin.sourceWorkId &&
      source !== undefined &&
      source.verificationId === origin.sourceVerificationId &&
      source.workId === origin.sourceWorkId &&
      source.ownerWorkspaceId === ownerWorkspaceId;
    if (!exactOriginScope || ownerWorkspaceId === null) {
      return Effect.fail(denyCommand(input, "RetryVerification", "Denied"));
    }
    const isRoot = facts.project?.rootWorkspaceId === ownerWorkspaceId;
    const humanAuthorized = isRoot
      ? isAuthenticatedHuman(input)
      : isAuthenticatedHuman(input) &&
        (governanceAuthorizes(input.governance, principal, ownerWorkspaceId) ||
          isLocalSingleUserHuman(input));
    if (!humanAuthorized) {
      return Effect.fail(denyCommand(input, "RetryVerification", "Denied"));
    }
    return Effect.succeed({
      _tag: "RetryVerificationReplayOnlyAuthority",
      principal,
      commandId,
      semanticRequestFingerprint,
      projectId,
      targetWorkspaceId: ownerWorkspaceId,
      currentOwnerId: ownerWorkspaceId,
      workId: origin.sourceWorkId,
      verificationId: origin.sourceVerificationId,
    });
  }
  const exact =
    payloadWorkId !== null &&
    verificationId !== null &&
    expectedRevision !== null &&
    work !== undefined &&
    work.projectId === projectId &&
    work.workId === payloadWorkId &&
    work.lifecycle === "Open" &&
    work.revision === expectedRevision &&
    retry !== undefined &&
    retry.verificationId === verificationId &&
    retry.workId === payloadWorkId &&
    retry.targetWorkRevision === expectedRevision &&
    retry.state === "Open" &&
    retry.verifierExecutions.length > 0 &&
    retry.verifierExecutions.every(
      (execution) =>
        execution.projectId === projectId &&
        execution.workspaceId === retry.ownerWorkspaceId &&
        execution.status === "Settled" &&
        execution.executionBound &&
        execution.boundToVerification,
    );
  if (!exact || ownerWorkspaceId === null || retry === undefined) {
    return Effect.fail(denyCommand(input, "RetryVerification", "Denied"));
  }
  const isRoot = facts.project?.rootWorkspaceId === ownerWorkspaceId;
  const humanAuthorized = isRoot
    ? isAuthenticatedHuman(input)
    : isAuthenticatedHuman(input) &&
      (governanceAuthorizes(input.governance, principal, ownerWorkspaceId) ||
        isLocalSingleUserHuman(input));
  if (!humanAuthorized) {
    return Effect.fail(denyCommand(input, "RetryVerification", "Denied"));
  }
  return Effect.succeed({
    _tag: "RetryVerificationAuthority",
    principal,
    commandId,
    semanticRequestFingerprint,
    projectId,
    targetWorkspaceId: ownerWorkspaceId,
    currentOwnerId: ownerWorkspaceId,
    workId: payloadWorkId as WorkId,
    expectedWorkRevision: expectedRevision as number,
    verificationId,
    settledVerifierExecutionIds: retry.verifierExecutions
      .map((execution) => execution.executionId)
      .toSorted(),
  });
};

const resolveWorkAndToolGovernanceCommand = (
  input: AuthorityDecisionInput,
  commandType:
    | "SteerWork"
    | "CancelWork"
    | "RetryWorkExecution"
    | "AcceptWorkOutcome"
    | "RegisterProjectTool"
    | "RevokePermission",
  guarded: (
    capability: string,
    target: string | null,
  ) => AuthorityResolutionError | null,
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const payload = input.envelope.payload;
  const principal = input.principal;
  const commandId = input.envelope.commandId;
  const semanticRequestFingerprint = input.semanticRequestFingerprint;
  const projectId = input.envelope.projectId;
  switch (commandType) {
    case "SteerWork": {
      // Human steer — the fact binds the exact workspace + work.
      const steerWorkspaceId = payloadString(
        payload,
        "workspaceId",
      ) as WorkspaceId | null;
      const steerWorkId = payloadString(payload, "workId") as WorkId | null;
      const error = guarded("SteerWork", steerWorkspaceId);
      if (error !== null || steerWorkspaceId === null || steerWorkId === null) {
        return Effect.fail(error ?? denyCommand(input, "SteerWork", "Denied"));
      }
      return Effect.succeed({
        _tag: "SteerWorkAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        targetWorkspaceId: steerWorkspaceId,
        workId: steerWorkId,
      });
    }
    case "CancelWork": {
      const cancelWorkspaceId = payloadString(
        payload,
        "workspaceId",
      ) as WorkspaceId | null;
      const cancelWorkId = payloadString(payload, "workId") as WorkId | null;
      const error = guarded("CancelWork", cancelWorkspaceId);
      if (
        error !== null ||
        cancelWorkspaceId === null ||
        cancelWorkId === null
      ) {
        return Effect.fail(error ?? denyCommand(input, "CancelWork", "Denied"));
      }
      return Effect.succeed({
        _tag: "CancelWorkAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        targetWorkspaceId: cancelWorkspaceId,
        workId: cancelWorkId,
      });
    }
    case "RetryWorkExecution": {
      if (input.submissionContext._tag !== "External") {
        return Effect.fail({
          _tag: "UnsupportedOrigin",
          submissionOrigin: input.submissionContext._tag,
          commandType,
        });
      }
      const retryWorkspaceId = payloadString(
        payload,
        "workspaceId",
      ) as WorkspaceId | null;
      const retryWorkId = payloadString(payload, "workId") as WorkId | null;
      if (
        !isAuthenticatedHuman(input) ||
        retryWorkspaceId === null ||
        retryWorkId === null
      ) {
        return Effect.fail(denyCommand(input, "RetryWorkExecution", "Denied"));
      }
      return Effect.succeed({
        _tag: "SteerWorkAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        targetWorkspaceId: retryWorkspaceId,
        workId: retryWorkId,
      });
    }
    case "AcceptWorkOutcome": {
      // Parent acceptance — exact-bound to workId + verificationId.
      const acceptWorkId = payloadString(payload, "workId") as WorkId | null;
      const verificationId = payloadString(
        payload,
        "verificationId",
      ) as VerificationId | null;
      const acceptParent =
        input.canonicalFacts.workspace?.workspaceId ??
        input.canonicalFacts.work?.workspaceId ??
        (payloadString(payload, "workspaceId") as WorkspaceId | null);
      const error = guarded("AcceptWorkOutcome", acceptParent);
      if (
        error !== null ||
        acceptWorkId === null ||
        verificationId === null ||
        acceptParent === null
      ) {
        return Effect.fail(
          error ?? denyCommand(input, "AcceptWorkOutcome", "Denied"),
        );
      }
      return Effect.succeed({
        _tag: "AcceptanceAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        targetWorkspaceId: acceptParent,
        workId: acceptWorkId,
        verificationId,
      });
    }
    case "RegisterProjectTool": {
      const error = guarded("RegisterProjectTool", projectId);
      if (error !== null) {
        return Effect.fail(error);
      }
      const pluginId = payloadString(payload, "pluginId") as PluginId | null;
      const pluginVersion = payloadString(
        payload,
        "pluginVersion",
      ) as PluginVersion | null;
      const contentHash = payloadString(payload, "contentHash");
      if (pluginId === null || pluginVersion === null || contentHash === null) {
        return Effect.fail(denyCommand(input, "RegisterProjectTool", "Denied"));
      }
      return Effect.succeed({
        _tag: "RegisterProjectToolAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        pluginId,
        pluginVersion,
        contentHash,
      });
    }
    case "RevokePermission": {
      const permissionGrantId = payloadString(
        payload,
        "permissionGrantId",
      ) as PermissionGrantId | null;
      const error = guarded("RevokePermission", permissionGrantId);
      if (error !== null || permissionGrantId === null) {
        return Effect.fail(
          error ?? denyCommand(input, "RevokePermission", "Denied"),
        );
      }
      return Effect.succeed({
        _tag: "RevokePermissionAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        permissionGrantId,
      });
    }
  }
};

const resolveApprovalCommand = (
  input: AuthorityDecisionInput,
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const commandType = input.envelope.commandType;
  if (input.submissionContext._tag !== "External") {
    return Effect.fail({
      _tag: "UnsupportedOrigin",
      submissionOrigin: input.submissionContext._tag,
      commandType,
    });
  }
  const payload = input.envelope.payload;
  const principal = input.principal;
  const projectId = input.envelope.projectId;
  const approvalId = payloadString(payload, "approvalId");
  const expectedRevision = payloadNumber(payload, "expectedRevision");
  const approval = input.canonicalFacts.approval;
  const execution = input.canonicalFacts.execution;
  const isHuman =
    principal === "user:local" ||
    input.governance.authenticatedHumans.includes(principal);
  const executionValid =
    approval?.executionId === null
      ? true
      : execution !== undefined &&
        approval !== undefined &&
        execution.executionId === approval.executionId &&
        execution.projectId === projectId &&
        execution.workspaceId === approval.workspaceId &&
        execution.status === "Active";
  if (
    !isHuman ||
    approvalId === null ||
    expectedRevision === null ||
    approval === undefined ||
    approval.approvalId !== approvalId ||
    approval.projectId !== projectId ||
    !executionValid
  ) {
    return Effect.fail(denyCommand(input, "ResolveApproval", "Denied"));
  }
  return Effect.succeed({
    _tag: "ApprovalDecisionAuthority",
    principal,
    commandId: input.envelope.commandId,
    semanticRequestFingerprint: input.semanticRequestFingerprint,
    projectId,
    workspaceId: approval.workspaceId,
    executionId: approval.executionId,
    approvalId,
    expectedRevision,
    approvalKind: approval.approvalKind,
  });
};

export const governanceCommandFact = (
  input: AuthorityDecisionInput,
  authorizeCommand: AuthorizeCommandFn,
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const commandType = input.envelope.commandType;
  const payload = input.envelope.payload;
  const principal = input.principal;
  const commandId = input.envelope.commandId;
  const semanticRequestFingerprint = input.semanticRequestFingerprint;
  const projectId = input.envelope.projectId;
  const workspaceId = input.canonicalFacts.workspace?.workspaceId ?? null;

  const guarded = (
    capability: string,
    target: string | null,
  ): AuthorityResolutionError | null => {
    const outcome = authorizeCommand(input, capability, target);
    return outcome === "Granted"
      ? null
      : denyCommand(input, capability, outcome);
  };

  switch (commandType) {
    case "AuthorizeWorkspaceSandbox":
    case "RevokeWorkspaceSandboxAuthorization":
      return resolveWorkspaceSandboxAuthorizationCommand(input, commandType);
    case "CreateProject": {
      const error = guarded("CreateProject", projectId);
      if (error !== null) {
        return Effect.fail(error);
      }
      return Effect.succeed({
        _tag: "CreateProjectAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
      });
    }
    case "RenameProject":
    case "CloseProject": {
      const error = guarded(commandType, projectId);
      if (error !== null) {
        return Effect.fail(error);
      }
      return Effect.succeed({
        _tag: "ProjectGovernanceAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        commandType,
      });
    }
    case "CreateChildWorkspace": {
      const parentWorkspaceId =
        (payloadString(payload, "parentWorkspaceId") as WorkspaceId | null) ??
        input.canonicalFacts.workspace?.parentWorkspaceId ??
        null;
      const error = guarded("CreateChildWorkspace", parentWorkspaceId);
      if (error !== null || parentWorkspaceId === null) {
        return Effect.fail(
          error ?? denyCommand(input, "CreateChildWorkspace", "Denied"),
        );
      }
      return Effect.succeed({
        _tag: "CreateChildWorkspaceAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        parentWorkspaceId,
      });
    }
    case "AssignWork": {
      const error = guarded("AssignWork", workspaceId);
      if (error !== null || workspaceId === null) {
        return Effect.fail(error ?? denyCommand(input, "AssignWork", "Denied"));
      }
      return Effect.succeed({
        _tag: "AssignWorkAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        targetWorkspaceId: workspaceId,
      });
    }
    case "SubmitHumanMessage": {
      // Active-project-workspace exact binding at the authority layer. The
      // human principal comes from the authenticated External context (already
      // authenticated by the caller of resolve); the payload never declares a sender.
      const targetWorkspaceId = payloadString(
        payload,
        "targetWorkspaceId",
      ) as WorkspaceId | null;
      const messageId = payloadString(payload, "messageId");
      const rootWorkspaceId =
        input.canonicalFacts.project?.rootWorkspaceId ?? null;
      const workspaceFact = input.canonicalFacts.workspace;
      const error = guarded("SubmitHumanMessage", targetWorkspaceId);
      if (error !== null) {
        return Effect.fail(error);
      }
      if (targetWorkspaceId === null || messageId === null) {
        return Effect.fail(denyCommand(input, "SubmitHumanMessage", "Denied"));
      }
      const isAdmittedProjectWorkspace =
        workspaceFact !== undefined
          ? workspaceFact.workspaceId === targetWorkspaceId &&
            workspaceFact.projectId === projectId &&
            (workspaceFact.lifecycle === undefined ||
              workspaceFact.lifecycle === "Active")
          : rootWorkspaceId !== null && targetWorkspaceId === rootWorkspaceId;
      if (rootWorkspaceId === null || !isAdmittedProjectWorkspace) {
        return Effect.fail({
          _tag: "GovernanceOverrideDenied",
          principal: input.principal,
          targetWorkspaceId,
        });
      }
      return Effect.succeed({
        _tag: "SubmitHumanMessageAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        targetWorkspaceId,
        messageId,
      });
    }
    case "RetryVerification":
      return resolveRetryVerificationCommand(input);
    case "ResumeConversationResponse":
    case "CancelConversationResponse": {
      const messageId = payloadString(payload, "messageId");
      const rootWorkspaceId =
        input.canonicalFacts.project?.rootWorkspaceId ?? null;
      const error = guarded(commandType, rootWorkspaceId);
      if (error !== null) return Effect.fail(error);
      if (messageId === null || rootWorkspaceId === null) {
        return Effect.fail(denyCommand(input, commandType, "Denied"));
      }
      return Effect.succeed({
        _tag: "ConversationResponseAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        commandKind: commandType,
        messageId,
      });
    }
    case "SelectCurrentWork": {
      const error = guarded("SelectCurrentWork", workspaceId);
      if (error !== null || workspaceId === null) {
        return Effect.fail(
          error ?? denyCommand(input, "SelectCurrentWork", "Denied"),
        );
      }
      return Effect.succeed({
        _tag: "SelectCurrentWorkAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        targetWorkspaceId: workspaceId,
      });
    }
    case "RecordDecision": {
      // Human gate: the fact binds the EXACT proposal being decided;
      // the handler's targetMatches enforces proposalId equality.
      const proposalId = payloadString(
        payload,
        "proposalId",
      ) as FormationProposalId | null;
      const error = guarded("RecordDecision", projectId);
      if (error !== null || proposalId === null) {
        return Effect.fail(
          error ?? denyCommand(input, "RecordDecision", "Denied"),
        );
      }
      return Effect.succeed({
        _tag: "RecordDecisionAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        proposalId,
      });
    }
    case "ResolveApproval":
      return resolveApprovalCommand(input);
    case "ResolveControlApproval": {
      const approvalId = payloadString(payload, "approvalId");
      const error = guarded("ResolveControlApproval", approvalId);
      if (error !== null || approvalId === null) {
        return Effect.fail(
          error ?? denyCommand(input, "ResolveControlApproval", "Denied"),
        );
      }
      return Effect.succeed({
        _tag: "ControlApprovalDecisionAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        approvalId,
      });
    }
    case "ResolveExecutableApproval": {
      const approvalId = payloadString(payload, "approvalId");
      const expectedRevision = payloadNumber(payload, "expectedRevision");
      const approval = input.canonicalFacts.executableApproval;
      const execution = input.canonicalFacts.execution;
      if (
        // Executable approval is a governance decision. The single-user
        // transport has one explicit local human principal; every other
        // human identity must be projected into the trusted governance set.
        // A caller-controlled `user:*` spelling must not approve execution.
        (principal !== "user:local" &&
          !input.governance.authenticatedHumans.includes(principal) &&
          !governanceAuthorizes(
            input.governance,
            principal,
            approval?.workspaceId ?? null,
          )) ||
        approvalId === null ||
        expectedRevision === null ||
        approval === undefined ||
        approval.approvalId !== approvalId ||
        approval.projectId !== projectId ||
        execution === undefined ||
        execution.executionId !== approval.executionId ||
        execution.projectId !== projectId ||
        execution.workspaceId !== approval.workspaceId ||
        execution.status !== "Active"
      ) {
        return Effect.fail(
          denyCommand(input, "ResolveExecutableApproval", "Denied"),
        );
      }
      return Effect.succeed({
        _tag: "ExecutableApprovalDecisionAuthority",
        principal,
        commandId,
        semanticRequestFingerprint,
        projectId,
        approvalId,
        workspaceId: approval.workspaceId,
        executionId: approval.executionId,
        expectedRevision,
      });
    }
    case "SteerWork":
    case "CancelWork":
    case "RetryWorkExecution":
    case "AcceptWorkOutcome":
    case "RegisterProjectTool":
    case "RevokePermission":
      return resolveWorkAndToolGovernanceCommand(input, commandType, guarded);
    case "GrantPermission":
      return resolveGrantPermissionCommand(input, guarded);
    case "BindWorkspaceSandboxPolicy":
      return resolveBindWorkspaceSandboxPolicyCommand(input);
    case "DecideSandboxPolicy":
      return resolveDecideSandboxPolicyCommand(input);
    default:
      return Effect.fail({
        _tag: "UnsupportedOrigin",
        submissionOrigin: input.submissionContext._tag,
        commandType,
      });
  }
};

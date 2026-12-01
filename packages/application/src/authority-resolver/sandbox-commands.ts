import {
  decodeExecutionEpisodeBinding,
  encodeExecutionEpisodeBinding,
  isIsoTimestamp,
  type PermissionGrantId,
  resolveWorkspaceSandboxAuthorization,
} from "@arbor/domain";
import { Effect } from "effect";
import type { CommandAuthorityFact } from "../authority.js";
import {
  denyCommand,
  isAuthenticatedHuman,
  payloadRecord,
  payloadString,
} from "./helpers.js";
import type {
  AuthorityDecisionInput,
  AuthorityResolutionError,
} from "./types.js";

export const resolveWorkspaceSandboxAuthorizationCommand = (
  input: AuthorityDecisionInput,
  commandType:
    | "AuthorizeWorkspaceSandbox"
    | "RevokeWorkspaceSandboxAuthorization",
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const payload = input.envelope.payload;
  const principal = input.principal;
  const commandId = input.envelope.commandId;
  const semanticRequestFingerprint = input.semanticRequestFingerprint;
  const projectId = input.envelope.projectId;
  const workspace = input.canonicalFacts.workspace;
  const context = input.submissionContext;
  const deny = () => Effect.fail(denyCommand(input, commandType, "Denied"));
  if (
    workspace === undefined ||
    workspace.projectId !== projectId ||
    input.canonicalFacts.projectId !== projectId ||
    workspace.lifecycle !== "Active" ||
    workspace.workspaceId !== payloadString(payload, "workspaceId") ||
    context.principal !== principal
  )
    return deny();
  const source = payloadRecord(payloadRecord(payload).source);
  if (
    context._tag === "External" &&
    input.governance.authenticatedHumans.includes(principal) &&
    (commandType === "RevokeWorkspaceSandboxAuthorization" ||
      source.kind === "Human")
  ) {
    return Effect.succeed({
      _tag: "WorkspaceSandboxAuthorizationAuthority",
      principal,
      commandId,
      semanticRequestFingerprint,
      projectId,
      workspaceId: workspace.workspaceId,
      commandKind: commandType,
      source: { kind: "Human" },
    });
  }
  const execution = input.canonicalFacts.execution;
  const snapshot = input.workspaceSandboxAuthorizationSnapshot;
  const now = input.workspaceSandboxAuthorizationNow;
  if (
    commandType !== "AuthorizeWorkspaceSandbox" ||
    context._tag !== "ExecutionOrigin" ||
    source.kind !== "Parent" ||
    workspace.parentWorkspaceId === null ||
    execution === undefined ||
    execution.executionId !== context.executionId ||
    execution.workspaceId !== workspace.parentWorkspaceId ||
    execution.projectId !== projectId ||
    execution.status !== "Active" ||
    execution.episodeBinding === undefined ||
    snapshot === undefined ||
    now === undefined
  )
    return deny();
  const parent = resolveWorkspaceSandboxAuthorization({
    ...snapshot,
    projectId,
    workspaceId: workspace.parentWorkspaceId,
    now,
  });
  if (
    parent._tag !== "Authorized" ||
    parent.authorization.authorizationRevision !==
      source.expectedParentAuthorizationRevision
  )
    return deny();
  return Effect.succeed({
    _tag: "WorkspaceSandboxAuthorizationAuthority",
    principal,
    commandId,
    semanticRequestFingerprint,
    projectId,
    workspaceId: workspace.workspaceId,
    commandKind: commandType,
    source: {
      kind: "Parent",
      parentWorkspaceId: workspace.parentWorkspaceId,
      parentAuthorizationRevision: parent.authorization.authorizationRevision,
      parentExecutionId: context.executionId,
    },
  });
};

export const resolveGrantPermissionCommand = (
  input: AuthorityDecisionInput,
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
  const permissionGrantId = payloadString(
    payload,
    "permissionGrantId",
  ) as PermissionGrantId | null;
  if (payloadRecord(payload).expiresAt === null) {
    const workspace = input.canonicalFacts.workspace;
    const permission = payloadRecord(payload);
    const subject = payloadRecord(permission.subject);
    if (
      input.submissionContext._tag !== "External" ||
      input.submissionContext.principal !== principal ||
      !input.governance.authenticatedHumans.includes(principal) ||
      permissionGrantId === null ||
      permission.issuer !== principal ||
      workspace === undefined ||
      workspace.projectId !== projectId ||
      input.canonicalFacts.projectId !== projectId ||
      workspace.lifecycle !== "Active" ||
      workspace.revision === undefined ||
      !Number.isSafeInteger(workspace.revision) ||
      workspace.revision < 0 ||
      subject._tag !== "WorkspaceAgent" ||
      subject.workspaceId !== workspace.workspaceId ||
      permission.target !== workspace.workspaceId ||
      (permission.capability !== "fs:write" &&
        permission.capability !== "shell:exec")
    ) {
      return Effect.fail(denyCommand(input, "GrantPermission", "Denied"));
    }
    return Effect.succeed({
      _tag: "GrantPermissionAuthority",
      principal,
      commandId,
      semanticRequestFingerprint,
      projectId,
      permissionGrantId,
      workspacePermissionBinding: {
        workspaceId: workspace.workspaceId,
        workspaceRevision: workspace.revision,
      },
    });
  }
  if (payloadString(payload, "capability") === "DecideSandboxPolicy") {
    const targetExecutionId = payloadString(payload, "target");
    const issuer = payloadString(payload, "issuer");
    const subjectValue = payloadRecord(payload).subject;
    const subject =
      typeof subjectValue === "object" &&
      subjectValue !== null &&
      !Array.isArray(subjectValue) &&
      (subjectValue as Record<string, unknown>)._tag === "HumanPrincipal" &&
      typeof (subjectValue as Record<string, unknown>).principal === "string"
        ? ((subjectValue as Record<string, unknown>).principal as string)
        : null;
    const expiresAt = payloadString(payload, "expiresAt");
    const now = input.sandboxPolicyAuthorityNow;
    const snapshot = input.sandboxPolicyGrantIssuerConfigSnapshot;
    const execution = input.canonicalFacts.execution;
    if (
      input.submissionContext._tag !== "External" ||
      permissionGrantId === null ||
      targetExecutionId === null ||
      issuer !== principal ||
      subject === null ||
      subject === issuer ||
      !isAuthenticatedHuman(input) ||
      now === undefined ||
      !isIsoTimestamp(now) ||
      expiresAt === null ||
      !isIsoTimestamp(expiresAt) ||
      Date.parse(expiresAt) <= Date.parse(now) ||
      snapshot === undefined ||
      !Number.isSafeInteger(snapshot.config.revision) ||
      snapshot.config.revision < 1 ||
      !/^[0-9a-f]{64}$/u.test(snapshot.configDigest) ||
      !Number.isSafeInteger(snapshot.authorityBundleRevision) ||
      snapshot.authorityBundleRevision < 1 ||
      !/^[0-9a-f]{64}$/u.test(snapshot.authorityBundleDigest) ||
      !Number.isSafeInteger(snapshot.providerRegistryRevision) ||
      snapshot.providerRegistryRevision < 1 ||
      !/^[0-9a-f]{64}$/u.test(snapshot.providerRegistryDigest) ||
      !Number.isSafeInteger(snapshot.operatorConfigRevision) ||
      snapshot.operatorConfigRevision < 1 ||
      !/^[0-9a-f]{64}$/u.test(snapshot.operatorConfigDigest) ||
      !snapshot.config.issuers.includes(principal) ||
      execution === undefined ||
      execution.executionId !== targetExecutionId ||
      execution.projectId !== projectId ||
      execution.status !== "Active"
    ) {
      return Effect.fail(denyCommand(input, "GrantPermission", "Denied"));
    }
    return Effect.succeed({
      _tag: "GrantPermissionAuthority",
      principal,
      commandId,
      semanticRequestFingerprint,
      projectId,
      permissionGrantId,
      sandboxPolicyIssuerBinding: {
        executionId: execution.executionId,
        operatorConfigRevision: snapshot.operatorConfigRevision,
        operatorConfigDigest: snapshot.operatorConfigDigest,
        authorityBundleRevision: snapshot.authorityBundleRevision,
        authorityBundleDigest: snapshot.authorityBundleDigest,
        providerRegistryRevision: snapshot.providerRegistryRevision,
        providerRegistryDigest: snapshot.providerRegistryDigest,
      },
    });
  }
  const error = guarded("GrantPermission", permissionGrantId);
  if (error !== null || permissionGrantId === null) {
    return Effect.fail(
      error ?? denyCommand(input, "GrantPermission", "Denied"),
    );
  }
  return Effect.succeed({
    _tag: "GrantPermissionAuthority",
    principal,
    commandId,
    semanticRequestFingerprint,
    projectId,
    permissionGrantId,
  });
};

export const resolveBindWorkspaceSandboxPolicyCommand = (
  input: AuthorityDecisionInput,
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const payload = input.envelope.payload;
  const principal = input.principal;
  const commandId = input.envelope.commandId;
  const semanticRequestFingerprint = input.semanticRequestFingerprint;
  const projectId = input.envelope.projectId;
  const context = input.submissionContext;
  const execution = input.canonicalFacts.execution;
  const workspace = input.canonicalFacts.workspace;
  const snapshot = input.workspaceSandboxAuthorizationSnapshot;
  const host = input.workspaceSandboxPolicyHostSnapshot;
  const now = input.workspaceSandboxAuthorizationNow;
  const data = payloadRecord(payload);
  const episode = decodeExecutionEpisodeBinding(data.episodeBinding);
  const deny = () =>
    Effect.fail(denyCommand(input, "BindWorkspaceSandboxPolicy", "Denied"));
  if (
    context._tag !== "System" ||
    context.principal !== principal ||
    context.causationRef !== input.envelope.causationRef ||
    input.canonicalFacts.projectId !== projectId ||
    data.projectId !== projectId ||
    execution === undefined ||
    workspace === undefined ||
    snapshot === undefined ||
    host === undefined ||
    now === undefined ||
    !isIsoTimestamp(now) ||
    execution.executionId !== data.executionId ||
    execution.workspaceId !== data.workspaceId ||
    execution.projectId !== projectId ||
    execution.status !== "Active" ||
    execution.episodeRevision !== data.expectedEpisodeRevision ||
    !Number.isSafeInteger(execution.episodeRevision) ||
    (execution.episodeRevision ?? -1) < 0 ||
    workspace.workspaceId !== execution.workspaceId ||
    workspace.projectId !== projectId ||
    workspace.lifecycle !== "Active" ||
    episode === undefined ||
    execution.episodeBinding === undefined ||
    encodeExecutionEpisodeBinding(episode) !==
      encodeExecutionEpisodeBinding(execution.episodeBinding)
  )
    return deny();
  for (const key of [
    "authorityBundle",
    "providerRegistry",
    "operatorConfig",
  ] as const) {
    if (
      !Number.isSafeInteger(host[`${key}Revision`]) ||
      host[`${key}Revision`] < 1 ||
      !/^[0-9a-f]{64}$/u.test(host[`${key}Digest`])
    )
      return deny();
  }
  const current = resolveWorkspaceSandboxAuthorization({
    ...snapshot,
    projectId,
    workspaceId: workspace.workspaceId,
    now,
  });
  if (
    current._tag !== "Authorized" ||
    current.authorization.authorizationRevision !==
      data.expectedAuthorizationRevision
  )
    return deny();
  return Effect.succeed({
    _tag: "WorkspaceSandboxPolicyBindingAuthority",
    principal,
    commandId,
    semanticRequestFingerprint,
    projectId,
    workspaceId: workspace.workspaceId,
    executionId: execution.executionId,
    episodeBinding: episode,
    episodeRevision: execution.episodeRevision as number,
    workspaceAuthorizationRevision: current.authorization.authorizationRevision,
    ...host,
  });
};

export const resolveDecideSandboxPolicyCommand = (
  input: AuthorityDecisionInput,
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const payload = input.envelope.payload;
  const principal = input.principal;
  const commandId = input.envelope.commandId;
  const semanticRequestFingerprint = input.semanticRequestFingerprint;
  const projectId = input.envelope.projectId;
  const targetExecutionId = payloadString(payload, "executionId");
  const targetWorkspaceId = payloadString(payload, "workspaceId");
  const payloadEpisode = decodeExecutionEpisodeBinding(
    payloadRecord(payload).episodeBinding,
  );
  const episode = input.canonicalFacts.execution;
  const snapshot = input.sandboxPolicyGrantIssuerConfigSnapshot;
  const now = input.sandboxPolicyAuthorityNow;
  const provenance = input.sandboxPolicyGrantIssuerProvenance;
  const selected = input.grants.filter(
    (grant) =>
      grant.state === "Active" &&
      grant.subject?._tag === "HumanPrincipal" &&
      grant.subject.principal === principal &&
      grant.capability === "DecideSandboxPolicy" &&
      grant.target === targetExecutionId &&
      grant.validFrom !== undefined &&
      now !== undefined &&
      Date.parse(grant.validFrom) <= Date.parse(now) &&
      grant.expiresAt != null &&
      Date.parse(now) < Date.parse(grant.expiresAt),
  );
  if (
    input.submissionContext._tag !== "External" ||
    !isAuthenticatedHuman(input) ||
    targetExecutionId === null ||
    targetWorkspaceId === null ||
    payloadString(payload, "projectId") !== projectId ||
    now === undefined ||
    !isIsoTimestamp(now) ||
    snapshot === undefined ||
    episode === undefined ||
    episode.executionId !== targetExecutionId ||
    episode.projectId !== projectId ||
    episode.workspaceId !== targetWorkspaceId ||
    episode.status !== "Active" ||
    !Number.isSafeInteger(episode.episodeRevision) ||
    episode.episodeRevision === undefined ||
    episode.episodeRevision < 0 ||
    episode.episodeBinding === undefined ||
    payloadEpisode === undefined ||
    encodeExecutionEpisodeBinding(payloadEpisode) !==
      encodeExecutionEpisodeBinding(episode.episodeBinding) ||
    selected.length !== 1 ||
    provenance === undefined
  ) {
    return Effect.fail(denyCommand(input, "DecideSandboxPolicy", "Denied"));
  }
  const grant = selected[0];
  if (
    grant === undefined ||
    grant.issuer !== provenance.issuerPrincipal ||
    provenance.permissionGrantId !== grant.permissionGrantId ||
    !snapshot.config.issuers.includes(provenance.issuerPrincipal) ||
    provenance.operatorConfigRevision !== snapshot.operatorConfigRevision ||
    provenance.operatorConfigDigest !== snapshot.operatorConfigDigest ||
    grant.issuer === principal
  ) {
    return Effect.fail(denyCommand(input, "DecideSandboxPolicy", "Denied"));
  }
  return Effect.succeed({
    _tag: "SandboxPolicyDecisionAuthority",
    principal,
    commandId,
    semanticRequestFingerprint,
    projectId,
    workspaceId: episode.workspaceId,
    executionId: episode.executionId,
    episodeBinding: episode.episodeBinding,
    episodeRevision: episode.episodeRevision,
    permissionGrant: grant,
    issuerProvenance: provenance,
    authorityBundleRevision: snapshot.authorityBundleRevision,
    authorityBundleDigest: snapshot.authorityBundleDigest,
    providerRegistryRevision: snapshot.providerRegistryRevision,
    providerRegistryDigest: snapshot.providerRegistryDigest,
    operatorConfigRevision: snapshot.operatorConfigRevision,
    operatorConfigDigest: snapshot.operatorConfigDigest,
  });
};

import type {
  ExecutionId,
  PermissionGrant,
  Principal,
  WorkspaceId,
} from "@arbor/domain";
import type { InvocationApproval, InvocationAuthority } from "@arbor/ports";
import { Context, Effect, Layer } from "effect";
import type { CommandAuthorityFact } from "./authority.js";
import {
  externalRuntimeFact,
  governanceCommandFact,
} from "./authority-resolver/governance-commands.js";
import {
  addSeconds,
  denyCommand,
  deterministicApprovalId,
  governanceAuthorizes,
  isAuthenticatedHuman,
  readPolicyNumber,
} from "./authority-resolver/helpers.js";
import type {
  AuthenticatedPrincipal,
  AuthOutcome,
  AuthorityDecisionInput,
  AuthorityResolutionError,
  AuthorityResolverPortService,
  CanonicalAuthorityFacts,
  CanonicalExecutionSnapshot,
  CanonicalRetryVerificationSnapshot,
  CanonicalWorkSnapshot,
  CanonicalWorkspaceSnapshot,
  InvocationDecisionInput,
  InvocationResolutionError,
  ParentUserGovernanceFacts,
} from "./authority-resolver/types.js";
import { authorizeInvocation } from "./authority-resolver-invocation.js";
import {
  checkWorkspacePermissionModeInvocation,
  resolveWorkspacePermissionModeCommandFact,
} from "./authority-resolver-workspace-modes.js";

/**
 * The Authority Resolver production plane.
 *
 * The resolver is a **pure / deterministic authority-decision boundary**. It
 * produces exact-bound trusted authority facts only; it is side-effect free
 * with respect to canonical state. It MUST NOT invoke the command gateway,
 * mutate canonical state (no repository writes, no event append), consume an
 * `InvocationApproval`, or execute tools. Canonical mutation remains only
 * through the command gateway (DID §10.4).
 *
 * `R = never` is the proof of no I/O / no side effect: every read is of the
 * declared inputs below; the resolver holds no ambient capability.
 */

export type {
  AuthenticatedPrincipal,
  AuthorityDecisionInput,
  AuthorityResolutionError,
  AuthorityResolverPortService,
  CanonicalAuthorityFacts,
  CanonicalExecutionSnapshot,
  CanonicalRetryVerificationSnapshot,
  CanonicalWorkSnapshot,
  CanonicalWorkspaceSnapshot,
  InvocationDecisionInput,
  InvocationResolutionError,
  ParentUserGovernanceFacts,
};

export class AuthorityResolverPort extends Context.Service<
  AuthorityResolverPort,
  AuthorityResolverPortService
>()("arbor/AuthorityResolverPort") {}

type GrantMatch = "Match" | "WrongTarget" | "None";

const matchGrant = (
  grants: ReadonlyArray<PermissionGrant>,
  capability: string,
  target: string | null,
  subject: {
    readonly principal: Principal;
    readonly workspaceId: WorkspaceId | null;
    readonly executionId: ExecutionId | null;
    readonly now: string;
  },
): GrantMatch => {
  let wrongTarget = false;
  for (const grant of grants) {
    if (grant.state !== "Active") {
      continue;
    }
    if (
      grant.subject === undefined ||
      grant.capability === undefined ||
      grant.validFrom === undefined ||
      Date.parse(subject.now) < Date.parse(grant.validFrom) ||
      (grant.expiresAt != null &&
        Date.parse(subject.now) >= Date.parse(grant.expiresAt))
    ) {
      continue;
    }
    const subjectMatches =
      (grant.subject._tag === "HumanPrincipal" &&
        grant.subject.principal === subject.principal) ||
      (grant.subject._tag === "WorkspaceAgent" &&
        grant.subject.workspaceId === subject.workspaceId) ||
      (grant.subject._tag === "Execution" &&
        grant.subject.executionId === subject.executionId);
    if (!subjectMatches) {
      continue;
    }
    if (grant.capability !== capability && grant.capability !== "*") {
      continue;
    }
    if (grant.target != null && grant.target !== target) {
      wrongTarget = true;
      continue;
    }
    return "Match";
  }
  return wrongTarget ? "WrongTarget" : "None";
};

const authorizeCommand = (
  input: AuthorityDecisionInput,
  capability: string,
  target: string | null,
): AuthOutcome => {
  if (isAuthenticatedHuman(input)) {
    return "Granted";
  }
  if (governanceAuthorizes(input.governance, input.principal, target)) {
    return "Granted";
  }
  const match = matchGrant(input.grants, capability, target, {
    principal: input.principal,
    workspaceId:
      input.canonicalFacts.execution?.workspaceId ??
      input.canonicalFacts.workspace?.workspaceId ??
      null,
    executionId: input.canonicalFacts.execution?.executionId ?? null,
    now: input.envelope.issuedAt,
  });
  if (match === "Match") {
    return "Granted";
  }
  return match === "WrongTarget" ? "WrongTarget" : "Denied";
};

const workspacePermissionModeCommandTypes = new Set([
  "SetWorkspacePermissionMode",
  "RevokeWorkspacePermissionRule",
  "ResolveOutcomeUnknownAction",
]);

const resolve = (
  input: AuthorityDecisionInput,
): Effect.Effect<CommandAuthorityFact, AuthorityResolutionError, never> => {
  const commandType = input.envelope.commandType;
  if (commandType === "AdmitExecution" || commandType === "StopExecution") {
    if (input.submissionContext._tag !== "External") {
      return Effect.fail({
        _tag: "UnsupportedOrigin",
        submissionOrigin: input.submissionContext._tag,
        commandType,
      });
    }
    return externalRuntimeFact(input, commandType, authorizeCommand);
  }
  if (workspacePermissionModeCommandTypes.has(commandType)) {
    return resolveWorkspacePermissionModeCommandFact(input, {
      isAuthenticatedHuman,
      governanceAuthorizes,
      denyCommand,
    });
  }
  return governanceCommandFact(input, authorizeCommand);
};

const authorizeInvocationForInput = (input: InvocationDecisionInput) =>
  Effect.gen(function* () {
    yield* checkWorkspacePermissionModeInvocation(input);
    return yield* authorizeInvocation(input, {
      readPolicyNumber,
      isAuthenticatedHuman,
      hasMatchingGrant: (candidate, capability) =>
        matchGrant(candidate.grants, capability, candidate.workspaceId, {
          principal: candidate.principal,
          workspaceId: candidate.workspaceId,
          executionId: candidate.executionId,
          now: candidate.now,
        }) === "Match",
    });
  });

const resolveInvocation = (
  input: InvocationDecisionInput,
): Effect.Effect<InvocationAuthority, InvocationResolutionError, never> =>
  Effect.gen(function* () {
    const allowedCapabilities = yield* authorizeInvocationForInput(input);
    const ttl = readPolicyNumber(input.policy, "authorityTtlSeconds", 900);
    return {
      principal: input.principal,
      workspaceId: input.workspaceId,
      executionId: input.executionId,
      toolName: input.intent.toolName,
      toolVersion: input.intent.toolVersion,
      resourceSpaceIds: input.intent.resolvedRegions,
      allowedCapabilities,
      controlBasisDigest: input.controlBasisDigest,
      expiresAt: addSeconds(input.now, ttl),
      delegationDepth: input.delegationDepth,
    };
  });

const resolveApproval = (
  input: InvocationDecisionInput,
): Effect.Effect<InvocationApproval, InvocationResolutionError, never> =>
  Effect.gen(function* () {
    yield* authorizeInvocationForInput(input);
    const ttl = readPolicyNumber(input.policy, "authorityTtlSeconds", 900);
    return {
      approvalId: deterministicApprovalId(input),
      toolName: input.intent.toolName,
      toolVersion: input.intent.toolVersion,
      actionDigest: input.intent.actionDigest,
      targetResourceSpaceIds: input.intent.resolvedRegions,
      controlBasisDigest: input.controlBasisDigest,
      expiresAt: addSeconds(input.now, ttl),
      consumedBy: null,
    };
  });

export const AuthorityResolverPortLive: Layer.Layer<AuthorityResolverPort> =
  Layer.succeed(AuthorityResolverPort, {
    resolve,
    resolveInvocation,
    resolveApproval,
  });

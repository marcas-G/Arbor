import type { ProjectPolicy, WorkspacePolicy } from "@arbor/domain";
import { Effect } from "effect";
import type {
  InvocationDecisionInput,
  InvocationResolutionError,
} from "./authority-resolver.js";

export const authorizeInvocation = (
  input: InvocationDecisionInput,
  helpers: {
    readonly readPolicyNumber: (
      policy: ProjectPolicy | WorkspacePolicy,
      key: string,
      fallback: number,
    ) => number;
    readonly isAuthenticatedHuman: (input: InvocationDecisionInput) => boolean;
    readonly hasMatchingGrant: (
      input: InvocationDecisionInput,
      capability: string,
    ) => boolean;
  },
): Effect.Effect<ReadonlyArray<string>, InvocationResolutionError, never> => {
  const requested = input.intent.requestedCapabilities;
  if (input.executionRole === "ReadOnlySubagent") {
    if (input.delegationDepth > 1) {
      return Effect.fail({
        _tag: "DelegationCeilingExceeded",
        delegationDepth: input.delegationDepth,
        ceiling: 1,
      });
    }
    if (
      input.intent.sideEffectSemantics !== undefined &&
      input.intent.sideEffectSemantics !== "ReadOnly"
    ) {
      return Effect.fail({
        _tag: "CapabilityCeilingExceeded",
        requested,
        allowed: [],
      });
    }
    const readOnlySubagentCapabilities = new Set(["fs:read"]);
    const allowed = requested.filter((capability) =>
      readOnlySubagentCapabilities.has(capability),
    );
    if (allowed.length !== requested.length) {
      return Effect.fail({
        _tag: "CapabilityCeilingExceeded",
        requested,
        allowed,
      });
    }
    return Effect.succeed(allowed);
  }
  const ceiling = helpers.readPolicyNumber(
    input.policy,
    "delegationCeiling",
    0,
  );
  if (input.executionRole !== "Verifier" && input.delegationDepth > ceiling) {
    return Effect.fail({
      _tag: "DelegationCeilingExceeded",
      delegationDepth: input.delegationDepth,
      ceiling,
    });
  }
  if (input.executionRole === "Verifier") {
    const verifierCapabilities = new Set(["fs:read", "shell:exec"]);
    const allowed = requested.filter((capability) =>
      verifierCapabilities.has(capability),
    );
    if (allowed.length !== requested.length) {
      return Effect.fail({
        _tag: "CapabilityCeilingExceeded",
        requested,
        allowed,
      });
    }
    return Effect.succeed(allowed);
  }
  if (helpers.isAuthenticatedHuman(input))
    return Effect.succeed([...requested]);
  if (requested.every((capability) => capability === "fs:read")) {
    return Effect.succeed([...requested]);
  }
  const covered = new Set(input.workspaceAuthorizationCapabilities ?? []);
  if (requested.every((capability) => covered.has(capability))) {
    return Effect.succeed([...requested]);
  }
  if (input.grants.length === 0) {
    return Effect.fail({
      _tag: "NoApplicableGrant",
      principal: input.principal,
      toolName: input.intent.toolName,
    });
  }
  for (const requestedCapability of requested) {
    if (helpers.hasMatchingGrant(input, requestedCapability)) {
      covered.add(requestedCapability);
    }
  }
  const allowed = requested.filter((capability) => covered.has(capability));
  if (allowed.length !== requested.length) {
    return Effect.fail({
      _tag: "CapabilityCeilingExceeded",
      requested,
      allowed,
    });
  }
  return Effect.succeed(allowed);
};

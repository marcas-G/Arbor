import { resolveAuthorizedWorkspaceSandboxPolicyBinding } from "@arbor/application";
import { effectiveWorkspaceSshAgentForwarding } from "@arbor/domain";
import type { TrustedHostConfigurationSourceService } from "@arbor/ports";
import {
  EnvironmentResolverPort,
  ExecutionRepository,
  ResourceOwnershipRepository,
  SANDBOX_ENV_ALLOWLIST,
  SandboxPolicyDecisionStore,
  TransactionPort,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
  WorktreeStore,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  discoverReadOnlyDependencyOverlays,
  loadAncestorWorkspaceTreePaths,
} from "./dependency-overlays.js";
import { loadSandboxAuthorityBundleSnapshotCurrent } from "./sandbox-authority-bundle.js";
import {
  assembleSandboxProcessPolicy,
  buildWorkspaceBoundaryMounts,
  matchEffectiveProviderEntry,
  resolvePrimaryResourceAddress,
  validateCurrentSandboxDecisionSnapshot,
} from "./sandbox-process-policy/boundary-mounts.js";
import {
  exactSupportedOsProviderEntry,
  exactSupportedOsProviderEntryV2,
  inspectWindowsQualificationAtSandboxAdmission,
  type MaterializedSandboxProcessPolicy,
} from "./sandbox-process-policy/provider-qualification.js";
import { materializeIndependentVerificationProcessPolicy } from "./sandbox-process-policy/verification-policy.js";

export {
  exactSupportedOsProviderEntry,
  exactSupportedOsProviderEntryV2,
  inspectWindowsQualificationAtSandboxAdmission as inspectWindowsQualificationAtP4Admission,
  type MaterializedSandboxProcessPolicy,
  materializeIndependentVerificationProcessPolicy,
};

/** Rebuilds process-local paths from the current source rows. Nothing from
 * this value is persisted or exposed through a public view. */
export const materializeCurrentSandboxProcessPolicy = (input: {
  readonly projectId: import("@arbor/domain").ProjectId;
  readonly workspaceId: import("@arbor/domain").WorkspaceId;
  readonly executionId: import("@arbor/domain").ExecutionId;
  readonly now: string;
  readonly source: TrustedHostConfigurationSourceService | undefined;
}) =>
  Effect.gen(function* () {
    const transaction = yield* TransactionPort;
    const workspaces = yield* WorkspaceRepository;
    const executions = yield* ExecutionRepository;
    const decisions = yield* SandboxPolicyDecisionStore;
    const authorizations = yield* Effect.serviceOption(
      WorkspaceSandboxAuthorizationStore,
    );
    const ownership = yield* ResourceOwnershipRepository;
    const worktrees = yield* WorktreeStore;
    const resolver = yield* EnvironmentResolverPort;
    const authority =
      input.source === undefined
        ? { _tag: "Unavailable" as const, failure: "SourceMissing" as const }
        : yield* loadSandboxAuthorityBundleSnapshotCurrent(
            input.source,
            input.now,
            SANDBOX_ENV_ALLOWLIST,
          );
    if (authority._tag !== "Available") return undefined;

    const rows = yield* transaction
      .transact(
        Effect.gen(function* () {
          const workspace = yield* workspaces.findById(input.workspaceId);
          const execution = yield* executions.findById(input.executionId);
          const episodeRevision = yield* executions.findEpisodeRevision(
            input.executionId,
          );
          const current = yield* decisions.findCurrentForExecution(
            input.projectId,
            input.workspaceId,
            input.executionId,
          );
          const authorizedBinding =
            Option.isNone(current) ||
            current.value.decision.authorityKind !== "WorkspaceAuthorization"
              ? undefined
              : Option.isNone(authorizations)
                ? Option.none()
                : yield* resolveAuthorizedWorkspaceSandboxPolicyBinding(
                    { workspaces, authorizations: authorizations.value },
                    { ...current.value, now: input.now },
                  );
          const workspaceAuthorityCurrent =
            authorizedBinding === undefined || Option.isSome(authorizedBinding);
          const sshAgentForwarding =
            authorizedBinding !== undefined &&
            Option.isSome(authorizedBinding) &&
            effectiveWorkspaceSshAgentForwarding(authorizedBinding.value);
          const claims = yield* ownership.listActiveByWorkspace(
            input.workspaceId,
          );
          const worktreeRows = yield* worktrees.findByWorkspace(
            input.workspaceId,
          );
          const ancestorSourceRoots =
            Option.isSome(workspace) &&
            workspace.value.parentWorkspaceId !== null
              ? yield* loadAncestorWorkspaceTreePaths(
                  workspaces,
                  workspace.value,
                )
              : [];
          return {
            workspace,
            execution,
            episodeRevision,
            current,
            workspaceAuthorityCurrent,
            sshAgentForwarding,
            claims,
            worktreeRows,
            ancestorSourceRoots,
          };
        }),
      )
      .pipe(Effect.option);
    if (Option.isNone(rows)) return undefined;
    const {
      workspace: workspaceOption,
      execution: executionOption,
      episodeRevision,
      current,
      claims,
      worktreeRows,
      ancestorSourceRoots,
    } = rows.value;
    if (
      !rows.value.workspaceAuthorityCurrent ||
      Option.isNone(workspaceOption) ||
      Option.isNone(executionOption) ||
      Option.isNone(episodeRevision) ||
      Option.isNone(current)
    )
      return undefined;
    const workspace = workspaceOption.value;
    const execution = executionOption.value;
    const committed = current.value;
    const result = committed.result;
    const summary = result.effectivePolicySnapshot;
    const bundle = authority.snapshot.bundle;
    const currentEpisode = validateCurrentSandboxDecisionSnapshot({
      projectId: input.projectId,
      workspaceId: input.workspaceId,
      executionId: input.executionId,
      now: input.now,
      workspace,
      execution,
      episodeRevision: episodeRevision.value,
      decision: committed.decision,
      result,
      bundle,
      bundleDigest: authority.snapshot.bundleDigest,
    });
    if (currentEpisode === undefined) return undefined;

    if (summary.kind === "OsEnforced" && summary.osFamily === "Windows") {
      const inspection = yield* inspectWindowsQualificationAtSandboxAdmission({
        source: input.source,
        now: input.now,
        summary,
      });
      if (inspection._tag !== "ManifestVerified") return undefined;
    }

    const providerMatch = matchEffectiveProviderEntry(
      summary,
      committed.decision,
      bundle,
    );
    if (!providerMatch.ok) return undefined;

    const primaryAddress = resolvePrimaryResourceAddress(
      workspace,
      worktreeRows,
      input.projectId,
      input.workspaceId,
    );
    if (primaryAddress === undefined) return undefined;
    const observation = yield* resolver
      .observe(workspace.projectId, workspace.resourceBoundary.addresses)
      .pipe(Effect.option);
    const primaryObservation = yield* resolver
      .observe(workspace.projectId, [primaryAddress])
      .pipe(Effect.option);
    if (Option.isNone(observation) || Option.isNone(primaryObservation))
      return undefined;

    const boundaryMounts = buildWorkspaceBoundaryMounts({
      workspace,
      workspaceId: input.workspaceId,
      summary,
      claims,
      bundle,
      bundleDigest: authority.snapshot.bundleDigest,
      observed: observation.value,
      primary: primaryObservation.value,
    });
    if (boundaryMounts === undefined) return undefined;
    const policy = assembleSandboxProcessPolicy({
      executionId: input.executionId,
      currentEpisode,
      result,
      admittedMounts: boundaryMounts.admittedMounts,
      supportedOsProviderEntry: providerMatch.supportedOsProviderEntry,
      sshAgentForwarding: rows.value.sshAgentForwarding,
    });
    if (policy === undefined) return undefined;
    if (policy.boundary === "OsEnforced" && ancestorSourceRoots.length > 0) {
      const readOnlyDependencyOverlays = policy.admittedMounts
        .filter((mount) => mount.access === "ReadWrite")
        .flatMap((mount) =>
          discoverReadOnlyDependencyOverlays({
            mountRef: mount.ref,
            targetMountRoot: mount.rootPath,
            sourceRoots: ancestorSourceRoots,
          }),
        );
      if (readOnlyDependencyOverlays.length > 0) {
        return {
          policy: { ...policy, readOnlyDependencyOverlays },
          mounts: boundaryMounts.mounts,
        };
      }
    }
    return { policy, mounts: boundaryMounts.mounts };
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

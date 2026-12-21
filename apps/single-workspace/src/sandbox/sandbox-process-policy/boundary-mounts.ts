import { realpathSync } from "node:fs";
import type {
  CanonicalResourceRegion,
  Execution,
  ExecutionId,
  ProjectId,
  ResourceAddress,
  SandboxAuthorityBundleV2,
  SandboxAuthorityBundleV3,
  SandboxPolicyDecision,
  SandboxPolicyDecisionCommittedInternal,
  SandboxProviderQualificationEntryV1,
  Workspace,
  WorkspaceId,
} from "@arbor/domain";
import {
  canonicalRegionString,
  compareUtf8BytesV1,
  encodeExecutionEpisodeBinding,
  encodeNetworkPolicyV1,
  executionEpisode,
  produceSandboxBoundaryV1,
  sandboxEnvironmentBasisDigestOfV1,
  sandboxTargetRefOfRegionV1,
} from "@arbor/domain";
import type {
  ResourceOwnershipClaimRecord,
  SandboxMountBinding,
  SandboxProcessPolicy,
  WorktreeRecord,
} from "@arbor/ports";
import { sha256Hex } from "@arbor/ports";
import {
  exactSupportedOsProviderEntry,
  exactSupportedOsProviderEntryV2,
} from "./provider-qualification.js";

type PrimaryResourceAddress = Extract<
  ResourceAddress,
  { readonly _tag: "FileTree" | "GitWorktree" }
>;

export const validateCurrentSandboxDecisionSnapshot = (input: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId;
  readonly now: string;
  readonly workspace: Workspace;
  readonly execution: Execution;
  readonly episodeRevision: number;
  readonly decision: SandboxPolicyDecision;
  readonly result: SandboxPolicyDecisionCommittedInternal;
  readonly bundle: SandboxAuthorityBundleV2 | SandboxAuthorityBundleV3;
  readonly bundleDigest: string;
}) => {
  const { workspace, execution, decision, result, bundle } = input;
  const currentEpisode = executionEpisode(execution);
  if (
    workspace.lifecycle !== "Active" ||
    execution.state.status !== "Active" ||
    execution.stopRequestedAt !== null ||
    execution.projectId !== input.projectId ||
    execution.workspaceId !== input.workspaceId ||
    execution.executionId !== input.executionId ||
    currentEpisode === undefined ||
    encodeExecutionEpisodeBinding(decision.episodeBinding) !==
      encodeExecutionEpisodeBinding(currentEpisode) ||
    decision.expectedExecutionRevision !== input.episodeRevision ||
    result.executionId !== input.executionId ||
    result.workspaceId !== input.workspaceId ||
    result.projectId !== input.projectId ||
    result.policyRevision !== decision.policyRevision ||
    result.policyDigest !== decision.policyDigest ||
    result.policyRevision !== decision.expectedPolicyRevision + 1 ||
    result.effectivePolicySnapshot.workspaceRevision !== workspace.revision ||
    result.effectivePolicySnapshot.resourceBoundaryRevision !==
      workspace.resourceBoundaryRevision ||
    result.effectivePolicySnapshot.authorityBundleRevision !==
      bundle.bundleRevision ||
    result.effectivePolicySnapshot.authorityBundleDigest !==
      input.bundleDigest ||
    result.effectivePolicySnapshot.operatorConfigRevision !==
      bundle.operatorConfigRevision ||
    result.effectivePolicySnapshot.operatorConfigDigest !==
      bundle.operatorConfigDigest ||
    Date.parse(result.effectivePolicySnapshot.expiresAt) <=
      Date.parse(input.now)
  ) {
    return undefined;
  }
  return currentEpisode;
};

export const matchEffectiveProviderEntry = (
  summary: SandboxPolicyDecisionCommittedInternal["effectivePolicySnapshot"],
  decision: SandboxPolicyDecision,
  bundle: SandboxAuthorityBundleV2 | SandboxAuthorityBundleV3,
):
  | {
      readonly ok: true;
      readonly supportedOsProviderEntry:
        | SandboxProviderQualificationEntryV1
        | undefined;
    }
  | { readonly ok: false } => {
  if (summary.kind === "OsEnforced") {
    const supportedEntry =
      summary.version === 2
        ? exactSupportedOsProviderEntryV2(
            bundle.providerRegistry.entries,
            summary,
          )
        : exactSupportedOsProviderEntry(
            bundle.providerRegistry.entries,
            summary,
          );
    if (
      supportedEntry === undefined ||
      summary.providerRegistryRevision !== bundle.providerRegistryRevision ||
      summary.providerRegistryDigest !== bundle.providerRegistryDigest ||
      decision.providerId !== summary.providerId ||
      decision.profile !== summary.profile ||
      decision.networkPolicy.kind !== "OsEnforced" ||
      JSON.stringify(decision.networkPolicy.policy) !==
        JSON.stringify(summary.networkPolicy) ||
      summary.networkPolicyDigest !==
        sha256Hex(encodeNetworkPolicyV1(summary.networkPolicy)) ||
      supportedEntry.qualificationEvidenceRef === null
    ) {
      return { ok: false };
    }
    return { ok: true, supportedOsProviderEntry: supportedEntry };
  }
  if (
    summary.trustedRuntimeIdentity !== "TrustedLocal" ||
    summary.trustedRuntimeVersion !== "builtin-v1" ||
    summary.profile !== "FullAccess" ||
    summary.networkBoundary !== "Unconfined" ||
    decision.providerId !== "TrustedLocal" ||
    decision.profile !== "FullAccess" ||
    decision.networkPolicy.kind !== "TrustedLocalUnconfinedV1" ||
    decision.networkPolicy.version !== 1
  ) {
    return { ok: false };
  }
  return { ok: true, supportedOsProviderEntry: undefined };
};

export const resolvePrimaryResourceAddress = (
  workspace: Workspace,
  worktreeRows: ReadonlyArray<WorktreeRecord>,
  projectId: ProjectId,
  workspaceId: WorkspaceId,
): PrimaryResourceAddress | undefined => {
  const activeWorktrees = worktreeRows.filter(
    (record) => record.state === "Active",
  );
  if (activeWorktrees.length > 1) return undefined;
  const worktree = activeWorktrees[0];
  let primaryAddress: PrimaryResourceAddress | undefined = worktree?.address;
  if (
    worktree !== undefined &&
    (worktree.projectId !== projectId || worktree.workspaceId !== workspaceId)
  )
    return undefined;
  if (primaryAddress === undefined) {
    const fileTrees = workspace.resourceBoundary.addresses.filter(
      (address): address is Extract<ResourceAddress, { _tag: "FileTree" }> =>
        address._tag === "FileTree" && address.path.length > 0,
    );
    if (fileTrees.length !== 1) return undefined;
    primaryAddress = fileTrees[0];
  }
  return primaryAddress;
};

const canonicalRegionSet = (regions: ReadonlyArray<CanonicalResourceRegion>) =>
  [...new Set(regions.map(canonicalRegionString))].sort(compareUtf8BytesV1);

export const buildWorkspaceBoundaryMounts = (input: {
  readonly workspace: Workspace;
  readonly workspaceId: WorkspaceId;
  readonly summary: SandboxPolicyDecisionCommittedInternal["effectivePolicySnapshot"];
  readonly claims: ReadonlyArray<ResourceOwnershipClaimRecord>;
  readonly bundle: SandboxAuthorityBundleV2 | SandboxAuthorityBundleV3;
  readonly bundleDigest: string;
  readonly observed: {
    readonly entries: ReadonlyArray<{
      readonly address: ResourceAddress;
      readonly resolved: CanonicalResourceRegion;
    }>;
    readonly changedRegions: ReadonlyArray<CanonicalResourceRegion>;
  };
  readonly primary: {
    readonly entries: ReadonlyArray<{
      readonly address: ResourceAddress;
      readonly resolved: CanonicalResourceRegion;
    }>;
    readonly changedRegions: ReadonlyArray<CanonicalResourceRegion>;
  };
}) => {
  const { workspace, summary, observed, primary, bundle } = input;
  if (
    canonicalRegionSet(observed.entries.map((entry) => entry.resolved)).join(
      "\n",
    ) !== canonicalRegionSet(observed.changedRegions).join("\n") ||
    canonicalRegionSet(primary.entries.map((entry) => entry.resolved)).join(
      "\n",
    ) !== canonicalRegionSet(primary.changedRegions).join("\n") ||
    primary.entries.length !== 1
  )
    return undefined;
  const primaryRegion = primary.entries[0]?.resolved;
  if (primaryRegion === undefined) return undefined;
  const boundary = produceSandboxBoundaryV1(
    {
      workspaceId: input.workspaceId,
      resourceBoundaryRevision: workspace.resourceBoundaryRevision,
      responsibilityRevision: workspace.responsibilityRevision,
      boundary: workspace.resourceBoundary,
      resolvedRegions: observed.entries.map((entry) => entry.resolved),
      primaryResourceRegion: primaryRegion,
      ownershipClaims: input.claims,
      policyKind: summary.kind,
      profile: summary.profile,
    },
    sha256Hex,
  );
  if (
    boundary === undefined ||
    boundary.resourceBoundaryDigest !== summary.resourceBoundaryDigest ||
    boundary.sandboxHandleBindingDigest !==
      summary.sandboxHandleBindingDigest ||
    JSON.stringify(boundary.mounts) !== JSON.stringify(summary.mounts)
  )
    return undefined;
  const targetToEntry = new Map<string, (typeof observed.entries)[number]>();
  for (const entry of observed.entries) {
    const target = sandboxTargetRefOfRegionV1(entry.resolved, sha256Hex);
    if (target === undefined) return undefined;
    const key = `${target.resourceSpace}:${target.regionIdentityDigest}`;
    const prior = targetToEntry.get(key);
    if (
      prior !== undefined &&
      canonicalRegionString(prior.resolved) !==
        canonicalRegionString(entry.resolved)
    )
      return undefined;
    targetToEntry.set(key, entry);
  }
  const mounts: SandboxMountBinding[] = [];
  const admittedMounts: Array<{
    ref: string;
    rootPath: string;
    access: "ReadOnly" | "ReadWrite";
  }> = [];
  for (const mount of summary.mounts) {
    const key = `${mount.targetRef.resourceSpace}:${mount.targetRef.regionIdentityDigest}`;
    const entry = targetToEntry.get(key);
    if (
      entry === undefined ||
      mount.targetRef.resourceSpace !== "filesystem" ||
      (entry.address._tag !== "FileTree" &&
        entry.address._tag !== "GitWorktree")
    )
      return undefined;
    let rootPath: string;
    try {
      rootPath = realpathSync(entry.address.path);
    } catch {
      return undefined;
    }
    mounts.push({
      ref: mount.mountId,
      address: entry.address,
      region: entry.resolved,
      access: mount.access,
    });
    admittedMounts.push({
      ref: mount.mountId,
      rootPath,
      access: mount.access,
    });
  }
  if (
    mounts.length !== summary.mounts.length ||
    !mounts.some((mount) => mount.ref === "workspace")
  )
    return undefined;
  const limits = bundle.operatorConfig.limitsByProfile.find(
    (entry) => entry.profile === summary.profile,
  )?.limits;
  if (limits === undefined) return undefined;
  const expectedBasis =
    summary.kind === "OsEnforced"
      ? sandboxEnvironmentBasisDigestOfV1(
          {
            version: 1,
            kind: "OsEnforced",
            workspaceId: input.workspaceId,
            resourceBoundaryRevision: boundary.resourceBoundaryRevision,
            mounts: boundary.mounts,
            environmentAllowlist: bundle.operatorConfig.environmentAllowlist,
            limits,
            authorityBundleRevision: bundle.bundleRevision,
            authorityBundleDigest: input.bundleDigest,
            providerRegistryRevision: bundle.providerRegistryRevision,
            providerRegistryDigest: bundle.providerRegistryDigest,
            qualificationEvidenceRef: summary.qualificationEvidenceRef,
          },
          sha256Hex,
        )
      : sandboxEnvironmentBasisDigestOfV1(
          {
            version: 1,
            kind: "TrustedLocalUnconfinedV1",
            workspaceId: input.workspaceId,
            resourceBoundaryRevision: boundary.resourceBoundaryRevision,
            mounts: boundary.mounts,
            environmentAllowlist: bundle.operatorConfig.environmentAllowlist,
            limits,
            authorityBundleRevision: bundle.bundleRevision,
            authorityBundleDigest: input.bundleDigest,
            operatorConfigRevision: bundle.operatorConfigRevision,
            operatorConfigDigest: bundle.operatorConfigDigest,
            trustedRuntimeVersion: "builtin-v1",
          },
          sha256Hex,
        );
  if (expectedBasis !== summary.sandboxEnvironmentBasisDigest) return undefined;
  return { mounts, admittedMounts };
};

export const assembleSandboxProcessPolicy = (input: {
  readonly executionId: ExecutionId;
  readonly currentEpisode: NonNullable<ReturnType<typeof executionEpisode>>;
  readonly result: SandboxPolicyDecisionCommittedInternal;
  readonly admittedMounts: ReadonlyArray<{
    readonly ref: string;
    readonly rootPath: string;
    readonly access: "ReadOnly" | "ReadWrite";
  }>;
  readonly supportedOsProviderEntry:
    | SandboxProviderQualificationEntryV1
    | undefined;
  readonly sshAgentForwarding?: boolean | undefined;
}): SandboxProcessPolicy | undefined => {
  const { result, admittedMounts, supportedOsProviderEntry } = input;
  const summary = result.effectivePolicySnapshot;
  const osProviderBinding =
    summary.kind === "OsEnforced" &&
    supportedOsProviderEntry !== undefined &&
    supportedOsProviderEntry.qualificationEvidenceRef !== null
      ? {
          enforcementRuleSetDigest:
            supportedOsProviderEntry.tuple.enforcementRuleSetDigest,
          qualificationEvidenceRef:
            supportedOsProviderEntry.qualificationEvidenceRef,
        }
      : undefined;
  if (summary.kind === "OsEnforced" && osProviderBinding === undefined)
    return undefined;
  const commonPolicy = {
    executionId: input.executionId,
    episodeBinding: input.currentEpisode,
    sandboxHandleId: `sbx_${input.executionId}`,
    policyRevision: result.policyRevision,
    expiresAt: summary.expiresAt,
    policyDigest: result.policyDigest,
    ...(result.version === 3
      ? {
          workspaceAuthorizationRevision: result.workspaceAuthorizationRevision,
        }
      : {}),
    admittedMounts,
    environmentAllowlist: summary.environmentAllowlist,
    limits: summary.limits,
    auditRefs: summary.auditRefs,
  };
  if (summary.kind !== "OsEnforced") {
    return {
      ...commonPolicy,
      kind: "TrustedLocalUnconfinedRuntimePolicy",
      profile: "FullAccess",
      providerId: "TrustedLocal",
      providerVersion: "builtin-v1",
      capabilityRevision: "builtin-v1",
      boundary: "TrustedLocal",
      trustedRuntimeIdentity: "TrustedLocal",
      trustedRuntimeVersion: "builtin-v1",
      networkBoundary: "Unconfined",
    };
  }
  if (osProviderBinding === undefined) return undefined;
  const sshForwardingField =
    input.sshAgentForwarding === true ? { sshAgentForwarding: true } : {};
  return summary.version === 2
    ? {
        ...commonPolicy,
        ...osProviderBinding,
        kind: "OsEnforcedProcessPolicyV2" as const,
        profile: summary.profile,
        providerId: summary.providerId,
        providerVersion: summary.providerVersion,
        capabilityRevision: String(summary.capabilityRevision),
        boundary: "OsEnforced" as const,
        networkPolicy: summary.networkPolicy,
        networkBrokerControls: summary.networkBrokerControls,
        ...sshForwardingField,
      }
    : {
        ...commonPolicy,
        ...osProviderBinding,
        kind: "OsEnforcedProcessPolicy",
        profile: summary.profile,
        providerId: summary.providerId,
        providerVersion: summary.providerVersion,
        capabilityRevision: String(summary.capabilityRevision),
        boundary: "OsEnforced",
        networkPolicy: summary.networkPolicy,
        ...sshForwardingField,
      };
};

import type { DecideSandboxPolicyPayload } from "@arbor/application";
import {
  type CanonicalResourceRegion,
  canonicalRegionString,
  compareUtf8BytesV1,
  encodeSandboxEnforcementRuleSetV1,
  encodeSandboxEnforcementRuleSetV2,
  executionEpisode,
  produceSandboxBoundaryV1,
  type ResourceAddress,
  type SandboxAuthorityBundleSnapshotCurrent,
  type SandboxPolicyPreconditionsV1,
  type SandboxProfile,
  type SandboxProviderQualificationEntryV1,
  sandboxEnforcementRuleSetV1ForProvider,
  sandboxEnforcementRuleSetV2ForProvider,
  type Workspace,
} from "@arbor/domain";
import {
  sha256Hex,
  type TransactionOperationalFailure,
  type TransactionScope,
  type WorktreeRecord,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { sandboxPolicyCurrentHostV1 } from "../current-sandbox-authority-snapshot-port.js";
import {
  type CapturedInputs,
  type CurrentSourceReadError,
  type CurrentSourceRows,
  errorMessage,
  isTransactionOperationalFailure,
  operationalFailure,
  type PreparedInputs,
  type SandboxPolicyDecisionPreparationDependencies,
} from "./types.js";

export const readCurrentSourceRows = (
  dependencies: SandboxPolicyDecisionPreparationDependencies,
  payload: DecideSandboxPolicyPayload,
): Effect.Effect<CurrentSourceRows, CurrentSourceReadError, TransactionScope> =>
  Effect.gen(function* () {
    const workspace = yield* dependencies.workspaces.findById(
      payload.workspaceId,
    );
    const execution = yield* dependencies.executions.findById(
      payload.executionId,
    );
    const episodeRevision = yield* dependencies.executions.findEpisodeRevision(
      payload.executionId,
    );
    const currentDecision =
      yield* dependencies.decisions.findCurrentForExecution(
        payload.projectId,
        payload.workspaceId,
        payload.executionId,
      );
    const ownershipClaims = yield* dependencies.ownership.listActiveByWorkspace(
      payload.workspaceId,
    );
    const worktrees = yield* dependencies.worktrees.findByWorkspace(
      payload.workspaceId,
    );
    return {
      workspace,
      execution,
      episodeRevision,
      latestPolicyRevision: Option.isSome(currentDecision)
        ? currentDecision.value.decision.policyRevision
        : 0,
      ownershipClaims,
      worktrees,
    } satisfies CurrentSourceRows;
  });

export const capturedFromRows = (
  rows: CurrentSourceRows,
): CapturedInputs | undefined =>
  Option.isSome(rows.workspace) &&
  Option.isSome(rows.execution) &&
  Option.isSome(rows.episodeRevision)
    ? {
        workspace: rows.workspace.value,
        execution: rows.execution.value,
        episodeRevision: rows.episodeRevision.value,
        latestPolicyRevision: rows.latestPolicyRevision,
        ownershipClaims: rows.ownershipClaims,
        worktrees: rows.worktrees,
      }
    : undefined;

export const capture = (
  dependencies: SandboxPolicyDecisionPreparationDependencies,
  payload: DecideSandboxPolicyPayload,
): Effect.Effect<CapturedInputs, TransactionOperationalFailure> =>
  dependencies.transaction
    .transact(
      readCurrentSourceRows(dependencies, payload).pipe(
        Effect.flatMap((rows) => {
          const captured = capturedFromRows(rows);
          return captured === undefined
            ? Effect.fail(
                operationalFailure(
                  "required Workspace or Execution source row is missing",
                ),
              )
            : Effect.succeed(captured);
        }),
      ),
    )
    .pipe(
      Effect.mapError((cause) =>
        isTransactionOperationalFailure(cause)
          ? cause
          : operationalFailure(errorMessage(cause)),
      ),
    );

export const primaryAddressOf = (
  workspace: Workspace,
  worktrees: ReadonlyArray<WorktreeRecord>,
): ResourceAddress | undefined => {
  const active = worktrees.filter((record) => record.state === "Active");
  if (active.length > 1) return undefined;
  const managed = active[0];
  if (managed !== undefined) return managed.address;
  const fileTrees = workspace.resourceBoundary.addresses.filter(
    (address): address is Extract<ResourceAddress, { _tag: "FileTree" }> =>
      address._tag === "FileTree" && address.path.length > 0,
  );
  return fileTrees.length === 1 ? fileTrees[0] : undefined;
};

export const samePrimaryAddress = (
  left: ResourceAddress,
  right: ResourceAddress,
): boolean => JSON.stringify(left) === JSON.stringify(right);

export const resolvedObservationIsConsistent = (observation: {
  readonly entries: ReadonlyArray<{
    readonly resolved: CanonicalResourceRegion;
  }>;
  readonly changedRegions: ReadonlyArray<CanonicalResourceRegion>;
}): boolean => {
  const fromEntries = observation.entries.map((entry) =>
    canonicalRegionString(entry.resolved),
  );
  const fromRegions = observation.changedRegions.map(canonicalRegionString);
  const sortedUnique = (values: ReadonlyArray<string>) =>
    [...new Set(values)].sort(compareUtf8BytesV1);
  const entriesSet = sortedUnique(fromEntries);
  const regionsSet = sortedUnique(fromRegions);
  return (
    fromEntries.length === entriesSet.length &&
    fromRegions.length === regionsSet.length &&
    entriesSet.length === regionsSet.length &&
    entriesSet.every((value, index) => value === regionsSet[index])
  );
};

export const limitsForProfile = (
  snapshot: SandboxAuthorityBundleSnapshotCurrent,
  profile: SandboxProfile,
) =>
  snapshot.bundle.operatorConfig.limitsByProfile.find(
    (entry) => entry.profile === profile,
  )?.limits;

export const exactSupportedProviderEntry = (
  snapshot: SandboxAuthorityBundleSnapshotCurrent,
  payload: DecideSandboxPolicyPayload,
  currentHost: ReturnType<typeof sandboxPolicyCurrentHostV1>,
): SandboxProviderQualificationEntryV1 | undefined => {
  if (
    currentHost === undefined ||
    snapshot.bundle.version !== 3 ||
    payload.networkPolicy.kind !== "OsEnforced" ||
    payload.providerVersion === undefined ||
    payload.capabilityRevision === undefined
  )
    return undefined;
  const ruleSet = sandboxEnforcementRuleSetV1ForProvider(payload.providerId);
  if (ruleSet === undefined) return undefined;
  const ruleSetDigest = sha256Hex(encodeSandboxEnforcementRuleSetV1(ruleSet));
  const exact = snapshot.bundle.providerRegistry.entries.filter(
    (entry) =>
      entry.providerId === payload.providerId &&
      entry.providerVersion === payload.providerVersion &&
      entry.capabilityRevision === payload.capabilityRevision &&
      entry.osFamily === currentHost.osFamily &&
      entry.osBuild === currentHost.osBuild &&
      entry.tuple.profile === payload.profile &&
      entry.tuple.networkMode === payload.networkPolicy.policy.mode &&
      entry.tuple.networkPolicyCodecVersion === 1 &&
      entry.tuple.enforcementRuleSetDigest === ruleSetDigest,
  );
  return exact.length === 1 &&
    exact[0]?.status === "Supported" &&
    exact[0].qualificationEvidenceRef !== null
    ? exact[0]
    : undefined;
};

export const exactSupportedProviderEntryV2 = (
  snapshot: SandboxAuthorityBundleSnapshotCurrent,
  payload: DecideSandboxPolicyPayload,
  currentHost: ReturnType<typeof sandboxPolicyCurrentHostV1>,
): SandboxProviderQualificationEntryV1 | undefined => {
  if (
    currentHost?.osFamily !== "Linux" ||
    payload.networkPolicy.kind !== "OsEnforced" ||
    payload.providerVersion === undefined ||
    payload.capabilityRevision === undefined
  )
    return undefined;
  const ruleSet = sandboxEnforcementRuleSetV2ForProvider(payload.providerId);
  if (ruleSet === undefined) return undefined;
  const ruleSetDigest = sha256Hex(encodeSandboxEnforcementRuleSetV2(ruleSet));
  const exact = snapshot.bundle.providerRegistry.entries.filter(
    (entry) =>
      entry.providerId === payload.providerId &&
      entry.providerVersion === payload.providerVersion &&
      entry.capabilityRevision === payload.capabilityRevision &&
      entry.osFamily === "Linux" &&
      entry.osBuild === currentHost.osBuild &&
      entry.tuple.profile === payload.profile &&
      entry.tuple.networkMode === payload.networkPolicy.policy.mode &&
      entry.tuple.networkPolicyCodecVersion === 1 &&
      entry.tuple.enforcementRuleSetDigest === ruleSetDigest,
  );
  return exact.length === 1 &&
    exact[0]?.status === "Supported" &&
    exact[0].qualificationEvidenceRef !== null
    ? exact[0]
    : undefined;
};

export const makeCurrentPreconditions = (
  payload: DecideSandboxPolicyPayload,
  captured: CapturedInputs | undefined,
  prepared: PreparedInputs | undefined,
  authoritySnapshot: SandboxAuthorityBundleSnapshotCurrent | undefined,
): SandboxPolicyPreconditionsV1 => {
  const bundle = authoritySnapshot?.bundle;
  const forceMismatch = prepared === undefined || captured === undefined;
  const differentRevision = (expected: number): number =>
    expected === Number.MAX_SAFE_INTEGER ? expected - 1 : expected + 1;
  const common = {
    expectedEpisodeRevision: forceMismatch
      ? differentRevision(payload.expectedEpisodeRevision)
      : captured.episodeRevision,
    latestCommittedPolicyRevision: captured?.latestPolicyRevision ?? 0,
    episodeBinding:
      (captured === undefined
        ? undefined
        : executionEpisode(captured.execution)) ?? payload.episodeBinding,
    workspaceRevision: forceMismatch
      ? differentRevision(payload.expectedWorkspaceRevision)
      : (captured?.workspace.revision ?? 0),
    resourceBoundaryRevision: forceMismatch
      ? differentRevision(payload.expectedResourceBoundaryRevision)
      : (captured?.workspace.resourceBoundaryRevision ?? 0),
    sandboxHandleBindingDigest:
      prepared?.summary.sandboxHandleBindingDigest ?? "0".repeat(64),
    authorityBundleRevision:
      bundle?.bundleRevision ??
      differentRevision(payload.expectedAuthorityBundleRevision),
    authorityBundleDigest: authoritySnapshot?.bundleDigest ?? "0".repeat(64),
    operatorConfigRevision:
      bundle?.operatorConfigRevision ??
      differentRevision(payload.expectedOperatorConfigRevision),
    operatorConfigDigest: bundle?.operatorConfigDigest ?? "0".repeat(64),
  };
  if (payload.networkPolicy.kind === "OsEnforced")
    return {
      ...common,
      kind: "OsEnforced",
      providerRegistryRevision:
        bundle?.providerRegistryRevision ??
        differentRevision(payload.expectedProviderRegistryRevision ?? 1),
      providerRegistryDigest: bundle?.providerRegistryDigest ?? "0".repeat(64),
    };
  return { ...common, kind: "TrustedLocalUnconfinedV1" };
};

export const evaluateCurrentPreconditions = (
  payload: DecideSandboxPolicyPayload,
  rows: CurrentSourceRows,
  preparedByPayload: WeakMap<object, PreparedInputs>,
  authoritySnapshot: SandboxAuthorityBundleSnapshotCurrent | undefined,
): SandboxPolicyPreconditionsV1 => {
  const captured = capturedFromRows(rows);
  const prepared = preparedByPayload.get(payload);
  preparedByPayload.delete(payload);
  if (
    captured === undefined ||
    prepared === undefined ||
    captured.workspace.lifecycle !== "Active" ||
    captured.workspace.revision !== prepared.captured.workspace.revision ||
    captured.workspace.resourceBoundaryRevision !==
      prepared.captured.workspace.resourceBoundaryRevision ||
    captured.workspace.responsibilityRevision !==
      prepared.captured.workspace.responsibilityRevision ||
    JSON.stringify(captured.workspace.resourceBoundary) !==
      JSON.stringify(prepared.boundary)
  )
    return makeCurrentPreconditions(
      payload,
      captured,
      undefined,
      authoritySnapshot,
    );
  const activePrimary = primaryAddressOf(
    captured.workspace,
    captured.worktrees,
  );
  if (
    activePrimary === undefined ||
    !samePrimaryAddress(activePrimary, prepared.primaryAddress)
  )
    return makeCurrentPreconditions(
      payload,
      captured,
      undefined,
      authoritySnapshot,
    );
  const boundary = produceSandboxBoundaryV1(
    {
      workspaceId: captured.workspace.workspaceId,
      resourceBoundaryRevision: captured.workspace.resourceBoundaryRevision,
      responsibilityRevision: captured.workspace.responsibilityRevision,
      boundary: captured.workspace.resourceBoundary,
      resolvedRegions: prepared.resolvedRegions,
      primaryResourceRegion: prepared.primaryRegion,
      ownershipClaims: captured.ownershipClaims,
      policyKind: prepared.kind,
      profile: prepared.profile,
    },
    sha256Hex,
  );
  return makeCurrentPreconditions(
    payload,
    captured,
    boundary === undefined
      ? undefined
      : {
          ...prepared,
          summary: {
            ...prepared.summary,
            sandboxHandleBindingDigest: boundary.sandboxHandleBindingDigest,
          },
        },
    authoritySnapshot,
  );
};

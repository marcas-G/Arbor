import type { DecideSandboxPolicyPayload } from "@arbor/application";
import {
  type EffectivePolicySummaryV1,
  type EffectivePolicySummaryV2,
  encodeExecutionEpisodeBinding,
  executionEpisode,
  isIsoTimestamp,
  networkBrokerControlsV1ForMode,
  networkBrokerControlsV2ForMode,
  networkPolicyDigestV1,
  type SandboxAuthorityBundleSnapshotCurrent,
  type SandboxProfile,
  type SandboxProviderQualificationEntryV1,
  sandboxEnvironmentBasisDigestOfV1,
} from "@arbor/domain";
import { sha256Hex } from "@arbor/ports";
import {
  fixedWindowsNativeProductionArtifactPaths,
  inspectWindowsNativeQualificationForRegistryEntryV3,
} from "@arbor/sandbox-windows";
import { Effect } from "effect";
import { sandboxPolicyCurrentHostV1 } from "../current-sandbox-authority-snapshot-port.js";
import {
  exactSupportedProviderEntry,
  exactSupportedProviderEntryV2,
} from "./queries.js";
import {
  type CapturedInputs,
  type DecisionAuthority,
  operationalFailure,
  type PreparedInputs,
  type QualificationProbeFn,
  type SandboxPolicyDecisionPreparationDependencies,
  type SandboxPolicyPreparationReasonCode,
} from "./types.js";

export const validateAuthorityForDecision = (input: {
  readonly payload: DecideSandboxPolicyPayload;
  readonly authority: DecisionAuthority;
  readonly captured: CapturedInputs;
  readonly authoritySnapshot: SandboxAuthorityBundleSnapshotCurrent | undefined;
  readonly probe: QualificationProbeFn;
}) =>
  Effect.gen(function* () {
    const { payload, authority, captured, authoritySnapshot, probe } = input;
    const workspace = captured.workspace;
    const execution = captured.execution;
    const bundle = authoritySnapshot?.bundle;
    const episode = executionEpisode(execution);
    const authorityFailureReason:
      | SandboxPolicyPreparationReasonCode
      | undefined =
      bundle === undefined || authoritySnapshot === undefined
        ? "AuthoritySnapshotUnavailable"
        : workspace.projectId !== payload.projectId
          ? "WorkspaceProjectMismatch"
          : workspace.lifecycle !== "Active"
            ? "WorkspaceInactive"
            : execution.projectId !== payload.projectId
              ? "ExecutionProjectMismatch"
              : execution.workspaceId !== payload.workspaceId
                ? "ExecutionWorkspaceMismatch"
                : execution.state.status !== "Active"
                  ? "ExecutionInactive"
                  : episode === undefined ||
                      encodeExecutionEpisodeBinding(episode) !==
                        encodeExecutionEpisodeBinding(payload.episodeBinding)
                    ? "EpisodeMissingOrMismatch"
                    : authority.authorityBundleRevision !==
                        bundle.bundleRevision
                      ? "AuthorityBundleRevisionMismatch"
                      : authority.authorityBundleDigest !==
                          authoritySnapshot.bundleDigest
                        ? "AuthorityBundleDigestMismatch"
                        : authority.operatorConfigRevision !==
                            bundle.operatorConfigRevision
                          ? "AuthorityOperatorRevisionMismatch"
                          : authority.operatorConfigDigest !==
                              bundle.operatorConfigDigest
                            ? "AuthorityOperatorDigestMismatch"
                            : undefined;
    if (authorityFailureReason !== undefined) {
      yield* probe(
        "Authority",
        "Failure",
        operationalFailure("sandbox authority or active Execution is stale"),
        authorityFailureReason,
      );
      return yield* Effect.fail(
        operationalFailure("sandbox authority or active Execution is stale"),
      );
    }
    if (bundle === undefined || authoritySnapshot === undefined)
      return yield* Effect.fail(
        operationalFailure("sandbox authority snapshot is unavailable"),
      );
    yield* probe("Authority", "Pass");
    return { authoritySnapshot, bundle };
  });

export const selectSandboxPolicyProvider = (input: {
  readonly dependencies: SandboxPolicyDecisionPreparationDependencies;
  readonly payload: DecideSandboxPolicyPayload;
  readonly authoritySnapshot: SandboxAuthorityBundleSnapshotCurrent;
  readonly selection: NonNullable<
    ReturnType<
      typeof import("@arbor/domain").decodeSandboxNetworkPolicySelectionV1
    >
  >;
  readonly probe: QualificationProbeFn;
}) =>
  Effect.gen(function* () {
    const { dependencies, payload, authoritySnapshot, selection, probe } =
      input;
    if (selection.kind === "TrustedLocalUnconfinedV1") {
      if (
        payload.profile !== "FullAccess" ||
        payload.providerId !== "TrustedLocal"
      ) {
        yield* probe(
          "Selection",
          "Failure",
          operationalFailure(
            "TrustedLocal requires the exact FullAccess selection",
          ),
        );
        return yield* Effect.fail(
          operationalFailure(
            "TrustedLocal requires the exact FullAccess selection",
          ),
        );
      }
      return {
        selectedOsEntry: undefined as
          | SandboxProviderQualificationEntryV1
          | undefined,
        selectedPolicySchema: 1 as 1 | 2,
        policyKind: "TrustedLocalUnconfinedV1" as PreparedInputs["kind"],
        profile: "FullAccess" as SandboxProfile,
      };
    }
    const currentHost = sandboxPolicyCurrentHostV1();
    let selectedOsEntry = exactSupportedProviderEntry(
      authoritySnapshot,
      payload,
      currentHost,
    );
    let selectedPolicySchema: 1 | 2 = 1;
    if (selectedOsEntry === undefined) {
      selectedOsEntry = exactSupportedProviderEntryV2(
        authoritySnapshot,
        payload,
        currentHost,
      );
      if (selectedOsEntry !== undefined) selectedPolicySchema = 2;
    }
    const now = yield* dependencies.clock.now();
    if (
      currentHost === undefined ||
      selectedOsEntry === undefined ||
      !isIsoTimestamp(now) ||
      (currentHost.osFamily === "Windows" &&
        selectedOsEntry.providerId !== "windows-restricted-appcontainer-job") ||
      (currentHost.osFamily === "Linux" &&
        (selectedOsEntry.providerId !== "linux-bwrap" ||
          selectedPolicySchema !== 2)) ||
      (currentHost.osFamily !== "Windows" && currentHost.osFamily !== "Linux")
    ) {
      yield* probe(
        "Selection",
        "Failure",
        operationalFailure(
          "no unique exact Supported provider tuple is available",
        ),
        "OsProviderTupleUnavailable",
      );
      return yield* Effect.fail(
        operationalFailure(
          "no unique exact Supported provider tuple is available",
        ),
      );
    }
    const inspection =
      currentHost.osFamily === "Windows"
        ? inspectWindowsNativeQualificationForRegistryEntryV3(
            fixedWindowsNativeProductionArtifactPaths(),
            selectedOsEntry,
            authoritySnapshot,
            currentHost,
            now,
            dependencies.qualificationIo,
          )
        : { _tag: "ManifestVerified" as const };
    if (inspection._tag !== "ManifestVerified") {
      yield* probe(
        "Selection",
        "Failure",
        {
          ...operationalFailure(
            "current signed Windows qualification evidence is unavailable",
          ),
          reason: inspection.reason,
        },
        inspection.reason,
      );
      return yield* Effect.fail(
        operationalFailure(
          "current signed Windows qualification evidence is unavailable",
        ),
      );
    }
    return {
      selectedOsEntry,
      selectedPolicySchema,
      policyKind: "OsEnforced" as PreparedInputs["kind"],
      profile: payload.profile,
    };
  });

export const buildEffectivePolicySummary = (input: {
  readonly payload: DecideSandboxPolicyPayload;
  readonly authority: DecisionAuthority;
  readonly captured: CapturedInputs;
  readonly authoritySnapshot: SandboxAuthorityBundleSnapshotCurrent;
  readonly boundary: NonNullable<
    ReturnType<typeof import("@arbor/domain").produceSandboxBoundaryV1>
  >;
  readonly limits: NonNullable<
    ReturnType<typeof import("./queries.js").limitsForProfile>
  >;
  readonly policyKind: PreparedInputs["kind"];
  readonly selectedOsEntry: SandboxProviderQualificationEntryV1 | undefined;
  readonly selectedPolicySchema: 1 | 2;
  readonly selection: NonNullable<
    ReturnType<
      typeof import("@arbor/domain").decodeSandboxNetworkPolicySelectionV1
    >
  >;
}): EffectivePolicySummaryV1 | EffectivePolicySummaryV2 => {
  const {
    payload,
    authority,
    captured,
    authoritySnapshot,
    boundary,
    limits,
    policyKind,
    selectedOsEntry,
    selectedPolicySchema,
    selection,
  } = input;
  const workspace = captured.workspace;
  const bundle = authoritySnapshot.bundle;
  const basis =
    policyKind === "OsEnforced"
      ? {
          version: 1 as const,
          kind: "OsEnforced" as const,
          workspaceId: workspace.workspaceId,
          resourceBoundaryRevision: boundary.resourceBoundaryRevision,
          mounts: boundary.mounts,
          environmentAllowlist: bundle.operatorConfig.environmentAllowlist,
          limits,
          authorityBundleRevision: bundle.bundleRevision,
          authorityBundleDigest: authoritySnapshot.bundleDigest,
          providerRegistryRevision: bundle.providerRegistryRevision,
          providerRegistryDigest: bundle.providerRegistryDigest,
          qualificationEvidenceRef:
            selectedOsEntry?.qualificationEvidenceRef ?? "",
        }
      : {
          version: 1 as const,
          kind: "TrustedLocalUnconfinedV1" as const,
          workspaceId: workspace.workspaceId,
          resourceBoundaryRevision: boundary.resourceBoundaryRevision,
          mounts: boundary.mounts,
          environmentAllowlist: bundle.operatorConfig.environmentAllowlist,
          limits,
          authorityBundleRevision: bundle.bundleRevision,
          authorityBundleDigest: authoritySnapshot.bundleDigest,
          operatorConfigRevision: bundle.operatorConfigRevision,
          operatorConfigDigest: bundle.operatorConfigDigest,
          trustedRuntimeVersion: "builtin-v1" as const,
        };
  const sandboxEnvironmentBasisDigest = sandboxEnvironmentBasisDigestOfV1(
    basis,
    sha256Hex,
  );
  const commonSummary = {
    projectId: payload.projectId,
    workspaceId: payload.workspaceId,
    executionId: payload.executionId,
    episodeBinding: payload.episodeBinding,
    workspaceRevision: workspace.revision,
    resourceBoundaryRevision: boundary.resourceBoundaryRevision,
    resourceBoundaryDigest: boundary.resourceBoundaryDigest,
    sandboxEnvironmentBasisDigest,
    policyRevision: captured.latestPolicyRevision + 1,
    sandboxHandleBindingDigest: boundary.sandboxHandleBindingDigest,
    mounts: boundary.mounts,
    environmentAllowlist: bundle.operatorConfig.environmentAllowlist,
    limits,
    auditRefs: [String(authority.commandId)],
    authorityBundleRevision: bundle.bundleRevision,
    authorityBundleDigest: authoritySnapshot.bundleDigest,
    operatorConfigRevision: bundle.operatorConfigRevision,
    operatorConfigDigest: bundle.operatorConfigDigest,
  };
  if (policyKind === "OsEnforced" && selectedOsEntry !== undefined) {
    const osPolicy = (
      selection as Extract<typeof selection, { kind: "OsEnforced" }>
    ).policy;
    const osPolicyDigest = networkPolicyDigestV1(osPolicy, sha256Hex);
    const tail = {
      sandboxHandleBindingDigest: commonSummary.sandboxHandleBindingDigest,
      mounts: commonSummary.mounts,
      environmentAllowlist: commonSummary.environmentAllowlist,
      limits: commonSummary.limits,
      auditRefs: commonSummary.auditRefs,
      authorityBundleRevision: commonSummary.authorityBundleRevision,
      authorityBundleDigest: commonSummary.authorityBundleDigest,
      operatorConfigRevision: commonSummary.operatorConfigRevision,
      operatorConfigDigest: commonSummary.operatorConfigDigest,
    };
    const head = {
      projectId: commonSummary.projectId,
      workspaceId: commonSummary.workspaceId,
      executionId: commonSummary.executionId,
      episodeBinding: commonSummary.episodeBinding,
      workspaceRevision: commonSummary.workspaceRevision,
      resourceBoundaryRevision: commonSummary.resourceBoundaryRevision,
      resourceBoundaryDigest: commonSummary.resourceBoundaryDigest,
      sandboxEnvironmentBasisDigest:
        commonSummary.sandboxEnvironmentBasisDigest,
      policyRevision: commonSummary.policyRevision,
      expiresAt: payload.decisionExpiresAt,
      profile: payload.profile as "ReadOnly" | "WorkspaceWrite",
      providerId: selectedOsEntry.providerId,
      providerVersion: selectedOsEntry.providerVersion,
      capabilityRevision: selectedOsEntry.capabilityRevision,
    };
    return selectedPolicySchema === 2
      ? {
          version: 2,
          kind: "OsEnforced",
          ...head,
          osFamily: "Linux",
          osBuild: selectedOsEntry.osBuild,
          qualificationEvidenceRef:
            selectedOsEntry.qualificationEvidenceRef as string,
          networkPolicy: osPolicy,
          networkPolicyDigest: osPolicyDigest,
          networkBrokerControls: networkBrokerControlsV2ForMode(
            selectedOsEntry.tuple.networkMode,
          ),
          providerRegistryRevision: bundle.providerRegistryRevision,
          providerRegistryDigest: bundle.providerRegistryDigest,
          ...tail,
        }
      : {
          version: 1,
          kind: "OsEnforced",
          ...head,
          osFamily: selectedOsEntry.osFamily,
          osBuild: selectedOsEntry.osBuild,
          qualificationEvidenceRef:
            selectedOsEntry.qualificationEvidenceRef as string,
          networkPolicy: osPolicy,
          networkPolicyDigest: osPolicyDigest,
          networkBrokerControls: networkBrokerControlsV1ForMode(
            selectedOsEntry.tuple.networkMode,
          ),
          providerRegistryRevision: bundle.providerRegistryRevision,
          providerRegistryDigest: bundle.providerRegistryDigest,
          ...tail,
        };
  }
  return {
    version: 1,
    kind: "TrustedLocalUnconfinedV1",
    projectId: commonSummary.projectId,
    workspaceId: commonSummary.workspaceId,
    executionId: commonSummary.executionId,
    episodeBinding: commonSummary.episodeBinding,
    workspaceRevision: commonSummary.workspaceRevision,
    resourceBoundaryRevision: commonSummary.resourceBoundaryRevision,
    resourceBoundaryDigest: commonSummary.resourceBoundaryDigest,
    sandboxEnvironmentBasisDigest: commonSummary.sandboxEnvironmentBasisDigest,
    policyRevision: commonSummary.policyRevision,
    expiresAt: payload.decisionExpiresAt,
    trustedRuntimeIdentity: "TrustedLocal",
    trustedRuntimeVersion: "builtin-v1",
    profile: "FullAccess",
    networkBoundary: "Unconfined",
    sandboxHandleBindingDigest: commonSummary.sandboxHandleBindingDigest,
    mounts: commonSummary.mounts,
    environmentAllowlist: commonSummary.environmentAllowlist,
    limits: commonSummary.limits,
    auditRefs: commonSummary.auditRefs,
    authorityBundleRevision: commonSummary.authorityBundleRevision,
    authorityBundleDigest: commonSummary.authorityBundleDigest,
    operatorConfigRevision: commonSummary.operatorConfigRevision,
    operatorConfigDigest: commonSummary.operatorConfigDigest,
  };
};

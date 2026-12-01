import type {
  OsEnforcedPolicySummaryV1,
  OsEnforcedPolicySummaryV2,
  SandboxProviderQualificationEntryV1,
} from "@arbor/domain";
import {
  encodeSandboxEnforcementRuleSetV1,
  encodeSandboxEnforcementRuleSetV2,
  sandboxEnforcementRuleSetV1ForProvider,
  sandboxEnforcementRuleSetV2ForProvider,
} from "@arbor/domain";
import type {
  SandboxMountBinding,
  SandboxProcessPolicy,
  TrustedHostConfigurationSourceService,
} from "@arbor/ports";
import { SANDBOX_ENV_ALLOWLIST, sha256Hex } from "@arbor/ports";
import {
  fixedWindowsNativeProductionArtifactPaths,
  inspectWindowsNativeQualificationForRegistryEntryV3,
  type WindowsNativeQualificationIo,
} from "@arbor/sandbox-windows";
import { Effect } from "effect";
import { sandboxPolicyCurrentHostV1 } from "../current-sandbox-authority-snapshot-port.js";
import { loadSandboxAuthorityBundleSnapshotCurrent } from "../sandbox-authority-bundle.js";

export interface MaterializedSandboxProcessPolicy {
  readonly policy: SandboxProcessPolicy;
  readonly mounts: ReadonlyArray<SandboxMountBinding>;
}

/** Pre-effect identity gate. Reopens current source/high-water and every fixed
 * installed artifact; a previous capability probe is not enough. */
export const inspectWindowsQualificationAtSandboxAdmission = (input: {
  readonly source: TrustedHostConfigurationSourceService | undefined;
  readonly now: string;
  readonly summary: Pick<
    OsEnforcedPolicySummaryV1,
    | "providerId"
    | "providerVersion"
    | "capabilityRevision"
    | "osFamily"
    | "osBuild"
    | "qualificationEvidenceRef"
    | "profile"
    | "networkPolicy"
  >;
  readonly io?: WindowsNativeQualificationIo;
}) =>
  Effect.gen(function* () {
    const currentHost = sandboxPolicyCurrentHostV1();
    if (currentHost === undefined || currentHost.osFamily !== "Windows")
      return { _tag: "Unavailable" as const, reason: "WindowsHostRequired" };
    const current = yield* loadSandboxAuthorityBundleSnapshotCurrent(
      input.source,
      input.now,
      SANDBOX_ENV_ALLOWLIST,
    );
    if (current._tag !== "Available" || current.snapshot.bundle.version !== 3)
      return {
        _tag: "Unavailable" as const,
        reason: "TrustCurrentnessMismatch",
      };
    const row = current.snapshot.bundle.providerRegistry.entries.find(
      (entry) =>
        entry.providerId === input.summary.providerId &&
        entry.providerVersion === input.summary.providerVersion &&
        entry.capabilityRevision === input.summary.capabilityRevision &&
        entry.osFamily === input.summary.osFamily &&
        entry.osBuild === input.summary.osBuild &&
        entry.tuple.profile === input.summary.profile &&
        entry.tuple.networkMode === input.summary.networkPolicy.mode &&
        entry.qualificationEvidenceRef ===
          input.summary.qualificationEvidenceRef,
    );
    if (row === undefined)
      return {
        _tag: "Unavailable" as const,
        reason: "RegistryQualificationBindingMismatch",
      };
    return inspectWindowsNativeQualificationForRegistryEntryV3(
      fixedWindowsNativeProductionArtifactPaths(),
      row,
      current.snapshot,
      currentHost,
      input.now,
      input.io,
    );
  });

export const exactSupportedOsProviderEntry = (
  entries: ReadonlyArray<SandboxProviderQualificationEntryV1>,
  summary: Pick<
    OsEnforcedPolicySummaryV1,
    | "providerId"
    | "providerVersion"
    | "capabilityRevision"
    | "osFamily"
    | "osBuild"
    | "qualificationEvidenceRef"
    | "profile"
    | "networkPolicy"
    | "networkBrokerControls"
  >,
): SandboxProviderQualificationEntryV1 | undefined => {
  const ruleSet = sandboxEnforcementRuleSetV1ForProvider(summary.providerId);
  if (ruleSet === undefined) return undefined;
  const expectedRuleSetDigest = sha256Hex(
    encodeSandboxEnforcementRuleSetV1(ruleSet),
  );
  const exact = entries.filter(
    (entry) =>
      entry.status === "Supported" &&
      entry.providerId === summary.providerId &&
      entry.providerVersion === summary.providerVersion &&
      entry.capabilityRevision === summary.capabilityRevision &&
      entry.osFamily === summary.osFamily &&
      entry.osBuild === summary.osBuild &&
      entry.qualificationEvidenceRef === summary.qualificationEvidenceRef &&
      entry.tuple.profile === summary.profile &&
      entry.tuple.networkMode === summary.networkPolicy.mode &&
      entry.tuple.enforcementRuleSetDigest === expectedRuleSetDigest &&
      entry.tuple.networkPolicyCodecVersion === 1,
  );
  return exact.length === 1 ? exact[0] : undefined;
};

export const exactSupportedOsProviderEntryV2 = (
  entries: ReadonlyArray<SandboxProviderQualificationEntryV1>,
  summary: Pick<
    OsEnforcedPolicySummaryV2,
    | "providerId"
    | "providerVersion"
    | "capabilityRevision"
    | "osFamily"
    | "osBuild"
    | "qualificationEvidenceRef"
    | "profile"
    | "networkPolicy"
    | "networkBrokerControls"
  >,
): SandboxProviderQualificationEntryV1 | undefined => {
  const ruleSet = sandboxEnforcementRuleSetV2ForProvider(summary.providerId);
  if (ruleSet === undefined || summary.osFamily !== "Linux") return undefined;
  const expectedRuleSetDigest = sha256Hex(
    encodeSandboxEnforcementRuleSetV2(ruleSet),
  );
  const exact = entries.filter(
    (entry) =>
      entry.status === "Supported" &&
      entry.providerId === summary.providerId &&
      entry.providerVersion === summary.providerVersion &&
      entry.capabilityRevision === summary.capabilityRevision &&
      entry.osFamily === summary.osFamily &&
      entry.osBuild === summary.osBuild &&
      entry.qualificationEvidenceRef === summary.qualificationEvidenceRef &&
      entry.tuple.profile === summary.profile &&
      entry.tuple.networkMode === summary.networkPolicy.mode &&
      entry.tuple.enforcementRuleSetDigest === expectedRuleSetDigest &&
      entry.tuple.networkPolicyCodecVersion === 1,
  );
  return exact.length === 1 ? exact[0] : undefined;
};

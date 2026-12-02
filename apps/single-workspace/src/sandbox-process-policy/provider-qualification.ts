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
import { sha256Hex } from "@arbor/ports";
import { Effect } from "effect";
import { sandboxPolicyCurrentHostV1 } from "../current-sandbox-authority-snapshot-port.js";

export interface MaterializedSandboxProcessPolicy {
  readonly policy: SandboxProcessPolicy;
  readonly mounts: ReadonlyArray<SandboxMountBinding>;
}

/** Windows native sandbox is retired from Linux-only v1.0.0 production
 * composition (CONV-06) and always fails closed as Unavailable. */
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
  readonly io?: unknown;
}): Effect.Effect<{
  readonly _tag: "Unavailable" | "ManifestVerified";
  readonly reason?: string;
}> =>
  Effect.sync(() => {
    void input;
    const currentHost = sandboxPolicyCurrentHostV1();
    if (currentHost === undefined || currentHost.osFamily !== "Windows") {
      return { _tag: "Unavailable" as const, reason: "WindowsHostRequired" };
    }
    return {
      _tag: "Unavailable" as const,
      reason: "WindowsSandboxUnsupportedInLinuxRelease",
    };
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

import { createHash } from "node:crypto";
import {
  ExecutionId,
  encodeNetworkBrokerControlsV1,
  networkBrokerControlsV1ForMode,
  networkBrokerControlsV2ForMode,
  type OsEnforcedPolicySummaryV1,
  parse,
  type SandboxProviderQualificationEntryV1,
} from "@arbor/domain";
import { describe, expect, it } from "vitest";
import { assembleSandboxProcessPolicy } from "../src/sandbox/sandbox-process-policy/boundary-mounts.js";
import { exactSupportedOsProviderEntry } from "../src/sandbox/sandbox-process-policy-materializer.js";

const sha256Hex = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
const controls = networkBrokerControlsV1ForMode("Disabled");
const linuxRuleSetJson =
  '{"version":1,"networkPolicyCodecVersion":1,"filesystemRuleVersion":1,"environmentRuleVersion":1,"processTreeRuleVersion":1,"resourceLimitRuleVersion":1,"brokerProtocolVersion":1,"addressClassificationSnapshotId":"iana-special-purpose-2025-10-09+sha256:86583d4bbc916863208c3fbb5a75ee3e6500dd12aa4f9bd3a72caaacb4a3da6a","pref64PolicyVersion":1,"redirectPolicyVersion":1,"platformPrimitiveSetId":"linux-bwrap-user-mount-pid-netns-cgroupv2-seccomp-v1"}';
const summary: Pick<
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
> = {
  providerId: "linux-bwrap",
  providerVersion: "1.2.3",
  capabilityRevision: 7,
  osFamily: "Linux",
  osBuild: "linux-test-build",
  qualificationEvidenceRef: "blob:sha256:abc",
  profile: "ReadOnly",
  networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
  networkBrokerControls: controls,
};

const entry = (
  status: SandboxProviderQualificationEntryV1["status"],
): SandboxProviderQualificationEntryV1 => ({
  providerId: summary.providerId,
  providerVersion: summary.providerVersion,
  capabilityRevision: summary.capabilityRevision,
  osFamily: summary.osFamily,
  osBuild: summary.osBuild,
  tuple: {
    profile: summary.profile,
    networkMode: summary.networkPolicy.mode,
    networkPolicyCodecVersion: 1,
    enforcementRuleSetDigest: sha256Hex(linuxRuleSetJson),
  },
  status,
  qualificationEvidenceRef: summary.qualificationEvidenceRef,
});

describe("current OS sandbox provider materialization gate", () => {
  it("keeps the Windows D2 identity-only tuple unavailable for materialization", () => {
    const windowsSummary = {
      ...summary,
      providerId: "windows-restricted-appcontainer-job",
      osFamily: "Windows" as const,
      osBuild: "10.0.19045",
      qualificationEvidenceRef: `blob:sha256:${"c".repeat(64)}`,
    };
    const windowsRow: SandboxProviderQualificationEntryV1 = {
      ...entry("Experimental"),
      providerId: windowsSummary.providerId,
      osFamily: "Windows",
      osBuild: windowsSummary.osBuild,
      qualificationEvidenceRef: windowsSummary.qualificationEvidenceRef,
    };
    expect(
      exactSupportedOsProviderEntry([windowsRow], windowsSummary),
    ).toBeUndefined();
    expect(
      exactSupportedOsProviderEntry(
        [{ ...windowsRow, status: "Unavailable" }],
        windowsSummary,
      ),
    ).toBeUndefined();
  });

  it.each(["Experimental", "Unavailable"] as const)(
    "fails closed for an exact but %s registry entry",
    (status) => {
      expect(exactSupportedOsProviderEntry([entry(status)], summary)).toBe(
        undefined,
      );
    },
  );

  it("returns only the exact Supported tuple", () => {
    const supported = entry("Supported");
    const fullRuleSetEntry = {
      ...supported,
      tuple: {
        ...supported.tuple,
        enforcementRuleSetDigest: sha256Hex(linuxRuleSetJson),
      },
    };
    expect(exactSupportedOsProviderEntry([fullRuleSetEntry], summary)).toEqual(
      fullRuleSetEntry,
    );
    const wrongControlsOnlyDigest = {
      ...supported,
      tuple: {
        ...supported.tuple,
        enforcementRuleSetDigest: sha256Hex(
          encodeNetworkBrokerControlsV1(summary.networkBrokerControls),
        ),
      },
    };
    expect(
      exactSupportedOsProviderEntry([wrongControlsOnlyDigest], summary),
    ).toBeUndefined();
    const brokerControlsOnly = {
      ...wrongControlsOnlyDigest,
    };
    expect(
      exactSupportedOsProviderEntry([brokerControlsOnly], summary),
    ).toBeUndefined();
    expect(
      exactSupportedOsProviderEntry(
        [fullRuleSetEntry, fullRuleSetEntry],
        summary,
      ),
    ).toBeUndefined();
    expect(
      exactSupportedOsProviderEntry(
        [{ ...fullRuleSetEntry, providerVersion: "different-version" }],
        summary,
      ),
    ).toBeUndefined();
  });

  it("propagates sshAgentForwarding onto assembled OsEnforcedProcessPolicyV2 only when explicitly granted", () => {
    const executionId = parse(ExecutionId)(
      "exe_01960000-0000-7000-8000-000000004281",
    );
    const baseInput = {
      executionId,
      currentEpisode: {
        _tag: "InboxEpisode" as const,
        entryKey: "inbox:1",
        inputKind: "HumanInput" as const,
      },
      result: {
        version: 3 as const,
        policyRevision: 1,
        policyDigest: "digest-v2",
        workspaceAuthorizationRevision: 1,
        effectivePolicySnapshot: {
          version: 2 as const,
          kind: "OsEnforced" as const,
          profile: "WorkspaceWrite" as const,
          providerId: "linux-bwrap" as const,
          providerVersion: "1.2.3",
          capabilityRevision: 7,
          osFamily: "Linux" as const,
          osBuild: "linux-test-build",
          qualificationEvidenceRef: "blob:sha256:abc",
          networkPolicy: {
            version: 1 as const,
            mode: "Enabled" as const,
            destinations: [],
          },
          networkBrokerControls: networkBrokerControlsV2ForMode("Enabled"),
          environmentAllowlist: ["PATH"],
          limits: {
            wallTimeMs: 30_000,
            stdoutBytes: 1024,
            stderrBytes: 1024,
            processCount: 16,
            memoryBytes: 64 * 1024 * 1024,
            cpuTimeMs: 5_000,
          },
          auditRefs: [],
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      } as never,
      admittedMounts: [
        { ref: "workspace", rootPath: "/tmp/ws", access: "ReadWrite" as const },
      ],
      supportedOsProviderEntry: entry("Supported"),
    };

    const defaultPolicy = assembleSandboxProcessPolicy(baseInput);
    expect(defaultPolicy?.kind).toBe("OsEnforcedProcessPolicyV2");
    if (defaultPolicy?.kind === "OsEnforcedProcessPolicyV2") {
      expect(defaultPolicy.sshAgentForwarding).toBeUndefined();
    }

    const disabledPolicy = assembleSandboxProcessPolicy({
      ...baseInput,
      sshAgentForwarding: false,
    });
    expect(disabledPolicy?.kind).toBe("OsEnforcedProcessPolicyV2");
    if (disabledPolicy?.kind === "OsEnforcedProcessPolicyV2") {
      expect(disabledPolicy.sshAgentForwarding).toBeUndefined();
    }

    const enabledPolicy = assembleSandboxProcessPolicy({
      ...baseInput,
      sshAgentForwarding: true,
    });
    expect(enabledPolicy?.kind).toBe("OsEnforcedProcessPolicyV2");
    if (enabledPolicy?.kind === "OsEnforcedProcessPolicyV2") {
      expect(enabledPolicy.sshAgentForwarding).toBe(true);
    }
  });
});

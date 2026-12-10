import { describe, expect, it } from "vitest";
import {
  decodeCanonicalSandboxLinuxQualificationManifestV2,
  encodeSandboxLinuxQualificationManifestV2,
  expectedSandboxLinuxQualificationCasesV2,
  type SandboxLinuxQualificationManifestV2,
} from "../src/index.js";

const enabledCaseIds = expectedSandboxLinuxQualificationCasesV2("Enabled");
const disabledCaseIds = expectedSandboxLinuxQualificationCasesV2("Disabled");
const restrictedCaseIds =
  expectedSandboxLinuxQualificationCasesV2("Restricted");

const manifest: SandboxLinuxQualificationManifestV2 = {
  version: 2,
  providerId: "linux-bwrap",
  providerVersion: "qualified-v2",
  capabilityRevision: 2,
  osFamily: "Linux",
  osBuild: "6.12.0",
  profile: "WorkspaceWrite",
  networkMode: "Enabled",
  networkPolicyCodecVersion: 1,
  enforcementRuleSetDigest: "a".repeat(64),
  validatedLimits: {
    wallTimeMs: 60_000,
    stdoutBytes: 1024,
    stderrBytes: 1024,
    processCount: 8,
    memoryBytes: 1024 * 1024,
    cpuTimeMs: 30_000,
  },
  artifactHashes: [
    "adapter-runtime",
    "adapter-source",
    "bwrap",
    "qualification-control",
    "relay-runtime",
    "relay-source",
    "systemctl",
    "systemd-run",
  ].map((role) => ({
    role,
    sha256: "b".repeat(64),
  })) as SandboxLinuxQualificationManifestV2["artifactHashes"],
  cases: enabledCaseIds.map((caseId) => ({
    caseId,
    verdict: "PASS" as const,
    evidenceRef: `blob:sha256:${"c".repeat(64)}` as const,
  })),
};

describe("Linux qualification manifest V2", () => {
  it("round-trips the exact enabled host-network case and artifact sets", () => {
    expect(enabledCaseIds).toContain("host-network-tcp");
    expect(enabledCaseIds).not.toContain("host-loopback-denied");
    expect(enabledCaseIds).not.toContain("raw-network-denied");
    const json = encodeSandboxLinuxQualificationManifestV2(manifest);
    expect(decodeCanonicalSandboxLinuxQualificationManifestV2(json)).toEqual(
      manifest,
    );
    expect(
      decodeCanonicalSandboxLinuxQualificationManifestV2(
        json.replace('"verdict":"PASS"', '"verdict":"Fail"'),
      ),
    ).toBeUndefined();
  });

  it("requires isolated-network cases for Disabled and Restricted and rejects extra cases", () => {
    expect(disabledCaseIds).toContain("host-loopback-denied");
    expect(disabledCaseIds).toContain("raw-network-denied");
    expect(disabledCaseIds).toContain("disabled-egress-denied");
    expect(restrictedCaseIds).toContain("host-loopback-denied");
    expect(restrictedCaseIds).toContain("raw-network-denied");
    expect(restrictedCaseIds).toContain("public-https");
    expect(restrictedCaseIds).toContain("restricted-allow");
    expect(restrictedCaseIds).toContain("restricted-deny");

    const disabled = {
      ...manifest,
      networkMode: "Disabled" as const,
      cases: disabledCaseIds.map((caseId) => ({
        caseId,
        verdict: "PASS" as const,
        evidenceRef: `blob:sha256:${"c".repeat(64)}` as const,
      })),
    } satisfies SandboxLinuxQualificationManifestV2;
    const json = encodeSandboxLinuxQualificationManifestV2(disabled);
    expect(decodeCanonicalSandboxLinuxQualificationManifestV2(json)).toEqual(
      disabled,
    );
    expect(
      decodeCanonicalSandboxLinuxQualificationManifestV2(
        json.replace('"caseId":"timeout-tree"', '"caseId":"extra"'),
      ),
    ).toBeUndefined();

    const restricted = {
      ...manifest,
      networkMode: "Restricted" as const,
      cases: restrictedCaseIds.map((caseId) => ({
        caseId,
        verdict: "PASS" as const,
        evidenceRef: `blob:sha256:${"c".repeat(64)}` as const,
      })),
    } satisfies SandboxLinuxQualificationManifestV2;
    const restrictedJson =
      encodeSandboxLinuxQualificationManifestV2(restricted);
    expect(
      decodeCanonicalSandboxLinuxQualificationManifestV2(restrictedJson),
    ).toEqual(restricted);
  });
});

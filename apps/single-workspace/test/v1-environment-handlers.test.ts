import { describe, expect, it } from "vitest";
import type { ArborConfigFileResult } from "../src/settings/provider-config.js";
import { createEnvironmentRecheckService } from "../src/transport/v1-environment-handlers.js";

describe("dynamic environment recheck handler", () => {
  it("reports Disabled + Unavailable before Linux sandbox qualification is installed", async () => {
    const service = createEnvironmentRecheckService({
      findConfig: () => undefined,
      getAuthoritySource: () => undefined,
      probeLinux: async () => ({
        providerId: "linux-bwrap",
        providerVersion: "0.0.0",
        capabilityRevision: "0",
        status: "Unavailable",
        profiles: [],
        networkModes: [],
        failureCode: "SandboxAuthorityMissing",
        prerequisites: {},
      }),
      hasWorkspaceWriteEnabledSync: () => false,
      now: () => "2026-11-29T08:00:00.000Z",
    });

    const result = await service.recheckEnvironment();
    expect(result).toEqual({
      processExecutionMode: "Disabled",
      sandboxStatus: "Unavailable",
      checkedAt: "2026-11-29T08:00:00.000Z",
      blockingReasons: [
        "SandboxAuthorityMissing",
        "workspace-write-enabled-tuple-unavailable",
      ],
    });
  });

  it("dynamically unlocks NativeOsSupportedOnly + Available once qualification is present without rewriting arbor.config.json", async () => {
    let qualified = false;
    const service = createEnvironmentRecheckService({
      findConfig: () => ({
        ok: true,
        path: "/tmp/arbor.config.json",
        config: {
          runtime: {
            processExecutionMode: {
              version: 1,
              processExecutionMode: "Disabled",
            },
          },
          provider: { deploymentId: "dep-1", modelRef: "model-openai" },
        },
      }),
      getAuthoritySource: () => undefined,
      probeLinux: async () =>
        qualified
          ? {
              providerId: "linux-bwrap",
              providerVersion: "0.10.0",
              capabilityRevision: "1",
              status: "Supported",
              profiles: ["WorkspaceWrite"],
              networkModes: ["Enabled"],
              failureCode: null,
              prerequisites: {},
            }
          : {
              providerId: "linux-bwrap",
              providerVersion: "0.0.0",
              capabilityRevision: "0",
              status: "Unavailable",
              profiles: [],
              networkModes: [],
              failureCode: "SandboxAuthorityMissing",
              prerequisites: {},
            },
      hasWorkspaceWriteEnabledSync: () => qualified,
      now: () => "2026-11-29T08:01:00.000Z",
    });

    const before = await service.recheckEnvironment();
    expect(before.processExecutionMode).toBe("Disabled");
    expect(before.sandboxStatus).toBe("Unavailable");

    qualified = true;
    const after = await service.recheckEnvironment();
    expect(after).toEqual({
      processExecutionMode: "NativeOsSupportedOnly",
      sandboxStatus: "Available",
      checkedAt: "2026-11-29T08:01:00.000Z",
      blockingReasons: [],
    });

    const snapshot = await service.getEnvironmentSnapshot();
    expect(snapshot.processExecutionMode).toBe("NativeOsSupportedOnly");
  });

  it("honors explicit overrideMode Disabled even when Linux sandbox is qualified", async () => {
    const service = createEnvironmentRecheckService({
      findConfig: () => ({
        ok: true,
        path: "/tmp/arbor.config.json",
        config: {
          runtime: { overrideMode: "Disabled" },
          provider: { deploymentId: "dep-1", modelRef: "model-openai" },
        },
      }),
      getAuthoritySource: () => undefined,
      probeLinux: async () => ({
        providerId: "linux-bwrap",
        providerVersion: "0.10.0",
        capabilityRevision: "1",
        status: "Supported",
        profiles: ["WorkspaceWrite"],
        networkModes: ["Enabled"],
        failureCode: null,
        prerequisites: {},
      }),
      hasWorkspaceWriteEnabledSync: () => true,
      now: () => "2026-11-29T08:02:00.000Z",
    });

    const result = await service.recheckEnvironment();
    expect(result).toEqual({
      processExecutionMode: "Disabled",
      sandboxStatus: "Disabled",
      checkedAt: "2026-11-29T08:02:00.000Z",
      blockingReasons: ["explicitly-disabled"],
    });
  });

  it("reports malformed runtime configuration as a blocking reason", async () => {
    const service = createEnvironmentRecheckService({
      findConfig: () =>
        ({
          ok: true,
          path: "/tmp/arbor.config.json",
          config: {
            runtime: "bad",
            provider: { deploymentId: "dep-1", modelRef: "model-openai" },
          },
        }) as unknown as ArborConfigFileResult,
      getAuthoritySource: () => undefined,
      probeLinux: async () => ({
        providerId: "linux-bwrap",
        providerVersion: "0.10.0",
        capabilityRevision: "1",
        status: "Supported",
        profiles: ["WorkspaceWrite"],
        networkModes: ["Enabled"],
        failureCode: null,
        prerequisites: {},
      }),
      hasWorkspaceWriteEnabledSync: () => true,
      now: () => "2026-11-29T08:03:00.000Z",
    });

    const result = await service.recheckEnvironment();

    expect(result.processExecutionMode).toBe("Disabled");
    expect(result.sandboxStatus).toBe("Unavailable");
    expect(result.blockingReasons).toEqual(["invalid-runtime-config"]);
  });
});

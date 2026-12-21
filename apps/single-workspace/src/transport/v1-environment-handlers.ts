import type { TrustedHostConfigurationSourceService } from "@arbor/ports";
import { defaultSandboxAuthoritySource } from "../sandbox/sandbox-authority-default.js";
import { probeInstalledLinuxSandbox } from "../sandbox/sandbox-linux-capability.js";
import { hasLinuxWorkspaceWriteEnabledQualificationSync } from "../sandbox/sandbox-linux-qualification.js";
import {
  type ArborConfigFileResult,
  findArborConfigFile,
  isExplicitlyDisabledOverride,
  type ProcessExecutionMode,
  resolveProcessExecutionMode,
} from "../settings/provider-config.js";

export type SandboxEnvironmentStatus = "Available" | "Unavailable" | "Disabled";

export interface LinuxSandboxProbeResult {
  readonly providerId: string;
  readonly providerVersion: string;
  readonly capabilityRevision: string;
  readonly status: "Supported" | "Experimental" | "Unavailable";
  readonly profiles: ReadonlyArray<string>;
  readonly networkModes: ReadonlyArray<string>;
  readonly failureCode: string | null;
  readonly prerequisites: Readonly<Record<string, unknown>>;
  readonly abstractUnixIsolation?: {
    readonly status: "Enforced" | "Degraded" | "NotApplicable";
    readonly mechanism: "landlock-abi-v6" | "none";
    readonly landlockAbiVersion: number | null;
    readonly reason?: string;
    readonly notice: string;
  };
}

export interface EnvironmentRecheckResponse {
  readonly processExecutionMode: ProcessExecutionMode;
  readonly sandboxStatus: SandboxEnvironmentStatus;
  readonly checkedAt: string;
  readonly blockingReasons: ReadonlyArray<string>;
}

export interface EnvironmentSnapshotResponse {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly processExecutionMode: ProcessExecutionMode;
  readonly sandbox:
    | LinuxSandboxProbeResult
    | { readonly status: "Unavailable"; readonly failureCode: string };
}

export interface EnvironmentRecheckDependencies {
  readonly findConfig?: () => ArborConfigFileResult | undefined;
  readonly getAuthoritySource?: () =>
    | TrustedHostConfigurationSourceService
    | undefined;
  readonly probeLinux?: (
    source: TrustedHostConfigurationSourceService | undefined,
  ) => Promise<LinuxSandboxProbeResult>;
  readonly hasWorkspaceWriteEnabledSync?: (
    source: TrustedHostConfigurationSourceService | undefined,
  ) => boolean;
  readonly now?: () => string;
}

export interface EnvironmentRecheckService {
  readonly probeEnvironment: () => Promise<
    EnvironmentSnapshotResponse["sandbox"]
  >;
  readonly recheckEnvironment: () => Promise<EnvironmentRecheckResponse>;
  readonly getEnvironmentSnapshot: () => Promise<EnvironmentSnapshotResponse>;
}

export const createEnvironmentRecheckService = (
  deps: EnvironmentRecheckDependencies = {},
): EnvironmentRecheckService => {
  const findConfig = deps.findConfig ?? findArborConfigFile;
  const getAuthoritySource =
    deps.getAuthoritySource ?? defaultSandboxAuthoritySource;
  const probeLinux = deps.probeLinux ?? probeInstalledLinuxSandbox;
  const hasWorkspaceWriteEnabledSync =
    deps.hasWorkspaceWriteEnabledSync ??
    hasLinuxWorkspaceWriteEnabledQualificationSync;
  const now = deps.now ?? (() => new Date().toISOString());

  const probeEnvironment = async (): Promise<
    EnvironmentSnapshotResponse["sandbox"]
  > => {
    if (process.platform !== "linux") {
      return { status: "Unavailable", failureCode: "UnsupportedPlatform" };
    }
    const source = getAuthoritySource();
    return probeLinux(source);
  };

  const evaluate = async () => {
    const configResult = findConfig();
    const config = configResult?.ok === true ? configResult.config : undefined;
    const source = getAuthoritySource();
    const sandbox = await probeEnvironment();
    const linuxQualified =
      hasWorkspaceWriteEnabledSync(source) && sandbox.status === "Supported";
    const processExecutionMode =
      configResult?.ok === false
        ? "Disabled"
        : resolveProcessExecutionMode({
            config,
            linuxWorkspaceWriteEnabledQualified: linuxQualified,
          });
    return {
      configResult,
      config,
      sandbox,
      linuxQualified,
      processExecutionMode,
    };
  };

  const recheckEnvironment = async (): Promise<EnvironmentRecheckResponse> => {
    const {
      configResult,
      config,
      sandbox,
      linuxQualified,
      processExecutionMode,
    } = await evaluate();
    const checkedAt = now();
    if (isExplicitlyDisabledOverride(config)) {
      return {
        processExecutionMode: "Disabled",
        sandboxStatus: "Disabled",
        checkedAt,
        blockingReasons: ["explicitly-disabled"],
      };
    }
    if (processExecutionMode === "NativeOsSupportedOnly") {
      return {
        processExecutionMode,
        sandboxStatus: "Available",
        checkedAt,
        blockingReasons: [],
      };
    }
    const blockingReasons: string[] = [];
    if (configResult?.ok === false) {
      blockingReasons.push("invalid-provider-config");
    } else if (config !== undefined && processExecutionMode === "Disabled") {
      blockingReasons.push("invalid-runtime-config");
    }
    if (sandbox.failureCode !== null) {
      blockingReasons.push(sandbox.failureCode);
    }
    if (!linuxQualified) {
      blockingReasons.push("workspace-write-enabled-tuple-unavailable");
    }
    return {
      processExecutionMode: "Disabled",
      sandboxStatus: "Unavailable",
      checkedAt,
      blockingReasons,
    };
  };

  const getEnvironmentSnapshot =
    async (): Promise<EnvironmentSnapshotResponse> => {
      const { sandbox, processExecutionMode } = await evaluate();
      return {
        platform: process.platform,
        arch: process.arch,
        processExecutionMode,
        sandbox,
      };
    };

  return {
    probeEnvironment,
    recheckEnvironment,
    getEnvironmentSnapshot,
  };
};

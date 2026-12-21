import type {
  ExecutionId,
  SandboxLinuxQualificationArtifactHashV2,
  SandboxProviderCapability,
} from "@arbor/domain";
import type {
  OsEnforcedSandboxProcessPolicy,
  OsEnforcedSandboxProcessPolicyAny,
  SandboxHandle,
  SandboxProcessOutcome,
  SandboxProcessRequest,
} from "@arbor/ports";
import type { LinuxAbstractUnixIsolationDiagnostic } from "./landlock-abstract-unix.js";

export type { LinuxAbstractUnixIsolationDiagnostic };

export const LINUX_BWRAP_PROVIDER_ID = "linux-bwrap";
export const MACOS_SEATBELT_PROVIDER_ID = "macos-seatbelt";
export const EXPERIMENTAL_VERSION = "experimental-v1";

export const nativePosixProviderIds = [
  LINUX_BWRAP_PROVIDER_ID,
  MACOS_SEATBELT_PROVIDER_ID,
] as const;

export type PrerequisiteStatus = "PrerequisiteDetected" | "Unavailable";

export interface NativePosixProbe {
  readonly platform: string;
  readonly bwrapExecutable: PrerequisiteStatus;
  readonly userNamespaceProbe: PrerequisiteStatus;
  readonly mountNamespaceProbe: PrerequisiteStatus;
  readonly pidNamespaceProbe: PrerequisiteStatus;
  readonly networkNamespaceProbe: PrerequisiteStatus;
  readonly cgroupV2Hierarchy: PrerequisiteStatus;
  readonly cgroupPidsController: PrerequisiteStatus;
  readonly cgroupMemoryController: PrerequisiteStatus;
  readonly cgroupCpuController: PrerequisiteStatus;
  readonly seccompInterface: PrerequisiteStatus;
  readonly networkBrokerChannel: PrerequisiteStatus;
  readonly processKillApi: PrerequisiteStatus;
}

export interface LinuxProbeInput {
  readonly platform: string;
  readonly probe?: NativePosixProbe;
  /** The production composition may provide the already-constructed broker
   * channel as a prerequisite. Tests omit it and therefore keep the probe
   * fail-closed. */
  readonly networkBrokerChannel?: PrerequisiteStatus;
  /** Operator-issued rows for the exact host. These are facts supplied by the
   * composition root; the adapter never creates qualification evidence. */
  readonly qualificationRows?: ReadonlyArray<{
    readonly providerVersion: string;
    readonly capabilityRevision: string;
    readonly osBuild: string;
    readonly profile: "ReadOnly" | "WorkspaceWrite";
    readonly networkMode: "Disabled" | "Restricted" | "Enabled";
    readonly enforcementRuleSetDigest: string;
    readonly qualificationEvidenceRef: `blob:sha256:${string}`;
  }>;
  /** Selects the exact authority rule-set generation represented by rows. */
  readonly enforcementRuleSetVersion?: 1 | 2;
  readonly run?: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Promise<string | undefined>;
  readonly readFile?: (path: string) => Promise<string | undefined>;
  readonly readQualificationEvidence?: (
    ref: `blob:sha256:${string}`,
  ) => Promise<string | undefined>;
  /** Reads a fixed installed qualification artifact by role. Paths are owned
   * by the trusted installer and never come from model or project input. */
  readonly readQualificationArtifact?: (
    role: SandboxLinuxQualificationArtifactHashV2["role"],
  ) => Promise<Uint8Array | undefined>;
  /** Optional host-probed Landlock ABI version (Linux 6.12+ => >= 6). */
  readonly landlockAbiVersion?: number | null;
  /** Optional override for whether the Landlock launcher executable exists. */
  readonly landlockLauncherAvailable?: boolean;
  /** Optional OS release override for unit testing Landlock diagnostics. */
  readonly osRelease?: string;
}

export interface SeatbeltProbeInput {
  readonly platform: string;
  readonly exists?: (path: string) => boolean;
}

export interface SeatbeltProbe {
  readonly platform: string;
  readonly sandboxExecFile: PrerequisiteStatus;
  readonly processKillApi: PrerequisiteStatus;
  readonly rlimitHelperFile: PrerequisiteStatus;
  readonly networkBrokerChannel: PrerequisiteStatus;
}

export interface NativePosixCapability extends SandboxProviderCapability {
  readonly failureCode: string | null;
  readonly prerequisites: Readonly<Record<string, PrerequisiteStatus>>;
  readonly abstractUnixIsolation?: LinuxAbstractUnixIsolationDiagnostic;
  readonly qualificationEvidenceRefs?: ReadonlyArray<string>;
  /** Process-local exact proofs, not a wire or persisted capability contract.
   * Profile/network lists alone must never create an unqualified cross product. */
  readonly qualificationTuples?: ReadonlyArray<{
    readonly profile: "ReadOnly" | "WorkspaceWrite";
    readonly networkMode: "Disabled" | "Restricted" | "Enabled";
    readonly qualificationEvidenceRef: string;
    readonly validatedLimits: OsEnforcedSandboxProcessPolicy["limits"];
  }>;
}

export interface ProtectedPlaceholderCleanupEntry {
  readonly hostPath: string;
  readonly kind: "dir" | "file";
}

export type PolicyPlan =
  | {
      readonly _tag: "Ready";
      readonly argv: ReadonlyArray<string>;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly requestedLimits: OsEnforcedSandboxProcessPolicy["limits"];
      readonly placeholderCleanupPaths?: ReadonlyArray<ProtectedPlaceholderCleanupEntry>;
    }
  | { readonly _tag: "Unavailable"; readonly failureCode: string };

/** Host-side resources made available to one private network namespace. */
export interface SandboxNetworkBrokerBinding {
  readonly socketDirectory: string;
  readonly socketPath: string;
  /** Absent only for legacy injected V1 test/adapter bindings. */
  readonly protocol?: "V1" | "V2";
  readonly certificatePath?: string;
  readonly helperPath: string;
  readonly extraSocketNames?: ReadonlyArray<string>;
  readonly gitProxyPort?: number;
  readonly gitProxyHosts?: ReadonlyArray<string>;
  readonly proxyPort: number;
  readonly close: () => Promise<void>;
}

export interface SandboxNetworkBrokerBindingV1
  extends SandboxNetworkBrokerBinding {
  readonly protocol: "V1";
  readonly certificatePath: string;
}

export interface SandboxNetworkBrokerBindingV2
  extends SandboxNetworkBrokerBinding {
  readonly protocol: "V2";
}

export type SandboxNetworkBrokerBindingAny =
  | SandboxNetworkBrokerBindingV1
  | SandboxNetworkBrokerBindingV2
  | SandboxNetworkBrokerBinding;

export type SandboxNetworkBrokerFactory = (
  policy: OsEnforcedSandboxProcessPolicyAny["networkPolicy"],
  protocol?: "V1" | "V2",
  context?: {
    readonly executionId: ExecutionId;
    readonly executable?: string;
    readonly args?: ReadonlyArray<string>;
    readonly isVerificationCopy?: boolean;
  },
) => Promise<SandboxNetworkBrokerBindingAny>;

export type SeatbeltProfile =
  | {
      readonly _tag: "Ready";
      readonly source: string;
      readonly requestedLimits: OsEnforcedSandboxProcessPolicy["limits"];
    }
  | { readonly _tag: "Unavailable"; readonly failureCode: string };

export interface PlanInput {
  readonly policy: OsEnforcedSandboxProcessPolicyAny;
  readonly handle: SandboxHandle;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: { readonly mount: string; readonly path: string };
  readonly ambientEnvironment: NodeJS.ProcessEnv;
  readonly networkBroker?: SandboxNetworkBrokerBindingAny | undefined;
}

export interface NativePosixSandboxOptions {
  readonly platform?: string;
  readonly linuxProbe?: () => Promise<NativePosixCapability>;
  readonly seatbeltProbe?: () => Promise<NativePosixCapability>;
  /** Opens a per-invocation broker. The adapter closes it after the supervised
   * process exits, including unavailable and launch-failure paths. */
  readonly networkBrokerFactory?: SandboxNetworkBrokerFactory;
  /** Test seam for exercising a Supported tuple without spawning a process. */
  readonly execute?: (
    plan: Extract<PolicyPlan, { readonly _tag: "Ready" }>,
    request: SandboxProcessRequest,
    signal: AbortSignal,
  ) => Promise<Extract<SandboxProcessOutcome, { readonly _tag: "Completed" }>>;
  /** Optional trusted reader for the process-local independent-verification
   * qualification record. Absence keeps the adapter fail-closed in callers
   * that do not compose the production BlobStore. */
  readonly readVerificationQualificationEvidence?: (
    ref: `blob:sha256:${string}`,
  ) => Promise<string | undefined>;
}

export class NativeProcessCleanupFailure extends Error {}

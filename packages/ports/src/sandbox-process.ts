import type {
  ExecutionEpisodeBinding,
  ExecutionId,
  NetworkPolicyV1,
  SandboxNetworkBrokerControlsV2,
  SandboxProfile,
  SandboxProviderCapability,
  SandboxProviderId,
  ToolInvocationId,
  VerificationSandboxBindingV1,
} from "@arbor/domain";
import { Context, type Effect } from "effect";
import type { SandboxHandle, SandboxMountAccess } from "./tool.js";

export interface SandboxProcessLimits {
  readonly wallTimeMs: number;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly processCount: number;
  readonly memoryBytes: number;
  readonly cpuTimeMs: number;
}

export interface SandboxReadOnlyDependencyOverlay {
  readonly mountRef: string;
  readonly relativePath: string;
  readonly hostPath: string;
}

export interface SandboxProcessPolicyCommon {
  readonly executionId: ExecutionId;
  readonly episodeBinding: ExecutionEpisodeBinding;
  readonly sandboxHandleId: string;
  readonly policyRevision: number;
  readonly expiresAt?: string;
  readonly policyDigest: string;
  /** Internal provenance of a modern policy, never an additional grant. */
  readonly workspaceAuthorizationRevision?: number;
  readonly admittedMounts: ReadonlyArray<{
    readonly ref: string;
    readonly rootPath: string;
    readonly access: SandboxMountAccess;
  }>;
  /** Validated read-only dependency overlays (e.g., ancestor node_modules/.venv) mounted inside admitted roots. */
  readonly readOnlyDependencyOverlays?: ReadonlyArray<SandboxReadOnlyDependencyOverlay>;
  readonly environmentAllowlist: ReadonlyArray<string>;
  readonly limits: SandboxProcessLimits;
  readonly auditRefs: ReadonlyArray<string>;
}

export interface OsEnforcedSandboxProcessPolicy
  extends SandboxProcessPolicyCommon {
  readonly kind: "OsEnforcedProcessPolicy";
  readonly profile: Exclude<SandboxProfile, "FullAccess">;
  readonly providerId: SandboxProviderId;
  readonly providerVersion: string;
  readonly capabilityRevision: string;
  readonly enforcementRuleSetDigest: string;
  readonly qualificationEvidenceRef: string;
  readonly boundary: "OsEnforced";
  readonly networkPolicy: NetworkPolicyV1;
  readonly sshAgentForwarding?: boolean | undefined;
}

/** Linux V2 process policy. V2 is a closed runtime type so an adapter cannot
 * accidentally apply V1's TLS-terminating broker to the V2 contract. */
export interface OsEnforcedSandboxProcessPolicyV2
  extends SandboxProcessPolicyCommon {
  readonly kind: "OsEnforcedProcessPolicyV2";
  readonly profile: Exclude<SandboxProfile, "FullAccess">;
  readonly providerId: SandboxProviderId;
  readonly providerVersion: string;
  readonly capabilityRevision: string;
  readonly enforcementRuleSetDigest: string;
  readonly qualificationEvidenceRef: string;
  readonly boundary: "OsEnforced";
  readonly networkPolicy: NetworkPolicyV1;
  readonly networkBrokerControls: SandboxNetworkBrokerControlsV2;
  readonly sshAgentForwarding?: boolean | undefined;
}

export type OsEnforcedSandboxProcessPolicyAny =
  | OsEnforcedSandboxProcessPolicy
  | OsEnforcedSandboxProcessPolicyV2
  | IndependentVerificationProcessPolicyV1;

/** Separate process-only variant; old episode/policy codecs stay unchanged. */
export interface IndependentVerificationProcessPolicyV1
  extends Omit<OsEnforcedSandboxProcessPolicyV2, "kind" | "episodeBinding"> {
  readonly kind: "IndependentVerificationProcessPolicyV1";
  readonly verificationBinding: VerificationSandboxBindingV1;
  /** Additional actual mount-combination qualification, not the old tuple. */
  readonly verificationMountQualificationEvidenceRef: string;
}

/** Internal runtime-only policy for the explicit V21 TrustedLocal choice. It
 * is deliberately not a SandboxProcessPort/provider capability and asserts
 * no OS isolation or resource-limit enforcement. */
export interface TrustedLocalUnconfinedRuntimePolicy
  extends SandboxProcessPolicyCommon {
  readonly kind: "TrustedLocalUnconfinedRuntimePolicy";
  readonly profile: "FullAccess";
  readonly providerId: "TrustedLocal";
  readonly providerVersion: "builtin-v1";
  readonly capabilityRevision: "builtin-v1";
  readonly boundary: "TrustedLocal";
  readonly trustedRuntimeIdentity: "TrustedLocal";
  readonly trustedRuntimeVersion: "builtin-v1";
  readonly networkBoundary: "Unconfined";
}

export type SandboxProcessPolicy =
  | OsEnforcedSandboxProcessPolicy
  | OsEnforcedSandboxProcessPolicyV2
  | IndependentVerificationProcessPolicyV1
  | TrustedLocalUnconfinedRuntimePolicy;

export interface SandboxProcessStdinHandle {
  readonly write: (chunk: string | Uint8Array) => void;
  readonly end: () => void;
}

export interface SandboxProcessRequest {
  readonly policy: OsEnforcedSandboxProcessPolicyAny;
  readonly handle: SandboxHandle;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: { readonly mount: string; readonly path: string };
  readonly timeoutMs: number;
  readonly ambientEnvironment: NodeJS.ProcessEnv;
  /** Optional incremental stdout/stderr stream callback for live tail readers
   * (e.g., managed background processes and sandboxed LSP servers). Must never throw. */
  readonly onOutputChunk?: (stream: "stdout" | "stderr", chunk: string) => void;
  /** Optional interactive stdin handle callback for long-lived stdio servers
   * (e.g., sandboxed LSP servers). When omitted, stdin is closed immediately. */
  readonly onStdinReady?: (stdin: SandboxProcessStdinHandle) => void;
}

export type SandboxProcessInvocation = Omit<
  SandboxProcessRequest,
  "policy" | "handle" | "timeoutMs"
> & { readonly requestedTimeoutMs?: number };

export interface TrustedLocalProcessRequest
  extends Omit<SandboxProcessInvocation, "policy" | "handle"> {
  readonly policy: TrustedLocalUnconfinedRuntimePolicy;
  readonly handle: SandboxHandle;
  readonly timeoutMs: number;
}

export type SandboxProcessOutcome =
  | {
      readonly _tag: "Completed";
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut: boolean;
      readonly truncated: boolean;
    }
  | {
      readonly _tag: "Unavailable";
      readonly providerId: SandboxProviderId;
      readonly providerVersion: string;
      readonly capabilityRevision: string;
      readonly probeEvidenceRef: string | null;
      readonly failureCode: string;
    }
  | {
      readonly _tag: "Rejected";
      readonly failureCode:
        | "PolicyMissing"
        | "ExecutionBindingMismatch"
        | "EpisodeBindingMismatch"
        | "HandleBindingMismatch"
        | "MountBindingMismatch"
        | "InvalidTimeout"
        | "ProcessCapabilityNotBound"
        | "VerificationEnvironmentUnavailable"
        | "ProviderOutcomeMismatch";
    };

export interface SandboxProviderUnavailableOutcome {
  readonly _tag: "SandboxProviderUnavailable";
  readonly projectId: import("@arbor/domain").ProjectId;
  readonly workspaceId: import("@arbor/domain").WorkspaceId;
  readonly executionId: ExecutionId;
  readonly episodeBinding: ExecutionEpisodeBinding;
  readonly policyRevision: number;
  readonly policyDigest: string;
  readonly profileId: SandboxProfile;
  readonly providerId: SandboxProviderId;
  readonly providerVersion: string;
  readonly capabilityRevision: string;
  readonly probeEvidenceRef: string | null;
  readonly failureCode: string;
  readonly actionBinding: {
    readonly identity: {
      readonly executionId: ExecutionId;
      readonly logicalStepNo: number;
      readonly repairAttempt: number;
    };
    readonly providerTurnId: import("@arbor/domain").ProviderTurnId;
    readonly logicalActionId: string;
    readonly actionIndex: number;
    readonly callRef: string;
    readonly invocationId: ToolInvocationId;
  };
}

/** Internal P4 handoff after a durable exact intent/binding but before effect
 * admission. It is never a ToolObservation or persisted P40 settlement. */
export interface SandboxPolicyRequiredInterruption {
  readonly _tag: "SandboxPolicyRequiredInterruption";
}

export type SandboxProcessRunnerOutcome =
  | Extract<SandboxProcessOutcome, { readonly _tag: "Completed" }>
  | Extract<SandboxProcessOutcome, { readonly _tag: "Rejected" }>
  | SandboxProviderUnavailableOutcome;

export type SandboxProcessRunner = (
  invocation: SandboxProcessInvocation,
) => Effect.Effect<SandboxProcessRunnerOutcome>;

export type SandboxProcessProviderOutcome = Exclude<
  SandboxProcessOutcome,
  { readonly _tag: "Rejected" }
>;

export interface SandboxProcessPortService {
  readonly capabilities: () => Effect.Effect<
    ReadonlyArray<SandboxProviderCapability>,
    never
  >;
  readonly run: (
    request: SandboxProcessRequest,
  ) => Effect.Effect<SandboxProcessProviderOutcome>;
}

export class SandboxProcessPort extends Context.Service<
  SandboxProcessPort,
  SandboxProcessPortService
>()("arbor/SandboxProcessPort") {}

export interface TrustedLocalProcessPortService {
  readonly run: (
    request: TrustedLocalProcessRequest,
  ) => Effect.Effect<
    | Extract<SandboxProcessOutcome, { readonly _tag: "Completed" }>
    | Extract<SandboxProcessOutcome, { readonly _tag: "Rejected" }>
  >;
}

export class TrustedLocalProcessPort extends Context.Service<
  TrustedLocalProcessPort,
  TrustedLocalProcessPortService
>()("arbor/TrustedLocalProcessPort") {}

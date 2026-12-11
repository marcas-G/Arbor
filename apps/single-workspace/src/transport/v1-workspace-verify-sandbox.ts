import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { newUuid7 } from "@arbor/application";
import {
  type CanonicalResourceRegion,
  ExecutionId,
  encodeSandboxEnforcementRuleSetV2,
  type NetworkPolicyV1,
  networkBrokerControlsV2ForMode,
  parse,
  type SandboxProviderCapability,
  sandboxEnforcementRuleSetV2ForProvider,
  type WorkspaceId,
} from "@arbor/domain";
import {
  SANDBOX_ENV_ALLOWLIST,
  type SandboxHandle,
  type SandboxProcessLimits,
  type SandboxProcessPortService,
  type SandboxProcessRequest,
  sha256Hex,
} from "@arbor/ports";
import { Effect } from "effect";
import { discoverReadOnlyDependencyOverlays } from "../sandbox/dependency-overlays.js";

const LINUX_BWRAP_PROVIDER = "linux-bwrap" as const;

export interface WorkspaceVerifyCommandResult {
  readonly status: "Completed" | "Unavailable";
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly reason?: string;
}

export type WorkspaceVerifyCommandRunner = (input: {
  readonly workspaceId: WorkspaceId;
  readonly copyRootPath: string;
  readonly command: string;
  readonly timeoutMs: number;
  readonly sourceRoots?: ReadonlyArray<string>;
}) => Promise<WorkspaceVerifyCommandResult>;

interface ProbedLinuxCapability extends SandboxProviderCapability {
  readonly failureCode?: string | null;
  readonly qualificationTuples?: ReadonlyArray<{
    readonly profile: "ReadOnly" | "WorkspaceWrite";
    readonly networkMode: "Disabled" | "Restricted" | "Enabled";
    readonly qualificationEvidenceRef: string;
    readonly validatedLimits: SandboxProcessLimits;
  }>;
}

export const runCommandInSandboxCopy = async (input: {
  readonly sandboxProcessPort: SandboxProcessPortService;
  readonly workspaceId: WorkspaceId;
  readonly copyRootPath: string;
  readonly command: string;
  readonly timeoutMs: number;
  readonly sourceRoots?: ReadonlyArray<string>;
}): Promise<WorkspaceVerifyCommandResult> => {
  const capabilities = (await Effect.runPromise(
    input.sandboxProcessPort.capabilities(),
  )) as ReadonlyArray<ProbedLinuxCapability>;
  const cap = capabilities.find(
    (c) =>
      c.providerId === LINUX_BWRAP_PROVIDER &&
      c.status === "Supported" &&
      (c.failureCode ?? null) === null &&
      c.boundary === "OsEnforced",
  );
  const ruleSet = sandboxEnforcementRuleSetV2ForProvider(LINUX_BWRAP_PROVIDER);
  const proof =
    cap?.qualificationTuples?.find(
      (t) => t.profile === "WorkspaceWrite" && t.networkMode === "Disabled",
    ) ?? cap?.qualificationTuples?.find((t) => t.profile === "WorkspaceWrite");
  if (
    cap === undefined ||
    ruleSet === undefined ||
    proof === undefined ||
    cap.qualificationEvidenceRef === null
  ) {
    return {
      status: "Unavailable",
      exitCode: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      reason: "Qualified Linux sandbox tuple unavailable for verification",
    };
  }
  const canonicalCopyRoot = realpathSync.native(input.copyRootPath);
  const readOnlyDependencyOverlays =
    input.sourceRoots !== undefined && input.sourceRoots.length > 0
      ? discoverReadOnlyDependencyOverlays({
          mountRef: "workspace",
          targetMountRoot: canonicalCopyRoot,
          sourceRoots: input.sourceRoots,
        })
      : [];
  const executionId = parse(ExecutionId)(
    `exe_${newUuid7("ws-verify-cmd", `${input.workspaceId}:${randomUUID()}`)}`,
  );
  const handleId = `sbx_verify_${executionId}`;
  const region: CanonicalResourceRegion = {
    resourceSpaceId: "filesystem",
    normalizedRegion: { _tag: "FileTree", path: canonicalCopyRoot },
  };
  const handle: SandboxHandle = {
    handleId,
    rootPath: canonicalCopyRoot,
    mounts: [
      {
        ref: "workspace",
        rootPath: canonicalCopyRoot,
        region,
        access: "ReadWrite",
      },
    ],
    writableRegions: [region],
  };
  const networkMode = proof.networkMode;
  const networkPolicy: NetworkPolicyV1 = {
    version: 1,
    mode: networkMode,
    destinations: [],
  };
  const timeoutMs = Math.max(
    1_000,
    Math.min(input.timeoutMs, proof.validatedLimits.wallTimeMs),
  );
  const request: SandboxProcessRequest = {
    policy: {
      kind: "OsEnforcedProcessPolicyV2",
      executionId,
      episodeBinding: {
        _tag: "InboxEpisode",
        entryKey: `workspace-verify:${executionId}`,
        inputKind: "HumanInput",
      },
      sandboxHandleId: handleId,
      policyRevision: 1,
      expiresAt: new Date(Date.now() + timeoutMs + 30_000).toISOString(),
      policyDigest: sha256Hex(`ws-verify:${input.workspaceId}:${executionId}`),
      admittedMounts: [
        {
          ref: "workspace",
          rootPath: canonicalCopyRoot,
          access: "ReadWrite",
        },
      ],
      ...(readOnlyDependencyOverlays.length > 0
        ? { readOnlyDependencyOverlays }
        : {}),
      environmentAllowlist: SANDBOX_ENV_ALLOWLIST,
      limits: proof.validatedLimits,
      auditRefs: [`workspace-verify:${input.workspaceId}`],
      profile: "WorkspaceWrite",
      providerId: LINUX_BWRAP_PROVIDER,
      providerVersion: cap.providerVersion,
      capabilityRevision: cap.capabilityRevision,
      enforcementRuleSetDigest: sha256Hex(
        encodeSandboxEnforcementRuleSetV2(ruleSet),
      ),
      qualificationEvidenceRef: proof.qualificationEvidenceRef,
      boundary: "OsEnforced",
      networkPolicy,
      networkBrokerControls: networkBrokerControlsV2ForMode(networkMode),
    },
    handle,
    executable: "bash",
    args: ["-lc", input.command],
    cwd: { mount: "workspace", path: "." },
    timeoutMs,
    ambientEnvironment: {},
  };
  const outcome = await Effect.runPromise(
    Effect.match(input.sandboxProcessPort.run(request), {
      onFailure: () =>
        ({
          _tag: "Unavailable" as const,
          failureCode: "ExecutionFailed",
        }) as const,
      onSuccess: (value) => value,
    }),
  );
  if (outcome._tag === "Completed") {
    return {
      status: "Completed",
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
    };
  }
  return {
    status: "Unavailable",
    exitCode: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    reason:
      outcome._tag === "Unavailable"
        ? outcome.failureCode
        : "Sandbox execution unavailable",
  };
};

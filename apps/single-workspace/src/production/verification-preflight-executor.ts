import { existsSync, realpathSync } from "node:fs";
import { newUuid7 } from "@arbor/application";
import {
  type CanonicalResourceRegion,
  ExecutionId,
  encodeSandboxEnforcementRuleSetV2,
  type NetworkPolicyV1,
  networkBrokerControlsV2ForMode,
  type ProjectId,
  parse,
  type SandboxProviderCapability,
  sandboxEnforcementRuleSetV2ForProvider,
  type VerificationId,
  WorkRevision,
  type WorkspaceId,
} from "@arbor/domain";
import {
  SANDBOX_ENV_ALLOWLIST,
  type SandboxHandle,
  type SandboxProcessLimits,
  type SandboxProcessPortService,
  sha256Hex,
  type TransactionPortService,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { createVerificationInputCopy } from "@arbor/sandbox-local";
import { Effect, Option } from "effect";
import {
  discoverReadOnlyDependencyOverlays,
  loadAncestorWorkspaceTreePaths,
} from "../sandbox/dependency-overlays.js";
import {
  runVerificationPreflight,
  type VerificationPreflightSummary,
} from "../sandbox/verification-preflight.js";
import {
  ensureVerificationRuntimeParentDirectory,
  registerActiveVerificationRun,
  resolveVerificationRuntimeDirectory,
  unregisterActiveVerificationRun,
} from "../sandbox/verification-runtime-directory.js";
import { resolveWorkspaceTreePath } from "../sandbox/workspace-isolation-materializer.js";
import type { ProductionPreflightExecutor } from "./verification-preflight-runner.js";

const LINUX_BWRAP_PROVIDER = "linux-bwrap" as const;

interface ProbedLinuxCapability extends SandboxProviderCapability {
  readonly failureCode?: string | null;
  readonly qualificationTuples?: ReadonlyArray<{
    readonly profile: "ReadOnly" | "WorkspaceWrite";
    readonly networkMode: "Disabled" | "Restricted" | "Enabled";
    readonly qualificationEvidenceRef: string;
    readonly validatedLimits: SandboxProcessLimits;
  }>;
}

export interface ProductionPreflightExecutorDeps {
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly tx: Pick<TransactionPortService, "transact">;
  readonly sandboxProcess: SandboxProcessPortService;
  readonly runtimeDirectory?: string;
  readonly timeoutMs?: number;
}

/**
 * Production Phase 0 deterministic preflight executor:
 * captures an isolated temporary copy of the target Workspace under
 * `${ARBOR_DATA_DIR}/verification-runs/<verId>/`, runs `commands` inside the
 * qualified Linux `bwrap` sandbox via `SandboxProcessPort`, and always disposes
 * the temporary copy before returning. Returns `null` (falling through to Phase
 * 1 IndependentVerifier) if the workspace tree or qualified sandbox tuple is
 * unavailable.
 */
export const makeProductionPreflightExecutor = (
  deps: ProductionPreflightExecutorDeps,
): ProductionPreflightExecutor => ({
  executePreflight: (input: {
    readonly projectId: ProjectId;
    readonly ownerWorkspaceId: WorkspaceId;
    readonly verificationId: VerificationId;
    readonly commands: ReadonlyArray<string>;
  }): Effect.Effect<VerificationPreflightSummary | null> =>
    Effect.gen(function* () {
      if (input.commands.length === 0) return null;
      const wsOpt = yield* Effect.match(
        deps.tx.transact(deps.workspaces.findById(input.ownerWorkspaceId)),
        {
          onFailure: () => Option.none(),
          onSuccess: (found) => found,
        },
      );
      if (Option.isNone(wsOpt) || wsOpt.value.lifecycle !== "Active") {
        return null;
      }
      const workspace = wsOpt.value;
      const treePath = resolveWorkspaceTreePath(workspace);
      if (treePath === null || !existsSync(treePath)) {
        return null;
      }
      const capabilities = (yield* Effect.match(
        deps.sandboxProcess.capabilities(),
        {
          onFailure: () => [] as ReadonlyArray<ProbedLinuxCapability>,
          onSuccess: (caps) => caps as ReadonlyArray<ProbedLinuxCapability>,
        },
      )) as ReadonlyArray<ProbedLinuxCapability>;
      const cap = capabilities.find(
        (c) =>
          c.providerId === LINUX_BWRAP_PROVIDER &&
          c.status === "Supported" &&
          (c.failureCode ?? null) === null &&
          c.boundary === "OsEnforced",
      );
      const ruleSet =
        sandboxEnforcementRuleSetV2ForProvider(LINUX_BWRAP_PROVIDER);
      const proof =
        cap?.qualificationTuples?.find(
          (t) => t.profile === "WorkspaceWrite" && t.networkMode === "Disabled",
        ) ??
        cap?.qualificationTuples?.find((t) => t.profile === "WorkspaceWrite");
      if (
        cap === undefined ||
        ruleSet === undefined ||
        proof === undefined ||
        cap.qualificationEvidenceRef === null
      ) {
        return null;
      }

      const ancestorRoots =
        workspace.parentWorkspaceId !== null
          ? yield* Effect.match(
              deps.tx.transact(
                loadAncestorWorkspaceTreePaths(deps.workspaces, workspace),
              ),
              {
                onFailure: () => [] as ReadonlyArray<string>,
                onSuccess: (paths) => paths,
              },
            )
          : [];
      const sourceRoots = [treePath, ...ancestorRoots];
      const runtimeDirectory =
        deps.runtimeDirectory ?? resolveVerificationRuntimeDirectory();
      const verificationRunId = String(input.verificationId);
      const preflightExecId = parse(ExecutionId)(
        `exe_${newUuid7("preflight-exec", verificationRunId)}`,
      );

      const summary = yield* Effect.tryPromise(async () => {
        ensureVerificationRuntimeParentDirectory(runtimeDirectory);
        registerActiveVerificationRun(verificationRunId);
        let copy:
          | Awaited<ReturnType<typeof createVerificationInputCopy>>
          | undefined;
        try {
          copy = await createVerificationInputCopy({
            sourceDirectory: treePath,
            runtimeDirectory,
            binding: {
              verificationId: input.verificationId,
              executionId: preflightExecId,
              projectId: input.projectId,
              workspaceId: input.ownerWorkspaceId,
              workId: null,
              targetWorkRevision: parse(WorkRevision)(0),
            },
          });
          const canonicalCopyRoot = realpathSync.native(copy.rootPath);
          const readOnlyDependencyOverlays = discoverReadOnlyDependencyOverlays(
            {
              mountRef: "workspace",
              targetMountRoot: canonicalCopyRoot,
              sourceRoots,
            },
          );
          const handleId = `sbx_preflight_${preflightExecId}`;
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
            Math.min(
              deps.timeoutMs ?? 60_000,
              proof.validatedLimits.wallTimeMs,
            ),
          );
          const policy = {
            kind: "OsEnforcedProcessPolicyV2" as const,
            executionId: preflightExecId,
            episodeBinding: {
              _tag: "InboxEpisode" as const,
              entryKey: `verification-preflight:${verificationRunId}`,
              inputKind: "HumanInput" as const,
            },
            sandboxHandleId: handleId,
            policyRevision: 1,
            expiresAt: new Date(Date.now() + timeoutMs + 30_000).toISOString(),
            policyDigest: sha256Hex(
              `verification-preflight:${input.ownerWorkspaceId}:${verificationRunId}`,
            ),
            admittedMounts: [
              {
                ref: "workspace",
                rootPath: canonicalCopyRoot,
                access: "ReadWrite" as const,
              },
            ],
            ...(readOnlyDependencyOverlays.length > 0
              ? { readOnlyDependencyOverlays }
              : {}),
            environmentAllowlist: SANDBOX_ENV_ALLOWLIST,
            limits: proof.validatedLimits,
            auditRefs: [`verification-preflight:${verificationRunId}`],
            profile: "WorkspaceWrite" as const,
            providerId: LINUX_BWRAP_PROVIDER,
            providerVersion: cap.providerVersion,
            capabilityRevision: cap.capabilityRevision,
            enforcementRuleSetDigest: sha256Hex(
              encodeSandboxEnforcementRuleSetV2(ruleSet),
            ),
            qualificationEvidenceRef: proof.qualificationEvidenceRef,
            boundary: "OsEnforced" as const,
            networkPolicy,
            networkBrokerControls: networkBrokerControlsV2ForMode(networkMode),
          };
          return await Effect.runPromise(
            runVerificationPreflight({
              commands: input.commands,
              policy,
              handle,
              sandboxProcess: deps.sandboxProcess,
              timeoutMs,
            }),
          );
        } finally {
          if (copy !== undefined) {
            await copy.dispose().catch(() => undefined);
          }
          unregisterActiveVerificationRun(verificationRunId);
        }
      }).pipe(
        Effect.match({
          onFailure: () => null,
          onSuccess: (result) => result,
        }),
      );
      return summary;
    }),
});

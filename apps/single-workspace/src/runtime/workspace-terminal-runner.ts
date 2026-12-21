import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { newUuid7 } from "@arbor/application";
import {
  type CanonicalResourceRegion,
  ExecutionId,
  encodeSandboxEnforcementRuleSetV2,
  type NetworkDestinationV1,
  type NetworkPolicyV1,
  networkBrokerControlsV2ForMode,
  parse,
  type SandboxProfile,
  type SandboxProviderCapability,
  sandboxEnforcementRuleSetV2ForProvider,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  SANDBOX_ENV_ALLOWLIST,
  type SandboxHandle,
  type SandboxProcessLimits,
  type SandboxProcessPortService,
  type SandboxProcessRequest,
  type SandboxProcessRunner,
  sha256Hex,
} from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { discoverReadOnlyDependencyOverlays } from "../sandbox/dependency-overlays.js";
import type { EnvironmentRecheckService } from "../transport/v1-runtime-preview-handlers.js";

const LINUX_BWRAP_PROVIDER = "linux-bwrap" as const;

interface QualificationTupleProof {
  readonly profile: "ReadOnly" | "WorkspaceWrite";
  readonly networkMode: "Disabled" | "Restricted" | "Enabled";
  readonly qualificationEvidenceRef: string;
  readonly validatedLimits: SandboxProcessLimits;
}

interface ProbedLinuxCapability extends SandboxProviderCapability {
  readonly failureCode?: string | null;
  readonly qualificationTuples?: ReadonlyArray<QualificationTupleProof>;
}

const isWithinRoot = (rootReal: string, candidateReal: string): boolean => {
  const rel = relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const extractRawBoundaryPath = (rawBoundary: string | null): string | null => {
  if (rawBoundary === null) return null;
  try {
    const parsed = JSON.parse(rawBoundary) as {
      readonly isolationRoot?: {
        readonly _tag?: string;
        readonly worktreePath?: string;
        readonly copyPath?: string;
        readonly hostRealPath?: string;
      };
      readonly addresses?: ReadonlyArray<{
        readonly _tag?: string;
        readonly path?: string;
      }>;
    };
    const iso = parsed.isolationRoot;
    const rawPath =
      (iso?._tag === "IsolatedGitWorktree"
        ? iso.worktreePath
        : iso?._tag === "IsolatedSnapshotCopy"
          ? iso.copyPath
          : iso?._tag === "ProjectRootDirect"
            ? iso.hostRealPath
            : undefined) ??
      parsed.addresses?.find(
        (entry) =>
          (entry._tag === "FileTree" || entry._tag === "GitWorktree") &&
          typeof entry.path === "string" &&
          entry.path.length > 0,
      )?.path;
    return typeof rawPath === "string" ? rawPath : null;
  } catch {
    return null;
  }
};

const extractWorkspaceRoot = (
  rawBoundary: string,
  rootResourceBoundary: string | null,
): string | null => {
  try {
    const rawPath = extractRawBoundaryPath(rawBoundary);
    if (rawPath === null) return null;
    let candidate = rawPath;
    if (!isAbsolute(rawPath)) {
      const parentRaw = extractRawBoundaryPath(rootResourceBoundary);
      if (parentRaw === null || !isAbsolute(parentRaw)) return null;
      const parentResolved = resolve(parentRaw);
      const joined = resolve(parentResolved, rawPath);
      if (!isWithinRoot(parentResolved, joined)) return null;
      candidate = joined;
    }
    if (!existsSync(candidate)) return null;
    return realpathSync.native(candidate);
  } catch {
    return null;
  }
};

export const makeWorkspaceTerminalRunnerFactory = (deps: {
  readonly sql: SqlClient;
  readonly sandboxProcessPort: SandboxProcessPortService | undefined;
  readonly environmentService: EnvironmentRecheckService;
}): ((workspaceId: string) => SandboxProcessRunner) => {
  return (workspaceId: string): SandboxProcessRunner =>
    (invocation) =>
      Effect.gen(function* () {
        if (deps.sandboxProcessPort === undefined) {
          return {
            _tag: "Rejected" as const,
            failureCode: "PolicyMissing" as const,
          };
        }
        const env = yield* Effect.tryPromise({
          try: () => deps.environmentService.recheckEnvironment(),
          catch: () => ({ _tag: "EnvironmentRecheckError" as const }),
        }).pipe(
          Effect.catchTag("EnvironmentRecheckError", () =>
            Effect.succeed(null),
          ),
        );
        if (
          env === null ||
          env.processExecutionMode === "Disabled" ||
          env.sandboxStatus !== "Available"
        ) {
          return {
            _tag: "Rejected" as const,
            failureCode: "PolicyMissing" as const,
          };
        }

        const wsRows = yield* withSerializedSqliteRead(
          deps.sql,
          deps.sql.unsafe<{
            readonly project_id: string;
            readonly lifecycle: string;
            readonly parent_workspace_id: string | null;
            readonly resource_boundary: string;
            readonly root_resource_boundary: string | null;
          }>(
            `SELECT w.project_id, w.lifecycle, w.parent_workspace_id, w.resource_boundary,
                    rw.resource_boundary AS root_resource_boundary
               FROM workspaces w
               LEFT JOIN projects p ON p.project_id = w.project_id
               LEFT JOIN workspaces rw ON rw.workspace_id = p.root_workspace_id
              WHERE w.workspace_id = ?
              LIMIT 1`,
            [workspaceId],
          ),
        ).pipe(
          Effect.catchTags({
            SqlError: () => Effect.succeed([]),
            TransactionOperationalFailure: () => Effect.succeed([]),
          }),
        );
        const ws = wsRows[0];
        if (ws === undefined || ws.lifecycle !== "Active") {
          return {
            _tag: "Rejected" as const,
            failureCode: "MountBindingMismatch" as const,
          };
        }
        const canonicalRoot = extractWorkspaceRoot(
          ws.resource_boundary,
          ws.root_resource_boundary,
        );
        if (canonicalRoot === null) {
          return {
            _tag: "Rejected" as const,
            failureCode: "MountBindingMismatch" as const,
          };
        }

        // Enforce Plan permission ceiling on workspace or ancestors.
        const modeRows = yield* withSerializedSqliteRead(
          deps.sql,
          deps.sql.unsafe<{
            readonly workspace_id: string;
            readonly mode: string;
          }>(
            `SELECT workspace_id, mode FROM workspace_permission_modes
              WHERE project_id = ?`,
            [ws.project_id],
          ),
        ).pipe(
          Effect.catchTags({
            SqlError: () => Effect.succeed([]),
            TransactionOperationalFailure: () => Effect.succeed([]),
          }),
        );
        const modes = new Map(modeRows.map((r) => [r.workspace_id, r.mode]));
        const parentRows = yield* withSerializedSqliteRead(
          deps.sql,
          deps.sql.unsafe<{
            readonly workspace_id: string;
            readonly parent_workspace_id: string | null;
            readonly resource_boundary?: string | null;
          }>(
            `SELECT workspace_id, parent_workspace_id, resource_boundary FROM workspaces WHERE project_id = ?`,
            [ws.project_id],
          ),
        ).pipe(
          Effect.catchTags({
            SqlError: () => Effect.succeed([]),
            TransactionOperationalFailure: () => Effect.succeed([]),
          }),
        );
        const parents = new Map(
          parentRows.map((r) => [r.workspace_id, r.parent_workspace_id]),
        );
        const boundariesByWs = new Map(
          parentRows.map((r) => [r.workspace_id, r.resource_boundary ?? null]),
        );

        const lineage: string[] = [];
        let cursor: string | null | undefined = workspaceId;
        const visited = new Set<string>();
        while (
          cursor !== null &&
          cursor !== undefined &&
          !visited.has(cursor)
        ) {
          visited.add(cursor);
          lineage.push(cursor);
          cursor = parents.get(cursor) ?? null;
        }

        if (lineage.some((id) => modes.get(id) === "Plan")) {
          return {
            _tag: "Rejected" as const,
            failureCode: "PolicyMissing" as const,
          };
        }

        // Check sandbox authorization on self and every ancestor for revocations.
        const authRows = yield* withSerializedSqliteRead(
          deps.sql,
          deps.sql.unsafe<{
            readonly workspace_id: string;
            readonly state: string;
            readonly record_json: string;
          }>(
            `SELECT a.workspace_id, a.state, a.record_json
               FROM workspace_sandbox_authorizations a
              WHERE a.project_id = ?
              ORDER BY a.authorization_revision DESC`,
            [ws.project_id],
          ),
        ).pipe(
          Effect.catchTags({
            SqlError: () => Effect.succeed([]),
            TransactionOperationalFailure: () => Effect.succeed([]),
          }),
        );
        const latestAuthByWs = new Map<
          string,
          { readonly state: string; readonly record_json: string }
        >();
        for (const row of authRows) {
          if (!latestAuthByWs.has(row.workspace_id)) {
            latestAuthByWs.set(row.workspace_id, row);
          }
        }
        if (lineage.some((id) => latestAuthByWs.get(id)?.state === "Revoked")) {
          return {
            _tag: "Rejected" as const,
            failureCode: "PolicyMissing" as const,
          };
        }

        const latestAuth = latestAuthByWs.get(workspaceId);
        if (latestAuth === undefined || latestAuth.state !== "Granted") {
          return {
            _tag: "Rejected" as const,
            failureCode: "PolicyMissing" as const,
          };
        }

        let grantedProfile: Exclude<SandboxProfile, "FullAccess"> = "ReadOnly";
        let grantedNetworkMode: NetworkPolicyV1["mode"] = "Disabled";
        let grantedDestinations: ReadonlyArray<NetworkDestinationV1> = [];
        let grantedSshAgentForwarding = false;
        try {
          const authRecord = JSON.parse(latestAuth.record_json) as {
            readonly profile?: string;
            readonly expiresAt?: string | null;
            readonly sshAgentForwarding?: boolean;
            readonly origin?: { readonly kind?: string };
            readonly networkPolicy?: {
              readonly mode?: string;
              readonly destinations?: ReadonlyArray<NetworkDestinationV1>;
            };
          };
          if (
            typeof authRecord.expiresAt === "string" &&
            Date.parse(authRecord.expiresAt) <= Date.now()
          ) {
            return {
              _tag: "Rejected" as const,
              failureCode: "PolicyMissing" as const,
            };
          }
          if (authRecord.profile === "WorkspaceWrite") {
            grantedProfile = "WorkspaceWrite";
          }
          if (
            authRecord.networkPolicy?.mode === "Enabled" ||
            authRecord.networkPolicy?.mode === "Restricted" ||
            authRecord.networkPolicy?.mode === "Disabled"
          ) {
            grantedNetworkMode = authRecord.networkPolicy.mode;
          }
          if (Array.isArray(authRecord.networkPolicy?.destinations)) {
            grantedDestinations = authRecord.networkPolicy.destinations;
          }
          if (authRecord.sshAgentForwarding === true) {
            const ancestorsPermitSsh =
              authRecord.origin?.kind !== "Parent" ||
              lineage.slice(1).every((ancestorId) => {
                const ancestorRow = latestAuthByWs.get(ancestorId);
                if (
                  ancestorRow === undefined ||
                  ancestorRow.state !== "Granted"
                ) {
                  return false;
                }
                const ancestorRecord = JSON.parse(ancestorRow.record_json) as {
                  readonly sshAgentForwarding?: boolean;
                };
                return ancestorRecord.sshAgentForwarding === true;
              });
            grantedSshAgentForwarding = ancestorsPermitSsh;
          }
        } catch {
          return {
            _tag: "Rejected" as const,
            failureCode: "PolicyMissing" as const,
          };
        }

        const capabilities =
          (yield* deps.sandboxProcessPort.capabilities()) as ReadonlyArray<ProbedLinuxCapability>;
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
            (t) =>
              t.profile === grantedProfile &&
              t.networkMode === grantedNetworkMode,
          ) ??
          cap?.qualificationTuples?.find(
            (t) => t.profile === grantedProfile && t.networkMode === "Disabled",
          );
        if (
          cap === undefined ||
          ruleSet === undefined ||
          proof === undefined ||
          cap.qualificationEvidenceRef === null
        ) {
          return {
            _tag: "Rejected" as const,
            failureCode: "PolicyMissing" as const,
          };
        }

        const networkMode = proof.networkMode;
        const networkPolicy: NetworkPolicyV1 = {
          version: 1,
          mode: networkMode,
          destinations:
            networkMode === "Restricted" ? [...grantedDestinations] : [],
        };

        const executionId = parse(ExecutionId)(
          `exe_${newUuid7("terminal", `${workspaceId}:${Date.now()}`)}`,
        );
        const handleId = `sbx_term_${executionId}`;
        const access =
          grantedProfile === "WorkspaceWrite"
            ? ("ReadWrite" as const)
            : ("ReadOnly" as const);
        const timeoutMs = Math.max(
          1,
          Math.min(
            invocation.requestedTimeoutMs ?? 30_000,
            proof.validatedLimits.wallTimeMs,
          ),
        );
        const policyDigest = sha256Hex(
          `terminal:${workspaceId}:${executionId}:${grantedProfile}:${networkMode}`,
        );
        const region: CanonicalResourceRegion = {
          resourceSpaceId: "filesystem",
          normalizedRegion: { _tag: "FileTree", path: canonicalRoot },
        };
        const handle: SandboxHandle = {
          handleId,
          rootPath: canonicalRoot,
          mounts: [
            {
              ref: "workspace",
              rootPath: canonicalRoot,
              region,
              access,
            },
          ],
          writableRegions: access === "ReadWrite" ? [region] : [],
        };
        const episodeBinding = {
          _tag: "InboxEpisode" as const,
          entryKey: `terminal:${executionId}`,
          inputKind: "HumanInput" as const,
        };
        const ancestorSourceRoots = lineage
          .slice(1)
          .map((id) => {
            const raw = boundariesByWs.get(id);
            return raw === undefined || raw === null
              ? null
              : extractWorkspaceRoot(raw, ws.root_resource_boundary);
          })
          .filter((value): value is string => value !== null);
        const readOnlyDependencyOverlays =
          ancestorSourceRoots.length > 0
            ? discoverReadOnlyDependencyOverlays({
                mountRef: "workspace",
                targetMountRoot: canonicalRoot,
                sourceRoots: ancestorSourceRoots,
              })
            : [];
        const request: SandboxProcessRequest = {
          policy: {
            kind: "OsEnforcedProcessPolicyV2",
            executionId,
            episodeBinding,
            sandboxHandleId: handleId,
            policyRevision: 1,
            expiresAt: new Date(
              Date.now() + Math.max(60_000, timeoutMs + 30_000),
            ).toISOString(),
            policyDigest,
            admittedMounts: [
              {
                ref: "workspace",
                rootPath: canonicalRoot,
                access,
              },
            ],
            ...(readOnlyDependencyOverlays.length > 0
              ? { readOnlyDependencyOverlays }
              : {}),
            environmentAllowlist: SANDBOX_ENV_ALLOWLIST,
            limits: proof.validatedLimits,
            auditRefs: [`terminal:${workspaceId}`],
            profile: grantedProfile,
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
            ...(grantedSshAgentForwarding ? { sshAgentForwarding: true } : {}),
          },
          handle,
          executable: invocation.executable,
          args: invocation.args,
          cwd: invocation.cwd,
          timeoutMs,
          ambientEnvironment: invocation.ambientEnvironment,
          ...(invocation.onOutputChunk === undefined
            ? {}
            : { onOutputChunk: invocation.onOutputChunk }),
        };

        return yield* deps.sandboxProcessPort.run(request).pipe(
          Effect.map((outcome) => {
            if (outcome._tag === "Unavailable") {
              return {
                _tag: "SandboxProviderUnavailable" as const,
                projectId: ws.project_id as never,
                workspaceId: workspaceId as never,
                executionId,
                episodeBinding,
                policyRevision: 1,
                policyDigest,
                profileId: grantedProfile,
                providerId: outcome.providerId,
                providerVersion: outcome.providerVersion,
                capabilityRevision: outcome.capabilityRevision,
                probeEvidenceRef: outcome.probeEvidenceRef,
                failureCode: outcome.failureCode,
                actionBinding: {
                  identity: {
                    executionId,
                    logicalStepNo: 1,
                    repairAttempt: 0,
                  },
                  providerTurnId: `trn_terminal_${executionId}` as never,
                  logicalActionId: `act_terminal_${executionId}`,
                  actionIndex: 0,
                  callRef: `call_terminal_${executionId}`,
                  invocationId: `inv_terminal_${executionId}` as never,
                },
              };
            }
            return outcome;
          }),
        );
      });
};

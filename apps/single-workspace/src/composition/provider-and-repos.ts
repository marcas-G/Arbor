import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { makeBuiltinAssertionChecker } from "@arbor/agent-runtime";
import type { makeBlobStorePortLive } from "@arbor/blob-local";
import {
  decodeNetworkPolicyV1,
  type NetworkDestinationV1,
  type NetworkPolicyV1,
} from "@arbor/domain";
import {
  EnvironmentResolverLocalLive,
  ProjectEnvironmentPortFromResolverLive,
} from "@arbor/environment-resolver-local";
import {
  AcceptanceRepositoryLive,
  ActionApprovalStoreLive,
  AgentExecutionStateStoreLive,
  AgentLoopStepStoreLive,
  ArtifactMetadataRepositoryLive,
  AssignWorkTargetBindingRepositoryLive,
  AttentionPollStoreLive,
  CommandStoreLive,
  ConsumerDeadLetterStoreLive,
  ConsumerOffsetStoreLive,
  ControlApprovalStoreLive,
  ConversationAttemptStoreLive,
  ConversationCheckpointStoreLive,
  ConversationResponseJobStoreLive,
  CpuBlobPinStoreLive,
  CpuIntentStoreLive,
  CpuIrqStoreLive,
  CpuPacketStoreLive,
  CpuRegisterStoreLive,
  CpuRunStoreLive,
  CpuWarmSessionStoreLive,
  CpuWorkingNotesStoreLive,
  DecisionRequestStoreLive,
  DeliverableRepositoryLive,
  DependencyRepositoryLive,
  DomainEventJournalLive,
  EnvironmentRevisionStoreLive,
  EvidenceRepositoryLive,
  ExecutableApprovalStoreLive,
  ExecutionRepositoryLive,
  FormationFulfillmentStoreLive,
  FormationProposalStoreLive,
  HumanMessageStoreLive,
  InboxProjectionStoreLive,
  LeaseServiceLive,
  LocalPlanStoreLive,
  MessageStoreLive,
  makeAttentionProjectionStoreLive,
  makeRecoveryAttentionFactStoreLive,
  OutcomeUnknownDispositionStoreLive,
  PermissionGrantRepositoryLive,
  ProjectDirectoryLive,
  ProjectionStoreLive,
  ProjectRepositoryLive,
  ProjectToolRegistryLive,
  ProviderDeploymentBreakerLive,
  ProviderTurnStoreLive,
  ResourceOwnershipRepositoryLive,
  RetryVerificationOriginRepositoryLive,
  SandboxOutcomeReadPortLive,
  SandboxPolicyDecisionStoreLive,
  SandboxPolicyRequirementReadPortLive,
  SandboxProviderUnavailableAttentionQueueLive,
  SandboxProviderUnavailableStoreLive,
  SchedulerTimerStoreLive,
  SessionRepositoryLive,
  ToolInvocationStoreLive,
  ToolReconciliationFactStoreLive,
  VerificationRepositoryLive,
  VerificationSignalReconciliationStoreLive,
  WorkBlockerStoreLive,
  WorkContractRevisionRepositoryLive,
  WorkReadmissionGateStoreLive,
  WorkRepositoryLive,
  WorkspaceDreamRunStoreLive,
  WorkspacePermissionStoreLive,
  WorkspaceRepositoryLive,
  WorkspaceResourceActivationStoreLive,
  WorkspaceSandboxAuthorizationStoreLive,
  WorktreeStoreLive,
  WorkWaitStoreLive,
  withSerializedSqliteRead,
} from "@arbor/persistence-sqlite";
import type { SandboxProcessPortService } from "@arbor/ports";
import {
  AssertionCheckerPort,
  type Clock,
  type IdGenerator,
  type RuntimeClock,
  SkillRegistry,
} from "@arbor/ports";
import { SandboxPortLive } from "@arbor/sandbox-local";
import {
  ShellRiskClassifierPortLive,
  type ToolCatalogConfig,
  ToolCatalogPortLive,
  ToolDefinitionStoreWithRegistryLive,
} from "@arbor/tool-runtime";
import { Effect, Layer } from "effect";
import {
  SqlClient,
  type SqlClient as SqlClientService,
} from "effect/unstable/sql/SqlClient";
import {
  listProjectIdsSafely,
  makeMcpToolBridge,
} from "../runtime/mcp-tool-bridge.js";
import type { RuntimeIdentity } from "../runtime/runtime-info.js";
import { makeWorkspaceCheckpointAndBridgeManager } from "../runtime/step-checkpoints.js";
import { makeWorkspaceLongTermMemoryLayer } from "../runtime/workspace-long-term-memory.js";
import { CurrentSandboxAuthoritySnapshotPortLive } from "../sandbox/current-sandbox-authority-snapshot-port.js";
import { SandboxAuthoritySnapshotLive } from "../sandbox/sandbox-authority-bundle.js";
import { SandboxPolicyCandidateBoundaryReadPortLive } from "../sandbox/sandbox-policy-candidate-boundary-read-port.js";
import { makeExternalServiceSettings } from "../settings/external-service-settings.js";
import { defaultArborConfigPath } from "../settings/provider-config.js";
import { isWorkspaceRootTrusted } from "../settings/workspace-customization-loader.js";
import {
  type BrowserSandboxBrokerRegistry,
  makeHeadlessBrowserCdpDriver,
} from "../transport/headless-browser-cdp.js";
import { makeLspSocketCodeIntelligenceProvider } from "../transport/lsp-socket-bridge.js";
import { isSafeMcpHttpUrlWithDns } from "../transport/v1-mcp-ssrf.js";
import type { SingleWorkspaceConfig } from "./config.js";
import { memoizeLayer } from "./memoize-layer.js";

export { makeProviderHotReloadController } from "./provider-hot-reload.js";
export {
  buildSecretStoreLayer,
  resolveProviderSelection,
  wrapModelCapabilityHotReload,
} from "./provider-selection.js";
export {
  buildNativePosixSandboxPort,
  createProjectGitCredentialConfig,
  isAuthorizedGitRemoteOperation,
} from "./sandbox-git-credentials.js";

export type InfraLayer = Layer.Layer<
  SqlClientService | RuntimeIdentity | Clock | RuntimeClock | IdGenerator,
  unknown
>;

export const buildEmptySkillRegistryLayer = () =>
  Layer.succeed(SkillRegistry, {
    available: () => Effect.succeed([]),
    load: (skillId) =>
      Effect.fail({
        _tag: "SkillRegistryError" as const,
        cause: `skill not available: ${skillId}`,
      }),
  });

export interface Pillar2SandboxWiring {
  readonly resolveSandboxProcessPort?: () =>
    | Promise<SandboxProcessPortService | undefined>
    | SandboxProcessPortService
    | undefined;
  readonly browserBrokerRegistry?: BrowserSandboxBrokerRegistry;
  readonly resolveWorkspaceNetworkPolicy?: (
    workspaceId: string,
  ) => Promise<NetworkPolicyV1>;
  readonly authorizeWorkspaceDomain?: (input: {
    readonly workspaceId: string;
    readonly hostname: string;
    readonly port: number;
    readonly networkPolicy: NetworkPolicyV1;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
  >;
}

export const readWorkspaceNetworkPolicyFromSql = async (
  sql: SqlClientService | undefined,
  workspaceId: string,
): Promise<NetworkPolicyV1> => {
  const disabled: NetworkPolicyV1 = {
    version: 1,
    mode: "Disabled",
    destinations: [],
  };
  if (sql === undefined) return disabled;
  try {
    const wsRows = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly project_id: string;
          readonly lifecycle: string;
        }>(
          "SELECT project_id, lifecycle FROM workspaces WHERE workspace_id = ? LIMIT 1",
          [workspaceId],
        ),
      ),
    );
    const ws = wsRows[0];
    if (ws === undefined || ws.lifecycle !== "Active") return disabled;

    const parentRows = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly workspace_id: string;
          readonly parent_workspace_id: string | null;
        }>(
          "SELECT workspace_id, parent_workspace_id FROM workspaces WHERE project_id = ?",
          [ws.project_id],
        ),
      ),
    );
    const parents = new Map(
      parentRows.map((r) => [r.workspace_id, r.parent_workspace_id]),
    );
    const lineage: string[] = [];
    let cursor: string | null | undefined = workspaceId;
    const seen = new Set<string>();
    while (cursor !== null && cursor !== undefined && !seen.has(cursor)) {
      seen.add(cursor);
      lineage.push(cursor);
      cursor = parents.get(cursor) ?? null;
    }

    const authRows = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly workspace_id: string;
          readonly state: string;
          readonly record_json: string;
        }>(
          `SELECT workspace_id, state, record_json
             FROM workspace_sandbox_authorizations
            WHERE project_id = ?
            ORDER BY authorization_revision DESC`,
          [ws.project_id],
        ),
      ),
    );
    const latestByWs = new Map<
      string,
      { readonly state: string; readonly record_json: string }
    >();
    for (const row of authRows) {
      if (!latestByWs.has(row.workspace_id)) {
        latestByWs.set(row.workspace_id, row);
      }
    }
    if (lineage.some((id) => latestByWs.get(id)?.state === "Revoked")) {
      return disabled;
    }
    const latest = latestByWs.get(workspaceId);
    if (latest === undefined || latest.state !== "Granted") return disabled;
    const parsed = JSON.parse(latest.record_json) as {
      readonly expiresAt?: string | null;
      readonly networkPolicy?: {
        readonly mode?: string;
        readonly destinations?: ReadonlyArray<NetworkDestinationV1>;
      };
    };
    if (
      typeof parsed.expiresAt === "string" &&
      Date.parse(parsed.expiresAt) <= Date.now()
    ) {
      return disabled;
    }
    const mode = parsed.networkPolicy?.mode;
    const candidate: NetworkPolicyV1 =
      mode === "Restricted"
        ? {
            version: 1,
            mode: "Restricted",
            destinations: Array.isArray(parsed.networkPolicy?.destinations)
              ? [...parsed.networkPolicy.destinations].sort()
              : [],
          }
        : mode === "Enabled"
          ? { version: 1, mode: "Enabled", destinations: [] }
          : disabled;
    return decodeNetworkPolicyV1(candidate) ?? disabled;
  } catch {
    return disabled;
  }
};

export const buildBaseRepositoryLayers = (
  config: SingleWorkspaceConfig,
  base: Layer.Layer<SqlClientService, unknown>,
  infra: InfraLayer,
  blobStore: ReturnType<typeof makeBlobStorePortLive>,
  nativeOsSupportedTupleAvailable: boolean,
  allowTrustedLocalForFunctionalTests: boolean,
  pillar2SandboxWiring?: Pillar2SandboxWiring,
) => {
  const sandboxAuthoritySnapshotLayer = memoizeLayer(
    Layer.provide(
      SandboxAuthoritySnapshotLive(config.trustedHostConfigurationSource),
      infra,
    ),
  );
  const currentAuthoritySnapshotPortLayer = memoizeLayer(
    Layer.provide(
      CurrentSandboxAuthoritySnapshotPortLive(
        config.trustedHostConfigurationSource,
      ),
      infra,
    ),
  );
  const environmentResolver = memoizeLayer(
    Layer.provide(EnvironmentResolverLocalLive, base),
  );
  const workspaceRepositoryLayer = memoizeLayer(
    Layer.provide(WorkspaceRepositoryLive, infra),
  );
  const ownershipRepositoryLayer = memoizeLayer(
    Layer.provide(ResourceOwnershipRepositoryLive, infra),
  );
  const worktreeStoreLayer = memoizeLayer(
    Layer.provide(WorktreeStoreLive, infra),
  );
  const candidateBoundarySources = memoizeLayer(
    Layer.mergeAll(
      workspaceRepositoryLayer,
      ownershipRepositoryLayer,
      worktreeStoreLayer,
      environmentResolver,
    ),
  );
  const candidateBoundaryReadPortLayer = memoizeLayer(
    Layer.provide(
      SandboxPolicyCandidateBoundaryReadPortLive,
      candidateBoundarySources,
    ),
  );
  const projectEnvironment = memoizeLayer(
    Layer.provide(ProjectEnvironmentPortFromResolverLive, environmentResolver),
  );
  const repo = memoizeLayer(Layer.provide(ExecutionRepositoryLive, infra));
  const hostConfigDir =
    config.mcpRuntime?.hostConfigDir ??
    (config.explicitConfigPath !== undefined
      ? dirname(resolve(config.explicitConfigPath))
      : config.databaseFile !== ":memory:"
        ? dirname(
            defaultArborConfigPath(
              config.databaseFile,
              config.explicitConfigPath,
            ),
          )
        : process.env.ARBOR_DATA_DIR && process.env.ARBOR_DATA_DIR.trim() !== ""
          ? resolve(process.env.ARBOR_DATA_DIR)
          : mkdtempSync(join(tmpdir(), "arbor-inmemory-config-")));
  const defaultTrustCheck = (workspaceRoot: string) =>
    isWorkspaceRootTrusted(workspaceRoot, {
      ...(config.trustedWorkspaceRoots !== undefined
        ? { trustedWorkspaceRoots: config.trustedWorkspaceRoots }
        : {}),
      ...(config.trustRegistryPath !== undefined
        ? { trustRegistryPath: config.trustRegistryPath }
        : {}),
    });
  const mcpToolBridge = makeMcpToolBridge({
    hostConfigDir,
    isWorkspaceRootTrusted: defaultTrustCheck,
    ...(config.mcpRuntime ?? {}),
  });
  const checkpointDataDir =
    config.databaseFile !== ":memory:"
      ? dirname(resolve(config.databaseFile))
      : process.env.ARBOR_DATA_DIR && process.env.ARBOR_DATA_DIR.trim() !== ""
        ? resolve(process.env.ARBOR_DATA_DIR)
        : undefined;
  const checkpointManager = makeWorkspaceCheckpointAndBridgeManager(
    checkpointDataDir !== undefined
      ? { dataDir: checkpointDataDir }
      : undefined,
  );
  const effectiveProcessExecutionMode =
    config.processExecutionMode ??
    (nativeOsSupportedTupleAvailable ? "NativeOsSupportedOnly" : "Disabled");
  const lspProvider = makeLspSocketCodeIntelligenceProvider({
    isWorkspaceRootTrusted: defaultTrustCheck,
    processExecutionMode: effectiveProcessExecutionMode,
    allowTrustedLocalForFunctionalTests,
    ...(pillar2SandboxWiring?.resolveSandboxProcessPort !== undefined
      ? {
          resolveSandboxProcessPort:
            pillar2SandboxWiring.resolveSandboxProcessPort,
        }
      : {}),
  });
  const browserDriver = makeHeadlessBrowserCdpDriver({
    validatePublicUrl: (url) =>
      isSafeMcpHttpUrlWithDns(url, {
        allowLoopback: false,
        requireResolvedAddress: true,
      }),
    processExecutionMode: effectiveProcessExecutionMode,
    allowTrustedLocalForFunctionalTests,
    ...(pillar2SandboxWiring?.resolveSandboxProcessPort !== undefined
      ? {
          resolveSandboxProcessPort:
            pillar2SandboxWiring.resolveSandboxProcessPort,
        }
      : {}),
    ...(pillar2SandboxWiring?.browserBrokerRegistry !== undefined
      ? { browserBrokerRegistry: pillar2SandboxWiring.browserBrokerRegistry }
      : {}),
    ...(pillar2SandboxWiring?.resolveWorkspaceNetworkPolicy !== undefined
      ? {
          resolveWorkspaceNetworkPolicy:
            pillar2SandboxWiring.resolveWorkspaceNetworkPolicy,
        }
      : {}),
    ...(pillar2SandboxWiring?.authorizeWorkspaceDomain !== undefined
      ? {
          authorizeWorkspaceDomain:
            pillar2SandboxWiring.authorizeWorkspaceDomain,
        }
      : {}),
  });
  let webSearchConfigWarned = false;
  const buildCatalogConfig = (sql: SqlClientService): ToolCatalogConfig => ({
    ...(config.projectId !== undefined ? { projectId: config.projectId } : {}),
    resolveProjectIds: () => listProjectIdsSafely(sql),
    extraDefinitions: () => mcpToolBridge.listDefinitions(),
    isRegisteredToolEnabled: (tool) =>
      mcpToolBridge.isRegisteredToolActive(tool),
    webSearchConfigured: () => {
      try {
        return (
          makeExternalServiceSettings({
            configPath: defaultArborConfigPath(
              config.databaseFile,
              config.explicitConfigPath,
            ),
          }).getWebSearchSettings()?.enabled === true
        );
      } catch (err) {
        if (!webSearchConfigWarned) {
          webSearchConfigWarned = true;
          console.warn("[arbor] failed to read webSearch configuration:", err);
        }
        return false;
      }
    },
    browserAvailable: () => browserDriver.isAvailable(),
    processExecutionMode:
      config.processExecutionMode ??
      (nativeOsSupportedTupleAvailable ? "NativeOsSupportedOnly" : "Disabled"),
    nativeOsSupportedTupleAvailable,
    testOnlyAllowTrustedLocalProcessExecution:
      allowTrustedLocalForFunctionalTests,
  });
  const projectToolRegistry = memoizeLayer(
    Layer.provide(ProjectToolRegistryLive, infra),
  );
  const toolCatalog = memoizeLayer(
    Layer.provide(
      Layer.unwrap(
        Effect.map(SqlClient, (sql) =>
          ToolCatalogPortLive(buildCatalogConfig(sql)),
        ),
      ),
      Layer.mergeAll(projectToolRegistry, infra),
    ),
  );
  const toolDefinitionStore = memoizeLayer(
    Layer.provide(
      Layer.unwrap(
        Effect.map(SqlClient, (sql) =>
          ToolDefinitionStoreWithRegistryLive(buildCatalogConfig(sql)),
        ),
      ),
      Layer.mergeAll(projectToolRegistry, infra),
    ),
  );
  const domainEventJournal = memoizeLayer(
    Layer.provide(DomainEventJournalLive, infra),
  );
  const sandboxUnavailableStore = memoizeLayer(
    Layer.provide(
      SandboxProviderUnavailableStoreLive,
      Layer.mergeAll(infra, domainEventJournal),
    ),
  );
  const inboxProjection = memoizeLayer(
    Layer.provide(InboxProjectionStoreLive, infra),
  );
  const executableApprovalStore = memoizeLayer(
    Layer.provide(
      ExecutableApprovalStoreLive,
      Layer.mergeAll(infra, domainEventJournal, inboxProjection),
    ),
  );
  const actionApprovalStore = memoizeLayer(
    Layer.provide(
      ActionApprovalStoreLive,
      Layer.mergeAll(infra, inboxProjection),
    ),
  );
  const baseRepos = memoizeLayer(
    Layer.mergeAll(
      currentAuthoritySnapshotPortLayer,
      Layer.provide(CommandStoreLive, infra),
      domainEventJournal,
      Layer.provide(ProjectRepositoryLive, infra),
      Layer.provide(ProjectDirectoryLive, infra),
      workspaceRepositoryLayer,
      Layer.provide(WorkspaceResourceActivationStoreLive, infra),
      Layer.provide(WorkRepositoryLive, infra),
      Layer.provide(WorkContractRevisionRepositoryLive, infra),
      Layer.provide(
        WorkReadmissionGateStoreLive,
        Layer.mergeAll(infra, sandboxUnavailableStore),
      ),
      Layer.provide(WorkBlockerStoreLive, infra),
      Layer.provide(LocalPlanStoreLive, infra),
      Layer.provide(SessionRepositoryLive, infra),
      Layer.provide(AgentExecutionStateStoreLive, infra),
      Layer.provide(AgentLoopStepStoreLive, infra),
      Layer.provide(ProviderTurnStoreLive, infra),
      Layer.provide(ToolInvocationStoreLive, infra),
      Layer.provide(ToolReconciliationFactStoreLive, infra),
      Layer.provide(SandboxOutcomeReadPortLive, infra),
      Layer.provide(ArtifactMetadataRepositoryLive, infra),
      Layer.provide(WorkWaitStoreLive, infra),
      Layer.provide(SchedulerTimerStoreLive, infra),
      ownershipRepositoryLayer,
      worktreeStoreLayer,
      Layer.provide(EnvironmentRevisionStoreLive, infra),
      Layer.provide(FormationProposalStoreLive, infra),
      Layer.provide(FormationFulfillmentStoreLive, infra),
      Layer.provide(MessageStoreLive, infra),
      inboxProjection,
      executableApprovalStore,
      actionApprovalStore,
      Layer.provide(DependencyRepositoryLive, infra),
      Layer.provide(DeliverableRepositoryLive, infra),
      Layer.provide(DecisionRequestStoreLive, infra),
      Layer.provide(VerificationRepositoryLive, infra),
      Layer.provide(VerificationSignalReconciliationStoreLive, infra),
      Layer.provide(RetryVerificationOriginRepositoryLive, infra),
      Layer.provide(EvidenceRepositoryLive, infra),
      Layer.provide(AcceptanceRepositoryLive, infra),
      Layer.provide(PermissionGrantRepositoryLive, infra),
      Layer.provide(SandboxPolicyDecisionStoreLive, infra),
      Layer.provide(WorkspaceSandboxAuthorizationStoreLive, infra),
      Layer.provide(WorkspacePermissionStoreLive, infra),
      Layer.provide(OutcomeUnknownDispositionStoreLive, infra),
      Layer.provide(SandboxPolicyRequirementReadPortLive, infra),
      candidateBoundarySources,
      candidateBoundaryReadPortLayer,
      Layer.provide(HumanMessageStoreLive, infra),
      Layer.provide(ConversationResponseJobStoreLive, infra),
      Layer.provide(ConversationCheckpointStoreLive, infra),
      Layer.provide(CpuRunStoreLive, infra),
      Layer.provide(CpuPacketStoreLive, infra),
      Layer.provide(CpuIntentStoreLive, infra),
      Layer.provide(CpuRegisterStoreLive, infra),
      Layer.provide(CpuWorkingNotesStoreLive, infra),
      Layer.provide(CpuBlobPinStoreLive, infra),
      Layer.provide(CpuIrqStoreLive, infra),
      Layer.provide(CpuWarmSessionStoreLive, infra),
      Layer.provide(WorkspaceDreamRunStoreLive, infra),
      makeWorkspaceLongTermMemoryLayer({
        ...(config.databaseFile === undefined
          ? {}
          : { databaseFile: config.databaseFile }),
      }),
      ShellRiskClassifierPortLive,
      Layer.succeed(AssertionCheckerPort, makeBuiltinAssertionChecker()),
      Layer.provide(ControlApprovalStoreLive, infra),
      Layer.provide(AssignWorkTargetBindingRepositoryLive, infra),
      Layer.provide(
        makeRecoveryAttentionFactStoreLive(
          config.recoveryAttentionFactQualificationProbe,
        ),
        Layer.mergeAll(infra, domainEventJournal),
      ),
      sandboxUnavailableStore,
      Layer.provide(SandboxProviderUnavailableAttentionQueueLive, infra),
      Layer.provide(ConversationAttemptStoreLive, infra),
      Layer.provide(ProviderDeploymentBreakerLive, infra),
      Layer.provide(ConsumerOffsetStoreLive, infra),
      Layer.provide(ConsumerDeadLetterStoreLive, infra),
      Layer.provide(AttentionPollStoreLive, infra),
      Layer.provide(
        makeAttentionProjectionStoreLive(
          config.attentionProjectionQualificationProbe,
        ),
        infra,
      ),
      Layer.provide(ProjectionStoreLive, infra),
      repo,
      Layer.provide(LeaseServiceLive, Layer.merge(infra, repo)),
      projectEnvironment,
      environmentResolver,
      projectToolRegistry,
      toolCatalog,
      toolDefinitionStore,
      SandboxPortLive,
      blobStore,
    ),
  );
  return {
    hostConfigDir,
    mcpToolBridge,
    checkpointManager,
    lspProvider,
    browserDriver,
    projectToolRegistry,
    toolDefinitionStore,
    sandboxAuthoritySnapshotLayer,
    environmentResolver,
    candidateBoundaryReadPortLayer,
    repo,
    toolCatalog,
    baseRepos,
  };
};

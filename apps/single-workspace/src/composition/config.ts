import type { AgentLoopQualificationProbe } from "@arbor/agent-runtime";
import type {
  AttentionPollPolicyConfig,
  AttentionPollQualificationProbe,
  AuthorityResolverPort,
  CommandGateway,
  CommandGatewayQualificationProbe,
  CommandHandlerRegistry,
  DecideSandboxPolicyPreparation,
  InputPromotionQualificationProbe,
  InputPromotionService,
  ParentUserGovernanceFacts,
  RemoteWorkerMediationPort,
  RetireWorkspaceService,
  VerificationSignalReconciliationQualificationProbe,
  WorkflowSignalConsumer,
} from "@arbor/application";
import { Principal, type ProjectId, parse } from "@arbor/domain";
import type {
  ExecutionLeaseQualificationProbe,
  ExecutionSettlementQualificationProbe,
  RuntimeSafetyPolicy,
  SubmittedDecisionRecoveryQualificationProbe,
} from "@arbor/execution-runtime";
import type { ModelCatalog } from "@arbor/model-context";
import type {
  AttentionProjectionQualificationProbe,
  RecoveryAttentionFactQualificationProbe,
  RecoveryBindingQualificationProbe,
  TransactionBeginQualificationProbe,
  WorkspaceResourceActivationQualificationProbe,
} from "@arbor/persistence-sqlite";
import {
  type ActionApprovalStore,
  type AgentLoopStepStore,
  type Clock,
  type CommandStore,
  type CpuRunStore,
  type CpuWarmSessionStore,
  type CpuWorkingNotesStore,
  type CurrentSandboxAuthoritySnapshotPort,
  type DecisionRequestStore,
  type DeliverableRepository,
  type DomainEventJournal,
  type ExecutionDriverPort,
  type ExecutionRepository,
  type ExecutionScheduler,
  type FinOpsBudgetReadPort,
  type HealthPort,
  type HumanMessageStore,
  type IdGenerator,
  type InboxProjectionStore,
  type MessageStore,
  type ModelCapability,
  type ModelCapabilityPortService,
  type ModelDeployment,
  makeProviderRegistry,
  type OutcomeUnknownDispositionStore,
  type PermissionGrantRepository,
  type PersistenceHealthProbe,
  type ProjectDirectory,
  type ProjectionQueryPort,
  type ProjectRepository,
  type ProjectResourceProfilePort,
  type ProjectResourceProfilePortService,
  type ProviderAdmission,
  type ProviderExecutionPolicyOverrides,
  type ProviderPort,
  type ProviderPortService,
  type ProviderProtocolFamily,
  type ReconciliationSource,
  type ResolvedModelBinding,
  type ResourceOwnershipRepository,
  type RetryVerificationOriginRepository,
  type RunnableWorkSource,
  type SandboxPolicyCandidateBoundaryReadPort,
  type SandboxPolicyRequirementReadPort,
  type SandboxProcessPort,
  type SecretRef,
  type SecretStorePortService,
  type SessionRepository,
  type ToolCatalogPort,
  type ToolReconciliationPortService,
  type ToolReconciliationProfile,
  type TransactionPort,
  type TrustedHostConfigurationSourceService,
  type TrustedLocalProcessPort,
  type WorkBlockerStore,
  type WorkReadmissionGateStore,
  type WorkRepository,
  type WorkspaceDreamRunStore,
  type WorkspaceKnowledgePort,
  type WorkspaceLongTermMemoryPort,
  type WorkspacePermissionStore,
  type WorkspacePlacementPort,
  type WorkspaceRepository,
  type WorkspaceSandboxAuthorizationStore,
  type WorkspaceSandboxPolicyBindingPort,
  type WorktreeStore,
  type WorkWaitStore,
} from "@arbor/ports";
import type { UsageService } from "@arbor/projection-runtime";
import type { AnthropicSdkClient } from "@arbor/provider-anthropic";
import type { GeminiSdkClient } from "@arbor/provider-gemini";
import type { OpenAIResponsesSdkClient } from "@arbor/provider-openai-responses";
import type { ProviderRuntimeConfig } from "@arbor/provider-runtime";
import type {
  ToolExecutor,
  ToolRuntimeQualificationProbe,
} from "@arbor/tool-runtime";
import type { Layer } from "effect";
import type { SqlClient as SqlClientService } from "effect/unstable/sql/SqlClient";
import type {
  ConversationResponseQualificationProbe,
  ExecutableApprovalExpiryQualificationProbe,
  ProductionDaemonService,
  ProductionDaemonServices,
  SnapshotRetention,
  TransportBoundary,
} from "../production.js";
import type {
  AssignWorkBindingAttentionQualificationProbe,
  DeliverReplayQualificationProbe,
} from "../runtime/control-actions.js";
import type { ExecutableToolHandlerQualificationProbe } from "../runtime/executable-tool-handler.js";
import type { LifecycleHooksRuntimeOptions } from "../runtime/lifecycle-hooks-runtime.js";
import type {
  McpToolBridgeOptions,
  McpToolBridgeService,
} from "../runtime/mcp-tool-bridge.js";
import type { RuntimeIdentity } from "../runtime/runtime-info.js";
import type {
  SemanticCpuExecutorBridge,
  SemanticCpuRoleModelResolver,
  SemanticCpuWarmRegistry,
} from "../runtime/semantic-cpu-bridge-port.js";
import type { WorkspaceCheckpointService } from "../runtime/step-checkpoints.js";
import type { WorkspaceDreamingService } from "../runtime/workspace-dreaming-service.js";
import type { WorkspacePermissionService } from "../runtime/workspace-permission-service.js";
import type { SandboxPolicyDecisionPreparationQualificationProbe } from "../sandbox/sandbox-policy-decision-preparation.js";
import type { LoadedProviderConfig } from "../settings/provider-config.js";
import { PROVIDER_REGISTRY_TABLE } from "../settings/provider-registry.table.js";
import {
  type AuthenticatorService,
  LOCAL_PRINCIPAL,
} from "../transport/auth.js";
import type { CreateProjectPostCommitBeforeActivationQualificationProbe } from "../transport/composition.js";

/** Secret adapter selection is Composition-Root config. */
export type SecretStoreConfig =
  | { readonly _tag: "Env" }
  | { readonly _tag: "File"; readonly root: string }
  /** Inline credential from arbor.config.json — materialized into a
   * process-local SecretStore (single sentinel ref); the deployment itself
   * still carries only a SecretRef. */
  | { readonly _tag: "Inline"; readonly material: string };

/** Production provider adapter selection resolved through the static
 * ProviderRegistry. A real adapter is never auto-discovered and never
 * chosen by a runtime/LLM decision. */
export type ProviderAdapterConfig =
  | {
      readonly adapterId: "provider-openai-responses";
      readonly client: OpenAIResponsesSdkClient;
    }
  | {
      readonly adapterId: "provider-anthropic";
      readonly client: AnthropicSdkClient;
    }
  | {
      readonly adapterId: "provider-gemini";
      readonly client: GeminiSdkClient;
    };

export interface ProviderHotReloadSelection {
  readonly catalog: ModelCatalog;
  readonly modelRef: string;
  readonly protocolFamily: ProviderProtocolFamily;
  readonly providerRef: string;
  readonly deploymentBinding: ResolvedModelBinding | undefined;
  readonly deploymentFingerprint: string | undefined;
  readonly secretRef: SecretRef | undefined;
  readonly executionPolicyOverrides:
    | ProviderExecutionPolicyOverrides
    | undefined;
}

export interface ResolvedDeploymentEntry {
  readonly deploymentId: string;
  readonly modelRef: string;
  readonly wireModelName: string | undefined;
  readonly endpoint: string | undefined;
  readonly protocolFamily: ProviderProtocolFamily;
  readonly providerRef: string;
  readonly catalog: ModelCatalog;
  readonly deploymentBinding: ResolvedModelBinding | undefined;
  readonly deploymentFingerprint: string | undefined;
  readonly provider: ProviderPortService;
  readonly secretStore: SecretStorePortService;
  readonly secretRef: SecretRef | undefined;
  readonly keylessLoopback: boolean;
  readonly isLocalEndpoint: boolean;
  readonly admissionDeploymentKey: string;
  readonly reportsCacheTokens: boolean;
  readonly supportsContinuation: boolean;
  readonly capability: ModelCapability;
  readonly executionPolicyOverrides:
    | ProviderExecutionPolicyOverrides
    | undefined;
}

export type DeploymentResolutionResult =
  | { readonly ok: true; readonly entry: ResolvedDeploymentEntry }
  | { readonly ok: false; readonly reason: string };

export interface MultiDeploymentRegistry {
  readonly defaultEntry: ResolvedDeploymentEntry;
  readonly entries: ReadonlyArray<ResolvedDeploymentEntry>;
  readonly resolve: (
    targetRef: string | undefined,
    options?: { readonly ollamaBaseUrl?: string | undefined },
  ) => DeploymentResolutionResult;
  readonly providerPort: ProviderPortService;
  readonly secretStorePort: SecretStorePortService;
  readonly modelCapabilityPort: ModelCapabilityPortService;
}

export interface ProviderHotReloadController {
  readonly reloadFromConfigPath: (configPath?: string) => boolean;
  readonly getProviderPort: () => ProviderPortService | undefined;
  readonly getSecretStorePort: () => SecretStorePortService | undefined;
  readonly getModelCapabilityPort?: () =>
    | ModelCapabilityPortService
    | undefined;
  readonly getActiveSelection?: () => ProviderHotReloadSelection | undefined;
  readonly getDeploymentRegistry?: () => MultiDeploymentRegistry | undefined;
  readonly isUnconfigured?: () => boolean;
}

/** Composition-Root registry (single construction site). */
export const providerRegistry = makeProviderRegistry(PROVIDER_REGISTRY_TABLE);

/** The single Composition-Root mapping from adapterId -> adapter `Layer`,
 * routed through the ProviderRegistry. */
export const selectProviderLayer = (
  config: ProviderAdapterConfig,
): Layer.Layer<ProviderPort> => {
  const adapter = providerRegistry.find(config.adapterId);
  if (adapter === undefined) {
    throw new Error(
      `provider registry: unknown adapterId "${config.adapterId}"`,
    );
  }
  return adapter.layerFor({ transportOverride: config.client });
};

export interface SingleWorkspaceConfig {
  readonly databaseFile: string;
  /** Ordinary production never falls back to deterministic Provider output. */
  readonly requireRealProvider?: boolean;
  /** Accepted first-release mode. Startup-only and fail-closed by default. */
  readonly processExecutionMode?: "Disabled" | "NativeOsSupportedOnly";
  /** Startup-only source. Production must inject the OS-protected trusted
   * host configuration source; absence or invalid data disables sandbox
   * policy authority. This is never loaded from environment or a request. */
  readonly trustedHostConfigurationSource?: TrustedHostConfigurationSourceService;
  /** Internal composition fact derived from the protected Linux registry. */
  readonly nativeOsSupportedTupleAvailable?: boolean;
  /** Accepted sandbox policy preparation seam. Production without a validated
   * materializer remains fail-closed and exposes no local-default fallback. */
  readonly sandboxPolicyDecisionPreparation?: DecideSandboxPolicyPreparation;
  /** Test-only startup trace; absent from ordinary production composition. */
  readonly startupDiagnosticProbe?: (phase: string) => void;
  /** Test-only pre-BEGIN barrier; ordinary production composition leaves it absent. */
  readonly transactionBeginQualificationProbe?: TransactionBeginQualificationProbe;
  /** Optional explicit config file path (`--config` CLI flag / `ARBOR_CONFIG`). */
  readonly explicitConfigPath?: string;
  /** Optional explicit list of workspace root directories trusted to load
   * `.arbor/rules` and repo skills (`R1.2b`). */
  readonly trustedWorkspaceRoots?: ReadonlyArray<string>;
  /** Optional explicit host trust registry file path (`R1.2b`). */
  readonly trustRegistryPath?: string;
  /** The runtime project whose committed Project-tool registrations are unioned
   * into the model-facing catalog. Absent => builtins only. */
  readonly projectId?: ProjectId;
  readonly modelRef?: string;
  /** The declarative catalog used for model -> adapter and model capability
   * resolution (defaults to `DEFAULT_MODEL_CATALOG`). */
  readonly modelCatalog?: ModelCatalog;
  /** The provider adapter selected at the Composition Root. */
  readonly provider?: ProviderAdapterConfig;
  /** An explicit ModelDeployment (env-constructed in main.ts).
   * Takes precedence over `provider`; resolution failure throws. */
  readonly deployment?: ModelDeployment;
  /** Optional explicit list of configured provider deployments (including
   * non-default role-routing targets). When omitted in real-provider mode,
   * composition loads all `deployments[]` from the resolved config file. */
  readonly deployments?: ReadonlyArray<LoadedProviderConfig>;
  /** Optional explicit protocol family for custom modelRef deployments. */
  readonly providerProtocolFamily?:
    | "openai-responses"
    | "anthropic-messages"
    | "gemini-generate-content";
  /** Optional in-process hot-reload controller for ProviderPort & SecretStorePort. */
  readonly providerHotReload?: ProviderHotReloadController;
  /** The credential reference bound to ProviderTurns. */
  readonly secretRef?: SecretRef;
  /** Which real secret adapter backs `SecretStorePort` (default `Env`). */
  readonly secretStore?: SecretStoreConfig;
  /** The Runtime Safety Envelope thresholds supplied at composition. */
  readonly runtimeSafetyPolicy?: RuntimeSafetyPolicy;
  /** The parent/user governance facts the Authority Resolver consumes. */
  readonly governance?: ParentUserGovernanceFacts;
  /** The transport-boundary authenticator. Absent selects the local
   * single-user loopback principal. */
  readonly authenticator?: AuthenticatorService;
  /** Host-owned project bootstrap reference registry. */
  readonly projectResourceProfiles?: ProjectResourceProfilePortService;
  readonly projectDirectories?: import("../settings/project-directories.js").HostProjectDirectories;
  /** The system principal the production daemon submits recovery /
   * consumer commands as (default `runtime:system`). */
  readonly principalRef?: string;
  /** The per-consumer batch size for the offset-driven loops. */
  readonly consumerBatchSize?: number;
  /** Deployment-pinned Attention poll settings. */
  readonly attentionPollPolicy?: AttentionPollPolicyConfig;
  /** Shared durable content root for BlobStore and snapshot retention.
   * Persistent databases default to `<database filename>.blobs`. */
  readonly blobRoot?: string;
  /** Optional resolver for the active daemon WorkspacePreviewBridgeRegistry. */
  readonly resolvePreviewBridge?: () =>
    | import("../transport/workspace-preview-gateway.js").WorkspacePreviewBridgeRegistry
    | undefined;
  /** Optional resolver for the active daemon WorkspacePreviewGateway (browser preview allowlist). */
  readonly resolvePreviewGateway?: () =>
    | import("../transport/workspace-preview-gateway.js").WorkspacePreviewGateway
    | undefined;
  /** Explicit test-only in-process fault probe; never loaded from env or a
   * public request. Production startup leaves this absent. */
  readonly qualificationProbe?: AgentLoopQualificationProbe;
  readonly assignWorkAuthorizedBeforeCommandProbe?: AgentLoopQualificationProbe;
  readonly inputPromotionQualificationProbe?: InputPromotionQualificationProbe;
  readonly gatewayQualificationProbe?: CommandGatewayQualificationProbe;
  readonly assignWorkBindingAttentionQualificationProbe?: AssignWorkBindingAttentionQualificationProbe;
  readonly recoveryAttentionFactQualificationProbe?: RecoveryAttentionFactQualificationProbe;
  readonly deliverReplayQualificationProbe?: DeliverReplayQualificationProbe;
  readonly attentionProjectionQualificationProbe?: AttentionProjectionQualificationProbe;
  readonly attentionPollQualificationProbe?: AttentionPollQualificationProbe;
  readonly verificationSignalReconciliationQualificationProbe?: VerificationSignalReconciliationQualificationProbe;
  readonly workspaceResourceActivationQualificationProbe?: WorkspaceResourceActivationQualificationProbe;
  readonly createProjectPostCommitBeforeActivationQualificationProbe?: CreateProjectPostCommitBeforeActivationQualificationProbe;
  readonly executionSettlementQualificationProbe?: ExecutionSettlementQualificationProbe;
  readonly executionLeaseQualificationProbe?: ExecutionLeaseQualificationProbe;
  readonly submittedDecisionRecoveryQualificationProbe?: SubmittedDecisionRecoveryQualificationProbe;
  readonly conversationResponseQualificationProbe?: ConversationResponseQualificationProbe;
  readonly executableApprovalExpiryQualificationProbe?: ExecutableApprovalExpiryQualificationProbe;
  readonly toolQualificationProbe?: ToolRuntimeQualificationProbe;
  readonly testOnlyToolReconciliation?: {
    readonly profiles: ReadonlyArray<ToolReconciliationProfile>;
    readonly port: ToolReconciliationPortService;
    readonly executors?: ReadonlyArray<ToolExecutor>;
  };
  readonly executableToolQualificationProbe?: ExecutableToolHandlerQualificationProbe;
  readonly p39RecoveryBindingQualificationProbe?: RecoveryBindingQualificationProbe;
  readonly sandboxPolicyDecisionPreparationQualificationProbe?: SandboxPolicyDecisionPreparationQualificationProbe;
  readonly providerQualificationProbe?: ProviderRuntimeConfig["qualificationProbe"];
  readonly mcpRuntime?: Partial<McpToolBridgeOptions>;
  readonly lifecycleHooksRuntime?: Partial<LifecycleHooksRuntimeOptions>;
}

/** Resolve the human membership fact owned by Composition Root. Only the
 * implicit no-authenticator deployment is the loopback local single-user
 * identity; any configured authenticator needs explicit governance membership
 * (or a direct-parent edge), and explicit governance always remains exact. */
export const resolveCompositionGovernance = (
  config: Pick<SingleWorkspaceConfig, "authenticator" | "governance">,
): ParentUserGovernanceFacts =>
  config.governance ??
  (config.authenticator === undefined
    ? {
        authenticatedHumans: [parse(Principal)(LOCAL_PRINCIPAL)],
        directParentOf: [],
      }
    : { authenticatedHumans: [], directParentOf: [] });

export type SingleWorkspaceServices =
  | ActionApprovalStore
  | WorkspaceSandboxAuthorizationStore
  | WorkspaceSandboxPolicyBindingPort
  | CommandGateway
  | CommandStore
  | Clock
  | DeliverableRepository
  | DomainEventJournal
  | IdGenerator
  | InboxProjectionStore
  | MessageStore
  | TransactionPort
  | SqlClientService
  | ExecutionRepository
  | PermissionGrantRepository
  | RetryVerificationOriginRepository
  | ProjectRepository
  | ResourceOwnershipRepository
  | RetireWorkspaceService
  | WorktreeStore
  | SessionRepository
  | WorkRepository
  | WorkspaceRepository
  | AgentLoopStepStore
  | ExecutionScheduler
  | RunnableWorkSource
  | WorkWaitStore
  | WorkReadmissionGateStore
  | WorkBlockerStore
  | DecisionRequestStore
  | ExecutionDriverPort
  | CommandHandlerRegistry
  | ReconciliationSource
  | AuthorityResolverPort
  | RemoteWorkerMediationPort
  | ProjectionQueryPort
  | ProjectDirectory
  | ToolCatalogPort
  | HealthPort
  | FinOpsBudgetReadPort
  | PersistenceHealthProbe
  | UsageService
  | TransportBoundary
  | ProjectResourceProfilePort
  | SandboxProcessPort
  | SandboxPolicyRequirementReadPort
  | CurrentSandboxAuthoritySnapshotPort
  | SandboxPolicyCandidateBoundaryReadPort
  | HumanMessageStore
  | InputPromotionService
  | WorkflowSignalConsumer
  | ProductionDaemonService
  | ProductionDaemonServices
  | SnapshotRetention
  | RuntimeIdentity
  | WorkspaceKnowledgePort
  | WorkspacePermissionService
  | WorkspacePermissionStore
  | OutcomeUnknownDispositionStore
  | WorkspacePlacementPort
  | WorkspaceLongTermMemoryPort
  | CpuRunStore
  | CpuWarmSessionStore
  | CpuWorkingNotesStore
  | WorkspaceDreamRunStore
  | WorkspaceDreamingService
  | SemanticCpuWarmRegistry
  | SemanticCpuExecutorBridge
  | SemanticCpuRoleModelResolver
  | McpToolBridgeService
  | WorkspaceCheckpointService
  | ProviderAdmission;

export interface RuntimeLayerInjectionOptions {
  readonly providerLayer?: Layer.Layer<ProviderPort>;
  readonly trustedLocalProcessLayer?: Layer.Layer<TrustedLocalProcessPort>;
  readonly allowTrustedLocalForFunctionalTests?: boolean;
}

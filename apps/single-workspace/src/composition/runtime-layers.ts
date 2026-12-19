import { dirname, join, resolve } from "node:path";
import {
  AgentLoopDriverLive,
  ControlActionAuthorizer,
  ControlBasisResolverLive,
  ControlToolRegistry,
  ControlToolRegistryLive,
  ModelDecisionServiceLive,
} from "@arbor/agent-runtime";
import {
  AuthorityResolverPort,
  CommandGateway,
  type ParentUserGovernanceFacts,
  RemoteWorkerMediationPortLive,
  WorkflowSignalConsumerLive,
} from "@arbor/application";
import type { ExecutionId, ExecutionSettlement } from "@arbor/domain";
import { Principal, parse } from "@arbor/domain";
import {
  makeReconciliationEscalationRecorder,
  RuntimeSafetyGateLive,
  runExecution,
} from "@arbor/execution-runtime";
import {
  ModelContextLive,
  TurnProfileResolverLive,
} from "@arbor/model-context";
import { RecordEnvironmentChangeLive } from "@arbor/persistence-sqlite";
import {
  Clock,
  CurrentSandboxAuthoritySnapshotPort,
  DomainEventJournal,
  ExecutionRepository,
  IdGenerator,
  LeaseService,
  type ProviderProtocolFamily,
  type ResolvedModelBinding,
  SandboxPolicyCandidateBoundaryReadPort,
  SandboxPolicyDecisionStore,
  SandboxProviderUnavailableStore,
  TransactionPort,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
  WorkspaceSandboxPolicyBindingPort,
} from "@arbor/ports";
import { UsageServiceLive } from "@arbor/projection-runtime";
import {
  type BrowserInspectionDriver,
  type LspCodeIntelligenceProvider,
  ReconciliationSourceLive,
} from "@arbor/tool-runtime";
import { WorkerDispatchPortLive } from "@arbor/worker-local";
import { Effect, Layer } from "effect";
import {
  PersistenceHealthProbeSqliteLive,
  ProductionHealthPortLive,
  T1RecoveryStateLive,
} from "../health.js";
import {
  ProductionDaemonServiceLive,
  SnapshotRetentionLive,
  TransportBoundaryLive,
} from "../production.js";
import {
  makeAgentLoopDriverOptions,
  makeModelDecisionServiceOptions,
} from "../runtime/agent-loop-composition.js";
import { makeAttentionAcknowledgmentStore } from "../runtime/attention-acknowledgment-store.js";
import { makeWorkspaceProcessRunnerResolver } from "../runtime/background-process-port.js";
import { ControlActionAuthorizerLive } from "../runtime/control-action-authorizer.js";
import {
  SingleWorkspaceControlActionHandlers,
  SingleWorkspaceControlActionHandlersWithQualificationProbes,
} from "../runtime/control-actions.js";
import {
  ExecutableToolHandler,
  ExecutableToolHandlerLive,
} from "../runtime/executable-tool-handler.js";
import {
  LifecycleHooksRuntimeService,
  runLifecycleHookForWorkspace,
} from "../runtime/lifecycle-hooks-runtime.js";
import {
  bindMcpToolBridgeEffect,
  type McpToolBridge,
  McpToolBridgeService,
} from "../runtime/mcp-tool-bridge.js";
import {
  makeAttachmentBlobLoader,
  makeWorkspaceMediaBlobLoader,
} from "../runtime/multimodal-blob-loader.js";
import { ProjectionQueryPortLive } from "../runtime/projection-query.js";
import {
  makeSemanticCpuIrqConsumer,
  makeSemanticCpuPromptContextLoader,
} from "../runtime/semantic-cpu-role-routing.js";
import {
  type WorkspaceCheckpointAndBridgeManager,
  WorkspaceCheckpointService,
} from "../runtime/step-checkpoints.js";
import { WorkspacePermissionServiceLive } from "../runtime/workspace-permission-service.js";
import {
  SandboxAuthoritySnapshot,
  sandboxIssuerSnapshotOf,
} from "../sandbox/sandbox-authority-bundle.js";
import { makeVerificationCopyLeaseCache } from "../sandbox/verification-copy-cache.js";
import { makeWorkspaceSandboxPolicyBindingService } from "../sandbox/workspace-sandbox-policy-binding.js";
import { FinOpsBudgetReadPortLive } from "../settings/finops-budget-read.js";
import { resolveVerificationRuntimeDirectory } from "../settings/runtime-context.js";
import { makeLocalAuthenticator } from "../transport/auth.js";
import {
  publishConversationProgress,
  publishConversationToolFinished,
} from "../transport/conversation-progress-bridge.js";
import type { buildCommandAndToolFoundation } from "./command-tool-foundation.js";
import type {
  MultiDeploymentRegistry,
  SingleWorkspaceConfig,
  SingleWorkspaceServices,
} from "./config.js";
import { buildDaemonServiceOptions } from "./daemon-options.js";
import { memoizeLayer, provideMemo } from "./memoize-layer.js";
import {
  buildRuntimeModelDecisionLoaders,
  makeWireModelNameResolver,
  makeWorkspaceNetworkEnabledResolver,
  makeWorkspaceRootResolver,
} from "./runtime-model-options.js";
import { buildSemanticCpuRuntimeLayers } from "./semantic-cpu-layers.js";

type SubagentRunnerRef = {
  run?:
    | ((
        executionId: ExecutionId,
      ) => Effect.Effect<ExecutionSettlement | null, unknown>)
    | undefined;
};

const buildControlActionHandlersLayer = (
  config: SingleWorkspaceConfig,
  subagentRunnerRef: SubagentRunnerRef,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const hooksRuntime = yield* LifecycleHooksRuntimeService;
      const workspaces = yield* WorkspaceRepository;
      const tx = yield* TransactionPort;
      const clarificationDataDir =
        config.databaseFile !== undefined && config.databaseFile !== ":memory:"
          ? dirname(resolve(config.databaseFile))
          : undefined;
      return SingleWorkspaceControlActionHandlersWithQualificationProbes({
        ...(config.assignWorkBindingAttentionQualificationProbe === undefined
          ? {}
          : {
              bindingAttention:
                config.assignWorkBindingAttentionQualificationProbe,
            }),
        ...(config.assignWorkAuthorizedBeforeCommandProbe === undefined
          ? {}
          : {
              assignWorkAuthorizedBeforeCommand:
                config.assignWorkAuthorizedBeforeCommandProbe,
            }),
        ...(config.deliverReplayQualificationProbe === undefined
          ? {}
          : { deliverReplay: config.deliverReplayQualificationProbe }),
        ...(clarificationDataDir === undefined ? {} : { clarificationDataDir }),
        runSubagentExecution: (executionId) =>
          subagentRunnerRef.run === undefined
            ? Effect.succeed(null)
            : subagentRunnerRef.run(executionId),
        runPreClaimCompletionHook: ({ workspaceId, workId }) =>
          runLifecycleHookForWorkspace({
            runtime: hooksRuntime,
            tx,
            workspaces,
            workspaceId,
            payload: {
              event: "PreClaimCompletion",
              workspaceId: String(workspaceId),
              workId: String(workId),
            },
          }),
      });
    }),
  );

export const assembleDaemonAndTransportLayers = (params: {
  readonly config: SingleWorkspaceConfig;
  readonly governance: ParentUserGovernanceFacts;
  readonly primaryDatabaseFilename: string;
  readonly blobRoot: string;
  readonly allowTrustedLocalForFunctionalTests: boolean;
  readonly modelRef: string;
  readonly modelAdapter: {
    readonly profile: {
      readonly protocolFamily: ProviderProtocolFamily;
    };
  };
  readonly deploymentBinding: ResolvedModelBinding | undefined;
  readonly keylessLoopback?: boolean | undefined;
  readonly deploymentFingerprint: string | undefined;
  readonly resolveDeploymentRegistry?:
    | (() => MultiDeploymentRegistry | undefined)
    | undefined;
  readonly infra: Layer.Layer<never, unknown>;
  readonly repos: Layer.Layer<never, unknown>;
  readonly fence: Layer.Layer<never, unknown>;
  readonly provider: Layer.Layer<never, unknown>;
  readonly providerAdmission: Layer.Layer<never, unknown>;
  readonly providerRuntime: Layer.Layer<never, unknown>;
  readonly secretStore: Layer.Layer<never, unknown>;
  readonly capability: Layer.Layer<never, unknown>;
  readonly skills: Layer.Layer<never, unknown, unknown>;
  readonly toolCatalog: Layer.Layer<never, unknown>;
  readonly authorityResolver: Layer.Layer<never, unknown>;
  readonly environmentResolver: Layer.Layer<never, unknown>;
  readonly candidateBoundaryReadPortLayer: Layer.Layer<never, unknown>;
  readonly sandboxAuthoritySnapshotLayer: Layer.Layer<never, unknown>;
  readonly blobStore: Layer.Layer<never, unknown>;
  readonly nativeSandboxProcessPort: Layer.Layer<never, unknown>;
  readonly gateway: Layer.Layer<never, unknown, unknown>;
  readonly runnableSource: Layer.Layer<never, unknown>;
  readonly scheduler: Layer.Layer<never, unknown>;
  readonly hostConfigDir: string;
  readonly mcpToolBridge: McpToolBridge;
  readonly checkpointManager: WorkspaceCheckpointAndBridgeManager;
  readonly lspProvider: LspCodeIntelligenceProvider;
  readonly browserDriver: BrowserInspectionDriver;
  readonly trustedLocalProcessLayer?: Layer.Layer<never, unknown>;
  readonly foundation: ReturnType<typeof buildCommandAndToolFoundation>;
}): Layer.Layer<SingleWorkspaceServices> => {
  const {
    config,
    governance,
    primaryDatabaseFilename,
    blobRoot,
    allowTrustedLocalForFunctionalTests,
    modelRef,
    modelAdapter,
    deploymentBinding,
    keylessLoopback,
    deploymentFingerprint,
    resolveDeploymentRegistry,
    infra,
    repos,
    fence,
    provider,
    providerAdmission,
    providerRuntime,
    secretStore,
    capability,
    skills,
    toolCatalog,
    authorityResolver,
    environmentResolver,
    candidateBoundaryReadPortLayer,
    sandboxAuthoritySnapshotLayer,
    blobStore,
    nativeSandboxProcessPort,
    gateway,
    runnableSource,
    scheduler,
    hostConfigDir,
    mcpToolBridge,
    checkpointManager,
    lspProvider,
    browserDriver,
    trustedLocalProcessLayer,
    foundation,
  } = params;
  const {
    workspaceAuthorizationInitialization,
    admission,
    workspaceKnowledge,
    workspacePlacement,
    ownershipWrite,
    retireWorkspaceService,
    inputPromotion,
    lifecycleHooksRuntimeLayer,
    toolRuntime,
    projectResourceProfilePort,
    registry,
  } = foundation;

  const workspacePolicyBinding = provideMemo(
    Layer.unwrap(
      Effect.gen(function* () {
        const authorizations = yield* WorkspaceSandboxAuthorizationStore;
        return Layer.succeed(
          WorkspaceSandboxPolicyBindingPort,
          makeWorkspaceSandboxPolicyBindingService({
            transaction: yield* TransactionPort,
            workspaces: yield* WorkspaceRepository,
            executions: yield* ExecutionRepository,
            authorizations,
            decisions: yield* SandboxPolicyDecisionStore,
            unavailable: yield* SandboxProviderUnavailableStore,
            boundary: yield* SandboxPolicyCandidateBoundaryReadPort,
            currentHost: yield* CurrentSandboxAuthoritySnapshotPort,
            gateway: yield* CommandGateway,
            resolver: yield* AuthorityResolverPort,
            clock: yield* Clock,
            ids: yield* IdGenerator,
          }),
        );
      }),
    ),
    Layer.mergeAll(
      repos as never,
      infra as never,
      gateway as never,
      registry,
      authorityResolver as never,
      candidateBoundaryReadPortLayer as never,
    ),
  );
  const verificationCopyCache = makeVerificationCopyLeaseCache();
  const executableInvocation = provideMemo(
    ExecutableToolHandlerLive(
      governance,
      config.executableToolQualificationProbe,
      config.trustedHostConfigurationSource,
      resolveVerificationRuntimeDirectory(primaryDatabaseFilename),
      verificationCopyCache,
    ),
    Layer.mergeAll(
      toolRuntime,
      ...(allowTrustedLocalForFunctionalTests ? [] : [workspacePolicyBinding]),
      infra as never,
      toolCatalog as never,
      repos as never,
      authorityResolver as never,
      environmentResolver as never,
      candidateBoundaryReadPortLayer as never,
      blobStore as never,
    ),
  );
  const finOpsDataDir =
    primaryDatabaseFilename === ":memory:"
      ? process.env.ARBOR_DATA_DIR !== undefined &&
        process.env.ARBOR_DATA_DIR.length > 0
        ? resolve(process.env.ARBOR_DATA_DIR)
        : undefined
      : dirname(resolve(primaryDatabaseFilename));
  const wireModelNameResolver = makeWireModelNameResolver({
    config,
    hostConfigDir,
    deploymentBinding,
    resolveDeploymentRegistry,
  });
  const finOpsBudgetRead = provideMemo(
    FinOpsBudgetReadPortLive(finOpsDataDir, wireModelNameResolver),
    infra as never,
  );
  const semanticCpuLayers = buildSemanticCpuRuntimeLayers({
    config,
    hostConfigDir,
    deploymentBinding,
    keylessLoopback,
    resolveDeploymentRegistry,
    provider: provider as never,
    providerAdmission: providerAdmission as never,
    providerRuntime: providerRuntime as never,
    secretStore: secretStore as never,
    capability: capability as never,
    executableInvocation: executableInvocation as never,
    toolCatalog: toolCatalog as never,
    blobStore: blobStore as never,
    skills: skills as never,
    finOpsBudgetRead: finOpsBudgetRead as never,
    infra: infra as never,
    repos: repos as never,
  });
  const subagentRunnerRef: SubagentRunnerRef = {};
  const controlActionHandlers = provideMemo(
    buildControlActionHandlersLayer(config, subagentRunnerRef),
    Layer.mergeAll(
      repos as never,
      infra as never,
      gateway as never,
      registry,
      workspacePlacement,
      scheduler as never,
      lifecycleHooksRuntimeLayer,
      ownershipWrite as never,
      semanticCpuLayers.warmRegistry,
      semanticCpuLayers.executorBridge,
    ),
  );
  const controlRegistry = provideMemo(
    Layer.unwrap(
      Effect.gen(function* () {
        const handlers = yield* SingleWorkspaceControlActionHandlers;
        return ControlToolRegistryLive(handlers);
      }),
    ),
    controlActionHandlers,
  );
  const controlAuthorizer = provideMemo(
    ControlActionAuthorizerLive,
    Layer.mergeAll(repos as never, infra as never, registry),
  );
  const turnProfiles = provideMemo(
    TurnProfileResolverLive,
    Layer.mergeAll(toolCatalog as never, controlRegistry, repos as never),
  );
  const modelContext = provideMemo(
    ModelContextLive,
    Layer.mergeAll(capability as never, skills as never),
  );
  const driver = provideMemo(
    Layer.unwrap(
      Effect.gen(function* () {
        const hooksRuntime = yield* LifecycleHooksRuntimeService;
        const registryService = yield* ControlToolRegistry;
        const executableHandler = yield* ExecutableToolHandler;
        const authorizer = yield* ControlActionAuthorizer;
        const tx = yield* TransactionPort;
        const workspaceRepo = yield* WorkspaceRepository;
        const authorizations = yield* WorkspaceSandboxAuthorizationStore;
        const resolveWorkspaceRootForId = makeWorkspaceRootResolver(
          tx,
          workspaceRepo,
        );
        const resolveWorkspaceNetworkEnabled =
          makeWorkspaceNetworkEnabledResolver(tx, authorizations);
        const loaders = buildRuntimeModelDecisionLoaders({
          config,
          hostConfigDir,
          deploymentBinding,
          resolveDeploymentRegistry,
          resolveWorkspaceRootForId,
        });
        const blobDir =
          config.blobRoot !== undefined
            ? resolve(config.blobRoot)
            : config.databaseFile !== ":memory:"
              ? join(dirname(resolve(config.databaseFile)), ".blobs")
              : undefined;
        const loadAttachmentBlob = makeAttachmentBlobLoader(blobDir);
        const loadWorkspaceMediaBlob = makeWorkspaceMediaBlobLoader(
          resolveWorkspaceRootForId,
        );
        const loadSemanticCpuPromptContext =
          yield* makeSemanticCpuPromptContextLoader();
        const markSemanticCpuIrqsConsumed = yield* makeSemanticCpuIrqConsumer();
        const reconciliationEscalationRecorder =
          makeReconciliationEscalationRecorder({
            tx,
            repository: yield* ExecutionRepository,
            leases: yield* LeaseService,
            journal: yield* DomainEventJournal,
            clock: yield* Clock,
            ids: yield* IdGenerator,
          });
        const resolveModelDecisionOptions = () => {
          const isUnconfigured =
            config.providerHotReload?.isUnconfigured?.() === true;
          const live = config.providerHotReload?.getActiveSelection?.();
          return makeModelDecisionServiceOptions({
            secretRef: isUnconfigured
              ? undefined
              : live !== undefined
                ? live.secretRef
                : keylessLoopback === true
                  ? undefined
                  : (deploymentBinding?.deployment.secretRef ??
                    config.secretRef),
            executionPolicyOverrides: isUnconfigured
              ? undefined
              : live !== undefined
                ? live.executionPolicyOverrides
                : deploymentBinding?.deployment.executionPolicyOverrides,
            providerRef: isUnconfigured
              ? undefined
              : (live?.providerRef ??
                deploymentBinding?.adapter.adapterId ??
                config.provider?.adapterId),
            protocolFamily:
              live?.protocolFamily ?? modelAdapter.profile.protocolFamily,
            onProviderProgress: publishConversationProgress,
            qualificationProbe: config.qualificationProbe,
            loadProjectInstructions: loaders.loadProjectInstructions,
            loadWorkspaceEnvironmentContext:
              loaders.loadWorkspaceEnvironmentContext,
            resolveWorkspaceNetworkEnabled,
            loadWorkspaceSessionAction: loaders.loadWorkspaceSessionAction,
            ...(loaders.resolveModelForRole !== undefined
              ? { resolveModelForRole: loaders.resolveModelForRole }
              : {}),
            ...(loaders.resolveTargetForRole !== undefined
              ? { resolveTargetForRole: loaders.resolveTargetForRole }
              : {}),
            ...(loaders.loadAgentPreferences !== undefined
              ? { loadAgentPreferences: loaders.loadAgentPreferences }
              : {}),
            loadAttachmentBlob,
            loadWorkspaceMediaBlob,
            ...(loadSemanticCpuPromptContext === undefined
              ? {}
              : { loadSemanticCpuPromptContext }),
            ...(markSemanticCpuIrqsConsumed === undefined
              ? {}
              : { markSemanticCpuIrqsConsumed }),
          });
        };
        const driverOptions = makeAgentLoopDriverOptions(
          {
            controlRegistry: registryService,
            controlAuthorizer: authorizer,
            executableInvocationHandler: executableHandler,
            onActionFinished: publishConversationToolFinished,
            onExecutionSettled: ({ execution, settlement }) =>
              Effect.runPromise(
                Effect.all([
                  verificationCopyCache.release(execution.executionId),
                  runLifecycleHookForWorkspace({
                    runtime: hooksRuntime,
                    tx,
                    workspaces: workspaceRepo,
                    workspaceId: execution.workspaceId,
                    payload: {
                      event: "OnStop",
                      workspaceId: String(execution.workspaceId),
                      metadata: {
                        executionId: String(execution.executionId),
                        settlement: settlement._tag,
                      },
                    },
                  }),
                ]).pipe(Effect.asVoid),
              ),
            recordReconciliationEscalation: reconciliationEscalationRecorder,
          },
          config.qualificationProbe,
        );
        const modelDecision = Layer.provide(
          ModelDecisionServiceLive(resolveModelDecisionOptions),
          Layer.mergeAll(
            modelContext,
            providerRuntime as never,
            turnProfiles,
            capability as never,
            finOpsBudgetRead as never,
            Layer.provide(ControlBasisResolverLive, repos as never),
            repos as never,
            workspaceKnowledge,
            workspacePlacement,
            infra as never,
          ),
        );
        return Layer.provide(
          AgentLoopDriverLive(driverOptions),
          Layer.mergeAll(
            modelDecision,
            repos as never,
            inputPromotion,
            infra as never,
          ),
        );
      }),
    ),
    Layer.mergeAll(
      controlRegistry,
      controlAuthorizer,
      executableInvocation,
      turnProfiles,
      lifecycleHooksRuntimeLayer,
      repos as never,
      infra as never,
    ),
  );
  const reconciliation = provideMemo(ReconciliationSourceLive, repos as never);
  const workflowSignals = provideMemo(
    WorkflowSignalConsumerLive,
    Layer.mergeAll(repos as never, scheduler as never),
  );
  const coreBase = memoizeLayer(
    Layer.mergeAll(
      infra as never,
      repos as never,
      fence as never,
      provider as never,
      providerAdmission as never,
      providerRuntime as never,
      secretStore as never,
      modelContext,
      workspaceKnowledge,
      workspacePlacement,
      turnProfiles,
      driver,
      toolRuntime,
      scheduler as never,
      workflowSignals,
      admission,
      ownershipWrite,
      runnableSource as never,
      WorkerDispatchPortLive,
      RuntimeSafetyGateLive(config.runtimeSafetyPolicy),
      capability as never,
      registry,
      gateway as never,
      workspacePolicyBinding,
      workspaceAuthorizationInitialization,
      reconciliation,
      projectResourceProfilePort,
      nativeSandboxProcessPort as never,
      ...(trustedLocalProcessLayer !== undefined
        ? [trustedLocalProcessLayer]
        : []),
      finOpsBudgetRead,
      lifecycleHooksRuntimeLayer,
      semanticCpuLayers.merged,
      Layer.succeed(McpToolBridgeService, mcpToolBridge),
      Layer.succeed(WorkspaceCheckpointService, checkpointManager),
    ),
  );
  const subagentPrincipal = parse(Principal)(
    config.principalRef ?? "system:single-workspace",
  );
  const coreAll = memoizeLayer(
    Layer.provideMerge(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const coreContext = yield* Effect.context<never>();
          const processRunnerForWorkspace =
            yield* makeWorkspaceProcessRunnerResolver({
              allowTrustedLocalForFunctionalTests,
            });
          yield* bindMcpToolBridgeEffect({
            bridge: mcpToolBridge,
            hostConfigDir,
            processRunnerForWorkspace,
          });
          subagentRunnerRef.run = (executionId) =>
            (
              runExecution(
                executionId,
                { _tag: "Recovery" },
                subagentPrincipal,
              ).pipe(Effect.provide(coreContext as never)) as Effect.Effect<
                ExecutionSettlement | { readonly _tag: string } | null,
                unknown
              >
            ).pipe(
              Effect.map((settlement) =>
                settlement !== null &&
                settlement !== undefined &&
                "_tag" in settlement &&
                (settlement._tag === "Completed" ||
                  settlement._tag === "Failed" ||
                  settlement._tag === "Interrupted")
                  ? (settlement as ExecutionSettlement)
                  : null,
              ),
            );
          yield* Effect.addFinalizer(() =>
            verificationCopyCache.disposeAll().pipe(
              Effect.andThen(
                Effect.sync(() => {
                  subagentRunnerRef.run = undefined;
                  mcpToolBridge.dispose();
                }),
              ),
              Effect.andThen(
                Effect.promise(() =>
                  Promise.all([
                    lspProvider.disposeAll?.() ?? Promise.resolve(),
                    browserDriver.disposeAll?.() ?? Promise.resolve(),
                  ]).then(() => undefined),
                ),
              ),
            ),
          );
        }),
      ),
      coreBase,
    ),
  );
  const recordEnvironmentChange = provideMemo(
    RecordEnvironmentChangeLive,
    Layer.mergeAll(infra as never, repos as never),
  );
  const t1Recovery = T1RecoveryStateLive;
  const mediation = Layer.provide(RemoteWorkerMediationPortLive, coreAll);
  const persistenceHealthProbe = provideMemo(
    PersistenceHealthProbeSqliteLive,
    Layer.mergeAll(coreAll, t1Recovery),
  );
  const health = Layer.provide(
    ProductionHealthPortLive,
    persistenceHealthProbe,
  );
  const dbPathForAcknowledgments =
    primaryDatabaseFilename ?? config.databaseFile;
  const attentionAcknowledgments =
    dbPathForAcknowledgments !== undefined &&
    dbPathForAcknowledgments.length > 0 &&
    dbPathForAcknowledgments !== ":memory:" &&
    !dbPathForAcknowledgments.startsWith("file::memory:")
      ? makeAttentionAcknowledgmentStore(
          dirname(resolve(dbPathForAcknowledgments)),
        )
      : undefined;
  const projectionQuery = provideMemo(
    Layer.unwrap(
      Effect.gen(function* () {
        const authoritySnapshot = yield* SandboxAuthoritySnapshot;
        return ProjectionQueryPortLive(
          config.projectId,
          sandboxIssuerSnapshotOf(authoritySnapshot),
          attentionAcknowledgments,
        );
      }),
    ),
    Layer.mergeAll(
      coreAll,
      toolCatalog as never,
      sandboxAuthoritySnapshotLayer as never,
    ),
  );
  const transportBoundary = Layer.provide(
    TransportBoundaryLive(
      config.authenticator ?? makeLocalAuthenticator(),
      governance,
      config.authenticator !== undefined,
      config.createProjectPostCommitBeforeActivationQualificationProbe,
    ),
    Layer.mergeAll(
      coreAll,
      authorityResolver as never,
      projectionQuery,
      sandboxAuthoritySnapshotLayer as never,
    ),
  );
  const snapshotRetention = provideMemo(
    SnapshotRetentionLive(blobRoot),
    coreAll,
  );
  const productionDaemon = Layer.provide(
    ProductionDaemonServiceLive(
      buildDaemonServiceOptions(
        config,
        deploymentBinding,
        deploymentFingerprint,
        modelRef,
        primaryDatabaseFilename,
      ),
    ),
    Layer.mergeAll(
      coreAll,
      t1Recovery,
      recordEnvironmentChange,
      snapshotRetention,
    ),
  );
  const workspacePermissionService = Layer.provide(
    WorkspacePermissionServiceLive,
    Layer.mergeAll(coreAll, authorityResolver as never),
  );
  const usage = UsageServiceLive;
  return Layer.mergeAll(
    coreAll,
    retireWorkspaceService,
    inputPromotion,
    authorityResolver as never,
    mediation,
    t1Recovery,
    persistenceHealthProbe,
    health,
    projectionQuery,
    transportBoundary,
    productionDaemon,
    recordEnvironmentChange,
    snapshotRetention,
    workspacePermissionService,
    usage,
  ) as Layer.Layer<SingleWorkspaceServices>;
};

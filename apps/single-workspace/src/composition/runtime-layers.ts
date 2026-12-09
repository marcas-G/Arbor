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
import { ReconciliationSourceLive } from "@arbor/tool-runtime";
import { WorkerDispatchPortLive } from "@arbor/worker-local";
import { Effect, Layer, Option } from "effect";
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
import { WorkspacePermissionServiceLive } from "../runtime/workspace-permission-service.js";
import {
  SandboxAuthoritySnapshot,
  sandboxIssuerSnapshotOf,
} from "../sandbox/sandbox-authority-bundle.js";
import { makeVerificationCopyLeaseCache } from "../sandbox/verification-copy-cache.js";
import { resolveWorkspaceTreePath } from "../sandbox/workspace-isolation-materializer.js";
import { makeWorkspaceSandboxPolicyBindingService } from "../sandbox/workspace-sandbox-policy-binding.js";
import { FinOpsBudgetReadPortLive } from "../settings/finops-budget-read.js";
import { resolveVerificationRuntimeDirectory } from "../settings/runtime-context.js";
import { discoverProjectInstructionsFromRoot } from "../settings/workspace-customization-loader.js";
import { makeWorkspaceSessionActionStore } from "../settings/workspace-session-actions.js";
import { makeLocalAuthenticator } from "../transport/auth.js";
import {
  publishConversationProgress,
  publishConversationToolFinished,
} from "../transport/conversation-progress-bridge.js";
import type { buildCommandAndToolFoundation } from "./command-tool-foundation.js";
import type {
  SingleWorkspaceConfig,
  SingleWorkspaceServices,
} from "./config.js";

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

const buildDaemonServiceOptions = (
  config: SingleWorkspaceConfig,
  deploymentBinding: ResolvedModelBinding | undefined,
  deploymentFingerprint: string | undefined,
  modelRef: string,
  primaryDatabaseFilename?: string,
) => {
  const fingerprint =
    deploymentBinding === undefined
      ? `legacy:${modelRef}`
      : (deploymentFingerprint ?? `legacy:${modelRef}`);
  return {
    ...(config.projectId !== undefined ? { projectId: config.projectId } : {}),
    principal: parse(Principal)(config.principalRef ?? "runtime:system"),
    ...(config.startupDiagnosticProbe === undefined
      ? {}
      : { startupDiagnosticProbe: config.startupDiagnosticProbe }),
    bindingFingerprint: fingerprint,
    ...(config.providerHotReload?.getActiveSelection !== undefined
      ? {
          getBindingFingerprint: () =>
            config.providerHotReload?.isUnconfigured?.() === true
              ? "unconfigured"
              : (config.providerHotReload?.getActiveSelection?.()
                  ?.deploymentFingerprint ?? fingerprint),
        }
      : {}),
    configurationRevision: fingerprint,
    ...(config.consumerBatchSize !== undefined
      ? { batchSize: config.consumerBatchSize }
      : {}),
    ...(config.attentionPollPolicy !== undefined
      ? { attentionPollPolicy: config.attentionPollPolicy }
      : {}),
    ...(config.attentionPollQualificationProbe === undefined
      ? {}
      : {
          attentionPollQualificationProbe:
            config.attentionPollQualificationProbe,
        }),
    ...(config.verificationSignalReconciliationQualificationProbe === undefined
      ? {}
      : {
          verificationSignalReconciliationQualificationProbe:
            config.verificationSignalReconciliationQualificationProbe,
        }),
    ...(config.executionSettlementQualificationProbe === undefined
      ? {}
      : {
          executionSettlementQualificationProbe:
            config.executionSettlementQualificationProbe,
        }),
    ...(config.executionLeaseQualificationProbe === undefined
      ? {}
      : {
          executionLeaseQualificationProbe:
            config.executionLeaseQualificationProbe,
        }),
    ...(config.submittedDecisionRecoveryQualificationProbe === undefined
      ? {}
      : {
          submittedDecisionRecoveryQualificationProbe:
            config.submittedDecisionRecoveryQualificationProbe,
        }),
    ...(config.conversationResponseQualificationProbe === undefined
      ? {}
      : {
          conversationResponseQualificationProbe:
            config.conversationResponseQualificationProbe,
        }),
    ...(config.executableApprovalExpiryQualificationProbe === undefined
      ? {}
      : {
          executableApprovalExpiryQualificationProbe:
            config.executableApprovalExpiryQualificationProbe,
        }),
    verificationRuntimeDirectory: resolveVerificationRuntimeDirectory(
      primaryDatabaseFilename ?? config.databaseFile,
    ),
  };
};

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
  readonly infra: Layer.Layer<never, unknown>;
  readonly repos: Layer.Layer<never, unknown>;
  readonly fence: Layer.Layer<never, unknown>;
  readonly provider: Layer.Layer<never, unknown>;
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
    infra,
    repos,
    fence,
    provider,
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

  const workspacePolicyBinding = Layer.provide(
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
  const subagentRunnerRef: SubagentRunnerRef = {};
  const controlActionHandlers = Layer.provide(
    buildControlActionHandlersLayer(config, subagentRunnerRef),
    Layer.mergeAll(
      repos as never,
      infra as never,
      gateway as never,
      registry,
      workspacePlacement,
      scheduler as never,
      lifecycleHooksRuntimeLayer,
    ),
  );
  const controlRegistry = Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const handlers = yield* SingleWorkspaceControlActionHandlers;
        return ControlToolRegistryLive(handlers);
      }),
    ),
    controlActionHandlers,
  );
  const controlAuthorizer = Layer.provide(
    ControlActionAuthorizerLive,
    Layer.mergeAll(repos as never, infra as never, registry),
  );
  const verificationCopyCache = makeVerificationCopyLeaseCache();
  const executableInvocation = Layer.provide(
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
  const turnProfiles = Layer.provide(
    TurnProfileResolverLive,
    Layer.mergeAll(toolCatalog as never, controlRegistry, repos as never),
  );
  const finOpsDataDir =
    primaryDatabaseFilename === ":memory:"
      ? process.env.ARBOR_DATA_DIR !== undefined &&
        process.env.ARBOR_DATA_DIR.length > 0
        ? resolve(process.env.ARBOR_DATA_DIR)
        : undefined
      : dirname(resolve(primaryDatabaseFilename));
  const finOpsBudgetRead = Layer.provide(
    FinOpsBudgetReadPortLive(finOpsDataDir),
    infra as never,
  );
  const modelContext = Layer.provide(
    ModelContextLive,
    Layer.mergeAll(capability as never, skills as never),
  );
  const driver = Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const hooksRuntime = yield* LifecycleHooksRuntimeService;
        const registryService = yield* ControlToolRegistry;
        const executableHandler = yield* ExecutableToolHandler;
        const authorizer = yield* ControlActionAuthorizer;
        const tx = yield* TransactionPort;
        const workspaceRepo = yield* WorkspaceRepository;
        const resolveWorkspaceRootForId = (
          workspaceId: import("@arbor/domain").WorkspaceId,
        ) =>
          Effect.match(tx.transact(workspaceRepo.findById(workspaceId)), {
            onFailure: () => undefined,
            onSuccess: (found) =>
              Option.isNone(found)
                ? undefined
                : (resolveWorkspaceTreePath(found.value) ?? undefined),
          });
        const loadProjectInstructions = (
          workspaceId: import("@arbor/domain").WorkspaceId,
        ) =>
          Effect.map(resolveWorkspaceRootForId(workspaceId), (rootPath) =>
            rootPath === undefined
              ? []
              : discoverProjectInstructionsFromRoot(rootPath, {
                  ...(config.trustedWorkspaceRoots !== undefined
                    ? { trustedWorkspaceRoots: config.trustedWorkspaceRoots }
                    : {}),
                  ...(config.trustRegistryPath !== undefined
                    ? { trustRegistryPath: config.trustRegistryPath }
                    : {}),
                }),
          );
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
        const loadWorkspaceSessionAction = (
          workspaceId: import("@arbor/domain").WorkspaceId,
        ) => {
          if (config.databaseFile === ":memory:") return undefined;
          const record = makeWorkspaceSessionActionStore(
            dirname(resolve(config.databaseFile)),
          ).get(String(workspaceId));
          if (record === undefined) return undefined;
          return {
            epoch: record.epoch,
            action: record.action,
            checkpointRef: record.checkpointRef,
            ...(record.focusHint !== undefined
              ? { focusHint: record.focusHint }
              : {}),
            ...(record.cutoffMessageId !== undefined
              ? { cutoffMessageId: record.cutoffMessageId }
              : {}),
            ...(record.cutoffCreatedAt !== undefined
              ? { cutoffCreatedAt: record.cutoffCreatedAt }
              : {}),
          };
        };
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
            loadProjectInstructions,
            loadWorkspaceSessionAction,
            loadAttachmentBlob,
            loadWorkspaceMediaBlob,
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
  const reconciliation = Layer.provide(
    ReconciliationSourceLive,
    repos as never,
  );
  const workflowSignals = Layer.provide(
    WorkflowSignalConsumerLive,
    Layer.mergeAll(repos as never, scheduler as never),
  );
  const coreBase = Layer.mergeAll(
    infra as never,
    repos as never,
    fence as never,
    provider as never,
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
    Layer.succeed(McpToolBridgeService, mcpToolBridge),
  );
  const subagentPrincipal = parse(Principal)(
    config.principalRef ?? "system:single-workspace",
  );
  const coreAll = Layer.provideMerge(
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
          ),
        );
      }),
    ),
    coreBase,
  );
  const recordEnvironmentChange = Layer.provide(
    RecordEnvironmentChangeLive,
    Layer.mergeAll(infra as never, repos as never),
  );
  const t1Recovery = T1RecoveryStateLive;
  const mediation = Layer.provide(RemoteWorkerMediationPortLive, coreAll);
  const persistenceHealthProbe = Layer.provide(
    PersistenceHealthProbeSqliteLive,
    Layer.mergeAll(coreAll, t1Recovery),
  );
  const health = Layer.provide(
    ProductionHealthPortLive,
    persistenceHealthProbe,
  );
  const projectionQuery = Layer.provide(
    Layer.unwrap(
      Effect.gen(function* () {
        const authoritySnapshot = yield* SandboxAuthoritySnapshot;
        return ProjectionQueryPortLive(
          config.projectId,
          sandboxIssuerSnapshotOf(authoritySnapshot),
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
  const snapshotRetention = Layer.provide(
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

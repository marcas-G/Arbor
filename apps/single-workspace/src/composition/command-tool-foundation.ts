import {
  InputPromotionServiceLive,
  InputPromotionServiceWithQualificationProbe,
  makeRetireWorkspaceApplicationService,
  type ParentUserGovernanceFacts,
  RetireWorkspaceService,
} from "@arbor/application";
import { type Principal, parse, WorkspaceId } from "@arbor/domain";
import {
  OwnershipWriteServiceLive,
  OwnershipWriteServiceWithQualificationProbe,
  WorkspaceSandboxAuthorizationInitializationPortLive,
} from "@arbor/persistence-sqlite";
import {
  ActionApprovalStore,
  BlobStorePort,
  Clock,
  DependencyRepository,
  EnvironmentResolverPort,
  ExecutionRepository,
  makeToolReconciliationProfileRegistry,
  OwnershipWriteService,
  ProjectResourceProfilePort,
  ResourceOwnershipRepository,
  SandboxPolicyDecisionStore,
  SandboxPolicyRequirementReadPort,
  ToolInvocationStore,
  ToolReconciliationPort,
  ToolReconciliationProfileRegistry,
  TransactionPort,
  WebSearchPort,
  WorkRepository,
  WorkspacePermissionStore,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
  WorktreeStore,
} from "@arbor/ports";
import { SandboxPortLive } from "@arbor/sandbox-local";
import {
  ArtifactServiceLive,
  type BrowserInspectionDriver,
  type LspCodeIntelligenceProvider,
  ResourceAdmissionLive,
  ToolRuntimeLive,
} from "@arbor/tool-runtime";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { makeSingleWorkspaceCommandHandlerRegistryLive } from "../registry.js";
import {
  makeBackgroundProcessPortLayer,
  makeWorkspaceProcessRunnerResolver,
} from "../runtime/background-process-port.js";
import {
  LifecycleHooksRuntimeService,
  makeLifecycleHooksRuntime,
  runLifecycleHookForWorkspace,
} from "../runtime/lifecycle-hooks-runtime.js";
import type { McpToolBridge } from "../runtime/mcp-tool-bridge.js";
import {
  makeProductionToolExecutors,
  makeProductionWebSearchPort,
} from "../runtime/production-tool-executors.js";
import type { WorkspaceCheckpointAndBridgeManager } from "../runtime/step-checkpoints.js";
import { WorkspaceKnowledgePortLive } from "../runtime/workspace-knowledge.js";
import { WorkspacePlacementPortLive } from "../runtime/workspace-placement.js";
import {
  SandboxAuthoritySnapshot,
  sandboxIssuerSnapshotOf,
} from "../sandbox/sandbox-authority-bundle.js";
import { makeSandboxPolicyDecisionPreparation } from "../sandbox/sandbox-policy-decision-preparation.js";
import {
  makeProductionChildBaselineSynchronizer,
  makeProductionWorkspaceIsolationCleaner,
  makeProductionWorkspaceIsolationMaterializer,
  resolveWorkspaceTreePath,
} from "../sandbox/workspace-isolation-materializer.js";
import { makeProjectResourceProfilePort } from "../settings/project-resource-profiles.js";
import { resolveDaemonRuntimePaths } from "../settings/runtime-context.js";
import { isWorkspaceRootTrusted } from "../settings/workspace-customization-loader.js";
import type {
  RuntimeLayerInjectionOptions,
  SingleWorkspaceConfig,
} from "./config.js";
import type { DomainEgressRuntimeWiring } from "./domain-egress-wiring.js";
import { memoizeLayer } from "./memoize-layer.js";

const MUTATING_CHECKPOINT_TOOLS = new Set([
  "write",
  "edit",
  "multi_edit",
  "patch",
  "delete",
  "move",
  "shell",
]);

const isMutatingCheckpointTool = (toolName: string): boolean =>
  MUTATING_CHECKPOINT_TOOLS.has(toolName) || toolName.startsWith("mcp__");

export const buildCommandAndToolFoundation = <
  TRepos extends Layer.Layer<never, unknown>,
  TInfra extends Layer.Layer<never, unknown>,
  TSandboxAuth extends Layer.Layer<never, unknown>,
  TNativeSandbox extends Layer.Layer<never, unknown>,
  TToolAuthority extends Layer.Layer<never, unknown>,
  TToolDefStore extends Layer.Layer<never, unknown>,
>(params: {
  readonly config: SingleWorkspaceConfig;
  readonly options: RuntimeLayerInjectionOptions;
  readonly governance: ParentUserGovernanceFacts;
  readonly nativeOsSupportedTupleAvailable: boolean;
  readonly allowTrustedLocalForFunctionalTests: boolean;
  readonly hostConfigDir: string;
  readonly mcpToolBridge: McpToolBridge;
  readonly checkpointManager: WorkspaceCheckpointAndBridgeManager;
  readonly lspProvider: LspCodeIntelligenceProvider;
  readonly browserDriver: BrowserInspectionDriver;
  readonly toolDefinitionStore: TToolDefStore;
  readonly repos: TRepos;
  readonly infra: TInfra;
  readonly sandboxAuthoritySnapshotLayer: TSandboxAuth;
  readonly nativeSandboxProcessPort: TNativeSandbox;
  readonly toolAuthority: TToolAuthority;
  readonly domainEgressWiring?: DomainEgressRuntimeWiring;
}) => {
  const {
    config,
    options,
    governance,
    nativeOsSupportedTupleAvailable,
    allowTrustedLocalForFunctionalTests,
    hostConfigDir,
    mcpToolBridge,
    checkpointManager,
    lspProvider,
    browserDriver,
    toolDefinitionStore,
    repos,
    infra,
    sandboxAuthoritySnapshotLayer,
    nativeSandboxProcessPort,
    toolAuthority,
    domainEgressWiring,
  } = params;
  const workspaceAuthorizationInitialization = memoizeLayer(
    Layer.provide(
      WorkspaceSandboxAuthorizationInitializationPortLive({
        qualified:
          nativeOsSupportedTupleAvailable &&
          (config.processExecutionMode ?? "Disabled") ===
            "NativeOsSupportedOnly",
      }),
      repos as never,
    ),
  );
  const admission = memoizeLayer(
    Layer.provide(ResourceAdmissionLive, repos as never),
  );
  const workspaceKnowledge = memoizeLayer(
    Layer.provide(WorkspaceKnowledgePortLive, repos as never),
  );
  const workspacePlacement = memoizeLayer(
    Layer.provide(WorkspacePlacementPortLive, repos as never),
  );
  const ownershipWrite = memoizeLayer(
    Layer.provide(
      config.workspaceResourceActivationQualificationProbe === undefined
        ? OwnershipWriteServiceLive
        : OwnershipWriteServiceWithQualificationProbe(
            config.workspaceResourceActivationQualificationProbe,
          ),
      Layer.mergeAll(repos as never, infra as never),
    ),
  );
  const retireWorkspaceService = memoizeLayer(
    Layer.provide(
      Layer.effect(
        RetireWorkspaceService,
        Effect.gen(function* () {
          const workspaces = yield* WorkspaceRepository;
          const works = yield* WorkRepository;
          const executions = yield* ExecutionRepository;
          const dependencies = yield* DependencyRepository;
          const invocations = yield* ToolInvocationStore;
          const ownership = yield* ResourceOwnershipRepository;
          const ownershipWriteService = yield* OwnershipWriteService;
          const tx = yield* TransactionPort;
          return makeRetireWorkspaceApplicationService({
            workspaces,
            works,
            executions,
            dependencies,
            invocations,
            ownership,
            ownershipWrite: ownershipWriteService,
            tx,
            isAuthorizedHuman: (principal) =>
              governance.authenticatedHumans.includes(principal),
          });
        }),
      ),
      Layer.mergeAll(repos as never, ownershipWrite),
    ),
  );
  const inputPromotion = memoizeLayer(
    Layer.provide(
      config.inputPromotionQualificationProbe === undefined
        ? InputPromotionServiceLive
        : InputPromotionServiceWithQualificationProbe(
            config.inputPromotionQualificationProbe,
          ),
      repos as never,
    ),
  );
  const artifactService = memoizeLayer(
    Layer.provide(
      ArtifactServiceLive,
      Layer.mergeAll(repos as never, infra as never),
    ),
  );
  const backgroundProcessPort = memoizeLayer(
    Layer.provide(
      makeBackgroundProcessPortLayer({ allowTrustedLocalForFunctionalTests }),
      Layer.mergeAll(
        infra as never,
        repos as never,
        nativeSandboxProcessPort as never,
        ...(options.trustedLocalProcessLayer !== undefined
          ? [options.trustedLocalProcessLayer]
          : []),
      ),
    ),
  );
  const trustCheck = (workspaceRoot: string) =>
    isWorkspaceRootTrusted(workspaceRoot, {
      ...(config.trustedWorkspaceRoots !== undefined
        ? { trustedWorkspaceRoots: config.trustedWorkspaceRoots }
        : {}),
      ...(config.trustRegistryPath !== undefined
        ? { trustRegistryPath: config.trustRegistryPath }
        : {}),
    });
  const lifecycleHooksRuntimeLayer = memoizeLayer(
    Layer.provide(
      Layer.effect(
        LifecycleHooksRuntimeService,
        Effect.gen(function* () {
          const resolveProcessRunner =
            yield* makeWorkspaceProcessRunnerResolver({
              allowTrustedLocalForFunctionalTests,
            });
          return makeLifecycleHooksRuntime({
            hostConfigDir,
            isWorkspaceRootTrusted: trustCheck,
            resolveProcessRunner: (workspaceId) =>
              resolveProcessRunner(workspaceId as WorkspaceId),
            ...(config.lifecycleHooksRuntime ?? {}),
          });
        }),
      ),
      Layer.mergeAll(
        infra as never,
        repos as never,
        nativeSandboxProcessPort as never,
        ...(options.trustedLocalProcessLayer !== undefined
          ? [options.trustedLocalProcessLayer]
          : []),
      ),
    ),
  );
  const toolRuntime = memoizeLayer(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const hooksRuntime = yield* LifecycleHooksRuntimeService;
          const workspaces = yield* WorkspaceRepository;
          const tx = yield* TransactionPort;
          const blobStore = yield* BlobStorePort;
          const actionApprovalsOpt =
            yield* Effect.serviceOption(ActionApprovalStore);
          const workspacePermissionsOpt = yield* Effect.serviceOption(
            WorkspacePermissionStore,
          );
          const authorizationsOpt = yield* Effect.serviceOption(
            WorkspaceSandboxAuthorizationStore,
          );
          const sqlOpt = yield* Effect.serviceOption(SqlClient);
          if (
            domainEgressWiring !== undefined &&
            Option.isSome(actionApprovalsOpt) &&
            Option.isSome(workspacePermissionsOpt)
          ) {
            domainEgressWiring.bindCoordinator({
              tx,
              actionApprovals: actionApprovalsOpt.value,
              workspacePermissions: workspacePermissionsOpt.value,
              workspaces,
              ...(Option.isSome(authorizationsOpt)
                ? { authorizations: authorizationsOpt.value }
                : {}),
              ...(Option.isSome(sqlOpt) ? { sql: sqlOpt.value } : {}),
            });
            if (actionApprovalsOpt.value.cancelAllPendingDomain !== undefined) {
              yield* Effect.ignore(
                tx.transact(
                  actionApprovalsOpt.value.cancelAllPendingDomain({
                    cancelledAt: new Date().toISOString(),
                    cancelledBy: "system:daemon" as Principal,
                    cancellationReason: "Daemon restart",
                  }),
                ),
              );
            }
          }
          const browserEnabled = (): boolean =>
            allowTrustedLocalForFunctionalTests ||
            (nativeOsSupportedTupleAvailable &&
              (config.processExecutionMode ?? "Disabled") ===
                "NativeOsSupportedOnly");
          const resolveAllowedPreviewPorts = (
            workspaceIdStr: string,
          ): ReadonlySet<number> => {
            const ports = new Set<number>();
            const gateway = config.resolvePreviewGateway?.();
            if (gateway === undefined) return ports;
            try {
              const wsId = parse(WorkspaceId)(workspaceIdStr);
              for (const session of gateway.listPreviews(wsId)) {
                if (session.status !== "Active") continue;
                ports.add(session.sandboxPort);
                try {
                  const parsed = new URL(session.previewUrl);
                  if (parsed.port.length > 0) {
                    const p = Number.parseInt(parsed.port, 10);
                    if (Number.isSafeInteger(p) && p > 0) ports.add(p);
                  }
                } catch {
                  // ignore malformed previewUrl
                }
              }
            } catch {
              // ignore non-conforming workspaceId
            }
            return ports;
          };
          const putScreenshotBlob = async (input: {
            readonly bytes: Uint8Array;
            readonly mimeType: "image/png";
          }): Promise<string> => {
            const blobRef = await Effect.runPromise(blobStore.put(input.bytes));
            return String(blobRef);
          };
          const runtimeLayer = ToolRuntimeLive(
            config.testOnlyToolReconciliation?.executors ??
              makeProductionToolExecutors({
                isWorkspaceRootTrusted: trustCheck,
                hostConfigDir,
                lspProvider,
                browserDriver,
                browserEnabled,
                resolveAllowedPreviewPorts,
                putScreenshotBlob,
                ...(domainEgressWiring === undefined
                  ? {}
                  : {
                      authorizeFetchDomain:
                        domainEgressWiring.authorizeFetchDomain,
                    }),
              }),
            {
              processExecutionMode: config.processExecutionMode ?? "Disabled",
              nativeOsSupportedTupleAvailable,
              testOnlyAllowTrustedLocalProcessExecution:
                allowTrustedLocalForFunctionalTests,
              resolveExecutor: (toolName) =>
                mcpToolBridge.resolveExecutor(toolName),
              runToolLifecycleHook: (hookInput) =>
                Effect.gen(function* () {
                  const hookResult = yield* runLifecycleHookForWorkspace({
                    runtime: hooksRuntime,
                    tx,
                    workspaces,
                    workspaceId: hookInput.context.workspaceId,
                    payload: {
                      event: hookInput.event,
                      workspaceId: String(hookInput.context.workspaceId),
                      toolName: hookInput.intent.toolName,
                      ...(hookInput.targetPath !== undefined
                        ? { targetPath: hookInput.targetPath }
                        : {}),
                    },
                    ...(hookInput.processRunner !== undefined
                      ? { processRunner: hookInput.processRunner }
                      : {}),
                  });
                  if (
                    hookResult.allowed &&
                    hookInput.event === "PreToolUse" &&
                    isMutatingCheckpointTool(hookInput.intent.toolName)
                  ) {
                    const found = yield* Effect.match(
                      tx.transact(
                        workspaces.findById(hookInput.context.workspaceId),
                      ),
                      {
                        onFailure: () => Option.none(),
                        onSuccess: (value) => value,
                      },
                    );
                    if (Option.isSome(found)) {
                      const workspaceRoot = resolveWorkspaceTreePath(
                        found.value,
                      );
                      if (workspaceRoot !== null && workspaceRoot.length > 0) {
                        try {
                          checkpointManager.captureAutoTurnCheckpoint({
                            workspaceId: String(hookInput.context.workspaceId),
                            workspaceRoot,
                            executionId: String(hookInput.context.executionId),
                            toolName: hookInput.intent.toolName,
                          });
                        } catch {
                          // Best-effort snapshot: never block or abort tool execution.
                        }
                      }
                    }
                  }
                  return hookResult;
                }),
              ...(config.toolQualificationProbe === undefined
                ? {}
                : { qualificationProbe: config.toolQualificationProbe }),
            },
          );
          return domainEgressWiring === undefined
            ? runtimeLayer
            : Layer.mergeAll(
                runtimeLayer,
                Layer.effectDiscard(
                  Effect.acquireRelease(Effect.void, () =>
                    Effect.promise(() => domainEgressWiring.close()),
                  ),
                ),
              );
        }),
      ),
      Layer.mergeAll(
        repos as never,
        admission,
        toolDefinitionStore as never,
        lifecycleHooksRuntimeLayer,
        Layer.succeed(
          ToolReconciliationProfileRegistry,
          makeToolReconciliationProfileRegistry(
            config.testOnlyToolReconciliation?.profiles ?? [],
          ),
        ),
        ...(config.testOnlyToolReconciliation === undefined
          ? []
          : [
              Layer.succeed(
                ToolReconciliationPort,
                config.testOnlyToolReconciliation.port,
              ),
            ]),
        SandboxPortLive,
        ...(options.trustedLocalProcessLayer !== undefined
          ? [options.trustedLocalProcessLayer]
          : []),
        nativeSandboxProcessPort as never,
        Layer.succeed(WebSearchPort, makeProductionWebSearchPort()),
        infra as never,
        toolAuthority as never,
        artifactService,
        backgroundProcessPort,
      ),
    ),
  );
  const projectResourceProfilePort = Layer.succeed(
    ProjectResourceProfilePort,
    config.projectResourceProfiles ?? makeProjectResourceProfilePort([]),
  );
  const registry = memoizeLayer(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const authoritySnapshot = yield* SandboxAuthoritySnapshot;
          const sandboxPolicyRequirements =
            yield* SandboxPolicyRequirementReadPort;
          const preparation =
            config.sandboxPolicyDecisionPreparation ??
            makeSandboxPolicyDecisionPreparation({
              transaction: yield* TransactionPort,
              workspaces: yield* WorkspaceRepository,
              executions: yield* ExecutionRepository,
              decisions: yield* SandboxPolicyDecisionStore,
              requirements: sandboxPolicyRequirements,
              ownership: yield* ResourceOwnershipRepository,
              worktrees: yield* WorktreeStore,
              environmentResolver: yield* EnvironmentResolverPort,
              clock: yield* Clock,
              authoritySnapshot:
                authoritySnapshot._tag === "Available"
                  ? authoritySnapshot.snapshot
                  : undefined,
              ...(config.sandboxPolicyDecisionPreparationQualificationProbe ===
              undefined
                ? {}
                : {
                    qualificationProbe:
                      config.sandboxPolicyDecisionPreparationQualificationProbe,
                  }),
            });
          const workspaceIsolation =
            config.databaseFile !== ":memory:"
              ? {
                  dataDir: resolveDaemonRuntimePaths(config.databaseFile)
                    .dataDir,
                  isolationMaterializer:
                    makeProductionWorkspaceIsolationMaterializer(),
                  isolationCleaner: makeProductionWorkspaceIsolationCleaner(),
                  isolationSynchronizer:
                    makeProductionChildBaselineSynchronizer(),
                }
              : undefined;
          return makeSingleWorkspaceCommandHandlerRegistryLive(
            governance,
            sandboxIssuerSnapshotOf(authoritySnapshot),
            preparation,
            workspaceIsolation,
            domainEgressWiring === undefined
              ? undefined
              : (record) =>
                  domainEgressWiring.notifyResolved(record.approvalId),
          );
        }),
      ),
      Layer.mergeAll(
        repos as never,
        workspaceAuthorizationInitialization,
        infra as never,
        projectResourceProfilePort,
        sandboxAuthoritySnapshotLayer as never,
      ),
    ),
  );
  return {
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
  };
};

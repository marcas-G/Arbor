import {
  InputPromotionServiceLive,
  InputPromotionServiceWithQualificationProbe,
  makeRetireWorkspaceApplicationService,
  type ParentUserGovernanceFacts,
  RetireWorkspaceService,
} from "@arbor/application";
import {
  OwnershipWriteServiceLive,
  OwnershipWriteServiceWithQualificationProbe,
  WorkspaceSandboxAuthorizationInitializationPortLive,
} from "@arbor/persistence-sqlite";
import {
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
  WorkspaceRepository,
  WorktreeStore,
} from "@arbor/ports";
import { SandboxPortLive } from "@arbor/sandbox-local";
import {
  ArtifactServiceLive,
  ResourceAdmissionLive,
  ToolDefinitionStoreLive,
  ToolRuntimeLive,
} from "@arbor/tool-runtime";
import { Effect, Layer } from "effect";
import { makeSingleWorkspaceCommandHandlerRegistryLive } from "../registry.js";
import { makeBackgroundProcessPortLayer } from "../runtime/background-process-port.js";
import {
  makeProductionToolExecutors,
  makeProductionWebSearchPort,
} from "../runtime/production-tool-executors.js";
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
} from "../sandbox/workspace-isolation-materializer.js";
import { makeProjectResourceProfilePort } from "../settings/project-resource-profiles.js";
import { resolveDaemonRuntimePaths } from "../settings/runtime-context.js";
import { isWorkspaceRootTrusted } from "../settings/workspace-customization-loader.js";
import type {
  RuntimeLayerInjectionOptions,
  SingleWorkspaceConfig,
} from "./config.js";

export const buildCommandAndToolFoundation = <
  TRepos extends Layer.Layer<never, unknown>,
  TInfra extends Layer.Layer<never, unknown>,
  TSandboxAuth extends Layer.Layer<never, unknown>,
  TNativeSandbox extends Layer.Layer<never, unknown>,
  TToolAuthority extends Layer.Layer<never, unknown>,
>(params: {
  readonly config: SingleWorkspaceConfig;
  readonly options: RuntimeLayerInjectionOptions;
  readonly governance: ParentUserGovernanceFacts;
  readonly nativeOsSupportedTupleAvailable: boolean;
  readonly allowTrustedLocalForFunctionalTests: boolean;
  readonly repos: TRepos;
  readonly infra: TInfra;
  readonly sandboxAuthoritySnapshotLayer: TSandboxAuth;
  readonly nativeSandboxProcessPort: TNativeSandbox;
  readonly toolAuthority: TToolAuthority;
}) => {
  const {
    config,
    options,
    governance,
    nativeOsSupportedTupleAvailable,
    allowTrustedLocalForFunctionalTests,
    repos,
    infra,
    sandboxAuthoritySnapshotLayer,
    nativeSandboxProcessPort,
    toolAuthority,
  } = params;
  const workspaceAuthorizationInitialization = Layer.provide(
    WorkspaceSandboxAuthorizationInitializationPortLive({
      qualified:
        nativeOsSupportedTupleAvailable &&
        (config.processExecutionMode ?? "Disabled") === "NativeOsSupportedOnly",
    }),
    repos as never,
  );
  const admission = Layer.provide(ResourceAdmissionLive, repos as never);
  const workspaceKnowledge = Layer.provide(
    WorkspaceKnowledgePortLive,
    repos as never,
  );
  const workspacePlacement = Layer.provide(
    WorkspacePlacementPortLive,
    repos as never,
  );
  const ownershipWrite = Layer.provide(
    config.workspaceResourceActivationQualificationProbe === undefined
      ? OwnershipWriteServiceLive
      : OwnershipWriteServiceWithQualificationProbe(
          config.workspaceResourceActivationQualificationProbe,
        ),
    Layer.mergeAll(repos as never, infra as never),
  );
  const retireWorkspaceService = Layer.provide(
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
  );
  const inputPromotion = Layer.provide(
    config.inputPromotionQualificationProbe === undefined
      ? InputPromotionServiceLive
      : InputPromotionServiceWithQualificationProbe(
          config.inputPromotionQualificationProbe,
        ),
    repos as never,
  );
  const artifactService = Layer.provide(
    ArtifactServiceLive,
    Layer.mergeAll(repos as never, infra as never),
  );
  const backgroundProcessPort = Layer.provide(
    makeBackgroundProcessPortLayer({ allowTrustedLocalForFunctionalTests }),
    Layer.mergeAll(
      infra as never,
      repos as never,
      nativeSandboxProcessPort as never,
      ...(options.trustedLocalProcessLayer !== undefined
        ? [options.trustedLocalProcessLayer]
        : []),
    ),
  );
  const toolRuntime = Layer.provide(
    ToolRuntimeLive(
      config.testOnlyToolReconciliation?.executors ??
        makeProductionToolExecutors({
          isWorkspaceRootTrusted: (workspaceRoot) =>
            isWorkspaceRootTrusted(workspaceRoot, {
              ...(config.trustedWorkspaceRoots !== undefined
                ? { trustedWorkspaceRoots: config.trustedWorkspaceRoots }
                : {}),
              ...(config.trustRegistryPath !== undefined
                ? { trustRegistryPath: config.trustRegistryPath }
                : {}),
            }),
        }),
      {
        processExecutionMode: config.processExecutionMode ?? "Disabled",
        nativeOsSupportedTupleAvailable,
        testOnlyAllowTrustedLocalProcessExecution:
          allowTrustedLocalForFunctionalTests,
        ...(config.toolQualificationProbe === undefined
          ? {}
          : { qualificationProbe: config.toolQualificationProbe }),
      },
    ),
    Layer.mergeAll(
      repos as never,
      admission,
      ToolDefinitionStoreLive,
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
  );
  const projectResourceProfilePort = Layer.succeed(
    ProjectResourceProfilePort,
    config.projectResourceProfiles ?? makeProjectResourceProfilePort([]),
  );
  const registry = Layer.provide(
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
                dataDir: resolveDaemonRuntimePaths(config.databaseFile).dataDir,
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
  );
  return {
    workspaceAuthorizationInitialization,
    admission,
    workspaceKnowledge,
    workspacePlacement,
    ownershipWrite,
    retireWorkspaceService,
    inputPromotion,
    toolRuntime,
    projectResourceProfilePort,
    registry,
  };
};

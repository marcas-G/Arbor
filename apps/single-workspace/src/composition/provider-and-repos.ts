import { existsSync, readFileSync } from "node:fs";
import type { makeBlobStorePortLive } from "@arbor/blob-local";
import type { ProjectId } from "@arbor/domain";
import {
  EnvironmentResolverLocalLive,
  ProjectEnvironmentPortFromResolverLive,
} from "@arbor/environment-resolver-local";
import {
  DEFAULT_MODEL_CATALOG,
  ModelCapabilityPortLive,
  resolveModelCatalogEntry,
} from "@arbor/model-context";
import {
  AcceptanceRepositoryLive,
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
  WorkspacePermissionStoreLive,
  WorkspaceRepositoryLive,
  WorkspaceResourceActivationStoreLive,
  WorkspaceSandboxAuthorizationStoreLive,
  WorktreeStoreLive,
  WorkWaitStoreLive,
  withSerializedSqliteRead,
} from "@arbor/persistence-sqlite";
import {
  BlobStorePort,
  type Clock,
  type IdGenerator,
  ModelCapabilityPort,
  type ModelCapabilityPortService,
  ProviderPort,
  type ProviderPortService,
  type ResolvedModelBinding,
  type RuntimeClock,
  resolvedModelBindingFingerprint,
  resolveModelBinding,
  SecretMaterial,
  SecretStorePort,
  type SecretStorePortService,
  SkillRegistry,
  secretRef,
} from "@arbor/ports";
import { SandboxPortLive } from "@arbor/sandbox-local";
import { makeNativePosixSandboxProcessPort } from "@arbor/sandbox-native-posix";
import { SecretEnvLive } from "@arbor/secret-env";
import { SecretFileLive } from "@arbor/secret-file";
import {
  ToolCatalogPortLive,
  ToolDefinitionStoreLive,
} from "@arbor/tool-runtime";
import { Effect, Layer, Stream } from "effect";
import type { SqlClient as SqlClientService } from "effect/unstable/sql/SqlClient";
import type { RuntimeIdentity } from "../runtime/runtime-info.js";
import { CurrentSandboxAuthoritySnapshotPortLive } from "../sandbox/current-sandbox-authority-snapshot-port.js";
import { SandboxAuthoritySnapshotLive } from "../sandbox/sandbox-authority-bundle.js";
import { probeInstalledLinuxSandbox } from "../sandbox/sandbox-linux-capability.js";
import { SandboxPolicyCandidateBoundaryReadPortLive } from "../sandbox/sandbox-policy-candidate-boundary-read-port.js";
import { makeExternalServiceSettings } from "../settings/external-service-settings.js";
import {
  adapterIdForV1ProtocolFamily,
  isLoopbackHost,
  type V1ProviderProtocolFamily,
  v1ProtocolFamilyFromModelRef,
} from "../settings/provider-adapters-v1.js";
import {
  type ArborProviderConfigFile,
  defaultArborConfigPath,
  INLINE_SECRET_REF,
  providerDeploymentOfConfig,
} from "../settings/provider-config.js";
import { openNetworkProxyBrokerV2 } from "../transport/network-proxy-broker-v2.js";
import {
  type ProviderHotReloadController,
  type ProviderHotReloadSelection,
  providerRegistry,
  type RuntimeLayerInjectionOptions,
  type SecretStoreConfig,
  type SingleWorkspaceConfig,
  selectProviderLayer,
} from "./config.js";

export type InfraLayer = Layer.Layer<
  SqlClientService | RuntimeIdentity | Clock | RuntimeClock | IdGenerator,
  unknown
>;

const buildRawSecretStoreLayer = (
  secretStore: SecretStoreConfig | undefined,
): Layer.Layer<SecretStorePort> => {
  if (secretStore?._tag === "File") {
    return SecretFileLive({ root: secretStore.root });
  }
  if (secretStore?._tag === "Inline") {
    const material = secretStore.material;
    return Layer.succeed(SecretStorePort, {
      resolve: (ref) =>
        ref === INLINE_SECRET_REF
          ? Effect.succeed(SecretMaterial.of(material))
          : Effect.fail({
              _tag: "SecretNotFound" as const,
              secretRef: ref,
            }),
    });
  }
  return SecretEnvLive();
};

export const buildSecretStoreLayer = (config: SingleWorkspaceConfig) => {
  const baseLayer = buildRawSecretStoreLayer(config.secretStore);
  const hotReload = config.providerHotReload;
  if (hotReload === undefined) return baseLayer;
  return Layer.provide(
    Layer.effect(
      SecretStorePort,
      Effect.gen(function* () {
        const initial = yield* SecretStorePort;
        return SecretStorePort.of({
          resolve: (ref) =>
            (hotReload.getSecretStorePort() ?? initial).resolve(ref),
        });
      }),
    ),
    baseLayer,
  );
};

const isKeylessLoopbackDeployment = (
  endpoint: string | undefined,
  secretRefValue: unknown,
): boolean => {
  if (secretRefValue !== undefined || endpoint === undefined) return false;
  try {
    return isLoopbackHost(new URL(endpoint).hostname);
  } catch {
    return false;
  }
};

export const resolveProviderSelection = (
  config: SingleWorkspaceConfig,
  options: RuntimeLayerInjectionOptions,
) => {
  let catalog = config.modelCatalog ?? DEFAULT_MODEL_CATALOG;
  const modelRef = config.modelRef ?? catalog.defaultModelRef;
  let modelEntry = resolveModelCatalogEntry(catalog, modelRef);
  if (
    modelEntry === undefined &&
    modelRef !== "model-fake" &&
    modelRef !== "model-testecho"
  ) {
    const inferredFamily: V1ProviderProtocolFamily | undefined =
      config.providerProtocolFamily ?? v1ProtocolFamilyFromModelRef(modelRef);
    const fallbackAdapterId =
      inferredFamily !== undefined
        ? adapterIdForV1ProtocolFamily(inferredFamily)
        : config.provider !== undefined
          ? config.provider.adapterId
          : config.deployment?.endpoint !== undefined
            ? "provider-openai-responses"
            : undefined;
    if (fallbackAdapterId !== undefined) {
      const base = catalog.entries.find(
        (entry) => entry.adapterId === fallbackAdapterId,
      );
      if (base !== undefined) {
        const synthesized = {
          ...base,
          modelRef,
          capability: { ...base.capability, modelRef },
        };
        catalog = { ...catalog, entries: [...catalog.entries, synthesized] };
        modelEntry = synthesized;
      }
    }
  }
  if (modelEntry === undefined) {
    throw new Error(`model catalog: unknown modelRef "${modelRef}"`);
  }
  const modelAdapter = providerRegistry.find(modelEntry.adapterId);
  if (modelAdapter === undefined) {
    throw new Error(
      `provider registry: unknown catalog adapterId "${modelEntry.adapterId}"`,
    );
  }
  if (
    config.provider !== undefined &&
    config.provider.adapterId !== modelEntry.adapterId
  ) {
    throw new Error(
      `provider adapter "${config.provider.adapterId}" does not serve modelRef "${modelRef}" (catalog adapter: "${modelEntry.adapterId}")`,
    );
  }
  let deploymentBinding: ResolvedModelBinding | undefined;
  let keylessLoopback = false;
  if (config.deployment !== undefined) {
    keylessLoopback = isKeylessLoopbackDeployment(
      config.deployment.endpoint,
      config.deployment.secretRef,
    );
    const deploymentForBinding = keylessLoopback
      ? {
          ...config.deployment,
          secretRef: secretRef("arbor:loopback-unauthenticated"),
        }
      : config.deployment;
    const resolved = resolveModelBinding(
      providerRegistry,
      catalog,
      deploymentForBinding,
    );
    if ("_tag" in resolved) {
      throw new Error(
        `provider deployment resolution failed: ${JSON.stringify(resolved)}`,
      );
    }
    deploymentBinding = resolved;
    if (deploymentBinding.deployment.modelRef !== modelRef) {
      throw new Error(
        `provider deployment "${config.deployment.deploymentId}" serves modelRef "${config.deployment.modelRef}" but the slice selects "${modelRef}"`,
      );
    }
  }
  const baseProvider =
    options.providerLayer !== undefined && config.requireRealProvider !== true
      ? options.providerLayer
      : deploymentBinding !== undefined
        ? deploymentBinding.adapter.layerFor(
            keylessLoopback
              ? {
                  ...deploymentBinding.deployment,
                  transportOverride: { allowUnauthenticated: true },
                }
              : deploymentBinding.deployment,
          )
        : config.provider !== undefined
          ? selectProviderLayer(config.provider)
          : Layer.succeed(ProviderPort, {
              runTurn: () =>
                Stream.fail({
                  _tag: "ProviderFailure" as const,
                  kind: "RequestRejected" as const,
                }),
            });
  const hotReload = config.providerHotReload;
  const provider =
    hotReload !== undefined &&
    (options.providerLayer === undefined || config.requireRealProvider === true)
      ? Layer.provide(
          Layer.effect(
            ProviderPort,
            Effect.gen(function* () {
              const initial = yield* ProviderPort;
              return ProviderPort.of({
                runTurn: (turnInput) =>
                  (hotReload.getProviderPort() ?? initial).runTurn(turnInput),
              });
            }),
          ),
          baseProvider,
        )
      : baseProvider;
  return {
    catalog,
    modelRef,
    modelAdapter,
    deploymentBinding,
    keylessLoopback,
    provider,
  };
};

export const wrapModelCapabilityHotReload = (
  config: SingleWorkspaceConfig,
  baseLayer: Layer.Layer<ModelCapabilityPort>,
): Layer.Layer<ModelCapabilityPort> => {
  const hotReload = config.providerHotReload;
  if (hotReload?.getModelCapabilityPort === undefined) return baseLayer;
  return Layer.provide(
    Layer.effect(
      ModelCapabilityPort,
      Effect.gen(function* () {
        const initial = yield* ModelCapabilityPort;
        return ModelCapabilityPort.of({
          resolve: (request) =>
            (hotReload.getModelCapabilityPort?.() ?? initial).resolve(request),
        });
      }),
    ),
    baseLayer,
  );
};

const FAIL_CLOSED_PROVIDER_PORT: ProviderPortService = {
  runTurn: () =>
    Stream.fail({
      _tag: "ProviderFailure" as const,
      kind: "RequestRejected" as const,
      safeDiagnostic: "no-model-configured",
    }),
};

const FAIL_CLOSED_SECRET_STORE_PORT: SecretStorePortService = {
  resolve: (ref) =>
    Effect.fail({
      _tag: "SecretNotFound" as const,
      secretRef: ref,
    }),
};

const FAIL_CLOSED_MODEL_CAPABILITY_PORT: ModelCapabilityPortService = {
  resolve: () =>
    Effect.fail({
      _tag: "ModelCapabilityError" as const,
      cause: "no-model-configured",
    }),
};

type HotReloadSnapshot =
  | { readonly _tag: "Initial" }
  | { readonly _tag: "Unconfigured" }
  | {
      readonly _tag: "Configured";
      readonly provider: ProviderPortService;
      readonly secretStore: SecretStorePortService;
      readonly capability: ModelCapabilityPortService;
      readonly selection: ProviderHotReloadSelection;
    };

export const makeProviderHotReloadController = (
  explicitConfigPath?: string,
): ProviderHotReloadController => {
  let snapshot: HotReloadSnapshot = { _tag: "Initial" };
  return {
    reloadFromConfigPath: (configPath) => {
      const targetPath =
        configPath ?? explicitConfigPath ?? defaultArborConfigPath();
      if (!existsSync(targetPath)) {
        snapshot = { _tag: "Unconfigured" };
        return false;
      }
      try {
        const parsed = JSON.parse(
          readFileSync(targetPath, "utf8"),
        ) as ArborProviderConfigFile & {
          readonly deployments?: ReadonlyArray<unknown>;
        };
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          (Array.isArray(parsed.deployments) &&
            parsed.deployments.length === 0) ||
          typeof parsed.provider !== "object" ||
          parsed.provider === null ||
          typeof parsed.provider.deploymentId !== "string" ||
          parsed.provider.deploymentId.length === 0 ||
          typeof parsed.provider.modelRef !== "string" ||
          parsed.provider.modelRef.length === 0
        ) {
          snapshot = { _tag: "Unconfigured" };
          return false;
        }
        const rawPf: unknown = parsed.provider.protocolFamily;
        if (
          rawPf !== undefined &&
          rawPf !== "openai-responses" &&
          rawPf !== "anthropic-messages" &&
          rawPf !== "gemini-generate-content"
        ) {
          snapshot = { _tag: "Unconfigured" };
          return false;
        }
        const loaded = providerDeploymentOfConfig(parsed);
        const selection = resolveProviderSelection(
          {
            databaseFile: ":memory:",
            deployment: loaded.deployment,
            modelRef: loaded.deployment.modelRef,
            ...(loaded.protocolFamily !== undefined
              ? { providerProtocolFamily: loaded.protocolFamily }
              : {}),
            secretStore: loaded.secretStore,
            requireRealProvider: true,
          },
          {},
        );
        const deploymentFingerprint =
          selection.deploymentBinding === undefined
            ? undefined
            : resolvedModelBindingFingerprint(selection.deploymentBinding);
        const nextProvider = Effect.runSync(
          Effect.provide(
            Effect.gen(function* () {
              return yield* ProviderPort;
            }),
            selection.provider,
          ),
        );
        const nextSecretStore = Effect.runSync(
          Effect.provide(
            Effect.gen(function* () {
              return yield* SecretStorePort;
            }),
            buildRawSecretStoreLayer(loaded.secretStore),
          ),
        );
        const nextCapabilityPort = Effect.runSync(
          Effect.provide(
            Effect.gen(function* () {
              return yield* ModelCapabilityPort;
            }),
            ModelCapabilityPortLive(
              selection.catalog,
              selection.deploymentBinding?.deployment.modelRef ??
                selection.modelRef,
              deploymentFingerprint,
              selection.deploymentBinding?.adapter.profile.capabilityFlags
                .supportsContinuation ?? false,
            ),
          ),
        );
        const nextSelection: ProviderHotReloadSelection = {
          catalog: selection.catalog,
          modelRef: selection.modelRef,
          protocolFamily: selection.modelAdapter.profile.protocolFamily,
          providerRef:
            selection.deploymentBinding?.adapter.adapterId ??
            selection.modelAdapter.adapterId,
          deploymentBinding: selection.deploymentBinding,
          deploymentFingerprint,
          secretRef: selection.keylessLoopback
            ? undefined
            : selection.deploymentBinding?.deployment.secretRef,
          executionPolicyOverrides:
            selection.deploymentBinding?.deployment.executionPolicyOverrides,
        };
        // R7.3: Single atomic snapshot swap once all artifacts succeed.
        snapshot = {
          _tag: "Configured",
          provider: nextProvider,
          secretStore: nextSecretStore,
          capability: nextCapabilityPort,
          selection: nextSelection,
        };
        return true;
      } catch {
        snapshot = { _tag: "Unconfigured" };
        return false;
      }
    },
    getProviderPort: () => {
      const current = snapshot;
      if (current._tag === "Configured") return current.provider;
      if (current._tag === "Unconfigured") return FAIL_CLOSED_PROVIDER_PORT;
      return undefined;
    },
    getSecretStorePort: () => {
      const current = snapshot;
      if (current._tag === "Configured") return current.secretStore;
      if (current._tag === "Unconfigured") return FAIL_CLOSED_SECRET_STORE_PORT;
      return undefined;
    },
    getModelCapabilityPort: () => {
      const current = snapshot;
      if (current._tag === "Configured") return current.capability;
      if (current._tag === "Unconfigured")
        return FAIL_CLOSED_MODEL_CAPABILITY_PORT;
      return undefined;
    },
    getActiveSelection: () => {
      const current = snapshot;
      return current._tag === "Configured" ? current.selection : undefined;
    },
    isUnconfigured: () => snapshot._tag === "Unconfigured",
  };
};

const ALLOWED_GIT_REMOTE_SUBCOMMANDS = new Set([
  "fetch",
  "pull",
  "push",
  "clone",
  "ls-remote",
]);
const SAFE_GIT_GLOBAL_FLAGS_NO_ARG = new Set([
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "-p",
  "--paginate",
]);

/** R1.3: Only direct `git` remote operations without config/helper overrides
 * may be granted host `gitCredentials` / `git-cred.sock`. */
export const isAuthorizedGitRemoteOperation = (context?: {
  readonly executionId?: unknown;
  readonly executable?: string;
  readonly args?: ReadonlyArray<string>;
}): boolean => {
  if (context === undefined || typeof context.executable !== "string") {
    return false;
  }
  if (
    context.executable !== "git" &&
    context.executable !== "/usr/bin/git" &&
    context.executable !== "/bin/git"
  ) {
    return false;
  }
  const args = context.args;
  if (!Array.isArray(args) || args.length === 0) {
    return false;
  }
  for (const arg of args) {
    if (
      arg === "-c" ||
      arg.startsWith("-c") ||
      arg === "--config" ||
      arg.startsWith("--config=") ||
      arg === "-u" ||
      arg.startsWith("-u") ||
      arg === "--config-env" ||
      arg.startsWith("--config-env=") ||
      arg === "--exec" ||
      arg.startsWith("--exec=") ||
      arg === "--exec-path" ||
      arg.startsWith("--exec-path=") ||
      arg === "--upload-pack" ||
      arg.startsWith("--upload-pack=") ||
      arg === "--receive-pack" ||
      arg.startsWith("--receive-pack=") ||
      arg === "--git-dir" ||
      arg.startsWith("--git-dir=") ||
      arg === "--work-tree" ||
      arg.startsWith("--work-tree=")
    ) {
      return false;
    }
  }
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === undefined) break;
    if (arg === "-C") {
      index += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      index += 1;
      continue;
    }
    if (SAFE_GIT_GLOBAL_FLAGS_NO_ARG.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return false;
    }
    if (!ALLOWED_GIT_REMOTE_SUBCOMMANDS.has(arg)) {
      return false;
    }
    for (let j = index + 1; j < args.length; j += 1) {
      const subArg = args[j] ?? "";
      if (/^(?:ext|fd)::/iu.test(subArg)) {
        return false;
      }
    }
    return true;
  }
  return false;
};

export const createProjectGitCredentialConfig = async (input: {
  readonly configPath: string;
  readonly projectId?: string | undefined;
  readonly executionId?: string | undefined;
  readonly sql?: SqlClientService | undefined;
}) => {
  const settings = makeExternalServiceSettings({
    configPath: input.configPath,
  });
  let resolvedProjectId = input.projectId;
  if (input.sql !== undefined && input.executionId !== undefined) {
    const sql = input.sql;
    const executionId = input.executionId;
    try {
      const rows = await Effect.runPromise(
        withSerializedSqliteRead(
          sql,
          sql.unsafe<{ readonly project_id: string }>(
            "SELECT project_id FROM executions WHERE execution_id = ? LIMIT 1",
            [executionId],
          ),
        ),
      );
      if (typeof rows[0]?.project_id === "string") {
        resolvedProjectId = rows[0].project_id;
      }
    } catch {
      // Leave project scope unresolved rather than widening credentials.
    }
  }
  const hasProjectCredential =
    resolvedProjectId !== undefined &&
    settings
      .getExternalServiceDisclosure()
      .gitCredentials.some(
        (entry) =>
          entry.secretConfigured && entry.projectId === resolvedProjectId,
      );
  if (!hasProjectCredential || resolvedProjectId === undefined) {
    return undefined;
  }
  const scopedProjectId = resolvedProjectId;
  return {
    projectId: scopedProjectId as ProjectId,
    resolveCredential: async ({
      projectId,
      host,
    }: {
      readonly projectId: ProjectId;
      readonly host: string;
    }) => {
      if (String(projectId) !== scopedProjectId) {
        return null;
      }
      const resolved = settings.resolveGitCredential(scopedProjectId, host);
      return resolved === undefined
        ? null
        : {
            username: resolved.username ?? "x-access-token",
            password: resolved.token,
          };
    },
  };
};

export const buildNativePosixSandboxPort = (
  config: SingleWorkspaceConfig,
  blobStore: ReturnType<typeof makeBlobStorePortLive>,
  sql?: SqlClientService,
) =>
  makeNativePosixSandboxProcessPort({
    networkBrokerFactory: async (networkPolicy, protocol = "V2", context) => {
      if (protocol !== "V2") {
        throw new Error("sandbox/network-v1-retired");
      }
      const gitCredentials = isAuthorizedGitRemoteOperation(context)
        ? await createProjectGitCredentialConfig({
            configPath: defaultArborConfigPath(
              config.databaseFile,
              config.explicitConfigPath,
            ),
            projectId:
              config.projectId !== undefined
                ? String(config.projectId)
                : undefined,
            executionId:
              context?.executionId !== undefined
                ? String(context.executionId)
                : undefined,
            sql,
          })
        : undefined;
      return openNetworkProxyBrokerV2(
        networkPolicy,
        gitCredentials === undefined ? {} : { gitCredentials },
      );
    },
    linuxProbe: () =>
      probeInstalledLinuxSandbox(config.trustedHostConfigurationSource),
    readVerificationQualificationEvidence: async (ref) => {
      const digest = ref.slice("blob:sha256:".length);
      try {
        const bytes = await Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const blobs = yield* BlobStorePort;
              return yield* blobs.get(digest);
            }),
            blobStore,
          ),
        );
        return new TextDecoder().decode(bytes);
      } catch {
        return undefined;
      }
    },
  });

export const buildEmptySkillRegistryLayer = () =>
  Layer.succeed(SkillRegistry, {
    available: () => Effect.succeed([]),
    load: (skillId) =>
      Effect.fail({
        _tag: "SkillRegistryError" as const,
        cause: `skill not available: ${skillId}`,
      }),
  });

export const buildBaseRepositoryLayers = (
  config: SingleWorkspaceConfig,
  base: Layer.Layer<SqlClientService, unknown>,
  infra: InfraLayer,
  blobStore: ReturnType<typeof makeBlobStorePortLive>,
  nativeOsSupportedTupleAvailable: boolean,
  allowTrustedLocalForFunctionalTests: boolean,
) => {
  const sandboxAuthoritySnapshotLayer = Layer.provide(
    SandboxAuthoritySnapshotLive(config.trustedHostConfigurationSource),
    infra,
  );
  const currentAuthoritySnapshotPortLayer = Layer.provide(
    CurrentSandboxAuthoritySnapshotPortLive(
      config.trustedHostConfigurationSource,
    ),
    infra,
  );
  const environmentResolver = Layer.provide(EnvironmentResolverLocalLive, base);
  const workspaceRepositoryLayer = Layer.provide(
    WorkspaceRepositoryLive,
    infra,
  );
  const ownershipRepositoryLayer = Layer.provide(
    ResourceOwnershipRepositoryLive,
    infra,
  );
  const worktreeStoreLayer = Layer.provide(WorktreeStoreLive, infra);
  const candidateBoundarySources = Layer.mergeAll(
    workspaceRepositoryLayer,
    ownershipRepositoryLayer,
    worktreeStoreLayer,
    environmentResolver,
  );
  const candidateBoundaryReadPortLayer = Layer.provide(
    SandboxPolicyCandidateBoundaryReadPortLive,
    candidateBoundarySources,
  );
  const projectEnvironment = Layer.provide(
    ProjectEnvironmentPortFromResolverLive,
    environmentResolver,
  );
  const repo = Layer.provide(ExecutionRepositoryLive, infra);
  const projectToolRegistry = Layer.provide(ProjectToolRegistryLive, infra);
  const toolCatalog = Layer.provide(
    ToolCatalogPortLive({
      ...(config.projectId !== undefined
        ? { projectId: config.projectId }
        : {}),
      webSearchConfigured: () =>
        makeExternalServiceSettings({
          configPath: defaultArborConfigPath(
            config.databaseFile,
            config.explicitConfigPath,
          ),
        }).getWebSearchSettings()?.enabled === true,
      processExecutionMode:
        config.processExecutionMode ??
        (nativeOsSupportedTupleAvailable
          ? "NativeOsSupportedOnly"
          : "Disabled"),
      nativeOsSupportedTupleAvailable,
      testOnlyAllowTrustedLocalProcessExecution:
        allowTrustedLocalForFunctionalTests,
    }),
    projectToolRegistry,
  );
  const domainEventJournal = Layer.provide(DomainEventJournalLive, infra);
  const sandboxUnavailableStore = Layer.provide(
    SandboxProviderUnavailableStoreLive,
    Layer.mergeAll(infra, domainEventJournal),
  );
  const inboxProjection = Layer.provide(InboxProjectionStoreLive, infra);
  const executableApprovalStore = Layer.provide(
    ExecutableApprovalStoreLive,
    Layer.mergeAll(infra, domainEventJournal, inboxProjection),
  );
  const baseRepos = Layer.mergeAll(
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
    Layer.provide(ControlApprovalStoreLive, infra),
    Layer.provide(AssignWorkTargetBindingRepositoryLive, infra),
    Layer.provide(
      makeRecoveryAttentionFactStoreLive(
        config.recoveryAttentionFactQualificationProbe,
      ),
      Layer.mergeAll(infra, Layer.provide(DomainEventJournalLive, infra)),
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
    ToolDefinitionStoreLive,
    SandboxPortLive,
    blobStore,
  );
  return {
    sandboxAuthoritySnapshotLayer,
    environmentResolver,
    candidateBoundaryReadPortLayer,
    repo,
    toolCatalog,
    baseRepos,
  };
};

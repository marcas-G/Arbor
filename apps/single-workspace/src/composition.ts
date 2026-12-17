import {
  AuthorityResolverPortLive,
  makeCommandGatewayLive,
} from "@arbor/application";
import { defaultBlobRoot, makeBlobStorePortLive } from "@arbor/blob-local";
import {
  ExecutionSchedulerLive,
  FenceStopCheckLive,
} from "@arbor/execution-runtime";
import { ModelCapabilityPortLive } from "@arbor/model-context";
import {
  acquireRuntimeWriterPermit,
  ClockLive,
  CompletionHoldReadLive,
  CURRENT_MIGRATION_BASELINE,
  CURRENT_MIGRATIONS,
  CURRENT_SCHEMA_VERSION,
  databaseWriterLockFilename,
  databaseWriterLockLayer,
  IdGeneratorLive,
  layer,
  makeTransactionPortLive,
  makeV39RecoveryEvidenceStoreLive,
  ProviderTurnStoreLive,
  p39UnsupportedDeployment,
  preparePrimaryDatabasePath,
  type RecoveryBindingQualificationProbe,
  RuntimeClockLive,
  releaseDatabaseWriterPermit,
  runMigrations,
  sqliteAdapterError,
  ToolObservationEvidenceStoreLive,
  V12_MIGRATIONS,
  V16_MIGRATIONS,
  V17_MIGRATIONS,
  V20_MIGRATIONS,
  V21_MIGRATIONS,
  V22_MIGRATIONS,
  withSerializedSqliteRead,
} from "@arbor/persistence-sqlite";
import {
  DEFAULT_PROVIDER_EXECUTION_POLICY,
  type ProviderRuntimeExecutionPolicy,
  resolvedModelBindingFingerprint,
  SandboxProcessPort,
  TransactionPort,
  WorkspaceRepository,
} from "@arbor/ports";
import {
  AdaptiveProviderAdmissionLive,
  isLoopbackEndpointUrl,
  ProviderRuntimeLive,
} from "@arbor/provider-runtime";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { buildCommandAndToolFoundation } from "./composition/command-tool-foundation.js";
import {
  type SingleWorkspaceConfig as BaseSingleWorkspaceConfig,
  type RuntimeLayerInjectionOptions,
  resolveCompositionGovernance,
  type SingleWorkspaceServices,
} from "./composition/config.js";
import { memoizeLayer } from "./composition/memoize-layer.js";
import {
  buildBaseRepositoryLayers,
  buildNativePosixSandboxPort,
  buildSecretStoreLayer,
  resolveProviderSelection,
  wrapModelCapabilityHotReload,
} from "./composition/provider-and-repos.js";
import { assembleDaemonAndTransportLayers } from "./composition/runtime-layers.js";
import { assertNoIncompleteRestore } from "./maintenance/user-data-restore-guard.js";
import { DependencyAwareRunnableWorkSourceLive } from "./runtime/dependency-aware-runnable-work-source.js";
import { makeRuntimeInfo, RuntimeIdentity } from "./runtime/runtime-info.js";
import { hasLinuxWorkspaceWriteEnabledQualificationSync } from "./sandbox/sandbox-linux-qualification.js";
import { ToolAuthorityResolverLive } from "./sandbox/tool-authority-resolver.js";
import { buildFilesystemSkillRegistryLayer } from "./settings/workspace-customization-loader.js";

export {
  type ProviderAdapterConfig,
  providerRegistry,
  type RuntimeLayerInjectionOptions,
  resolveCompositionGovernance,
  type SecretStoreConfig,
  type SingleWorkspaceServices,
  selectProviderLayer,
} from "./composition/config.js";

export interface SingleWorkspaceConfig extends BaseSingleWorkspaceConfig {
  readonly p39RecoveryBindingQualificationProbe?: RecoveryBindingQualificationProbe;
}

export const SINGLE_WORKSPACE_PROVIDER_EXECUTION_POLICY: ProviderRuntimeExecutionPolicy =
  {
    ...DEFAULT_PROVIDER_EXECUTION_POLICY,
    connectTimeoutMs: 45_000,
    firstEventTimeoutMs: 180_000,
    streamIdleTimeoutMs: 90_000,
    turnTimeoutMs: 900_000,
    retryBackoffMs: 500,
  };

/** The single-workspace composition root: wires P1–P4 into one runtime. */
const buildSingleWorkspaceLayerInternal = (
  config: SingleWorkspaceConfig,
  options: RuntimeLayerInjectionOptions = {},
): Layer.Layer<SingleWorkspaceServices> => {
  const allowTrustedLocalForFunctionalTests =
    options.allowTrustedLocalForFunctionalTests === true;
  const governance = resolveCompositionGovernance(config);
  const nativeOsSupportedTupleAvailable =
    config.nativeOsSupportedTupleAvailable ??
    hasLinuxWorkspaceWriteEnabledQualificationSync(
      config.trustedHostConfigurationSource,
    );
  try {
    config.startupDiagnosticProbe?.("p39.layer-path-validation.before");
  } catch {
    // Test-only startup diagnostics are non-authoritative.
  }
  const preparedDatabase =
    config.databaseFile === ":memory:"
      ? undefined
      : preparePrimaryDatabasePath(config.databaseFile);
  try {
    config.startupDiagnosticProbe?.("p39.layer-path-validation.after");
  } catch {
    // Test-only startup diagnostics are non-authoritative.
  }
  if (
    preparedDatabase !== undefined &&
    !("databaseFilename" in preparedDatabase)
  ) {
    throw p39UnsupportedDeployment(preparedDatabase.code);
  }
  const primaryDatabaseFilename =
    preparedDatabase?.databaseFilename ?? config.databaseFile;
  const blobRoot =
    config.blobRoot ??
    (primaryDatabaseFilename === ":memory:"
      ? defaultBlobRoot()
      : `${primaryDatabaseFilename}.blobs`);
  const blobStore = memoizeLayer(makeBlobStorePortLive(blobRoot));
  const base = memoizeLayer(layer({ filename: primaryDatabaseFilename }));
  const infra = memoizeLayer(
    Layer.mergeAll(
      base,
      Layer.sync(RuntimeIdentity, () =>
        makeRuntimeInfo(primaryDatabaseFilename),
      ),
      ClockLive,
      RuntimeClockLive,
      IdGeneratorLive,
    ),
  );
  const transactionPortLayer = Layer.provide(
    makeTransactionPortLive(config.transactionBeginQualificationProbe),
    infra,
  );
  const baseRepoBundle = buildBaseRepositoryLayers(
    config,
    base,
    infra,
    blobStore,
    nativeOsSupportedTupleAvailable,
    allowTrustedLocalForFunctionalTests,
  );
  const nativeSandboxProcessPort = memoizeLayer(
    Layer.provide(
      Layer.effect(
        SandboxProcessPort,
        Effect.map(SqlClient, (sql) =>
          buildNativePosixSandboxPort(config, blobStore, sql),
        ),
      ),
      infra,
    ),
  );
  const fence = memoizeLayer(
    Layer.provide(FenceStopCheckLive, Layer.merge(infra, baseRepoBundle.repo)),
  );
  const secretStore = memoizeLayer(buildSecretStoreLayer(config));
  const {
    catalog,
    modelRef,
    modelAdapter,
    deploymentBinding,
    keylessLoopback,
    provider,
  } = resolveProviderSelection(config, options);
  const deploymentFingerprint =
    deploymentBinding === undefined
      ? undefined
      : resolvedModelBindingFingerprint(deploymentBinding);
  const resolveProviderRuntimeConfig = () => {
    const isUnconfigured =
      config.providerHotReload?.isUnconfigured?.() === true;
    const live = config.providerHotReload?.getActiveSelection?.();
    const activeBinding = isUnconfigured
      ? undefined
      : (live?.deploymentBinding ?? deploymentBinding);
    const activeFingerprint = isUnconfigured
      ? undefined
      : (live?.deploymentFingerprint ?? deploymentFingerprint);
    const activeDeploymentKey =
      activeBinding?.deployment.deploymentId ?? activeFingerprint ?? modelRef;
    const activeIsLocalEndpoint = isLoopbackEndpointUrl(
      activeBinding?.deployment.endpoint,
    );
    return {
      systemDefault: SINGLE_WORKSPACE_PROVIDER_EXECUTION_POLICY,
      admission: {
        deploymentKey: activeDeploymentKey,
        isLocalEndpoint: activeIsLocalEndpoint,
      },
      ...(config.providerQualificationProbe !== undefined
        ? { qualificationProbe: config.providerQualificationProbe }
        : {}),
      ...(activeBinding !== undefined && activeFingerprint !== undefined
        ? {
            adapterUsageConstraints: {
              reportsCacheTokens:
                activeBinding.adapter.profile.capabilityFlags
                  .reportsCacheTokens,
            },
            continuationBinding: {
              adapterId: activeBinding.adapter.adapterId,
              bindingFingerprint: activeFingerprint,
            },
          }
        : {}),
    };
  };
  const providerAdmission = memoizeLayer(AdaptiveProviderAdmissionLive());
  const memoizedProvider = memoizeLayer(provider);
  const providerRuntime = memoizeLayer(
    Layer.provide(
      ProviderRuntimeLive(resolveProviderRuntimeConfig),
      Layer.mergeAll(
        memoizedProvider,
        providerAdmission,
        Layer.provide(ProviderTurnStoreLive, infra),
        transactionPortLayer,
        secretStore,
        infra,
      ),
    ),
  );
  const capability = ModelCapabilityPortLive(
    catalog,
    deploymentBinding?.deployment.modelRef,
    deploymentFingerprint,
    deploymentBinding?.adapter.profile.capabilityFlags.supportsContinuation ??
      false,
  );
  const liveCapability = memoizeLayer(
    wrapModelCapabilityHotReload(config, capability),
  );
  const repos = memoizeLayer(
    Layer.mergeAll(
      transactionPortLayer,
      Layer.provide(
        makeV39RecoveryEvidenceStoreLive(
          config.p39RecoveryBindingQualificationProbe,
        ),
        infra,
      ),
      Layer.provide(ToolObservationEvidenceStoreLive, infra),
      baseRepoBundle.baseRepos,
    ),
  );
  const skills = memoizeLayer(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const workspaces = yield* WorkspaceRepository;
          return buildFilesystemSkillRegistryLayer({
            ...(config.trustedWorkspaceRoots !== undefined
              ? { trustedWorkspaceRoots: config.trustedWorkspaceRoots }
              : {}),
            ...(config.trustRegistryPath !== undefined
              ? { trustRegistryPath: config.trustRegistryPath }
              : {}),
            resolveWorkspaceRoot: (workspaceId) =>
              Effect.match(tx.transact(workspaces.findById(workspaceId)), {
                onFailure: () => undefined,
                onSuccess: (found) => {
                  if (Option.isNone(found)) return undefined;
                  const addresses = found.value.resourceBoundary?.addresses;
                  if (!Array.isArray(addresses)) return undefined;
                  const address = addresses.find(
                    (entry) =>
                      (entry._tag === "FileTree" ||
                        entry._tag === "GitWorktree") &&
                      typeof entry.path === "string" &&
                      entry.path.length > 0,
                  );
                  return address && "path" in address
                    ? address.path
                    : undefined;
                },
              }),
          });
        }),
      ),
      repos as never,
    ),
  );
  const authorityResolver = AuthorityResolverPortLive;
  const toolAuthority = memoizeLayer(
    Layer.provide(
      ToolAuthorityResolverLive(governance),
      Layer.mergeAll(
        repos,
        authorityResolver,
        // Authority resolver depends on canonical repository projections.
      ),
    ),
  );
  const foundation = buildCommandAndToolFoundation({
    config,
    options,
    governance,
    nativeOsSupportedTupleAvailable,
    allowTrustedLocalForFunctionalTests,
    hostConfigDir: baseRepoBundle.hostConfigDir,
    mcpToolBridge: baseRepoBundle.mcpToolBridge,
    toolDefinitionStore: baseRepoBundle.toolDefinitionStore,
    repos,
    infra,
    sandboxAuthoritySnapshotLayer: baseRepoBundle.sandboxAuthoritySnapshotLayer,
    nativeSandboxProcessPort,
    toolAuthority,
  });
  const gateway = memoizeLayer(
    Layer.provide(
      makeCommandGatewayLive(config.gatewayQualificationProbe),
      Layer.mergeAll(infra, foundation.registry, repos, fence),
    ),
  );
  const holdRead = memoizeLayer(Layer.provide(CompletionHoldReadLive, base));
  const runnableSource = memoizeLayer(
    Layer.provide(
      DependencyAwareRunnableWorkSourceLive,
      Layer.mergeAll(repos, infra, transactionPortLayer, holdRead),
    ),
  );
  const scheduler = memoizeLayer(
    Layer.provide(
      ExecutionSchedulerLive,
      Layer.mergeAll(repos, runnableSource, infra, transactionPortLayer),
    ),
  );
  const all = assembleDaemonAndTransportLayers({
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
    provider: memoizedProvider,
    providerAdmission,
    providerRuntime,
    secretStore,
    capability: liveCapability,
    skills,
    toolCatalog: baseRepoBundle.toolCatalog,
    authorityResolver,
    environmentResolver: baseRepoBundle.environmentResolver,
    candidateBoundaryReadPortLayer:
      baseRepoBundle.candidateBoundaryReadPortLayer,
    sandboxAuthoritySnapshotLayer: baseRepoBundle.sandboxAuthoritySnapshotLayer,
    blobStore,
    nativeSandboxProcessPort,
    gateway,
    runnableSource,
    scheduler,
    hostConfigDir: baseRepoBundle.hostConfigDir,
    mcpToolBridge: baseRepoBundle.mcpToolBridge,
    ...(options.trustedLocalProcessLayer === undefined
      ? {}
      : { trustedLocalProcessLayer: options.trustedLocalProcessLayer }),
    foundation,
  });
  const latestSupportedSchema = CURRENT_MIGRATION_BASELINE;
  const currentSchemaGate = Layer.provide(
    Layer.effectDiscard(
      Effect.gen(function* () {
        try {
          config.startupDiagnosticProbe?.("p39.schema-validation.before");
        } catch {}
        if (preparedDatabase !== undefined) {
          const lock = databaseWriterLockFilename(primaryDatabaseFilename);
          if (
            typeof lock !== "string" ||
            lock !== preparedDatabase.writerLockFilename
          ) {
            return yield* Effect.die({
              _tag: "MaintenanceFailure",
              code: "P39_UNSUPPORTED_DEPLOYMENT",
            });
          }
        }
        const sql = yield* SqlClient;
        const versions = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<{ user_version: number }>("PRAGMA user_version"),
        );
        const current = Number(versions[0]?.user_version ?? 0);
        if (current > latestSupportedSchema) {
          return yield* Effect.die(
            sqliteAdapterError(
              `database user_version ${current} is newer than latest migration ${latestSupportedSchema}`,
            ),
          );
        }
        if (current !== CURRENT_SCHEMA_VERSION) {
          return yield* Effect.die(
            sqliteAdapterError(
              `database user_version ${current} requires an offline upgrade to schema ${CURRENT_SCHEMA_VERSION}`,
            ),
          );
        }
        try {
          config.startupDiagnosticProbe?.("p39.schema-validation.after");
        } catch {
          // Test-only startup diagnostics are non-authoritative.
        }
      }),
    ),
    base,
  );
  if (preparedDatabase === undefined) {
    return Layer.provide(
      all,
      currentSchemaGate,
    ) as Layer.Layer<SingleWorkspaceServices>;
  }
  const writerPermit = Layer.provide(
    Layer.effectDiscard(
      Effect.acquireRelease(acquireRuntimeWriterPermit(), (permit) =>
        releaseDatabaseWriterPermit(permit).pipe(Effect.orDie),
      ),
    ),
    databaseWriterLockLayer(preparedDatabase.writerLockFilename),
  );
  const startupGate = Layer.provide(currentSchemaGate, writerPermit);
  return Layer.provide(
    all,
    startupGate,
  ) as Layer.Layer<SingleWorkspaceServices>;
};

/** Production composition has no TrustedLocal or fake-provider escape hatch. */
export const buildSingleWorkspaceLayer = (
  config: SingleWorkspaceConfig,
): Layer.Layer<SingleWorkspaceServices> => {
  assertNoIncompleteRestore(config.databaseFile);
  return buildSingleWorkspaceLayerInternal(config);
};

/** Internal test-support assembly seam. Intentionally excluded from the
 * package entry point; used only by runtime-layer-factory for test harnesses. */
export const composeSingleWorkspaceLayerWithOptions = (
  config: SingleWorkspaceConfig,
  options: RuntimeLayerInjectionOptions = {},
): Layer.Layer<SingleWorkspaceServices> => {
  assertNoIncompleteRestore(config.databaseFile);
  return buildSingleWorkspaceLayerInternal(config, options);
};

export {
  CURRENT_MIGRATIONS,
  runMigrations,
  V12_MIGRATIONS,
  V16_MIGRATIONS,
  V17_MIGRATIONS,
  V20_MIGRATIONS,
  V21_MIGRATIONS,
  V22_MIGRATIONS,
};

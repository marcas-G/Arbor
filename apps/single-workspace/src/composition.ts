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
  makeP39RecoveryEvidenceStoreLive,
  makeTransactionPortLive,
  P12_MIGRATIONS,
  P16_MIGRATIONS,
  P17_MIGRATIONS,
  P20_MIGRATIONS,
  P21_MIGRATIONS,
  P22_MIGRATIONS,
  ProviderTurnStoreLive,
  p39UnsupportedDeployment,
  preparePrimaryDatabasePath,
  type RecoveryBindingQualificationProbe,
  RuntimeClockLive,
  releaseDatabaseWriterPermit,
  runMigrations,
  sqliteAdapterError,
  ToolObservationEvidenceStoreLive,
} from "@arbor/persistence-sqlite";
import {
  resolvedModelBindingFingerprint,
  SandboxProcessPort,
  type TrustedHostConfigurationSourceService,
} from "@arbor/ports";
import { ProviderRuntimeLive } from "@arbor/provider-runtime";
import {
  makeWindowsSandboxProcessPort,
  WINDOWS_SANDBOX_PROVIDER_IDS,
} from "@arbor/sandbox-windows";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { buildCommandAndToolFoundation } from "./composition/command-tool-foundation.js";
import {
  type SingleWorkspaceConfig as BaseSingleWorkspaceConfig,
  type RuntimeLayerInjectionOptions,
  resolveCompositionGovernance,
  type SingleWorkspaceServices,
} from "./composition/config.js";
import {
  buildBaseRepositoryLayers,
  buildEmptySkillRegistryLayer,
  buildNativePosixSandboxPort,
  buildSecretStoreLayer,
  resolveProviderSelection,
} from "./composition/provider-and-repos.js";
import { assembleDaemonAndTransportLayers } from "./composition/runtime-layers.js";
import { makeCurrentSandboxAuthoritySnapshotPortService } from "./current-sandbox-authority-snapshot-port.js";
import { DependencyAwareRunnableWorkSourceLive } from "./runnable-source-p7.js";
import { makeRuntimeInfo, RuntimeIdentity } from "./runtime-info.js";
import { hasLinuxWorkspaceWriteEnabledQualificationSync } from "./sandbox-linux-qualification.js";
import { ToolAuthorityResolverLive } from "./tool-authority-resolver.js";
import { assertNoIncompleteRestore } from "./user-data-restore-guard.js";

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

/** One production construction path shared by composition and qualification
 * journeys. The only trust input is P5's protected source service; it never
 * accepts an arbitrary signature verifier or operator path. */
export const makeProductionWindowsSandboxProcessPort = (
  source: TrustedHostConfigurationSourceService | undefined,
) => {
  const clock = { now: () => Effect.sync(() => new Date().toISOString()) };
  return makeWindowsSandboxProcessPort(undefined, {
    currentAuthority: makeCurrentSandboxAuthoritySnapshotPortService(
      source,
      clock,
    ),
    clock,
  });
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
  const blobStore = makeBlobStorePortLive(blobRoot);
  const base = layer({ filename: primaryDatabaseFilename });
  const infra = Layer.mergeAll(
    base,
    Layer.sync(RuntimeIdentity, () => makeRuntimeInfo(primaryDatabaseFilename)),
    ClockLive,
    RuntimeClockLive,
    IdGeneratorLive,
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
  const nativePosixSandbox = buildNativePosixSandboxPort(config, blobStore);
  const windowsSandbox = makeProductionWindowsSandboxProcessPort(
    config.trustedHostConfigurationSource,
  );
  const windowsSandboxProviderIds = new Set<string>(
    Object.values(WINDOWS_SANDBOX_PROVIDER_IDS),
  );
  const nativeSandboxProcessPort = Layer.succeed(SandboxProcessPort, {
    capabilities: () =>
      Effect.all([
        nativePosixSandbox.capabilities(),
        windowsSandbox.capabilities(),
      ]).pipe(Effect.map((groups) => groups.flat())),
    run: (request) =>
      windowsSandboxProviderIds.has(request.policy.providerId)
        ? windowsSandbox.run(request)
        : nativePosixSandbox.run(request),
  });
  const fence = Layer.provide(
    FenceStopCheckLive,
    Layer.merge(infra, baseRepoBundle.repo),
  );
  const secretStore = buildSecretStoreLayer(config);
  const { catalog, modelRef, modelAdapter, deploymentBinding, provider } =
    resolveProviderSelection(config, options);
  const deploymentFingerprint =
    deploymentBinding === undefined
      ? undefined
      : resolvedModelBindingFingerprint(deploymentBinding);
  const providerRuntime = Layer.provide(
    ProviderRuntimeLive({
      ...(config.providerQualificationProbe !== undefined
        ? { qualificationProbe: config.providerQualificationProbe }
        : {}),
      ...(deploymentBinding !== undefined && deploymentFingerprint !== undefined
        ? {
            adapterUsageConstraints: {
              reportsCacheTokens:
                deploymentBinding.adapter.profile.capabilityFlags
                  .reportsCacheTokens,
            },
            continuationBinding: {
              adapterId: deploymentBinding.adapter.adapterId,
              bindingFingerprint: deploymentFingerprint,
            },
          }
        : {}),
    }),
    Layer.mergeAll(
      provider,
      Layer.provide(ProviderTurnStoreLive, infra),
      transactionPortLayer,
      secretStore,
      infra,
    ),
  );
  const capability = ModelCapabilityPortLive(
    catalog,
    deploymentBinding?.deployment.modelRef,
    deploymentFingerprint,
    deploymentBinding?.adapter.profile.capabilityFlags.supportsContinuation ??
      false,
  );
  const skills = buildEmptySkillRegistryLayer();
  const repos = Layer.mergeAll(
    transactionPortLayer,
    Layer.provide(
      makeP39RecoveryEvidenceStoreLive(
        config.p39RecoveryBindingQualificationProbe,
      ),
      infra,
    ),
    Layer.provide(ToolObservationEvidenceStoreLive, infra),
    baseRepoBundle.baseRepos,
  );
  const authorityResolver = AuthorityResolverPortLive;
  const toolAuthority = Layer.provide(
    ToolAuthorityResolverLive(governance),
    Layer.mergeAll(
      repos,
      authorityResolver,
      // Authority resolver depends on canonical repository projections.
    ),
  );
  const foundation = buildCommandAndToolFoundation({
    config,
    options,
    governance,
    nativeOsSupportedTupleAvailable,
    allowTrustedLocalForFunctionalTests,
    repos,
    infra,
    sandboxAuthoritySnapshotLayer: baseRepoBundle.sandboxAuthoritySnapshotLayer,
    nativeSandboxProcessPort,
    toolAuthority,
  });
  const gateway = Layer.provide(
    makeCommandGatewayLive(config.gatewayQualificationProbe),
    Layer.mergeAll(infra, foundation.registry, repos, fence),
  );
  const holdRead = Layer.provide(CompletionHoldReadLive, base);
  const runnableSource = Layer.provide(
    DependencyAwareRunnableWorkSourceLive,
    Layer.mergeAll(repos, infra, transactionPortLayer, holdRead),
  );
  const scheduler = Layer.provide(
    ExecutionSchedulerLive,
    Layer.mergeAll(repos, runnableSource, infra, transactionPortLayer),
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
    deploymentFingerprint,
    infra,
    repos,
    fence,
    provider,
    providerRuntime,
    secretStore,
    capability,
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
        const versions = yield* sql.unsafe<{ user_version: number }>(
          "PRAGMA user_version",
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
  P12_MIGRATIONS,
  P16_MIGRATIONS,
  P17_MIGRATIONS,
  P20_MIGRATIONS,
  P21_MIGRATIONS,
  P22_MIGRATIONS,
  runMigrations,
};

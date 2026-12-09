import {
  DEFAULT_MODEL_CATALOG,
  resolveModelCatalogEntry,
} from "@arbor/model-context";
import {
  ModelCapabilityPort,
  ProviderPort,
  type ResolvedModelBinding,
  resolveModelBinding,
  SecretMaterial,
  SecretStorePort,
  secretRef,
} from "@arbor/ports";
import { SecretEnvLive } from "@arbor/secret-env";
import { SecretFileLive } from "@arbor/secret-file";
import { Effect, Layer, Stream } from "effect";
import {
  adapterIdForV1ProtocolFamily,
  isLoopbackHost,
  type V1ProviderProtocolFamily,
  v1ProtocolFamilyFromModelRef,
} from "../settings/provider-adapters-v1.js";
import { INLINE_SECRET_REF } from "../settings/provider-config.js";
import {
  providerRegistry,
  type RuntimeLayerInjectionOptions,
  type SecretStoreConfig,
  type SingleWorkspaceConfig,
  selectProviderLayer,
} from "./config.js";

export const buildRawSecretStoreLayer = (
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
                  defaultModelRef: deploymentBinding.deployment.modelRef,
                  transportOverride: { allowUnauthenticated: true },
                }
              : {
                  ...deploymentBinding.deployment,
                  defaultModelRef: deploymentBinding.deployment.modelRef,
                },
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

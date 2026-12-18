import type { ResolvedModelBinding } from "@arbor/ports";
import { isLoopbackEndpointUrl } from "@arbor/provider-runtime";
import { Layer } from "effect";
import {
  makeSemanticCpuExecutorBridgeLayer,
  SemanticCpuWarmRegistryLive,
} from "../runtime/semantic-cpu-executor-bridge.js";
import { makeSemanticCpuRoleModelResolverLayer } from "../runtime/semantic-cpu-role-routing.js";
import { makeWorkspaceDreamingServiceLayer } from "../runtime/workspace-dreaming-service.js";
import { makeDreamingSettingsStore } from "../settings/dreaming-settings.js";
import type {
  MultiDeploymentRegistry,
  SingleWorkspaceConfig,
} from "./config.js";
import { memoizeLayer, provideMemo } from "./memoize-layer.js";

export interface BuildSemanticCpuLayersInput {
  readonly config: SingleWorkspaceConfig;
  readonly hostConfigDir: string;
  readonly deploymentBinding: ResolvedModelBinding | undefined;
  readonly keylessLoopback: boolean | undefined;
  readonly resolveDeploymentRegistry?:
    | (() => MultiDeploymentRegistry | undefined)
    | undefined;
  readonly provider: Layer.Layer<never, unknown, never>;
  readonly providerAdmission: Layer.Layer<never, unknown, never>;
  readonly providerRuntime: Layer.Layer<never, unknown, never>;
  readonly secretStore: Layer.Layer<never, unknown, never>;
  readonly capability: Layer.Layer<never, unknown, never>;
  readonly executableInvocation: Layer.Layer<never, unknown, never>;
  readonly toolCatalog: Layer.Layer<never, unknown, never>;
  readonly blobStore: Layer.Layer<never, unknown, never>;
  readonly skills?: Layer.Layer<never, unknown, never>;
  readonly finOpsBudgetRead: Layer.Layer<never, unknown, never>;
  readonly infra: Layer.Layer<never, unknown, never>;
  readonly repos: Layer.Layer<never, unknown, never>;
}

export const buildSemanticCpuRuntimeLayers = (
  input: BuildSemanticCpuLayersInput,
) => {
  const resolveSecretRef = () => {
    const isUnconfigured =
      input.config.providerHotReload?.isUnconfigured?.() === true;
    if (isUnconfigured) return undefined;
    const live = input.config.providerHotReload?.getActiveSelection?.();
    if (live !== undefined) return live.secretRef;
    if (input.keylessLoopback === true) return undefined;
    return (
      input.deploymentBinding?.deployment.secretRef ?? input.config.secretRef
    );
  };

  const dreamingSettings = makeDreamingSettingsStore(input.hostConfigDir);
  const warmRegistry = memoizeLayer(SemanticCpuWarmRegistryLive);
  const roleModelResolver = provideMemo(
    makeSemanticCpuRoleModelResolverLayer({
      hostConfigDir: input.hostConfigDir,
      resolveSecretRef,
      ...(input.resolveDeploymentRegistry !== undefined
        ? { resolveDeploymentRegistry: input.resolveDeploymentRegistry }
        : {}),
    }),
    input.capability as never,
  );
  const executorBridge = provideMemo(
    makeSemanticCpuExecutorBridgeLayer({
      resolveSecretRef,
    }),
    Layer.mergeAll(
      input.providerRuntime as never,
      input.capability as never,
      input.executableInvocation as never,
      input.toolCatalog as never,
      input.blobStore as never,
      input.finOpsBudgetRead as never,
      ...(input.skills !== undefined ? [input.skills as never] : []),
      input.infra as never,
      input.repos as never,
      roleModelResolver,
    ),
  );
  const resolveAdmissionTarget = () => {
    const isUnconfigured =
      input.config.providerHotReload?.isUnconfigured?.() === true;
    const live = isUnconfigured
      ? undefined
      : input.config.providerHotReload?.getActiveSelection?.();
    const activeBinding = isUnconfigured
      ? undefined
      : (live?.deploymentBinding ?? input.deploymentBinding);
    return {
      deploymentKey:
        activeBinding?.deployment.deploymentId ??
        live?.deploymentFingerprint ??
        activeBinding?.deployment.modelRef,
      isLocalEndpoint: isLoopbackEndpointUrl(
        activeBinding?.deployment.endpoint,
      ),
    };
  };

  const dreamingService = provideMemo(
    makeWorkspaceDreamingServiceLayer({
      readPolicy: () => dreamingSettings.read(),
      savePolicy: (next) => dreamingSettings.save(next),
      resolveSecretRef,
      resolveAdmissionTarget,
    }),
    Layer.mergeAll(
      input.provider as never,
      input.providerAdmission as never,
      input.providerRuntime as never,
      input.secretStore as never,
      input.capability as never,
      input.finOpsBudgetRead as never,
      input.infra as never,
      input.repos as never,
      roleModelResolver,
    ),
  );

  return {
    warmRegistry,
    roleModelResolver,
    executorBridge,
    dreamingService,
    merged: memoizeLayer(
      Layer.mergeAll(
        warmRegistry,
        roleModelResolver,
        executorBridge,
        dreamingService,
      ),
    ),
  };
};

import type { ModelCatalog } from "@arbor/model-context";
import type {
  ModelCapabilityPortService,
  SecretStorePortService,
} from "@arbor/ports";
import { Effect } from "effect";
import { defaultArborConfigPath } from "../settings/provider-config.js";
import type {
  MultiDeploymentRegistry,
  ProviderHotReloadController,
  ProviderHotReloadSelection,
} from "./config.js";
import {
  buildMultiDeploymentRegistryFromConfigPath,
  makeFailClosedProviderPort,
} from "./deployment-registry.js";

const FAIL_CLOSED_PROVIDER_PORT = makeFailClosedProviderPort(
  "no-model-configured",
);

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
      readonly registry: MultiDeploymentRegistry;
      readonly selection: ProviderHotReloadSelection;
    };

export const makeProviderHotReloadController = (
  explicitConfigPath?: string,
  options?: { readonly modelCatalog?: ModelCatalog | undefined },
): ProviderHotReloadController => {
  let snapshot: HotReloadSnapshot = { _tag: "Initial" };
  return {
    reloadFromConfigPath: (configPath) => {
      const targetPath =
        configPath ?? explicitConfigPath ?? defaultArborConfigPath();
      const registry = buildMultiDeploymentRegistryFromConfigPath(targetPath, {
        ...(options?.modelCatalog !== undefined
          ? { modelCatalog: options.modelCatalog }
          : {}),
      });
      if (registry === undefined) {
        snapshot = { _tag: "Unconfigured" };
        return false;
      }
      const def = registry.defaultEntry;
      const nextSelection: ProviderHotReloadSelection = {
        catalog: def.catalog,
        modelRef: def.modelRef,
        protocolFamily: def.protocolFamily,
        providerRef: def.providerRef,
        deploymentBinding: def.deploymentBinding,
        deploymentFingerprint: def.deploymentFingerprint,
        secretRef: def.secretRef,
        executionPolicyOverrides: def.executionPolicyOverrides,
      };
      // R7.3: Single atomic snapshot swap once all deployments succeed.
      snapshot = {
        _tag: "Configured",
        registry,
        selection: nextSelection,
      };
      return true;
    },
    getProviderPort: () => {
      const current = snapshot;
      if (current._tag === "Configured") return current.registry.providerPort;
      if (current._tag === "Unconfigured") return FAIL_CLOSED_PROVIDER_PORT;
      return undefined;
    },
    getSecretStorePort: () => {
      const current = snapshot;
      if (current._tag === "Configured")
        return current.registry.secretStorePort;
      if (current._tag === "Unconfigured") return FAIL_CLOSED_SECRET_STORE_PORT;
      return undefined;
    },
    getModelCapabilityPort: () => {
      const current = snapshot;
      if (current._tag === "Configured")
        return current.registry.modelCapabilityPort;
      if (current._tag === "Unconfigured")
        return FAIL_CLOSED_MODEL_CAPABILITY_PORT;
      return undefined;
    },
    getActiveSelection: () => {
      const current = snapshot;
      return current._tag === "Configured" ? current.selection : undefined;
    },
    getDeploymentRegistry: () => {
      const current = snapshot;
      return current._tag === "Configured" ? current.registry : undefined;
    },
    isUnconfigured: () => snapshot._tag === "Unconfigured",
  };
};

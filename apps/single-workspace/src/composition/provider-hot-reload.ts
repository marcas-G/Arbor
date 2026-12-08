import { existsSync, readFileSync } from "node:fs";
import { ModelCapabilityPortLive } from "@arbor/model-context";
import {
  ModelCapabilityPort,
  type ModelCapabilityPortService,
  ProviderPort,
  type ProviderPortService,
  resolvedModelBindingFingerprint,
  SecretStorePort,
  type SecretStorePortService,
} from "@arbor/ports";
import { Effect, Stream } from "effect";
import {
  type ArborProviderConfigFile,
  defaultArborConfigPath,
  providerDeploymentOfConfig,
} from "../settings/provider-config.js";
import type {
  ProviderHotReloadController,
  ProviderHotReloadSelection,
} from "./config.js";
import {
  buildRawSecretStoreLayer,
  resolveProviderSelection,
} from "./provider-selection.js";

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

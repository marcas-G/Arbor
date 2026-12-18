import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  ModelDecisionServiceOptions,
  ResolvedRoleModelTarget,
} from "@arbor/agent-runtime";
import type { ProjectId, WorkspaceId } from "@arbor/domain";
import type {
  ResolvedModelBinding,
  TransactionPortService,
  WorkspaceRepositoryService,
  WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type {
  MultiDeploymentRegistry,
  SingleWorkspaceConfig,
} from "../composition/config.js";
import { resolveConfiguredRoleBinding } from "../composition/deployment-registry.js";
import { buildWorkspaceEnvironmentSnapshot } from "../runtime/workspace-environment-snapshot.js";
import { resolveWorkspaceTreePath } from "../sandbox/workspace-isolation-materializer.js";
import { makeAgentPreferencesStore } from "../settings/agent-preferences.js";
import { makeExternalServiceSettings } from "../settings/external-service-settings.js";
import { makeModelRoutingStore } from "../settings/model-routing.js";
import { defaultArborConfigPath } from "../settings/provider-config.js";
import { discoverProjectInstructionsFromRoot } from "../settings/workspace-customization-loader.js";
import { makeWorkspaceSessionActionStore } from "../settings/workspace-session-actions.js";

export interface RuntimeModelDecisionLoaders {
  readonly loadProjectInstructions: NonNullable<
    ModelDecisionServiceOptions["loadProjectInstructions"]
  >;
  readonly loadWorkspaceEnvironmentContext: NonNullable<
    ModelDecisionServiceOptions["loadWorkspaceEnvironmentContext"]
  >;
  readonly loadWorkspaceSessionAction: NonNullable<
    ModelDecisionServiceOptions["loadWorkspaceSessionAction"]
  >;
  readonly resolveModelForRole?: ModelDecisionServiceOptions["resolveModelForRole"];
  readonly resolveTargetForRole?: ModelDecisionServiceOptions["resolveTargetForRole"];
  readonly loadAgentPreferences?: ModelDecisionServiceOptions["loadAgentPreferences"];
  readonly resolveWireModelName: (modelRef: string) => string | undefined;
}

export const makeWireModelNameResolver =
  (input: {
    readonly config: SingleWorkspaceConfig;
    readonly hostConfigDir: string | undefined;
    readonly deploymentBinding: ResolvedModelBinding | undefined;
    readonly resolveDeploymentRegistry?:
      | (() => MultiDeploymentRegistry | undefined)
      | undefined;
  }) =>
  (modelRef: string): string | undefined => {
    const trimmed = modelRef.trim();
    if (trimmed.length === 0) return undefined;
    const {
      config,
      hostConfigDir,
      deploymentBinding,
      resolveDeploymentRegistry,
    } = input;
    const registry = resolveDeploymentRegistry?.();
    if (registry !== undefined) {
      const ollamaBaseUrl =
        hostConfigDir !== undefined
          ? makeModelRoutingStore(hostConfigDir).read().ollamaBaseUrl
          : undefined;
      const resolved = registry.resolve(trimmed, { ollamaBaseUrl });
      if (
        resolved.ok &&
        typeof resolved.entry.wireModelName === "string" &&
        resolved.entry.wireModelName.trim().length > 0
      ) {
        return resolved.entry.wireModelName.trim();
      }
    }
    const liveBinding =
      config.providerHotReload?.getActiveSelection?.()?.deploymentBinding ??
      deploymentBinding;
    if (
      liveBinding?.deployment.modelRef === trimmed &&
      typeof liveBinding.deployment.wireModelName === "string" &&
      liveBinding.deployment.wireModelName.trim().length > 0
    ) {
      return liveBinding.deployment.wireModelName.trim();
    }
    const settingsPath =
      config.explicitConfigPath ??
      (hostConfigDir !== undefined
        ? existsSync(join(hostConfigDir, "config.json"))
          ? join(hostConfigDir, "config.json")
          : join(hostConfigDir, "arbor.config.json")
        : defaultArborConfigPath(config.databaseFile));
    if (settingsPath !== undefined) {
      try {
        const deployments = makeExternalServiceSettings({
          configPath: settingsPath,
        }).listModelDeployments().deployments;
        const match = deployments.find((d) => d.modelRef === trimmed);
        if (
          match !== undefined &&
          typeof match.wireModelName === "string" &&
          match.wireModelName.trim().length > 0
        ) {
          return match.wireModelName.trim();
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

export const buildRuntimeModelDecisionLoaders = (input: {
  readonly config: SingleWorkspaceConfig;
  readonly hostConfigDir: string | undefined;
  readonly deploymentBinding: ResolvedModelBinding | undefined;
  readonly resolveDeploymentRegistry?:
    | (() => MultiDeploymentRegistry | undefined)
    | undefined;
  readonly resolveWorkspaceRootForId: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<string | undefined>;
}): RuntimeModelDecisionLoaders => {
  const {
    config,
    hostConfigDir,
    resolveDeploymentRegistry,
    resolveWorkspaceRootForId,
  } = input;

  const loadProjectInstructions: RuntimeModelDecisionLoaders["loadProjectInstructions"] =
    (workspaceId) =>
      Effect.map(resolveWorkspaceRootForId(workspaceId), (rootPath) => {
        const docs =
          rootPath === undefined
            ? []
            : [
                ...discoverProjectInstructionsFromRoot(rootPath, {
                  ...(config.trustedWorkspaceRoots !== undefined
                    ? { trustedWorkspaceRoots: config.trustedWorkspaceRoots }
                    : {}),
                  ...(config.trustRegistryPath !== undefined
                    ? { trustRegistryPath: config.trustRegistryPath }
                    : {}),
                }),
              ];
        if (hostConfigDir !== undefined) {
          const globalMemoryPath = join(hostConfigDir, ".arbor", "MEMORY.md");
          if (existsSync(globalMemoryPath)) {
            try {
              const content = readFileSync(globalMemoryPath, "utf8").trim();
              if (content.length > 0) {
                const sliced = content.slice(0, 16 * 1024);
                docs.push({
                  identity: `global-memory:${globalMemoryPath}`,
                  relativePath: ".arbor/MEMORY.md (global)",
                  sourceKind: "MemoryMd",
                  content: sliced,
                  sha256: createHash("sha256")
                    .update(sliced, "utf8")
                    .digest("hex"),
                  truncated: content.length > 16 * 1024,
                });
              }
            } catch {
              // ignore unreadable host memory
            }
          }
        }
        return docs;
      });

  const loadWorkspaceEnvironmentContext: RuntimeModelDecisionLoaders["loadWorkspaceEnvironmentContext"] =
    (workspaceId) =>
      Effect.map(resolveWorkspaceRootForId(workspaceId), (rootPath) =>
        rootPath === undefined
          ? undefined
          : buildWorkspaceEnvironmentSnapshot(rootPath),
      );

  const loadWorkspaceSessionAction: RuntimeModelDecisionLoaders["loadWorkspaceSessionAction"] =
    (workspaceId) => {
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

  const modelRoutingStore =
    hostConfigDir !== undefined
      ? makeModelRoutingStore(hostConfigDir)
      : undefined;

  const resolveModelForRole: RuntimeModelDecisionLoaders["resolveModelForRole"] =
    modelRoutingStore !== undefined
      ? (role, fallbackModelRef) =>
          resolveConfiguredRoleBinding(modelRoutingStore, role) ??
          fallbackModelRef
      : undefined;

  const resolveTargetForRole: RuntimeModelDecisionLoaders["resolveTargetForRole"] =
    modelRoutingStore !== undefined || resolveDeploymentRegistry !== undefined
      ? (role, fallbackModelRef): ResolvedRoleModelTarget | undefined => {
          const configuredRef = resolveConfiguredRoleBinding(
            modelRoutingStore,
            role,
          );
          const registry = resolveDeploymentRegistry?.();
          if (registry === undefined) {
            return configuredRef !== undefined
              ? { modelRef: configuredRef }
              : undefined;
          }
          const ollamaBaseUrl = modelRoutingStore?.read().ollamaBaseUrl;
          const resolved = registry.resolve(configuredRef, { ollamaBaseUrl });
          if (!resolved.ok) {
            return {
              modelRef: configuredRef ?? fallbackModelRef,
              routingError: resolved.reason,
            };
          }
          const entry = resolved.entry;
          const effectiveModelRef = configuredRef ?? entry.modelRef;
          return {
            modelRef: effectiveModelRef,
            capability:
              effectiveModelRef === entry.capability.modelRef
                ? entry.capability
                : { ...entry.capability, modelRef: effectiveModelRef },
            providerRef: entry.providerRef,
            protocolFamily: entry.protocolFamily,
            secretRef: entry.secretRef,
            overrideSecretRef: true,
            executionPolicyOverrides: entry.executionPolicyOverrides,
            overrideExecutionPolicyOverrides: true,
            admissionDeploymentKey: entry.admissionDeploymentKey,
            admissionIsLocalEndpoint: entry.isLocalEndpoint,
          };
        }
      : undefined;

  const agentPreferencesStore =
    hostConfigDir !== undefined
      ? makeAgentPreferencesStore(hostConfigDir)
      : undefined;

  const loadAgentPreferences: RuntimeModelDecisionLoaders["loadAgentPreferences"] =
    agentPreferencesStore !== undefined
      ? () => agentPreferencesStore.readPersisted()
      : undefined;

  const resolveWireModelName = makeWireModelNameResolver(input);

  return {
    loadProjectInstructions,
    loadWorkspaceEnvironmentContext,
    loadWorkspaceSessionAction,
    ...(resolveModelForRole !== undefined ? { resolveModelForRole } : {}),
    ...(resolveTargetForRole !== undefined ? { resolveTargetForRole } : {}),
    ...(loadAgentPreferences !== undefined ? { loadAgentPreferences } : {}),
    resolveWireModelName,
  };
};

export const makeWorkspaceRootResolver =
  (tx: TransactionPortService, workspaceRepo: WorkspaceRepositoryService) =>
  (workspaceId: WorkspaceId): Effect.Effect<string | undefined> =>
    Effect.match(tx.transact(workspaceRepo.findById(workspaceId)), {
      onFailure: () => undefined,
      onSuccess: (found) =>
        Option.isNone(found)
          ? undefined
          : (resolveWorkspaceTreePath(found.value) ?? undefined),
    });

export const makeWorkspaceNetworkEnabledResolver =
  (
    tx: TransactionPortService,
    authorizations: WorkspaceSandboxAuthorizationStoreService,
  ) =>
  (projectId: ProjectId, workspaceId: WorkspaceId): Effect.Effect<boolean> =>
    Effect.match(
      tx.transact(authorizations.findCurrent(projectId, workspaceId)),
      {
        onFailure: () => false,
        onSuccess: (found) =>
          Option.isSome(found) &&
          found.value.state === "Granted" &&
          found.value.networkPolicy.mode !== "Disabled",
      },
    );

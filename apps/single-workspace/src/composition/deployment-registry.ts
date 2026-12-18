import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ModelRoutingRole } from "@arbor/api-contracts";
import {
  DEFAULT_MODEL_CATALOG,
  ModelCapabilityPortLive,
  type ModelCatalog,
} from "@arbor/model-context";
import {
  ModelCapabilityPort,
  type ModelCapabilityPortService,
  ProviderPort,
  type ProviderPortService,
  resolvedModelBindingFingerprint,
  SecretStorePort,
  secretRef,
} from "@arbor/ports";
import { isLoopbackEndpointUrl } from "@arbor/provider-runtime";
import { Effect, Stream } from "effect";
import {
  type ModelRoutingStore,
  makeModelRoutingStore,
} from "../settings/model-routing.js";
import {
  isLoopbackHost,
  validateV1ProtocolFamily,
} from "../settings/provider-adapters-v1.js";
import {
  type ArborProviderConfigFile,
  type ArborProviderSecretConfig,
  INLINE_SECRET_REF,
  type LoadedProviderConfig,
} from "../settings/provider-config.js";
import type {
  DeploymentResolutionResult,
  MultiDeploymentRegistry,
  ResolvedDeploymentEntry,
} from "./config.js";
import {
  buildRawSecretStoreLayer,
  resolveProviderSelection,
} from "./provider-selection.js";

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const MAX_CACHED_OLLAMA_ENTRIES = 64;

export const makeFailClosedProviderPort = (
  safeDiagnostic: string,
): ProviderPortService => ({
  runTurn: () =>
    Stream.fail({
      _tag: "ProviderFailure" as const,
      kind: "RequestRejected" as const,
      taxonomyVersion: "phase1-v2",
      safeDiagnostic,
    }),
});

/** Resolve the explicit role-binding string from `model-routing.json`, applying
 * the primary/granular fallback chain (`Planning`/`Execution` -> `Planner`,
 * `Executor` -> `Execution`, `Planner` -> `Planning`). Returns `undefined` when
 * the role should follow the default deployment. */
export const resolveConfiguredRoleBinding = (
  routingStore: ModelRoutingStore | undefined,
  role: ModelRoutingRole,
): string | undefined => {
  if (routingStore === undefined) return undefined;
  const bindings = routingStore.read().roleBindings;
  const readTrimmed = (key: ModelRoutingRole): string | undefined => {
    const raw = bindings[key];
    return typeof raw === "string" && raw.trim().length > 0
      ? raw.trim()
      : undefined;
  };
  const direct = readTrimmed(role);
  if (direct !== undefined) return direct;
  if (role === "Planning" || role === "Execution") {
    return readTrimmed("Planner");
  }
  if (role === "Planner") {
    return readTrimmed("Planning");
  }
  if (role === "Executor") {
    return readTrimmed("Execution");
  }
  return undefined;
};

const parseRawSecret = (
  raw: unknown,
):
  | {
      readonly ok: true;
      readonly secret: ArborProviderSecretConfig | undefined;
    }
  | { readonly ok: false } => {
  if (raw === undefined) return { ok: true, secret: undefined };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false };
  }
  const r = raw as Record<string, unknown>;
  if (r.kind === "env" && typeof r.ref === "string" && r.ref.length > 0) {
    return { ok: true, secret: { kind: "env", ref: r.ref } };
  }
  if (
    r.kind === "inline" &&
    typeof r.value === "string" &&
    r.value.length > 0
  ) {
    return { ok: true, secret: { kind: "inline", value: r.value } };
  }
  if (
    r.kind === "file" &&
    typeof r.ref === "string" &&
    r.ref.length > 0 &&
    (isAbsolute(r.ref) || (typeof r.root === "string" && r.root.length > 0))
  ) {
    return {
      ok: true,
      secret: {
        kind: "file",
        ref: r.ref,
        ...(typeof r.root === "string" && r.root.length > 0
          ? { root: r.root }
          : {}),
      },
    };
  }
  return { ok: false };
};

const loadedFromRawDeployment = (
  raw: unknown,
):
  | { readonly ok: true; readonly loaded: LoadedProviderConfig }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly identifiers: ReadonlyArray<string>;
    } => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      reason: "model-routing-target-invalid-config",
      identifiers: [],
    };
  }
  const r = raw as Record<string, unknown>;
  const deploymentId =
    typeof r.deploymentId === "string" ? r.deploymentId.trim() : "";
  const modelRef = typeof r.modelRef === "string" ? r.modelRef.trim() : "";
  const wireModelName =
    typeof r.wireModelName === "string" && r.wireModelName.trim().length > 0
      ? r.wireModelName.trim()
      : undefined;
  const identifiers = [deploymentId, modelRef, wireModelName].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  if (
    deploymentId.length === 0 ||
    modelRef.length === 0 ||
    modelRef === "model-fake" ||
    modelRef === "model-testecho"
  ) {
    return {
      ok: false,
      reason: `model-routing-target-invalid:${deploymentId || modelRef || "unknown"}`,
      identifiers,
    };
  }
  let protocolFamily: LoadedProviderConfig["protocolFamily"];
  if (r.protocolFamily !== undefined) {
    if (typeof r.protocolFamily !== "string") {
      return {
        ok: false,
        reason: `model-routing-target-protocol-unsupported:${deploymentId}`,
        identifiers,
      };
    }
    const pfCheck = validateV1ProtocolFamily(r.protocolFamily);
    if (!pfCheck.ok) {
      return {
        ok: false,
        reason: `model-routing-target-protocol-unsupported:${deploymentId}:${r.protocolFamily}`,
        identifiers,
      };
    }
    protocolFamily = pfCheck.protocolFamily;
  }
  const secretCheck = parseRawSecret(r.secret);
  if (!secretCheck.ok) {
    return {
      ok: false,
      reason: `model-routing-target-invalid-secret:${deploymentId}`,
      identifiers,
    };
  }
  const secret = secretCheck.secret;
  const endpoint =
    typeof r.endpoint === "string" && r.endpoint.trim().length > 0
      ? r.endpoint.trim()
      : undefined;
  return {
    ok: true,
    loaded: {
      ...(protocolFamily !== undefined ? { protocolFamily } : {}),
      deployment: {
        deploymentId,
        modelRef,
        ...(endpoint !== undefined ? { endpoint } : {}),
        ...(wireModelName !== undefined ? { wireModelName } : {}),
        ...(secret !== undefined
          ? {
              secretRef: secretRef(
                secret.kind === "inline"
                  ? INLINE_SECRET_REF
                  : (secret.ref as string),
              ),
            }
          : {}),
        ...(typeof r.executionPolicyOverrides === "object" &&
        r.executionPolicyOverrides !== null &&
        !Array.isArray(r.executionPolicyOverrides)
          ? {
              executionPolicyOverrides:
                r.executionPolicyOverrides as NonNullable<
                  ArborProviderConfigFile["provider"]["executionPolicyOverrides"]
                >,
            }
          : {}),
        ...(Array.isArray(r.extraHeaders)
          ? {
              extraHeaders: r.extraHeaders as NonNullable<
                ArborProviderConfigFile["provider"]["extraHeaders"]
              >,
            }
          : {}),
        ...(typeof r.reasoning === "object" &&
        r.reasoning !== null &&
        !Array.isArray(r.reasoning)
          ? {
              reasoning: r.reasoning as NonNullable<
                ArborProviderConfigFile["provider"]["reasoning"]
              >,
            }
          : {}),
      },
      secretStore:
        secret?.kind === "inline"
          ? { _tag: "Inline", material: secret.value as string }
          : secret?.kind === "file"
            ? {
                _tag: "File",
                root:
                  secret.root ??
                  (typeof secret.ref === "string" && isAbsolute(secret.ref)
                    ? dirname(secret.ref)
                    : resolve(process.cwd())),
              }
            : { _tag: "Env" },
    },
  };
};

const buildEntryFromLoaded = (
  loaded: LoadedProviderConfig,
  modelCatalog: ModelCatalog | undefined,
  customAdmissionDeploymentKey?: string,
): ResolvedDeploymentEntry => {
  const selection = resolveProviderSelection(
    {
      databaseFile: ":memory:",
      deployment: loaded.deployment,
      modelRef: loaded.deployment.modelRef,
      ...(loaded.protocolFamily !== undefined
        ? { providerProtocolFamily: loaded.protocolFamily }
        : {}),
      ...(modelCatalog !== undefined ? { modelCatalog } : {}),
      secretStore: loaded.secretStore,
      requireRealProvider: true,
    },
    {},
  );
  const deploymentFingerprint =
    selection.deploymentBinding === undefined
      ? undefined
      : resolvedModelBindingFingerprint(selection.deploymentBinding);
  const supportsContinuation =
    selection.deploymentBinding?.adapter.profile.capabilityFlags
      .supportsContinuation ?? false;
  const rawProvider = Effect.runSync(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ProviderPort;
      }),
      selection.provider,
    ),
  );
  // Normalize request.modelRef to the entry's catalog modelRef so every adapter
  // applies this deployment's configured `wireModelName` even when callers
  // address the target by `deploymentId`, `wireModelName`, or `ollama/<tag>`.
  const boundProvider: ProviderPortService = {
    runTurn: (turnInput) =>
      rawProvider.runTurn({
        ...turnInput,
        request: {
          ...turnInput.request,
          modelRef: selection.modelRef,
        },
      }),
  };
  const secretStore = Effect.runSync(
    Effect.provide(
      Effect.gen(function* () {
        return yield* SecretStorePort;
      }),
      buildRawSecretStoreLayer(loaded.secretStore),
    ),
  );
  const capabilityPort = Effect.runSync(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ModelCapabilityPort;
      }),
      ModelCapabilityPortLive(
        selection.catalog,
        selection.deploymentBinding?.deployment.modelRef ?? selection.modelRef,
        deploymentFingerprint,
        supportsContinuation,
      ),
    ),
  );
  const capability = Effect.runSync(
    capabilityPort.resolve({
      binding: { _tag: "ExecutionBoundSpecialistBinding" } as never,
      cognitiveMode: "execute",
      requiredCapabilities: [],
      modelRef: selection.modelRef,
    }),
  );
  const endpoint = selection.deploymentBinding?.deployment.endpoint;
  return {
    deploymentId: loaded.deployment.deploymentId,
    modelRef: selection.modelRef,
    wireModelName: selection.deploymentBinding?.deployment.wireModelName,
    endpoint,
    protocolFamily: selection.modelAdapter.profile.protocolFamily,
    providerRef:
      selection.deploymentBinding?.adapter.adapterId ??
      selection.modelAdapter.adapterId,
    catalog: selection.catalog,
    deploymentBinding: selection.deploymentBinding,
    deploymentFingerprint,
    provider: boundProvider,
    secretStore,
    secretRef: selection.keylessLoopback
      ? undefined
      : selection.deploymentBinding?.deployment.secretRef,
    keylessLoopback: selection.keylessLoopback,
    isLocalEndpoint: isLoopbackEndpointUrl(endpoint),
    admissionDeploymentKey:
      customAdmissionDeploymentKey ??
      selection.deploymentBinding?.deployment.deploymentId ??
      deploymentFingerprint ??
      selection.modelRef,
    reportsCacheTokens:
      selection.deploymentBinding?.adapter.profile.capabilityFlags
        .reportsCacheTokens ?? false,
    supportsContinuation,
    capability,
    executionPolicyOverrides:
      selection.deploymentBinding?.deployment.executionPolicyOverrides,
  };
};

const parseOllamaTarget = (target: string): string | undefined => {
  if (target.startsWith("ollama/") || target.startsWith("ollama:")) {
    return target.slice(7).trim();
  }
  return undefined;
};

const resolveLoopbackOllamaEndpoint = (
  rawBaseUrl: string,
):
  | { readonly ok: true; readonly origin: string; readonly endpoint: string }
  | { readonly ok: false; readonly reason: string } => {
  try {
    const parsed = new URL(rawBaseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, reason: "model-routing-ollama-url-invalid-scheme" };
    }
    if (!isLoopbackHost(parsed.hostname)) {
      return { ok: false, reason: "model-routing-ollama-url-not-loopback" };
    }
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    const base = `${parsed.origin}${cleanPath}`;
    const endpoint = /\/v1$/u.test(base) ? base : `${base}/v1`;
    return { ok: true, origin: parsed.origin, endpoint };
  } catch {
    return { ok: false, reason: "model-routing-ollama-url-invalid" };
  }
};

const assembleRegistry = (params: {
  readonly defaultEntry: ResolvedDeploymentEntry;
  readonly entries: ReadonlyArray<ResolvedDeploymentEntry>;
  readonly invalidReasons: ReadonlyMap<string, string>;
  readonly modelCatalog: ModelCatalog | undefined;
  readonly readOllamaBaseUrl?: (() => string | undefined) | undefined;
}): MultiDeploymentRegistry => {
  const {
    defaultEntry,
    entries,
    invalidReasons,
    modelCatalog,
    readOllamaBaseUrl,
  } = params;
  const byDeploymentId = new Map<string, ResolvedDeploymentEntry>();
  const byModelRef = new Map<string, ResolvedDeploymentEntry>();
  const byWireModelName = new Map<string, ResolvedDeploymentEntry>();

  // Register defaultEntry first so it wins any shared modelRef/wireModelName ties.
  const ordered = [
    defaultEntry,
    ...entries.filter((e) => e.deploymentId !== defaultEntry.deploymentId),
  ];
  for (const entry of ordered) {
    if (!byDeploymentId.has(entry.deploymentId)) {
      byDeploymentId.set(entry.deploymentId, entry);
    }
    if (!byModelRef.has(entry.modelRef)) {
      byModelRef.set(entry.modelRef, entry);
    }
    if (
      entry.wireModelName !== undefined &&
      entry.wireModelName.length > 0 &&
      !byWireModelName.has(entry.wireModelName)
    ) {
      byWireModelName.set(entry.wireModelName, entry);
    }
  }

  const ollamaCache = new Map<string, ResolvedDeploymentEntry>();

  const resolveTarget: MultiDeploymentRegistry["resolve"] = (
    targetRef,
    options,
  ): DeploymentResolutionResult => {
    const key = typeof targetRef === "string" ? targetRef.trim() : "";
    if (key.length === 0) {
      return { ok: true, entry: defaultEntry };
    }
    const direct =
      byDeploymentId.get(key) ??
      byModelRef.get(key) ??
      byWireModelName.get(key);
    if (direct !== undefined) {
      return { ok: true, entry: direct };
    }
    const invalidReason = invalidReasons.get(key);
    if (invalidReason !== undefined) {
      return { ok: false, reason: invalidReason };
    }
    const ollamaModel = parseOllamaTarget(key);
    if (ollamaModel !== undefined) {
      if (ollamaModel.length === 0) {
        return { ok: false, reason: "model-routing-ollama-model-empty" };
      }
      const rawUrl =
        options?.ollamaBaseUrl?.trim() ||
        readOllamaBaseUrl?.()?.trim() ||
        DEFAULT_OLLAMA_BASE_URL;
      const ep = resolveLoopbackOllamaEndpoint(rawUrl);
      if (!ep.ok) {
        return { ok: false, reason: ep.reason };
      }
      const cacheKey = `${ep.endpoint}::${ollamaModel}`;
      const cached = ollamaCache.get(cacheKey);
      if (cached !== undefined) {
        return { ok: true, entry: cached };
      }
      try {
        const entry = buildEntryFromLoaded(
          {
            protocolFamily: "openai-responses",
            deployment: {
              deploymentId: `ollama:${ollamaModel}`,
              modelRef: "model-openai-responses",
              wireModelName: ollamaModel,
              endpoint: ep.endpoint,
            },
            secretStore: { _tag: "Env" },
          },
          modelCatalog ?? DEFAULT_MODEL_CATALOG,
          `ollama:${ep.origin}:${ollamaModel}`,
        );
        if (ollamaCache.size >= MAX_CACHED_OLLAMA_ENTRIES) {
          const oldest = ollamaCache.keys().next().value;
          if (oldest !== undefined) ollamaCache.delete(oldest);
        }
        ollamaCache.set(cacheKey, entry);
        return { ok: true, entry };
      } catch {
        return {
          ok: false,
          reason: `model-routing-ollama-init-failed:${ollamaModel}`,
        };
      }
    }
    return {
      ok: false,
      reason: `model-routing-target-not-configured:${key}`,
    };
  };

  const providerPort: ProviderPortService = {
    runTurn: (turnInput) => {
      const resolved = resolveTarget(turnInput.request.modelRef);
      if (!resolved.ok) {
        return makeFailClosedProviderPort(resolved.reason).runTurn(turnInput);
      }
      return resolved.entry.provider.runTurn(turnInput);
    },
  };

  const modelCapabilityPort: ModelCapabilityPortService = {
    resolve: (request) =>
      resolveModelCapabilityFromRegistry(
        { resolve: resolveTarget },
        request,
        undefined,
      ),
  };

  return {
    defaultEntry,
    entries: ordered,
    resolve: resolveTarget,
    providerPort,
    secretStorePort: defaultEntry.secretStore,
    modelCapabilityPort,
  };
};

export const resolveModelCapabilityFromRegistry = (
  registry: Pick<MultiDeploymentRegistry, "resolve">,
  request: Parameters<ModelCapabilityPortService["resolve"]>[0],
  ollamaBaseUrl: string | undefined,
): ReturnType<ModelCapabilityPortService["resolve"]> => {
  const resolved = registry.resolve(
    request.modelRef,
    ollamaBaseUrl !== undefined ? { ollamaBaseUrl } : undefined,
  );
  if (!resolved.ok) {
    return Effect.fail({
      _tag: "ModelCapabilityError" as const,
      cause: resolved.reason,
    });
  }
  const cap = resolved.entry.capability;
  const declared = cap.capabilities ?? [];
  if (
    !request.requiredCapabilities.every((required) =>
      declared.includes(required),
    )
  ) {
    return Effect.fail({
      _tag: "ModelCapabilityError" as const,
      cause: `model "${resolved.entry.deploymentId}" does not satisfy requiredCapabilities`,
    });
  }
  const requestedRef =
    typeof request.modelRef === "string" && request.modelRef.trim().length > 0
      ? request.modelRef.trim()
      : cap.modelRef;
  return Effect.succeed(
    requestedRef === cap.modelRef ? cap : { ...cap, modelRef: requestedRef },
  );
};

export const buildMultiDeploymentRegistryFromLoaded = (params: {
  readonly deployments: ReadonlyArray<LoadedProviderConfig>;
  readonly defaultDeploymentId?: string | undefined;
  readonly modelCatalog?: ModelCatalog | undefined;
  readonly readOllamaBaseUrl?: (() => string | undefined) | undefined;
}): MultiDeploymentRegistry | undefined => {
  if (params.deployments.length === 0) return undefined;
  const built: ResolvedDeploymentEntry[] = [];
  const invalidReasons = new Map<string, string>();
  const targetDefaultId =
    params.defaultDeploymentId ??
    params.deployments[0]?.deployment.deploymentId;
  for (const loaded of params.deployments) {
    try {
      built.push(buildEntryFromLoaded(loaded, params.modelCatalog));
    } catch {
      if (loaded.deployment.deploymentId === targetDefaultId) {
        return undefined;
      }
      const reason = `model-routing-target-invalid:${loaded.deployment.deploymentId}`;
      invalidReasons.set(loaded.deployment.deploymentId, reason);
      invalidReasons.set(loaded.deployment.modelRef, reason);
      if (loaded.deployment.wireModelName !== undefined) {
        invalidReasons.set(loaded.deployment.wireModelName, reason);
      }
    }
  }
  const defaultEntry =
    built.find((e) => e.deploymentId === targetDefaultId) ?? built[0];
  if (defaultEntry === undefined) return undefined;
  return assembleRegistry({
    defaultEntry,
    entries: built,
    invalidReasons,
    modelCatalog: params.modelCatalog,
    readOllamaBaseUrl: params.readOllamaBaseUrl,
  });
};

export const buildMultiDeploymentRegistryFromConfigPath = (
  configPath: string,
  options: {
    readonly modelCatalog?: ModelCatalog | undefined;
    readonly readOllamaBaseUrl?: (() => string | undefined) | undefined;
  } = {},
): MultiDeploymentRegistry | undefined => {
  if (!existsSync(configPath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const root = parsed as Record<string, unknown>;
  if (Array.isArray(root.deployments) && root.deployments.length === 0) {
    return undefined;
  }
  const rawList: ReadonlyArray<unknown> = Array.isArray(root.deployments)
    ? root.deployments
    : typeof root.provider === "object" &&
        root.provider !== null &&
        !Array.isArray(root.provider)
      ? [root.provider]
      : [];
  if (rawList.length === 0) return undefined;

  const providerObj =
    typeof root.provider === "object" &&
    root.provider !== null &&
    !Array.isArray(root.provider)
      ? (root.provider as Record<string, unknown>)
      : undefined;
  const explicitDefaultId =
    typeof root.defaultDeploymentId === "string" &&
    root.defaultDeploymentId.trim().length > 0
      ? root.defaultDeploymentId.trim()
      : typeof providerObj?.deploymentId === "string" &&
          providerObj.deploymentId.trim().length > 0
        ? providerObj.deploymentId.trim()
        : undefined;

  const built: ResolvedDeploymentEntry[] = [];
  const invalidReasons = new Map<string, string>();
  const registerInvalid = (
    identifiers: ReadonlyArray<string>,
    reason: string,
  ) => {
    for (const id of identifiers) {
      if (!invalidReasons.has(id)) invalidReasons.set(id, reason);
    }
  };

  for (const rawItem of rawList) {
    const parsedDep = loadedFromRawDeployment(rawItem);
    if (!parsedDep.ok) {
      if (
        explicitDefaultId !== undefined &&
        parsedDep.identifiers.includes(explicitDefaultId)
      ) {
        return undefined;
      }
      registerInvalid(parsedDep.identifiers, parsedDep.reason);
      continue;
    }
    try {
      built.push(buildEntryFromLoaded(parsedDep.loaded, options.modelCatalog));
    } catch {
      const dep = parsedDep.loaded.deployment;
      if (
        explicitDefaultId !== undefined &&
        dep.deploymentId === explicitDefaultId
      ) {
        return undefined;
      }
      const ids = [dep.deploymentId, dep.modelRef, dep.wireModelName].filter(
        (v): v is string => typeof v === "string" && v.length > 0,
      );
      registerInvalid(ids, `model-routing-target-invalid:${dep.deploymentId}`);
    }
  }

  if (built.length === 0) return undefined;
  const defaultEntry =
    explicitDefaultId !== undefined
      ? built.find((e) => e.deploymentId === explicitDefaultId)
      : built[0];
  if (defaultEntry === undefined) return undefined;

  const routingStore = makeModelRoutingStore(dirname(resolve(configPath)));
  const readOllamaBaseUrl =
    options.readOllamaBaseUrl ?? (() => routingStore.read().ollamaBaseUrl);

  return assembleRegistry({
    defaultEntry,
    entries: built,
    invalidReasons,
    modelCatalog: options.modelCatalog,
    readOllamaBaseUrl,
  });
};

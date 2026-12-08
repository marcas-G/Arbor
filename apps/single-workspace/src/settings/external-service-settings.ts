import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { ProviderExecutionPolicyOverrides } from "@arbor/ports";
import { secretRef } from "@arbor/ports";
import { resolveEnvDefaultDeployment } from "./external-service-env-default.js";
import {
  ExternalServiceSettingsError,
  type ExternalServiceSettingsErrorCode,
  failSettingsError as fail,
  pathExistsSync,
  readJsonObjectOrMissing as readJsonObject,
  readSecret,
  resolveSiblingConfigPaths,
  unlinkIfExists,
  unlinkOwnedSecret,
  writeConfigAtomically,
  writeSecretAtomically,
} from "./external-service-secret-store.js";
import {
  computeV1DeploymentFingerprints,
  evaluateQualificationBadge,
  isLoopbackHost,
  isSafeServiceEndpoint,
  probeV1DeploymentConnection,
  type QualifiedModelsManifest,
  resolveV1DeploymentBinding,
  type V1ExternalServiceDisclosureDto,
  type V1GitHttpsCredentialDto,
  type V1ModelDeploymentDto,
  type V1ProbeDeploymentResult,
  type V1ProviderProtocolFamily,
  type V1ProviderReasoningConfig,
  type V1TestModelDeploymentInput,
  type V1UpsertGitHttpsCredentialInput,
  type V1UpsertModelDeploymentInput,
  type V1UpsertWebSearchSettingsInput,
  type V1WebSearchSettingsDto,
  v1ProtocolFamilyFromModelRef,
  validateV1ProtocolFamily,
  type WebSearchProviderKind,
} from "./provider-adapters-v1.js";
import {
  type ArborProviderSecretConfig,
  defaultArborConfigPath,
} from "./provider-config.js";

export type {
  V1ExternalServiceDisclosureDto,
  V1GitHttpsCredentialDto,
  V1ModelDeploymentDto,
  V1TestModelDeploymentInput,
  V1UpsertGitHttpsCredentialInput,
  V1UpsertModelDeploymentInput,
  V1UpsertWebSearchSettingsInput,
  V1WebSearchSettingsDto,
  WebSearchProviderKind,
};
export {
  ExternalServiceSettingsError,
  type ExternalServiceSettingsErrorCode,
  writeConfigAtomically,
  writeSecretAtomically,
};

type StoredDep = Omit<
  V1ModelDeploymentDto,
  "secretConfigured" | "secretHint" | "qualificationBadge" | "isDefault"
> & {
  readonly secret?: ArborProviderSecretConfig;
  readonly executionPolicyOverrides?: ProviderExecutionPolicyOverrides;
  readonly extraHeaders?: ReadonlyArray<Record<string, string>>;
};
type StoredWs = Omit<V1WebSearchSettingsDto, "secretConfigured"> & {
  readonly secret?: ArborProviderSecretConfig;
};
type StoredGit = Omit<V1GitHttpsCredentialDto, "secretConfigured"> & {
  readonly secret?: ArborProviderSecretConfig;
};
interface ConfigState {
  readonly runtime: unknown;
  readonly deployments: ReadonlyArray<StoredDep>;
  readonly defaultDeploymentId: string | null;
  readonly webSearch: StoredWs | undefined;
  readonly gitCredentials: ReadonlyArray<StoredGit>;
  readonly hasLegacyServicesInConfig: boolean;
}

const clean = <T extends object>(o: { [K in keyof T]?: T[K] | undefined }): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const rec = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const str = (r: Record<string, unknown>, k: string) =>
  typeof r[k] === "string" && r[k] ? (r[k] as string) : undefined;
const normUrl = (raw: string) =>
  isSafeServiceEndpoint(raw.trim())
    ? raw.trim().replace(/\/+$/u, "")
    : fail("invalid-request", "invalid endpoint");
const endpointOrigin = (raw: string): string => {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
};
const hasNonEmptyApiKey = (apiKey: string | undefined): apiKey is string =>
  typeof apiKey === "string" && apiKey.trim().length > 0;
const isLoopbackEndpoint = (raw: string): boolean => {
  try {
    return isLoopbackHost(new URL(raw).hostname);
  } catch {
    return false;
  }
};
const norm = (raw: string, label: string, max = 200) => {
  const t = raw.trim();
  return t && t.length <= max && !/[\r\n\0]/u.test(t)
    ? t
    : fail("invalid-request", `invalid ${label}`);
};
const normOpt = (v: string | undefined, label: string, max = 200) =>
  v === undefined ? undefined : norm(v, label, max);
const normHost = (raw: string) => {
  const h = raw.trim().toLowerCase();
  return h && h.length <= 253 && !/[/\\?#@\s]/u.test(h) && !h.includes("..")
    ? h
    : fail("invalid-request", "invalid git host");
};
const normPid = (raw: string) =>
  /^prj_[A-Za-z0-9_-]+$/u.test(raw.trim())
    ? raw.trim()
    : fail("invalid-request", "invalid projectId");

const parseSecret = (raw: unknown): ArborProviderSecretConfig | undefined => {
  const r = rec(raw);
  if (!r) return undefined;
  const [ref, val, root] = [str(r, "ref"), str(r, "value"), str(r, "root")];
  if (r.kind === "env" && ref) return { kind: "env", ref };
  if (r.kind === "inline" && val) return { kind: "inline", value: val };
  return r.kind === "file" && ref && (isAbsolute(ref) || root !== undefined)
    ? clean<ArborProviderSecretConfig>({ kind: "file", ref, root })
    : undefined;
};
const parseDep = (raw: unknown): StoredDep | undefined => {
  const r = rec(raw);
  if (!r) return undefined;
  const [id, mr, ep, pfRaw] = [
    str(r, "deploymentId"),
    str(r, "modelRef"),
    str(r, "endpoint"),
    str(r, "protocolFamily"),
  ];
  if (!id || !mr || !ep || mr === "model-fake" || mr === "model-testecho")
    return undefined;
  const pfCheck = pfRaw !== undefined ? validateV1ProtocolFamily(pfRaw) : null;
  if (pfCheck && !pfCheck.ok) fail("invalid-request", pfCheck.reason);
  const pf: V1ProviderProtocolFamily = pfCheck?.ok
    ? pfCheck.protocolFamily
    : (v1ProtocolFamilyFromModelRef(mr) ?? "openai-responses");
  return clean<StoredDep>({
    deploymentId: id,
    protocolFamily: pf,
    modelRef: mr,
    endpoint: ep,
    wireModelName: str(r, "wireModelName"),
    secret: parseSecret(r.secret),
    executionPolicyOverrides: rec(r.executionPolicyOverrides) as
      | ProviderExecutionPolicyOverrides
      | undefined,
    extraHeaders: Array.isArray(r.extraHeaders)
      ? (r.extraHeaders as ReadonlyArray<Record<string, string>>)
      : undefined,
    reasoning: rec(r.reasoning) as V1ProviderReasoningConfig | undefined,
  });
};
const parseWebSearch = (raw: unknown): StoredWs | undefined => {
  const rs = rec(raw);
  const sk = rs?.providerKind;
  return sk === "tavily" || sk === "brave" || sk === "custom-json"
    ? clean<StoredWs>({
        providerKind: sk,
        endpoint: rs ? str(rs, "endpoint") : undefined,
        secret: parseSecret(rs?.secret),
        enabled: rs?.enabled === true,
      })
    : undefined;
};
const parseGitCredentials = (raw: unknown): ReadonlyArray<StoredGit> =>
  Array.isArray(raw)
    ? raw.flatMap((it) => {
        const g = rec(it);
        const pid = g && str(g, "projectId");
        const host = g && str(g, "host");
        return g && pid && host
          ? [
              clean<StoredGit>({
                projectId: pid,
                host: host.toLowerCase(),
                username: str(g, "username"),
                secret: parseSecret(g.secret),
              }),
            ]
          : [];
      })
    : [];
const readState = (
  configPath: string,
  servicesPath: string,
  legacyServicesPath?: string,
): ConfigState => {
  const configRoot = readJsonObject(configPath, "config");
  const servicesRoot =
    readJsonObject(servicesPath, "services") ??
    (legacyServicesPath
      ? readJsonObject(legacyServicesPath, "services")
      : undefined);
  const rawDeps = Array.isArray(configRoot?.deployments)
    ? configRoot.deployments
        .map(parseDep)
        .filter((d): d is StoredDep => d !== undefined)
    : [];
  const legacy = parseDep(configRoot?.provider);
  const deployments = rawDeps.length > 0 ? rawDeps : legacy ? [legacy] : [];
  const rawDef = configRoot
    ? (str(configRoot, "defaultDeploymentId") ?? legacy?.deploymentId)
    : undefined;
  const defaultDeploymentId = deployments.some((d) => d.deploymentId === rawDef)
    ? (rawDef ?? null)
    : (deployments[0]?.deploymentId ?? null);
  const servicesSource = servicesRoot ?? configRoot;
  return {
    runtime: configRoot?.runtime,
    deployments,
    defaultDeploymentId,
    webSearch: parseWebSearch(servicesSource?.webSearch),
    gitCredentials: parseGitCredentials(servicesSource?.gitCredentials),
    hasLegacyServicesInConfig: Boolean(
      configRoot &&
        ("webSearch" in configRoot || "gitCredentials" in configRoot),
    ),
  };
};

const isDepCfg = (d: StoredDep) =>
  isSafeServiceEndpoint(d.endpoint) &&
  (readSecret(d.secret) !== undefined ||
    (() => {
      try {
        return isLoopbackHost(new URL(d.endpoint).hostname);
      } catch {
        return false;
      }
    })());
const cfgOf = (s: ConfigState) => {
  const d = s.deployments.find((x) => x.deploymentId === s.defaultDeploymentId);
  return d !== undefined && isDepCfg(d);
};
const toDto = (
  dep: StoredDep,
  defId: string | null,
  manifest?: QualifiedModelsManifest,
): V1ModelDeploymentDto => {
  const val = readSecret(dep.secret);
  const secretHint =
    val === undefined
      ? undefined
      : dep.secret?.kind === "env" && dep.secret.ref
        ? `env:${dep.secret.ref}`
        : val.length >= 12
          ? `${val.slice(0, 3)}…${val.slice(-4)}`
          : "****";
  const res = computeV1DeploymentFingerprints(
    clean({
      deploymentId: dep.deploymentId,
      protocolFamily: dep.protocolFamily,
      modelRef: dep.modelRef,
      endpoint: dep.endpoint,
      wireModelName: dep.wireModelName,
      reasoning: dep.reasoning,
    }),
  );
  return clean<V1ModelDeploymentDto>({
    deploymentId: dep.deploymentId,
    protocolFamily: dep.protocolFamily,
    modelRef: dep.modelRef,
    endpoint: dep.endpoint,
    wireModelName: dep.wireModelName,
    secretConfigured: val !== undefined,
    secretHint,
    qualificationBadge: res.ok
      ? evaluateQualificationBadge(res.binding, manifest)
      : "Experimental",
    isDefault: dep.deploymentId === defId,
    reasoning: dep.reasoning,
  });
};
const wsDto = (ws: StoredWs): V1WebSearchSettingsDto =>
  clean<V1WebSearchSettingsDto>({
    providerKind: ws.providerKind,
    endpoint: ws.endpoint,
    secretConfigured: readSecret(ws.secret) !== undefined,
    enabled: ws.enabled,
  });
const gitDto = (g: StoredGit): V1GitHttpsCredentialDto =>
  clean<V1GitHttpsCredentialDto>({
    projectId: g.projectId,
    host: g.host,
    username: g.username,
    secretConfigured: readSecret(g.secret) !== undefined,
  });
export interface ExternalServiceSettingsOptions {
  readonly configPath?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly probeConnection?: typeof probeV1DeploymentConnection;
  readonly manifest?: QualifiedModelsManifest;
  readonly firstRunProcessExecutionMode?: "Disabled" | "NativeOsSupportedOnly";
  readonly onConfiguredChange?: (configured: boolean) => void;
  readonly onDefaultDeploymentChange?: (deploymentId: string | null) => void;
  readonly onDeploymentConfigChange?: (
    defaultDeploymentId: string | null,
  ) => void;
}
interface Ctx {
  readonly configPath: string;
  readonly servicesPath: string;
  readonly legacyServicesPath?: string | undefined;
  readonly secretRoot: string;
  readonly legacySecretRoot?: string | undefined;
  readonly opts: ExternalServiceSettingsOptions;
}

const saveConfigState = (
  c: Ctx,
  next: ConfigState,
  priorCfg?: boolean,
  priorDef?: string | null,
  firstRun?: "Disabled" | "NativeOsSupportedOnly",
): void => {
  if (next.deployments.length === 0 && next.runtime !== undefined) {
    fail(
      "invalid-request",
      "Cannot delete the last model deployment while runtime configuration is active",
    );
  }
  if (
    next.hasLegacyServicesInConfig &&
    !pathExistsSync(c.servicesPath) &&
    (next.webSearch !== undefined || next.gitCredentials.length > 0)
  ) {
    writeConfigAtomically(
      c.servicesPath,
      clean({
        webSearch: next.webSearch,
        gitCredentials:
          next.gitCredentials.length > 0 ? next.gitCredentials : undefined,
      }),
    );
  }
  if (next.deployments.length === 0) {
    unlinkIfExists(c.configPath);
    if (priorCfg !== undefined && priorCfg !== false) {
      c.opts.onConfiguredChange?.(false);
    }
    if (priorDef !== undefined && priorDef !== null) {
      c.opts.onDefaultDeploymentChange?.(null);
    }
    c.opts.onDeploymentConfigChange?.(null);
    return;
  }
  const def =
    next.deployments.find((d) => d.deploymentId === next.defaultDeploymentId) ??
    next.deployments[0];
  const resolvedFirstRunMode = firstRun ?? c.opts.firstRunProcessExecutionMode;
  const runtime =
    next.runtime ??
    (resolvedFirstRunMode === "NativeOsSupportedOnly"
      ? {
          processExecutionMode: {
            version: 1,
            processExecutionMode: "NativeOsSupportedOnly" as const,
          },
        }
      : undefined);
  writeConfigAtomically(
    c.configPath,
    clean({
      runtime,
      provider: def,
      deployments: next.deployments,
      defaultDeploymentId: def?.deploymentId ?? null,
    }),
  );
  const nextCfg = def !== undefined && isDepCfg(def);
  const nextDef = def?.deploymentId ?? null;
  if (priorCfg !== undefined && priorCfg !== nextCfg)
    c.opts.onConfiguredChange?.(nextCfg);
  if (priorDef !== undefined && priorDef !== nextDef)
    c.opts.onDefaultDeploymentChange?.(nextDef);
  c.opts.onDeploymentConfigChange?.(nextDef);
};
const saveServicesState = (c: Ctx, next: ConfigState): void => {
  const hasServices =
    next.webSearch !== undefined || next.gitCredentials.length > 0;
  if (hasServices) {
    writeConfigAtomically(
      c.servicesPath,
      clean({
        webSearch: next.webSearch,
        gitCredentials:
          next.gitCredentials.length > 0 ? next.gitCredentials : undefined,
      }),
    );
    if (next.hasLegacyServicesInConfig && next.deployments.length > 0) {
      saveConfigState(c, next);
    }
    return;
  }
  if (next.hasLegacyServicesInConfig) {
    if (next.deployments.length > 0) {
      saveConfigState(c, next);
    } else {
      writeConfigAtomically(c.servicesPath, {});
      return;
    }
  }
  unlinkIfExists(c.servicesPath);
};
const upsertDep = (
  c: Ctx,
  targetId: string | undefined,
  input: V1UpsertModelDeploymentInput,
  firstRun?: "Disabled" | "NativeOsSupportedOnly",
): V1ModelDeploymentDto => {
  const s = readState(c.configPath, c.servicesPath, c.legacyServicesPath);
  const isUpd = targetId !== undefined;
  const id =
    targetId ??
    (input.deploymentId
      ? norm(input.deploymentId, "deploymentId")
      : `dep-${randomUUID()}`);
  const ex = isUpd
    ? (s.deployments.find((d) => d.deploymentId === id) ??
      fail("not-found", `deployment ${id} not found`))
    : undefined;
  if (!isUpd && s.deployments.some((d) => d.deploymentId === id))
    fail("conflict", `deployment ${id} already exists`);
  const modelRef = norm(input.modelRef, "modelRef");
  const endpoint = normUrl(input.endpoint);
  const wireModelName = normOpt(input.wireModelName, "wireModelName");
  if (
    !resolveV1DeploymentBinding(
      clean({
        deploymentId: id,
        protocolFamily: input.protocolFamily,
        modelRef,
        endpoint,
        secretRef: secretRef("arbor:validation"),
        wireModelName,
        reasoning: input.reasoning,
      }),
    ).ok
  )
    fail(
      "invalid-request",
      `modelRef ${modelRef} incompatible with ${input.protocolFamily}`,
    );
  const endpointChanged =
    isUpd &&
    ex !== undefined &&
    endpointOrigin(ex.endpoint) !== endpointOrigin(endpoint);
  if (
    endpointChanged &&
    !hasNonEmptyApiKey(input.apiKey) &&
    (ex.secret !== undefined || !isLoopbackEndpoint(endpoint))
  ) {
    fail(
      "settings/api-key-required-on-endpoint-change",
      "a fresh non-empty apiKey is required when changing the deployment endpoint",
    );
  }
  let secret = endpointChanged ? undefined : ex?.secret;
  if (input.apiKey !== undefined) {
    const ref =
      secret?.kind === "file" &&
      secret.root === c.secretRoot &&
      secret.ref &&
      !secret.ref.includes("/") &&
      !secret.ref.includes("..")
        ? secret.ref
        : `provider-${randomUUID()}.key`;
    writeSecretAtomically(
      c.secretRoot,
      ref,
      norm(input.apiKey, "apiKey", 16384),
    );
    secret = { kind: "file", root: c.secretRoot, ref };
  }
  const dep = clean<StoredDep>({
    ...(ex ?? {}),
    deploymentId: id,
    protocolFamily: input.protocolFamily,
    modelRef,
    endpoint,
    wireModelName,
    secret,
    executionPolicyOverrides: ex?.executionPolicyOverrides ?? {
      connectTimeoutMs: DEFAULT_PROBE_CONNECT_TIMEOUT_MS,
    },
    reasoning: input.reasoning,
  });
  const deps = isUpd
    ? s.deployments.map((d) => (d.deploymentId === id ? dep : d))
    : [...s.deployments, dep];
  const defId =
    input.setAsDefault === true || (!isUpd && s.defaultDeploymentId === null)
      ? id
      : s.defaultDeploymentId;
  saveConfigState(
    c,
    { ...s, deployments: deps, defaultDeploymentId: defId },
    cfgOf(s),
    s.defaultDeploymentId,
    firstRun,
  );
  if (
    ex?.secret !== undefined &&
    (ex.secret.kind !== dep.secret?.kind || ex.secret.ref !== dep.secret?.ref)
  ) {
    unlinkOwnedSecret(c.secretRoot, ex.secret, deps);
    if (c.legacySecretRoot) {
      unlinkOwnedSecret(c.legacySecretRoot, ex.secret, deps);
    }
  }
  return toDto(dep, defId, c.opts.manifest);
};

const DEFAULT_PROBE_CONNECT_TIMEOUT_MS = 45_000;

export const makeExternalServiceSettings = (
  options: ExternalServiceSettingsOptions = {},
) => {
  const configPath = resolve(options.configPath ?? defaultArborConfigPath());
  const { servicesPath, legacyServicesPath, secretRoot, legacySecretRoot } =
    resolveSiblingConfigPaths(configPath);
  const c: Ctx = {
    configPath,
    servicesPath,
    legacyServicesPath,
    secretRoot,
    legacySecretRoot,
    opts: options,
  };
  const loadState = () =>
    readState(configPath, servicesPath, legacyServicesPath);
  const unlinkSecret = (
    secret: ArborProviderSecretConfig | undefined,
    remaining: ReadonlyArray<{ readonly secret?: ArborProviderSecretConfig }>,
  ) => {
    unlinkOwnedSecret(c.secretRoot, secret, remaining);
    if (c.legacySecretRoot)
      unlinkOwnedSecret(c.legacySecretRoot, secret, remaining);
  };
  return {
    configPath,
    servicesPath,
    secretRoot: c.secretRoot,
    listModelDeployments: () => {
      const s = loadState();
      if (s.deployments.length === 0) {
        const envDep = resolveEnvDefaultDeployment();
        if (envDep !== undefined) {
          return {
            configured: true,
            defaultDeploymentId: envDep.deploymentId,
            deployments: [toDto(envDep, envDep.deploymentId, options.manifest)],
          };
        }
      }
      return {
        configured: cfgOf(s),
        defaultDeploymentId: s.defaultDeploymentId,
        deployments: s.deployments.map((d) =>
          toDto(d, s.defaultDeploymentId, options.manifest),
        ),
      };
    },
    getModelDeployment: (id: string) => {
      const s = loadState();
      const f = s.deployments.find((d) => d.deploymentId === id);
      if (f) return toDto(f, s.defaultDeploymentId, options.manifest);
      if (id === "env-default" && s.deployments.length === 0) {
        const envDep = resolveEnvDefaultDeployment();
        if (envDep !== undefined) {
          return toDto(envDep, envDep.deploymentId, options.manifest);
        }
      }
      return undefined;
    },
    createModelDeployment: (i: V1UpsertModelDeploymentInput) =>
      upsertDep(c, undefined, i),
    updateModelDeployment: (id: string, i: V1UpsertModelDeploymentInput) =>
      upsertDep(c, id, i),
    deleteModelDeployment: (id: string) => {
      const s = loadState();
      const t =
        s.deployments.find((d) => d.deploymentId === id) ??
        fail("not-found", `deployment ${id} not found`);
      const deps = s.deployments.filter((d) => d.deploymentId !== id);
      const defId =
        s.defaultDeploymentId === id
          ? (deps[0]?.deploymentId ?? null)
          : s.defaultDeploymentId;
      saveConfigState(
        c,
        { ...s, deployments: deps, defaultDeploymentId: defId },
        cfgOf(s),
        s.defaultDeploymentId,
      );
      unlinkSecret(t.secret, deps);
      return {
        deleted: true as const,
        deploymentId: id,
        defaultDeploymentId: defId,
      };
    },
    setDefaultModelDeployment: (id: string) => {
      const s = loadState();
      const t =
        s.deployments.find((d) => d.deploymentId === id) ??
        fail("not-found", `deployment ${id} not found`);
      saveConfigState(
        c,
        { ...s, defaultDeploymentId: id },
        cfgOf(s),
        s.defaultDeploymentId,
      );
      return toDto(t, id, options.manifest);
    },
    testModelDeployment: (
      id: string | undefined,
      i: V1TestModelDeploymentInput = {},
    ): Promise<V1ProbeDeploymentResult> => {
      const s = loadState();
      let saved =
        id !== undefined
          ? s.deployments.find((d) => d.deploymentId === id)
          : undefined;
      if (
        saved === undefined &&
        id === "env-default" &&
        s.deployments.length === 0
      ) {
        saved = resolveEnvDefaultDeployment();
      }
      const pf = i.protocolFamily ?? saved?.protocolFamily;
      const mr = normOpt(i.modelRef, "modelRef") ?? saved?.modelRef;
      const ep =
        i.endpoint !== undefined ? normUrl(i.endpoint) : saved?.endpoint;
      if (!pf || !mr || !ep)
        fail("not-found", `deployment ${id ?? "unknown"} not found`);
      const targetEndpoint = ep as string;
      const endpointChanged =
        saved !== undefined &&
        i.endpoint !== undefined &&
        endpointOrigin(targetEndpoint) !== endpointOrigin(saved.endpoint);
      if (
        saved !== undefined &&
        endpointChanged &&
        !hasNonEmptyApiKey(i.apiKey) &&
        (saved.secret !== undefined || !isLoopbackEndpoint(targetEndpoint))
      ) {
        fail(
          "settings/api-key-required-on-endpoint-change",
          "a fresh non-empty apiKey is required when testing a changed endpoint",
        );
      }
      const resolvedApiKey =
        i.apiKey !== undefined
          ? norm(i.apiKey, "apiKey", 16384)
          : endpointChanged
            ? undefined
            : readSecret(saved?.secret);
      return (options.probeConnection ?? probeV1DeploymentConnection)(
        clean({
          deploymentId: id ?? saved?.deploymentId ?? "draft",
          protocolFamily: pf as V1ProviderProtocolFamily,
          modelRef: mr as string,
          endpoint: ep as string,
          wireModelName:
            normOpt(i.wireModelName, "wireModelName") ?? saved?.wireModelName,
          apiKey: resolvedApiKey,
          reasoning: i.reasoning ?? saved?.reasoning,
          timeoutMs: DEFAULT_PROBE_CONNECT_TIMEOUT_MS,
          fetch: options.fetch,
          manifest: options.manifest,
        }),
      );
    },
    saveLegacyFirstRunSetup: (i: {
      readonly protocolFamily?: V1ProviderProtocolFamily;
      readonly endpoint: string;
      readonly model: string;
      readonly apiKey: string;
      readonly firstRunProcessExecutionMode?:
        | "Disabled"
        | "NativeOsSupportedOnly";
    }) => {
      const protocolFamily: V1ProviderProtocolFamily =
        i.protocolFamily ?? "openai-responses";
      const modelRef =
        protocolFamily === "anthropic-messages"
          ? "model-anthropic"
          : protocolFamily === "gemini-generate-content"
            ? "model-gemini"
            : "model-openai-responses";
      upsertDep(
        c,
        undefined,
        {
          deploymentId: `local-${randomUUID()}`,
          protocolFamily,
          modelRef,
          endpoint: i.endpoint,
          wireModelName: norm(i.model, "model"),
          ...(i.apiKey.length > 0 ? { apiKey: i.apiKey } : {}),
          setAsDefault: true,
        },
        i.firstRunProcessExecutionMode ?? options.firstRunProcessExecutionMode,
      );
    },
    getWebSearchSettings: (): V1WebSearchSettingsDto | null => {
      const ws = loadState().webSearch;
      return ws ? wsDto(ws) : null;
    },
    upsertWebSearchSettings: (
      i: V1UpsertWebSearchSettingsInput,
    ): V1WebSearchSettingsDto => {
      const s = loadState();
      const ep = i.endpoint !== undefined ? normUrl(i.endpoint) : undefined;
      if (i.providerKind === "custom-json" && i.enabled && ep === undefined)
        fail(
          "invalid-request",
          "endpoint is required for custom-json websearch",
        );
      const defaultWsEndpoint = (
        kind: StoredWs["providerKind"],
      ): string | undefined =>
        kind === "tavily"
          ? "https://api.tavily.com/search"
          : kind === "brave"
            ? "https://api.search.brave.com/res/v1/web/search"
            : undefined;
      const effectiveWsOrigin = (
        kind: StoredWs["providerKind"],
        endpoint: string | undefined,
      ): string | undefined => {
        const raw = endpoint ?? defaultWsEndpoint(kind);
        return raw !== undefined ? endpointOrigin(raw) : undefined;
      };
      const prev = s.webSearch;
      const endpointChanged =
        prev !== undefined &&
        (prev.providerKind !== i.providerKind ||
          effectiveWsOrigin(prev.providerKind, prev.endpoint) !==
            effectiveWsOrigin(i.providerKind, ep));
      if (
        prev?.secret !== undefined &&
        endpointChanged &&
        !hasNonEmptyApiKey(i.apiKey)
      ) {
        fail(
          "settings/api-key-required-on-endpoint-change",
          "a fresh non-empty apiKey is required when changing the web search endpoint",
        );
      }
      let secret = endpointChanged ? undefined : prev?.secret;
      if (i.apiKey !== undefined) {
        writeSecretAtomically(
          c.secretRoot,
          "websearch.key",
          norm(i.apiKey, "apiKey", 16384),
        );
        secret = { kind: "file", root: c.secretRoot, ref: "websearch.key" };
      }
      const ws = clean<StoredWs>({
        providerKind: i.providerKind,
        endpoint: ep,
        secret,
        enabled: i.enabled,
      });
      saveServicesState(c, { ...s, webSearch: ws });
      return wsDto(ws);
    },
    deleteWebSearchSettings: (): { readonly deleted: true } => {
      const s = loadState();
      const existingSecret = s.webSearch?.secret;
      saveServicesState(c, { ...s, webSearch: undefined });
      unlinkSecret(existingSecret, []);
      return { deleted: true as const };
    },
    listGitCredentials: (): ReadonlyArray<V1GitHttpsCredentialDto> =>
      loadState().gitCredentials.map(gitDto),
    upsertGitCredential: (
      i: V1UpsertGitHttpsCredentialInput,
    ): V1GitHttpsCredentialDto => {
      const s = loadState();
      const pid = normPid(i.projectId);
      const host = normHost(i.host);
      const username = normOpt(i.username, "username");
      let secret = s.gitCredentials.find(
        (g) => g.projectId === pid && g.host === host,
      )?.secret;
      if (i.token !== undefined) {
        const ref = `git-${pid}-${createHash("sha256").update(host).digest("hex").slice(0, 12)}.key`;
        writeSecretAtomically(c.secretRoot, ref, norm(i.token, "token", 16384));
        secret = { kind: "file", root: c.secretRoot, ref };
      }
      const next = clean<StoredGit>({ projectId: pid, host, username, secret });
      saveServicesState(c, {
        ...s,
        gitCredentials: [
          ...s.gitCredentials.filter(
            (g) => !(g.projectId === pid && g.host === host),
          ),
          next,
        ],
      });
      return gitDto(next);
    },
    deleteGitCredential: ({
      projectId,
      host,
    }: {
      readonly projectId: string;
      readonly host: string;
    }) => {
      const s = loadState();
      const pid = normPid(projectId);
      const h = normHost(host);
      const t =
        s.gitCredentials.find((g) => g.projectId === pid && g.host === h) ??
        fail("not-found", "git credential not found");
      const remaining = s.gitCredentials.filter(
        (g) => !(g.projectId === pid && g.host === h),
      );
      saveServicesState(c, { ...s, gitCredentials: remaining });
      unlinkSecret(t.secret, remaining);
      return { deleted: true as const, projectId: pid, host: h };
    },
    resolveGitCredential: (pid: string, host: string) => {
      const e = loadState().gitCredentials.find(
        (g) => g.projectId === normPid(pid) && g.host === normHost(host),
      );
      const token = readSecret(e?.secret);
      return e && token ? clean({ username: e.username, token }) : undefined;
    },
    resolveWebSearchApiKey: () => readSecret(loadState().webSearch?.secret),
    getExternalServiceDisclosure: (): V1ExternalServiceDisclosureDto => {
      const s = loadState();
      return {
        providers: s.deployments.map((d) => {
          const x = toDto(d, s.defaultDeploymentId, options.manifest);
          return {
            deploymentId: x.deploymentId,
            protocolFamily: x.protocolFamily,
            endpoint: x.endpoint,
            qualificationBadge: x.qualificationBadge,
          };
        }),
        webSearch: s.webSearch
          ? clean({
              providerKind: s.webSearch.providerKind,
              endpoint: s.webSearch.endpoint,
              enabled: s.webSearch.enabled,
            })
          : null,
        gitCredentials: s.gitCredentials.map((g) => ({
          projectId: g.projectId,
          host: g.host,
          secretConfigured: readSecret(g.secret) !== undefined,
        })),
      };
    },
  };
};
export type ExternalServiceSettings = ReturnType<
  typeof makeExternalServiceSettings
>;

import { isAbsolute } from "node:path";
import type { ProviderExecutionPolicyOverrides } from "@arbor/ports";
import {
  failSettingsError as fail,
  pathExistsSync,
  readJsonObjectOrMissing as readJsonObject,
  readSecret,
  unlinkIfExists,
  writeConfigAtomically,
} from "./external-service-secret-store.js";
import {
  computeV1DeploymentFingerprints,
  evaluateQualificationBadge,
  isLoopbackHost,
  isSafeServiceEndpoint,
  type probeV1DeploymentConnection,
  type QualifiedModelsManifest,
  type V1GitHttpsCredentialDto,
  type V1ModelDeploymentDto,
  type V1ProviderProtocolFamily,
  type V1ProviderReasoningConfig,
  type V1WebSearchSettingsDto,
  v1ProtocolFamilyFromModelRef,
  validateV1ProtocolFamily,
} from "./provider-adapters-v1.js";
import type { ArborProviderSecretConfig } from "./provider-config.js";

export type StoredDep = Omit<
  V1ModelDeploymentDto,
  "secretConfigured" | "secretHint" | "qualificationBadge" | "isDefault"
> & {
  readonly secret?: ArborProviderSecretConfig;
  readonly executionPolicyOverrides?: ProviderExecutionPolicyOverrides;
  readonly extraHeaders?: ReadonlyArray<Record<string, string>>;
};

export type StoredWs = Omit<V1WebSearchSettingsDto, "secretConfigured"> & {
  readonly secret?: ArborProviderSecretConfig;
};

export type StoredGit = Omit<V1GitHttpsCredentialDto, "secretConfigured"> & {
  readonly secret?: ArborProviderSecretConfig;
};

export interface QuarantinedLegacyDep {
  readonly deploymentId: string;
  readonly protocolFamily: string;
  readonly reason: string;
  readonly secret?: ArborProviderSecretConfig;
  readonly raw: Record<string, unknown>;
}

export interface ConfigState {
  readonly runtime: unknown;
  readonly deployments: ReadonlyArray<StoredDep>;
  readonly quarantinedDeployments: ReadonlyArray<QuarantinedLegacyDep>;
  readonly activeLegacyDeploymentError?: string | undefined;
  readonly defaultDeploymentId: string | null;
  readonly webSearch: StoredWs | undefined;
  readonly gitCredentials: ReadonlyArray<StoredGit>;
  readonly hasLegacyServicesInConfig: boolean;
}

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

export interface ExternalServiceCtx {
  readonly configPath: string;
  readonly servicesPath: string;
  readonly legacyServicesPath?: string | undefined;
  readonly secretRoot: string;
  readonly legacySecretRoot?: string | undefined;
  readonly opts: ExternalServiceSettingsOptions;
}

export const clean = <T extends object>(
  o: {
    [K in keyof T]?: T[K] | undefined;
  },
): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export const rec = (v: unknown) =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

export const str = (r: Record<string, unknown>, k: string) =>
  typeof r[k] === "string" && r[k] ? (r[k] as string) : undefined;

export const normUrl = (raw: string) =>
  isSafeServiceEndpoint(raw.trim())
    ? raw.trim().replace(/\/+$/u, "")
    : fail("invalid-request", "invalid endpoint");

export const endpointOrigin = (raw: string): string => {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
};

export const hasNonEmptyApiKey = (
  apiKey: string | undefined,
): apiKey is string => typeof apiKey === "string" && apiKey.trim().length > 0;

export const isLoopbackEndpoint = (raw: string): boolean => {
  try {
    return isLoopbackHost(new URL(raw).hostname);
  } catch {
    return false;
  }
};

export const norm = (raw: string, label: string, max = 200) => {
  const t = raw.trim();
  return t && t.length <= max && !/[\r\n\0]/u.test(t)
    ? t
    : fail("invalid-request", `invalid ${label}`);
};

export const normOpt = (v: string | undefined, label: string, max = 200) =>
  v === undefined ? undefined : norm(v, label, max);

export const normHost = (raw: string) => {
  const h = raw.trim().toLowerCase();
  return h && h.length <= 253 && !/[/\\?#@\s]/u.test(h) && !h.includes("..")
    ? h
    : fail("invalid-request", "invalid git host");
};

export const normPid = (raw: string) =>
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

type ParsedDepEntry =
  | { readonly kind: "valid"; readonly dep: StoredDep }
  | { readonly kind: "quarantined"; readonly legacy: QuarantinedLegacyDep };

const parseDepEntry = (raw: unknown): ParsedDepEntry | undefined => {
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
  if (pfCheck && !pfCheck.ok) {
    return {
      kind: "quarantined",
      legacy: clean<QuarantinedLegacyDep>({
        deploymentId: id,
        protocolFamily: pfRaw as string,
        reason: pfCheck.reason,
        secret: parseSecret(r.secret),
        raw: r,
      }),
    };
  }
  const pf: V1ProviderProtocolFamily = pfCheck?.ok
    ? pfCheck.protocolFamily
    : (v1ProtocolFamilyFromModelRef(mr) ?? "openai-responses");
  return {
    kind: "valid",
    dep: clean<StoredDep>({
      deploymentId: id,
      label: str(r, "label"),
      protocolFamily: pf,
      modelRef: mr,
      endpoint: ep,
      wireModelName: str(r, "wireModelName"),
      lastCheckStatus:
        r.lastCheckStatus === "ok" ||
        r.lastCheckStatus === "failed" ||
        r.lastCheckStatus === "untested"
          ? r.lastCheckStatus
          : undefined,
      secret: parseSecret(r.secret),
      executionPolicyOverrides: rec(r.executionPolicyOverrides) as
        | ProviderExecutionPolicyOverrides
        | undefined,
      extraHeaders: Array.isArray(r.extraHeaders)
        ? (r.extraHeaders as ReadonlyArray<Record<string, string>>)
        : undefined,
      reasoning: rec(r.reasoning) as V1ProviderReasoningConfig | undefined,
    }),
  };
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

const readServicesRoot = (
  configPath: string,
  servicesPath: string,
  legacyServicesPath?: string,
): Record<string, unknown> | undefined => {
  const servicesRoot =
    readJsonObject(servicesPath, "services") ??
    (legacyServicesPath
      ? readJsonObject(legacyServicesPath, "services")
      : undefined);
  return servicesRoot ?? readJsonObject(configPath, "config");
};

export const readWebSearchState = (
  configPath: string,
  servicesPath: string,
  legacyServicesPath?: string,
): StoredWs | undefined =>
  parseWebSearch(
    readServicesRoot(configPath, servicesPath, legacyServicesPath)?.webSearch,
  );

export const readGitCredentialsState = (
  configPath: string,
  servicesPath: string,
  legacyServicesPath?: string,
): ReadonlyArray<StoredGit> =>
  parseGitCredentials(
    readServicesRoot(configPath, servicesPath, legacyServicesPath)
      ?.gitCredentials,
  );

export const readState = (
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
  const rawEntries = Array.isArray(configRoot?.deployments)
    ? configRoot.deployments
        .map(parseDepEntry)
        .filter((d): d is ParsedDepEntry => d !== undefined)
    : [];
  const legacyProvider = parseDepEntry(configRoot?.provider);
  const allEntries =
    rawEntries.length > 0
      ? rawEntries
      : legacyProvider !== undefined
        ? [legacyProvider]
        : [];
  const deployments: StoredDep[] = [];
  const quarantinedDeployments: QuarantinedLegacyDep[] = [];
  for (const entry of allEntries) {
    if (entry.kind === "valid") {
      deployments.push(entry.dep);
    } else {
      quarantinedDeployments.push(entry.legacy);
    }
  }
  const legacyProviderId =
    legacyProvider?.kind === "valid"
      ? legacyProvider.dep.deploymentId
      : legacyProvider?.legacy.deploymentId;
  const rawDef = configRoot
    ? (str(configRoot, "defaultDeploymentId") ?? legacyProviderId)
    : undefined;
  const quarantinedDefault =
    rawDef !== undefined
      ? quarantinedDeployments.find((q) => q.deploymentId === rawDef)
      : undefined;
  const activeLegacyDeploymentError =
    quarantinedDefault?.reason ??
    (deployments.length === 0 ? quarantinedDeployments[0]?.reason : undefined);
  const defaultDeploymentId = deployments.some((d) => d.deploymentId === rawDef)
    ? (rawDef ?? null)
    : (deployments[0]?.deploymentId ?? null);
  const servicesSource = servicesRoot ?? configRoot;
  return {
    runtime: configRoot?.runtime,
    deployments,
    quarantinedDeployments,
    activeLegacyDeploymentError,
    defaultDeploymentId,
    webSearch: parseWebSearch(servicesSource?.webSearch),
    gitCredentials: parseGitCredentials(servicesSource?.gitCredentials),
    hasLegacyServicesInConfig: Boolean(
      configRoot &&
        ("webSearch" in configRoot || "gitCredentials" in configRoot),
    ),
  };
};

export const isDepCfg = (d: StoredDep) =>
  isSafeServiceEndpoint(d.endpoint) &&
  (readSecret(d.secret) !== undefined ||
    (() => {
      try {
        return isLoopbackHost(new URL(d.endpoint).hostname);
      } catch {
        return false;
      }
    })());

export const cfgOf = (s: ConfigState) => {
  const d = s.deployments.find((x) => x.deploymentId === s.defaultDeploymentId);
  return d !== undefined && isDepCfg(d);
};

export const toDto = (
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
    label: dep.label ?? null,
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
    lastCheckStatus: dep.lastCheckStatus ?? "untested",
    reasoning: dep.reasoning,
  });
};

export const wsDto = (ws: StoredWs): V1WebSearchSettingsDto =>
  clean<V1WebSearchSettingsDto>({
    providerKind: ws.providerKind,
    endpoint: ws.endpoint,
    secretConfigured: readSecret(ws.secret) !== undefined,
    enabled: ws.enabled,
  });

export const gitDto = (g: StoredGit): V1GitHttpsCredentialDto =>
  clean<V1GitHttpsCredentialDto>({
    projectId: g.projectId,
    host: g.host,
    username: g.username,
    secretConfigured: readSecret(g.secret) !== undefined,
  });

export const saveConfigState = (
  c: ExternalServiceCtx,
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
      deployments: [
        ...next.deployments,
        ...next.quarantinedDeployments.map((q) => q.raw),
      ],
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

export const saveServicesState = (
  c: ExternalServiceCtx,
  next: ConfigState,
): void => {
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

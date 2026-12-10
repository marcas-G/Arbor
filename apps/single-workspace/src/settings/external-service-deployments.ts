import { randomUUID } from "node:crypto";
import { secretRef } from "@arbor/ports";
import { resolveEnvDefaultDeployment } from "./external-service-env-default.js";
import {
  failSettingsError as fail,
  readSecret,
  unlinkOwnedSecret,
  writeSecretAtomically,
} from "./external-service-secret-store.js";
import {
  cfgOf,
  clean,
  type ExternalServiceCtx,
  endpointOrigin,
  hasNonEmptyApiKey,
  isLoopbackEndpoint,
  norm,
  normOpt,
  normUrl,
  readState,
  type StoredDep,
  type StoredWs,
  saveConfigState,
  saveServicesState,
  toDto,
  wsDto,
} from "./external-service-state.js";
import {
  probeV1DeploymentConnection,
  resolveV1DeploymentBinding,
  type V1ModelDeploymentDto,
  type V1ProbeDeploymentResult,
  type V1ProviderProtocolFamily,
  type V1TestModelDeploymentInput,
  type V1UpsertModelDeploymentInput,
  type V1UpsertWebSearchSettingsInput,
  type V1WebSearchSettingsDto,
  validateV1ProtocolFamily,
} from "./provider-adapters-v1.js";
import type { ArborProviderSecretConfig } from "./provider-config.js";

const DEFAULT_PROBE_CONNECT_TIMEOUT_MS = 45_000;

export const upsertDep = (
  c: ExternalServiceCtx,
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
  const pfCheck = validateV1ProtocolFamily(input.protocolFamily);
  if (!pfCheck.ok) fail("invalid-request", pfCheck.reason);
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
  const label =
    input.label === null
      ? undefined
      : input.label !== undefined
        ? normOpt(
            input.label.trim() === "" ? undefined : input.label,
            "label",
            120,
          )
        : ex?.label;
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
  const connectionInputsChanged =
    ex === undefined ||
    endpointChanged ||
    ex.endpoint !== endpoint ||
    ex.protocolFamily !== input.protocolFamily ||
    ex.modelRef !== modelRef ||
    ex.wireModelName !== wireModelName ||
    input.apiKey !== undefined;
  const dep = clean<StoredDep>({
    ...(ex ?? {}),
    deploymentId: id,
    label,
    protocolFamily: input.protocolFamily,
    modelRef,
    endpoint,
    wireModelName,
    secret,
    lastCheckStatus: connectionInputsChanged ? "untested" : ex?.lastCheckStatus,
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

export const testDep = (
  c: ExternalServiceCtx,
  id: string | undefined,
  i: V1TestModelDeploymentInput = {},
): Promise<V1ProbeDeploymentResult> => {
  const s = readState(c.configPath, c.servicesPath, c.legacyServicesPath);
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
  const ep = i.endpoint !== undefined ? normUrl(i.endpoint) : saved?.endpoint;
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
  const testedSavedInPlace =
    id !== undefined &&
    saved !== undefined &&
    id !== "env-default" &&
    i.protocolFamily === undefined &&
    i.modelRef === undefined &&
    i.endpoint === undefined &&
    i.wireModelName === undefined &&
    i.apiKey === undefined &&
    i.reasoning === undefined;
  return (c.opts.probeConnection ?? probeV1DeploymentConnection)(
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
      fetch: c.opts.fetch,
      manifest: c.opts.manifest,
    }),
  ).then((probe) => {
    if (testedSavedInPlace) {
      const latest = readState(
        c.configPath,
        c.servicesPath,
        c.legacyServicesPath,
      );
      if (latest.deployments.some((d) => d.deploymentId === id)) {
        const nextStatus: "ok" | "failed" = probe.ok ? "ok" : "failed";
        saveConfigState(c, {
          ...latest,
          deployments: latest.deployments.map((d) =>
            d.deploymentId === id ? { ...d, lastCheckStatus: nextStatus } : d,
          ),
        });
      }
    }
    return probe;
  });
};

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

export const upsertWebSearch = (
  c: ExternalServiceCtx,
  i: V1UpsertWebSearchSettingsInput,
): V1WebSearchSettingsDto => {
  const s = readState(c.configPath, c.servicesPath, c.legacyServicesPath);
  const ep = i.endpoint !== undefined ? normUrl(i.endpoint) : undefined;
  if (i.providerKind === "custom-json" && i.enabled && ep === undefined)
    fail("invalid-request", "endpoint is required for custom-json websearch");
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
  let secret: ArborProviderSecretConfig | undefined = endpointChanged
    ? undefined
    : prev?.secret;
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
};

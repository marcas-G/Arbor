import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  testDep,
  upsertDep,
  upsertWebSearch,
} from "./external-service-deployments.js";
import { resolveEnvDefaultDeployment } from "./external-service-env-default.js";
import {
  ExternalServiceSettingsError,
  type ExternalServiceSettingsErrorCode,
  failSettingsError as fail,
  readSecret,
  resolveSiblingConfigPaths,
  unlinkOwnedSecret,
  writeConfigAtomically,
  writeSecretAtomically,
} from "./external-service-secret-store.js";
import {
  cfgOf,
  clean,
  type ExternalServiceCtx,
  type ExternalServiceSettingsOptions,
  gitDto,
  norm,
  normHost,
  normOpt,
  normPid,
  readGitCredentialsState,
  readState,
  readWebSearchState,
  type StoredGit,
  saveConfigState,
  saveServicesState,
  toDto,
  wsDto,
} from "./external-service-state.js";
import type {
  V1ExternalServiceDisclosureDto,
  V1GitHttpsCredentialDto,
  V1ModelDeploymentDto,
  V1ProbeDeploymentResult,
  V1ProviderProtocolFamily,
  V1TestModelDeploymentInput,
  V1UpsertGitHttpsCredentialInput,
  V1UpsertModelDeploymentInput,
  V1UpsertWebSearchSettingsInput,
  V1WebSearchSettingsDto,
  WebSearchProviderKind,
} from "./provider-adapters-v1.js";
import {
  type ArborProviderSecretConfig,
  defaultArborConfigPath,
} from "./provider-config.js";

export type {
  ExternalServiceSettingsOptions,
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

export const makeExternalServiceSettings = (
  options: ExternalServiceSettingsOptions = {},
) => {
  const configPath = resolve(options.configPath ?? defaultArborConfigPath());
  const { servicesPath, legacyServicesPath, secretRoot, legacySecretRoot } =
    resolveSiblingConfigPaths(configPath);
  const c: ExternalServiceCtx = {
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
      if (s.activeLegacyDeploymentError !== undefined) {
        fail("invalid-request", s.activeLegacyDeploymentError);
      }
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
      const quarantined = s.quarantinedDeployments.find(
        (d) => d.deploymentId === id,
      );
      if (quarantined !== undefined) {
        const remainingQuarantined = s.quarantinedDeployments.filter(
          (d) => d.deploymentId !== id,
        );
        saveConfigState(
          c,
          { ...s, quarantinedDeployments: remainingQuarantined },
          cfgOf(s),
          s.defaultDeploymentId,
        );
        unlinkSecret(quarantined.secret, [
          ...s.deployments,
          ...remainingQuarantined,
        ]);
        return {
          deleted: true as const,
          deploymentId: id,
          defaultDeploymentId: s.defaultDeploymentId,
        };
      }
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
      unlinkSecret(t.secret, [...deps, ...s.quarantinedDeployments]);
      return {
        deleted: true as const,
        deploymentId: id,
        defaultDeploymentId: defId,
      };
    },
    setDefaultModelDeployment: (id: string) => {
      const s = loadState();
      const quarantined = s.quarantinedDeployments.find(
        (d) => d.deploymentId === id,
      );
      if (quarantined !== undefined) {
        fail("invalid-request", quarantined.reason);
      }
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
    ): Promise<V1ProbeDeploymentResult> => testDep(c, id, i),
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
      const ws = readWebSearchState(
        configPath,
        servicesPath,
        legacyServicesPath,
      );
      return ws ? wsDto(ws) : null;
    },
    upsertWebSearchSettings: (
      i: V1UpsertWebSearchSettingsInput,
    ): V1WebSearchSettingsDto => upsertWebSearch(c, i),
    deleteWebSearchSettings: (): { readonly deleted: true } => {
      const s = loadState();
      const existingSecret = s.webSearch?.secret;
      saveServicesState(c, { ...s, webSearch: undefined });
      unlinkSecret(existingSecret, []);
      return { deleted: true as const };
    },
    listGitCredentials: (): ReadonlyArray<V1GitHttpsCredentialDto> =>
      readGitCredentialsState(configPath, servicesPath, legacyServicesPath).map(
        gitDto,
      ),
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
      const e = readGitCredentialsState(
        configPath,
        servicesPath,
        legacyServicesPath,
      ).find((g) => g.projectId === normPid(pid) && g.host === normHost(host));
      const token = readSecret(e?.secret);
      return e && token ? clean({ username: e.username, token }) : undefined;
    },
    resolveWebSearchApiKey: () =>
      readSecret(
        readWebSearchState(configPath, servicesPath, legacyServicesPath)
          ?.secret,
      ),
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

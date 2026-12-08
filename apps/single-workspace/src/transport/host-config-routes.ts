import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Principal } from "@arbor/domain";
import { Effect } from "effect";
import {
  ExternalServiceSettingsError,
  makeExternalServiceSettings,
  type V1ModelDeploymentDto,
  type WebSearchProviderKind,
} from "../settings/external-service-settings.js";
import type { V1ProviderProtocolFamily } from "../settings/provider-adapters-v1.js";
import {
  defaultArborConfigPath,
  findArborConfigFile,
} from "../settings/provider-config.js";
import { LOCAL_PRINCIPAL } from "./auth.js";
import { applyLegacyDeprecationHeaders } from "./http-standards.js";
import {
  bearerToken,
  isLoopbackListenerHost,
  readStrictJsonBody,
  sendJson,
  type V1TransportConfig,
} from "./v1-transport-common.js";

type FrontendProtocol =
  | "openai-responses"
  | "anthropic-messages"
  | "google-gemini";

const TO_BACKEND: Readonly<Record<FrontendProtocol, V1ProviderProtocolFamily>> =
  {
    "openai-responses": "openai-responses",
    "anthropic-messages": "anthropic-messages",
    "google-gemini": "gemini-generate-content",
  };
const TO_FRONTEND: Readonly<
  Record<V1ProviderProtocolFamily, FrontendProtocol>
> = {
  "openai-responses": "openai-responses",
  "anthropic-messages": "anthropic-messages",
  "gemini-generate-content": "google-gemini",
};
const MODEL_REF: Readonly<Record<V1ProviderProtocolFamily, string>> = {
  "openai-responses": "model-openai-responses",
  "anthropic-messages": "model-anthropic",
  "gemini-generate-content": "model-gemini",
};
const DEFAULT_ENDPOINT: Readonly<Record<V1ProviderProtocolFamily, string>> = {
  "openai-responses": "https://api.openai.com/v1",
  "anthropic-messages": "https://api.anthropic.com",
  "gemini-generate-content": "https://generativelanguage.googleapis.com/v1beta",
};

export const isHostConfigPath = (path: string): boolean =>
  path === "/host-config/models" ||
  path === "/host-config/websearch" ||
  path === "/host-config/external-services";

const resolveConfigPath = (cfg: V1TransportConfig): string => {
  if (cfg.modelSetup?.configPath !== undefined) {
    return resolve(cfg.modelSetup.configPath);
  }
  const loaded = findArborConfigFile(cfg.databaseFile);
  if (loaded?.ok === true) return loaded.path;
  return defaultArborConfigPath(cfg.databaseFile);
};

const openSettings = (cfg: V1TransportConfig) =>
  cfg.externalServiceSettings ??
  makeExternalServiceSettings({ configPath: resolveConfigPath(cfg) });

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

const trimStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

const authLocalRead = async (
  req: IncomingMessage,
  res: ServerResponse,
  cfg: V1TransportConfig,
): Promise<boolean> => {
  if (!cfg.authenticatorConfigured && !isLoopbackListenerHost(cfg.host)) {
    sendJson(res, 503, { ok: false, code: "local-configuration-required" });
    return false;
  }
  if (!cfg.authenticatorConfigured) return true;
  const token = bearerToken(req.headers.authorization);
  const principal: Principal | null =
    cfg.authenticator === undefined
      ? null
      : await Effect.runPromise(
          cfg.authenticator.authenticate(token === null ? null : { token }),
        ).catch(() => null);
  if (principal === null) {
    sendJson(res, 401, { ok: false, code: "host-config/unauthenticated" });
    return false;
  }
  if (String(principal) !== LOCAL_PRINCIPAL) {
    sendJson(res, 403, { ok: false, code: "local-configuration-required" });
    return false;
  }
  return true;
};

const requireLocalPost = (
  req: IncomingMessage,
  res: ServerResponse,
  cfg: V1TransportConfig,
): boolean => {
  if (
    (!cfg.authenticatorConfigured && !isLoopbackListenerHost(cfg.host)) ||
    !req.headers["content-type"]?.startsWith("application/json")
  ) {
    sendJson(res, 403, { ok: false, code: "local-configuration-required" });
    return false;
  }
  return true;
};

const mapDep = (d: V1ModelDeploymentDto) => ({
  deploymentId: d.deploymentId,
  label: d.label ?? null,
  protocol: TO_FRONTEND[d.protocolFamily],
  endpoint: d.endpoint.trim() || DEFAULT_ENDPOINT[d.protocolFamily],
  model: d.wireModelName ?? d.modelRef,
  isDefault: d.isDefault,
  qualification: d.qualificationBadge,
  hasConfiguredKey: d.secretConfigured,
  lastCheckStatus: d.lastCheckStatus ?? ("untested" as const),
});

const handleModelsPost = async (
  req: IncomingMessage,
  res: ServerResponse,
  cfg: V1TransportConfig,
): Promise<void> => {
  const read = await readStrictJsonBody(req, res, 65536, {
    requireObject: true,
  });
  if (!read.ok) return;
  const body = asRecord(read.body);
  const action = body?.action;
  if (typeof action !== "string") {
    sendJson(res, 400, { ok: false, code: "model-setup/invalid-input" });
    return;
  }
  const settings = openSettings(cfg);
  const hotReloadWired = cfg.externalServiceSettings !== undefined;
  const scheduleRestart = (): void => {
    if (!hotReloadWired && cfg.modelSetup !== undefined) {
      res.once("finish", () => cfg.modelSetup?.requestRestart());
    }
  };
  try {
    if (action === "upsert") {
      const pf =
        typeof body?.protocol === "string" && body.protocol in TO_BACKEND
          ? TO_BACKEND[body.protocol as FrontendProtocol]
          : null;
      const endpoint = trimStr(body?.endpoint);
      const model = trimStr(body?.model);
      const label =
        body?.label === null
          ? null
          : typeof body?.label === "string"
            ? body.label.trim()
            : undefined;
      const apiKey = trimStr(body?.apiKey) || undefined;
      const depId = trimStr(body?.deploymentId) || undefined;
      const setAsDefault = body?.setAsDefault === true;
      if (pf === null || endpoint === "" || model === "") {
        sendJson(res, 400, { ok: false, code: "model-setup/invalid-input" });
        return;
      }
      const prevDef = settings.listModelDeployments().defaultDeploymentId;
      const input = {
        protocolFamily: pf,
        modelRef: MODEL_REF[pf],
        endpoint,
        wireModelName: model,
        ...(label !== undefined ? { label } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
        setAsDefault,
      };
      const saved =
        depId === undefined
          ? settings.createModelDeployment(input)
          : settings.updateModelDeployment(depId, input);
      if (setAsDefault || saved.deploymentId === prevDef) scheduleRestart();
      sendJson(res, 200, { ok: true, hotSwitched: true });
      return;
    }
    const depId = trimStr(body?.deploymentId);
    if (depId === "") {
      sendJson(res, 400, { ok: false, code: "model-setup/invalid-input" });
      return;
    }
    if (action === "set-default") {
      settings.setDefaultModelDeployment(depId);
      scheduleRestart();
      sendJson(res, 200, { ok: true, hotSwitched: true });
      return;
    }
    if (action === "delete") {
      settings.deleteModelDeployment(depId);
      sendJson(res, 200, { ok: true, hotSwitched: true });
      return;
    }
    if (action === "check") {
      const probe = await settings.testModelDeployment(depId);
      sendJson(
        res,
        probe.ok ? 200 : 400,
        probe.ok
          ? { ok: true, hotSwitched: false }
          : {
              ok: false,
              code: `model-setup/${probe.problemCode ?? "connection-failed"}`,
            },
      );
      return;
    }
    sendJson(res, 400, { ok: false, code: "model-setup/invalid-input" });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code ===
        "settings/api-key-required-on-endpoint-change"
    ) {
      sendJson(res, 400, {
        ok: false,
        code: "settings/api-key-required-on-endpoint-change",
      });
      return;
    }
    const code =
      error instanceof ExternalServiceSettingsError
        ? error.code === "invalid-request"
          ? "model-setup/invalid-input"
          : `host-config/${error.code}`
        : "host-config/mutation-failed";
    sendJson(res, 400, { ok: false, code });
  }
};

const handleWebsearchPost = async (
  req: IncomingMessage,
  res: ServerResponse,
  cfg: V1TransportConfig,
): Promise<void> => {
  const read = await readStrictJsonBody(req, res, 65536, {
    requireObject: true,
  });
  if (!read.ok) return;
  const body = asRecord(read.body);
  const settings = openSettings(cfg);
  try {
    if (body?.action === "save") {
      const providerKind: WebSearchProviderKind | null =
        body.provider === "tavily"
          ? "tavily"
          : body.provider === "brave"
            ? "brave"
            : body.provider === "custom"
              ? "custom-json"
              : null;
      const apiKey = trimStr(body.apiKey);
      const endpoint = trimStr(body.endpoint) || undefined;
      if (providerKind === null || apiKey === "") {
        sendJson(res, 400, { ok: false, code: "host-config/invalid-input" });
        return;
      }
      settings.upsertWebSearchSettings({
        providerKind,
        ...(endpoint !== undefined ? { endpoint } : {}),
        apiKey,
        enabled: true,
      });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (body?.action === "clear") {
      const prev = settings.getWebSearchSettings();
      settings.upsertWebSearchSettings({
        providerKind: prev?.providerKind ?? "tavily",
        ...(prev?.endpoint !== undefined ? { endpoint: prev.endpoint } : {}),
        enabled: false,
      });
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 400, { ok: false, code: "host-config/invalid-input" });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code ===
        "settings/api-key-required-on-endpoint-change"
    ) {
      sendJson(res, 400, {
        ok: false,
        code: "settings/api-key-required-on-endpoint-change",
      });
      return;
    }
    const code =
      error instanceof ExternalServiceSettingsError
        ? `host-config/${error.code}`
        : "host-config/websearch-mutation-failed";
    sendJson(res, 400, { ok: false, code });
  }
};

export const handleHostConfigRequest = async (
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  cfg: V1TransportConfig,
): Promise<void> => {
  applyLegacyDeprecationHeaders(res, path);
  if (!(await authLocalRead(req, res, cfg))) return;
  if (method === "GET" || method === "HEAD") {
    switch (path) {
      case "/host-config/models": {
        const listed = openSettings(cfg).listModelDeployments();
        sendJson(res, 200, {
          ok: true,
          body: {
            activeDeploymentId: listed.defaultDeploymentId,
            deployments: listed.deployments.map(mapDep),
          },
        });
        return;
      }
      case "/host-config/websearch": {
        const ws = openSettings(cfg).getWebSearchSettings();
        sendJson(res, 200, {
          ok: true,
          body: {
            configured: Boolean(ws?.enabled && ws.secretConfigured),
            provider:
              ws === null || !ws.enabled
                ? null
                : ws.providerKind === "custom-json"
                  ? "custom"
                  : ws.providerKind,
            endpoint: ws?.enabled ? (ws.endpoint ?? null) : null,
          },
        });
        return;
      }
      case "/host-config/external-services": {
        const gitHttpsDomains = Array.from(
          new Set(
            openSettings(cfg)
              .getExternalServiceDisclosure()
              .gitCredentials.map((g) => g.host),
          ),
        );
        sendJson(res, 200, { ok: true, body: { gitHttpsDomains } });
        return;
      }
      default:
        sendJson(res, 404, { ok: false, code: "host-config/not-found" });
        return;
    }
  }
  if (method === "POST") {
    if (path === "/host-config/external-services") {
      sendJson(
        res,
        405,
        { ok: false, code: "host-config/method-not-allowed" },
        { allow: "GET" },
      );
      return;
    }
    if (!requireLocalPost(req, res, cfg)) return;
    switch (path) {
      case "/host-config/models":
        await handleModelsPost(req, res, cfg);
        return;
      case "/host-config/websearch":
        await handleWebsearchPost(req, res, cfg);
        return;
      default:
        sendJson(res, 404, { ok: false, code: "host-config/not-found" });
        return;
    }
  }
  sendJson(
    res,
    405,
    { ok: false, code: "host-config/method-not-allowed" },
    {
      allow: path === "/host-config/external-services" ? "GET" : "GET, POST",
    },
  );
};

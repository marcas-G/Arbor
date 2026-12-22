import type { Socket } from "node:net";
import {
  evaluateControlledNetworkDomain,
  type NetworkPolicyV1,
} from "@arbor/domain";
import type { SandboxProcessPortService } from "@arbor/ports";
import {
  type BrowserConsoleLogEntry,
  type BrowserNetworkErrorEntry,
  validateBrowserTargetUrl,
} from "@arbor/tool-runtime";
import type { WebSocket } from "ws";
import {
  type BrowserProcessExecutionMode,
  type BrowserSandboxBrokerRegistry,
  type DiscoveredBrowser,
  launchManagedBrowserProcess,
} from "./headless-browser-launch.js";
import type { UpstreamProxySettings } from "./network-egress.js";
import { isLoopbackHost } from "./v1-mcp-ssrf.js";

const MAX_CAPTURED_LOGS = 100;
const MAX_TRACKED_REQUESTS = 500;

interface PendingCdpCommand {
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface ActiveBrowserSession {
  readonly profileDir: string;
  readonly ws: WebSocket;
  readonly sessionId: string;
  readonly sandboxed: boolean;
  readonly sendCdp: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  readonly consoleLogs: BrowserConsoleLogEntry[];
  readonly networkErrors: BrowserNetworkErrorEntry[];
  readonly setAllowedPreviewPorts: (ports: ReadonlySet<number>) => void;
  readonly consumeBlockedDocumentReason: () => string | null;
  readonly resetBlockedDocumentReason: () => void;
  readonly close: () => Promise<void>;
  lastUsedAt: number;
  closed: boolean;
}

export interface HeadlessBrowserCdpDriverOptions {
  readonly validatePublicUrl?: (url: string) => Promise<boolean>;
  readonly processExecutionMode?: BrowserProcessExecutionMode;
  readonly allowTrustedLocalForFunctionalTests?: boolean;
  readonly resolveSandboxProcessPort?: () =>
    | Promise<SandboxProcessPortService | undefined>
    | SandboxProcessPortService
    | undefined;
  readonly browserBrokerRegistry?: BrowserSandboxBrokerRegistry;
  readonly resolveAllowedPreviewPorts?: (
    workspaceId: string,
  ) => ReadonlySet<number>;
  readonly resolveWorkspaceNetworkPolicy?: (
    workspaceId: string,
  ) => Promise<NetworkPolicyV1> | NetworkPolicyV1;
  readonly authorizeWorkspaceDomain?: (input: {
    readonly workspaceId: string;
    readonly hostname: string;
    readonly port: number;
    readonly networkPolicy: NetworkPolicyV1;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
  >;
  readonly resolveHost?: (
    hostname: string,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<string>>;
  readonly connect?: (options: {
    readonly host: string;
    readonly port: number;
    readonly family: 4 | 6;
  }) => Socket;
  readonly upstreamProxy?: UpstreamProxySettings | null;
}

const DEFAULT_ENABLED_NETWORK_POLICY: NetworkPolicyV1 = {
  version: 1,
  mode: "Enabled",
  destinations: [],
};

/**
 * Validates any intercepted CDP Fetch request URL BEFORE Chromium transmits a
 * single packet. Covers main documents, 3xx redirects, subresources (img,
 * script, iframe, fetch, XHR), and WebSockets.
 */
export const validateCdpInterceptedRequestUrl = async (input: {
  readonly rawUrl: string;
  readonly resourceType?: string;
  readonly allowedPreviewPorts: ReadonlySet<number>;
  readonly networkPolicy: NetworkPolicyV1;
  readonly validatePublicUrl?: (url: string) => Promise<boolean>;
  readonly authorizeDomain?: (target: {
    readonly hostname: string;
    readonly port: number;
    readonly networkPolicy: NetworkPolicyV1;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
  >;
}): Promise<
  { readonly ok: true } | { readonly ok: false; readonly reason: string }
> => {
  const trimmed = input.rawUrl.trim();
  if (trimmed === "about:blank" || trimmed === "about:srcdoc") {
    return { ok: true };
  }
  const lower = trimmed.toLowerCase();
  if (
    (lower.startsWith("data:") || lower.startsWith("blob:")) &&
    input.resourceType !== "Document"
  ) {
    return { ok: true };
  }

  let normalizedForPolicy = trimmed;
  if (lower.startsWith("ws://")) {
    normalizedForPolicy = `http://${trimmed.slice("ws://".length)}`;
  } else if (lower.startsWith("wss://")) {
    normalizedForPolicy = `https://${trimmed.slice("wss://".length)}`;
  }

  const baseCheck = await validateBrowserTargetUrl(
    normalizedForPolicy,
    input.allowedPreviewPorts,
    input.validatePublicUrl,
  );
  if (!baseCheck.ok) {
    return { ok: false, reason: baseCheck.reason };
  }

  let parsed: URL;
  try {
    parsed = new URL(baseCheck.normalizedUrl);
  } catch {
    return { ok: false, reason: "Malformed target URL" };
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (isLoopbackHost(bareHost)) {
    return { ok: true };
  }

  if (input.networkPolicy.mode === "Disabled") {
    return {
      ok: false,
      reason:
        "External browser network access is disabled by workspace NetworkPolicy",
    };
  }
  if (input.networkPolicy.mode === "Restricted") {
    const port =
      parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 443;
    if (input.authorizeDomain !== undefined) {
      const decision = await input
        .authorizeDomain({
          hostname: bareHost,
          port,
          networkPolicy: input.networkPolicy,
          signal: AbortSignal.timeout(15_000),
        })
        .catch(() => ({
          allowed: false as const,
          reason: `Origin ${parsed.origin} is not permitted by workspace Restricted NetworkPolicy`,
        }));
      if (!decision.allowed) {
        return { ok: false, reason: decision.reason };
      }
    } else if (
      evaluateControlledNetworkDomain({
        hostname: bareHost,
        networkMode: "Restricted",
        ledgerDestinations: input.networkPolicy.destinations,
        rememberedDomains: [],
        permissionMode: "Ask",
        isVerificationCopy: true,
      })._tag !== "Allow"
    ) {
      return {
        ok: false,
        reason: `Origin ${parsed.origin} is not permitted by workspace Restricted NetworkPolicy`,
      };
    }
  }
  return { ok: true };
};

export const launchBrowserSession = async (
  workspaceId: string,
  browser: DiscoveredBrowser,
  initialAllowedPorts: ReadonlySet<number>,
  options?: HeadlessBrowserCdpDriverOptions,
): Promise<ActiveBrowserSession> => {
  let latestAllowedPorts: ReadonlySet<number> = new Set(initialAllowedPorts);
  let cachedNetworkPolicy: NetworkPolicyV1 =
    options?.resolveWorkspaceNetworkPolicy !== undefined
      ? await options.resolveWorkspaceNetworkPolicy(workspaceId)
      : DEFAULT_ENABLED_NETWORK_POLICY;

  const currentAllowedPorts = (): ReadonlySet<number> => {
    const dynamicPorts = options?.resolveAllowedPreviewPorts?.(workspaceId);
    if (dynamicPorts === undefined || dynamicPorts.size === 0) {
      return latestAllowedPorts;
    }
    const merged = new Set<number>(latestAllowedPorts);
    for (const p of dynamicPorts) merged.add(p);
    return merged;
  };

  const authorizeWorkspaceDomain = options?.authorizeWorkspaceDomain;
  const launched = await launchManagedBrowserProcess({
    workspaceId,
    browser,
    ...(options?.processExecutionMode !== undefined
      ? { processExecutionMode: options.processExecutionMode }
      : {}),
    ...(options?.allowTrustedLocalForFunctionalTests !== undefined
      ? {
          allowTrustedLocalForFunctionalTests:
            options.allowTrustedLocalForFunctionalTests,
        }
      : {}),
    ...(options?.resolveSandboxProcessPort !== undefined
      ? { resolveSandboxProcessPort: options.resolveSandboxProcessPort }
      : {}),
    ...(options?.browserBrokerRegistry !== undefined
      ? { browserBrokerRegistry: options.browserBrokerRegistry }
      : {}),
    resolveAllowedPreviewPorts: currentAllowedPorts,
    resolveNetworkPolicy: () => cachedNetworkPolicy,
    ...(authorizeWorkspaceDomain !== undefined
      ? {
          authorizeDomain: (target) =>
            authorizeWorkspaceDomain({
              workspaceId,
              hostname: target.hostname,
              port: target.port,
              networkPolicy: target.networkPolicy,
              signal: target.signal,
            }),
        }
      : {}),
    ...(options?.resolveHost !== undefined
      ? { resolveHost: options.resolveHost }
      : {}),
    ...(options?.connect !== undefined ? { connect: options.connect } : {}),
    ...(options?.upstreamProxy !== undefined
      ? { upstreamProxy: options.upstreamProxy }
      : {}),
  });

  const { profileDir, ws, sandboxed, cleanup: cleanupProcess } = launched;
  let nextId = 1;
  const pending = new Map<number, PendingCdpCommand>();
  const consoleLogs: BrowserConsoleLogEntry[] = [];
  const networkErrors: BrowserNetworkErrorEntry[] = [];
  const requestUrlById = new Map<string, { url: string; method: string }>();
  let blockedDocumentReason: string | null = null;
  let closed = false;
  let activeSessionId = "";

  const pushLog = (entry: BrowserConsoleLogEntry): void => {
    consoleLogs.push(entry);
    if (consoleLogs.length > MAX_CAPTURED_LOGS) consoleLogs.shift();
  };
  const pushNetErr = (entry: BrowserNetworkErrorEntry): void => {
    networkErrors.push(entry);
    if (networkErrors.length > MAX_CAPTURED_LOGS) networkErrors.shift();
  };
  const trackRequestUrl = (
    reqId: string,
    url: string,
    method: string,
  ): void => {
    if (requestUrlById.has(reqId)) {
      requestUrlById.delete(reqId);
    } else if (requestUrlById.size >= MAX_TRACKED_REQUESTS) {
      const oldestKey = requestUrlById.keys().next().value;
      if (oldestKey !== undefined) requestUrlById.delete(oldestKey);
    }
    requestUrlById.set(reqId, { url, method });
  };

  const sendRaw = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolveCmd, rejectCmd) => {
      if (closed || ws.readyState !== ws.OPEN) {
        rejectCmd(new Error("Browser CDP WebSocket is closed"));
        return;
      }
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectCmd(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve: resolveCmd, reject: rejectCmd, timer });
      ws.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId !== undefined ? { sessionId } : {}),
        }),
      );
    });

  const handleFetchRequestPaused = async (
    params: Record<string, unknown>,
  ): Promise<void> => {
    const requestId = String(params.requestId ?? "");
    if (requestId.length === 0 || closed || activeSessionId.length === 0)
      return;
    const req = params.request as
      | { readonly url?: string; readonly method?: string }
      | undefined;
    const rawUrl = typeof req?.url === "string" ? req.url : "";
    const resourceType =
      typeof params.resourceType === "string" ? params.resourceType : undefined;

    if (options?.resolveWorkspaceNetworkPolicy !== undefined) {
      try {
        cachedNetworkPolicy =
          await options.resolveWorkspaceNetworkPolicy(workspaceId);
      } catch {
        cachedNetworkPolicy = {
          version: 1,
          mode: "Disabled",
          destinations: [],
        };
      }
    }

    const decision = await validateCdpInterceptedRequestUrl({
      rawUrl,
      ...(resourceType !== undefined ? { resourceType } : {}),
      allowedPreviewPorts: currentAllowedPorts(),
      networkPolicy: cachedNetworkPolicy,
      ...(options?.validatePublicUrl !== undefined
        ? { validatePublicUrl: options.validatePublicUrl }
        : {}),
      ...(authorizeWorkspaceDomain !== undefined
        ? {
            authorizeDomain: (target) =>
              authorizeWorkspaceDomain({
                workspaceId,
                hostname: target.hostname,
                port: target.port,
                networkPolicy: target.networkPolicy,
                signal: target.signal,
              }),
          }
        : {}),
    });

    if (!decision.ok) {
      if (resourceType === "Document") {
        blockedDocumentReason = decision.reason;
      }
      pushNetErr({
        url: rawUrl,
        ...(typeof req?.method === "string" ? { method: req.method } : {}),
        errorText: `Blocked by policy: ${decision.reason}`,
        timestamp: new Date().toISOString(),
      });
      await sendRaw(
        "Fetch.failRequest",
        { requestId, errorReason: "BlockedByClient" },
        activeSessionId,
        5_000,
      ).catch(() => undefined);
      return;
    }

    await sendRaw(
      "Fetch.continueRequest",
      { requestId },
      activeSessionId,
      5_000,
    ).catch(() => undefined);
  };

  ws.on("message", (raw) => {
    let msg: {
      readonly id?: number;
      readonly method?: string;
      readonly params?: Record<string, unknown>;
      readonly result?: Record<string, unknown>;
      readonly error?: { readonly message?: string };
    };
    try {
      msg = JSON.parse(raw.toString("utf8")) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const h = pending.get(msg.id);
      if (h !== undefined) {
        pending.delete(msg.id);
        clearTimeout(h.timer);
        if (msg.error !== undefined) {
          h.reject(new Error(msg.error.message ?? "CDP command failed"));
        } else {
          h.resolve(msg.result ?? {});
        }
      }
      return;
    }
    const nowIso = new Date().toISOString();
    if (msg.method === "Fetch.requestPaused" && msg.params !== undefined) {
      void handleFetchRequestPaused(msg.params).catch(() => undefined);
    } else if (
      msg.method === "Runtime.consoleAPICalled" &&
      msg.params !== undefined
    ) {
      const args = Array.isArray(msg.params.args)
        ? (msg.params.args as ReadonlyArray<{
            readonly value?: unknown;
            readonly description?: string;
          }>)
        : [];
      const text = args
        .map((a) =>
          a.value !== undefined ? String(a.value) : (a.description ?? ""),
        )
        .join(" ")
        .slice(0, 1_000);
      pushLog({
        level: String(msg.params.type ?? "log"),
        text,
        timestamp: nowIso,
      });
    } else if (
      msg.method === "Runtime.exceptionThrown" &&
      msg.params !== undefined
    ) {
      const details = msg.params.exceptionDetails as
        | { readonly text?: string }
        | undefined;
      pushLog({
        level: "error",
        text: String(details?.text ?? "Uncaught exception").slice(0, 1_000),
        timestamp: nowIso,
      });
    } else if (
      msg.method === "Network.requestWillBeSent" &&
      msg.params !== undefined
    ) {
      const reqId = String(msg.params.requestId ?? "");
      const req = msg.params.request as
        | { readonly url?: string; readonly method?: string }
        | undefined;
      if (reqId.length > 0 && typeof req?.url === "string") {
        trackRequestUrl(reqId, req.url, req.method ?? "GET");
      }
    } else if (
      msg.method === "Network.loadingFinished" &&
      msg.params !== undefined
    ) {
      const reqId = String(msg.params.requestId ?? "");
      if (reqId.length > 0) requestUrlById.delete(reqId);
    } else if (
      msg.method === "Network.loadingFailed" &&
      msg.params !== undefined
    ) {
      const reqId = String(msg.params.requestId ?? "");
      const info = requestUrlById.get(reqId);
      requestUrlById.delete(reqId);
      pushNetErr({
        url: info?.url ?? reqId,
        ...(info?.method !== undefined ? { method: info.method } : {}),
        errorText: String(msg.params.errorText ?? "Network request failed"),
        timestamp: nowIso,
      });
    } else if (
      msg.method === "Network.responseReceived" &&
      msg.params !== undefined
    ) {
      const resp = msg.params.response as
        | {
            readonly url?: string;
            readonly status?: number;
            readonly statusText?: string;
          }
        | undefined;
      if (typeof resp?.status === "number" && resp.status >= 400) {
        pushNetErr({
          url: resp.url ?? "",
          status: resp.status,
          errorText: resp.statusText || `HTTP ${resp.status}`,
          timestamp: nowIso,
        });
      }
    }
  });

  ws.once("close", () => {
    closed = true;
    requestUrlById.clear();
    for (const [id, h] of pending) {
      clearTimeout(h.timer);
      h.reject(new Error(`Browser CDP closed while awaiting ${id}`));
    }
    pending.clear();
  });

  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", rejectOpen);
  }).catch(async (err) => {
    ws.close();
    await cleanupProcess();
    throw err;
  });

  try {
    const target = await sendRaw("Target.createTarget", { url: "about:blank" });
    const targetId = String(target.targetId ?? "");
    const attached = await sendRaw("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    activeSessionId = String(attached.sessionId ?? "");
    await sendRaw("Page.enable", {}, activeSessionId);
    await sendRaw("Runtime.enable", {}, activeSessionId);
    await sendRaw("Network.enable", {}, activeSessionId);
    // Enable CDP pre-request interception BEFORE any navigation or evaluation.
    await sendRaw(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
      activeSessionId,
    );
    await sendRaw(
      "Emulation.setDeviceMetricsOverride",
      {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      },
      activeSessionId,
    );
  } catch (err) {
    ws.close();
    await cleanupProcess();
    throw err;
  }

  return {
    profileDir,
    ws,
    sessionId: activeSessionId,
    sandboxed,
    sendCdp: (method, params, timeoutMs) =>
      sendRaw(method, params, activeSessionId, timeoutMs),
    consoleLogs,
    networkErrors,
    setAllowedPreviewPorts: (ports) => {
      latestAllowedPorts = new Set(ports);
    },
    consumeBlockedDocumentReason: () => {
      const value = blockedDocumentReason;
      blockedDocumentReason = null;
      return value;
    },
    resetBlockedDocumentReason: () => {
      blockedDocumentReason = null;
    },
    lastUsedAt: Date.now(),
    closed: false,
    close: async () => {
      if (!closed) {
        closed = true;
        requestUrlById.clear();
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      await cleanupProcess();
    },
  };
};

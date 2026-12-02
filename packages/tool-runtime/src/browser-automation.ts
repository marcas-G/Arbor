/**
 * Sandboxed Agent Browser Automation via Chrome DevTools Protocol (CDP)
 * (Issue 218).
 *
 * Uses pure HTTP/WebSocket CDP endpoints without spawning raw OS browsers
 * directly via `node:child_process`, and enforces URL protocol/host safety
 * before navigating.
 */

export interface CdpTargetInfo {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly webSocketDebuggerUrl?: string;
}

export interface CdpCommandResult {
  readonly id: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

export interface CdpTransport {
  readonly sendCommand: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<CdpCommandResult>;
}

export type CdpFetch = (
  url: string,
  init?: { readonly method?: string; readonly signal?: AbortSignal },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "100.100.100.200",
]);

export const validateBrowserNavigationUrl = (
  rawUrl: string,
  options?: { readonly allowLoopback?: boolean },
):
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly reason: string } => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid URL format" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `Unsupported browser navigation scheme: ${parsed.protocol}`,
    };
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, reason: "Cloud metadata host is blocked" };
  }
  const isLoopback =
    host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (isLoopback && options?.allowLoopback !== true) {
    return {
      ok: false,
      reason: "Loopback navigation requires explicit allowLoopback opt-in",
    };
  }
  return { ok: true, url: parsed };
};

export const discoverCdpTargets = async (
  cdpHttpBaseUrl: string,
  fetchImpl?: CdpFetch,
): Promise<ReadonlyArray<CdpTargetInfo>> => {
  const fetchFn: CdpFetch =
    fetchImpl ?? ((url, init) => fetch(url, init) as ReturnType<CdpFetch>);
  let normalizedBase = cdpHttpBaseUrl;
  while (normalizedBase.endsWith("/")) {
    normalizedBase = normalizedBase.slice(0, -1);
  }
  const endpoint = `${normalizedBase}/json/list`;
  const res = await fetchFn(endpoint, { method: "GET" });
  if (!res.ok) {
    throw new Error(`CDP target discovery failed with HTTP ${res.status}`);
  }
  const parsed = JSON.parse(await res.text()) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null,
    )
    .map((item) => ({
      id: typeof item.id === "string" ? item.id : "",
      title: typeof item.title === "string" ? item.title : "",
      url: typeof item.url === "string" ? item.url : "",
      ...(typeof item.webSocketDebuggerUrl === "string"
        ? { webSocketDebuggerUrl: item.webSocketDebuggerUrl }
        : {}),
    }));
};

export class SandboxedBrowserClient {
  constructor(
    private readonly transport: CdpTransport,
    private readonly options?: { readonly allowLoopback?: boolean },
  ) {}

  async navigate(
    url: string,
  ): Promise<{ readonly frameId?: string; readonly url: string }> {
    const check = validateBrowserNavigationUrl(url, this.options);
    if (!check.ok) {
      throw new Error(`Browser navigation denied: ${check.reason}`);
    }
    const res = await this.transport.sendCommand("Page.navigate", {
      url: check.url.toString(),
    });
    if (res.error !== undefined) {
      throw new Error(`CDP Page.navigate failed: ${res.error.message}`);
    }
    const frameId =
      typeof res.result?.frameId === "string" ? res.result.frameId : undefined;
    return {
      url: check.url.toString(),
      ...(frameId !== undefined ? { frameId } : {}),
    };
  }

  async captureScreenshot(
    format: "png" | "jpeg" = "png",
  ): Promise<{ readonly mediaType: string; readonly base64Data: string }> {
    const res = await this.transport.sendCommand("Page.captureScreenshot", {
      format,
    });
    if (res.error !== undefined) {
      throw new Error(
        `CDP Page.captureScreenshot failed: ${res.error.message}`,
      );
    }
    const data = typeof res.result?.data === "string" ? res.result.data : "";
    return {
      mediaType: format === "jpeg" ? "image/jpeg" : "image/png",
      base64Data: data,
    };
  }

  async evaluateExpression(expression: string): Promise<unknown> {
    const res = await this.transport.sendCommand("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.error !== undefined) {
      throw new Error(`CDP Runtime.evaluate failed: ${res.error.message}`);
    }
    const remoteObj = res.result?.result as
      | { readonly value?: unknown }
      | undefined;
    return remoteObj?.value;
  }

  async readDomSummary(): Promise<string> {
    const val = await this.evaluateExpression(
      "({ title: document.title, url: location.href, text: (document.body?.innerText || '').slice(0, 4000) })",
    );
    return typeof val === "string" ? val : JSON.stringify(val ?? {});
  }
}

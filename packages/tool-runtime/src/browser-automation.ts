import {
  ipFamily,
  isDeniedAddress,
  isLoopbackAddress,
  stripIpv6Brackets,
} from "./tools/network-safety.js";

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
  readonly body?: ReadableStream<Uint8Array> | null;
}>;

const DEFAULT_CDP_TIMEOUT_MS = 10_000;
const DEFAULT_CDP_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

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
  if (
    rawUrl.includes("\\") ||
    Array.from(rawUrl).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 32 || code === 127;
    })
  ) {
    return { ok: false, reason: "Invalid URL characters" };
  }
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
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: "Embedded URL credentials are not allowed" };
  }
  const host = stripIpv6Brackets(parsed.hostname.toLowerCase());
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, reason: "Cloud metadata host is blocked" };
  }
  if (host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, reason: "Internal host navigation is blocked" };
  }
  const isPlainLoopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    (ipFamily(host) === 4 && isLoopbackAddress(host));
  if (isPlainLoopback) {
    if (options?.allowLoopback !== true) {
      return {
        ok: false,
        reason: "Loopback navigation requires explicit allowLoopback opt-in",
      };
    }
    return { ok: true, url: parsed };
  }
  if (isLoopbackAddress(host)) {
    return {
      ok: false,
      reason: "Private or mapped loopback IP navigation is blocked",
    };
  }
  if (ipFamily(host) !== 0 && isDeniedAddress(host)) {
    return {
      ok: false,
      reason: "Private or reserved IP navigation is blocked",
    };
  }
  return { ok: true, url: parsed };
};

export const discoverCdpTargets = async (
  cdpHttpBaseUrl: string,
  fetchImpl?: CdpFetch,
  options?: { readonly timeoutMs?: number; readonly maxResponseBytes?: number },
): Promise<ReadonlyArray<CdpTargetInfo>> => {
  const baseUrl = new URL(cdpHttpBaseUrl);
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new Error(`Unsupported CDP protocol: ${baseUrl.protocol}`);
  }
  const fetchFn: CdpFetch =
    fetchImpl ?? ((url, init) => fetch(url, init) as ReturnType<CdpFetch>);
  let normalizedBase = cdpHttpBaseUrl;
  while (normalizedBase.endsWith("/")) {
    normalizedBase = normalizedBase.slice(0, -1);
  }
  const endpoint = `${normalizedBase}/json/list`;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
  const maxResponseBytes =
    options?.maxResponseBytes ?? DEFAULT_CDP_MAX_RESPONSE_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new Error(`CDP target discovery timed out after ${timeoutMs}ms`),
    );
  }, timeoutMs);
  const raceAbort = <A>(promise: Promise<A>): Promise<A> => {
    if (controller.signal.aborted) {
      return Promise.reject(
        controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error("CDP target discovery aborted"),
      );
    }
    return new Promise<A>((resolve, reject) => {
      const onAbort = () =>
        reject(
          controller.signal.reason instanceof Error
            ? controller.signal.reason
            : new Error("CDP target discovery aborted"),
        );
      controller.signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          controller.signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          controller.signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };
  try {
    const res = await raceAbort(
      fetchFn(endpoint, { method: "GET", signal: controller.signal }),
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`CDP target discovery failed with HTTP ${res.status}`);
    }
    let rawText: string;
    if (res.body !== undefined && res.body !== null) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      let doneReading = false;
      try {
        while (true) {
          const { done, value } = await raceAbort(reader.read());
          if (done) {
            doneReading = true;
            break;
          }
          if (value === undefined) continue;
          total += value.byteLength;
          if (total > maxResponseBytes) {
            throw new Error(
              `CDP target discovery response exceeded ${maxResponseBytes} bytes`,
            );
          }
          chunks.push(value);
        }
      } finally {
        if (!doneReading) {
          await reader.cancel().catch(() => undefined);
        }
        reader.releaseLock();
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = new TextDecoder("utf-8", { fatal: false }).decode(merged);
    } else {
      rawText = await raceAbort(res.text());
      if (Buffer.byteLength(rawText, "utf8") > maxResponseBytes) {
        throw new Error(
          `CDP target discovery response exceeded ${maxResponseBytes} bytes`,
        );
      }
    }
    const parsed = JSON.parse(rawText) as unknown;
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
  } finally {
    clearTimeout(timer);
  }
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

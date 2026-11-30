import { Resolver } from "node:dns/promises";
import type { ClientRequest, IncomingHttpHeaders } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

const deniedV4 = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const;
const deniedV6 = [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const;
const denied = new BlockList();
for (const [address, prefix] of deniedV4)
  denied.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of deniedV6)
  denied.addSubnet(address, prefix, "ipv6");

const mappedIpv4 = (address: string): string | undefined => {
  if (!address.toLowerCase().startsWith("::ffff:")) return undefined;
  const suffix = address.slice(address.lastIndexOf(":") + 1);
  if (isIP(suffix) === 4) return suffix;
  return undefined;
};

export const validatePublicHttpUrl = (raw: string): URL | undefined => {
  if (
    raw.includes("\\") ||
    Array.from(raw).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 32 || code === 127;
    })
  )
    return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0 ||
    (url.protocol === "http:" && url.port !== "" && url.port !== "80") ||
    (url.protocol === "https:" && url.port !== "" && url.port !== "443")
  )
    return undefined;
  const hostname = url.hostname.toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  )
    return undefined;
  if (isIP(hostname) === 4 || isIP(hostname) === 6) {
    return validateResolvedAddresses([hostname]) ? url : undefined;
  }
  if (
    hostname.length === 0 ||
    hostname.length > 253 ||
    !/^[a-z0-9.-]+$/u.test(hostname)
  )
    return undefined;
  return url;
};

export const validateResolvedAddresses = (
  addresses: ReadonlyArray<string>,
): boolean => {
  if (addresses.length === 0) return false;
  for (const address of addresses) {
    const mapped = mappedIpv4(address);
    const normalized = mapped ?? address;
    const family = isIP(normalized);
    if (
      family === 0 ||
      denied.check(normalized, family === 4 ? "ipv4" : "ipv6")
    )
      return false;
  }
  return true;
};

export interface NetworkDownload {
  readonly finalUrl: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

export interface NetworkRequestResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: AsyncIterable<Uint8Array>;
  readonly close: () => void;
}

export interface NetworkSafetyDependencies {
  readonly resolveHost?: (
    hostname: string,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<string>>;
  readonly request?: (input: {
    readonly url: URL;
    readonly address: string;
    readonly signal: AbortSignal;
  }) => Promise<NetworkRequestResponse>;
}

const resolveHost = async (
  hostname: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<string>> => {
  signal.throwIfAborted();
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const values = await Promise.all([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    signal.throwIfAborted();
    return [...values[0], ...values[1]];
  } finally {
    signal.removeEventListener("abort", cancel);
  }
};

const requestPinned = ({
  url,
  address,
  signal,
}: {
  readonly url: URL;
  readonly address: string;
  readonly signal: AbortSignal;
}): Promise<NetworkRequestResponse> =>
  new Promise((resolve, reject) => {
    const request = (
      url.protocol === "https:" ? httpsRequest : httpRequest
    ) as (
      options: Record<string, unknown>,
      callback: (response: {
        readonly statusCode?: number;
        readonly headers: IncomingHttpHeaders;
        readonly [Symbol.asyncIterator]: () => AsyncIterator<Uint8Array>;
        destroy: () => void;
      }) => void,
    ) => ClientRequest;
    const outgoing = request(
      {
        hostname: address,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: {
          Host: url.hostname,
          Accept: "text/html,text/plain,application/json",
          "Accept-Encoding": "identity",
          Connection: "close",
        },
        servername: url.hostname,
        lookup: (
          _hostname: string,
          callback: (error: null, address: string, family: number) => void,
        ) => callback(null, address, isIP(address)),
        signal,
        agent: false,
      },
      (response) => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: response,
          close: () => {
            response.destroy();
            outgoing.destroy();
          },
        });
      },
    );
    outgoing.once("error", reject);
    outgoing.end();
  });

const redirectStatus = new Set([301, 302, 303, 307, 308]);

export const downloadPublicHttp = async (
  input: {
    readonly url: string;
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
  },
  dependencies: NetworkSafetyDependencies = {},
): Promise<NetworkDownload> => {
  const maxBytes = input.maxBytes ?? 2 * 1024 * 1024;
  const timeoutMs = Math.min(input.timeoutMs ?? 30_000, 30_000);
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1
  )
    throw new Error("network limits are invalid");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const resolve = dependencies.resolveHost ?? resolveHost;
  const request = dependencies.request ?? requestPinned;
  let current = input.url;
  try {
    for (let redirect = 0; redirect <= 5; redirect += 1) {
      const url = validatePublicHttpUrl(current);
      if (url === undefined) throw new Error("public URL denied");
      const addresses =
        isIP(url.hostname) !== 0
          ? [url.hostname]
          : await resolve(url.hostname, controller.signal);
      if (!validateResolvedAddresses(addresses))
        throw new Error("resolved address denied");
      const response = await request({
        url,
        address: addresses[0] as string,
        signal: controller.signal,
      });
      try {
        if (redirectStatus.has(response.status)) {
          if (redirect === 5 || typeof response.headers.location !== "string")
            throw new Error("redirect denied");
          current = new URL(response.headers.location, url).href;
          continue;
        }
        if (response.status < 200 || response.status >= 300)
          throw new Error("network request failed");
        const contentLength = Number(response.headers["content-length"] ?? 0);
        if (contentLength > maxBytes) throw new Error("response too large");
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          controller.signal.throwIfAborted();
          const bytes =
            chunk instanceof Uint8Array ? chunk : Uint8Array.from(chunk);
          size += bytes.byteLength;
          if (size > maxBytes) throw new Error("response too large");
          chunks.push(bytes);
        }
        const body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return {
          finalUrl: url.href,
          contentType: String(response.headers["content-type"] ?? "text/plain"),
          bytes: body,
        };
      } finally {
        response.close();
      }
    }
    throw new Error("redirect denied");
  } finally {
    clearTimeout(timer);
  }
};

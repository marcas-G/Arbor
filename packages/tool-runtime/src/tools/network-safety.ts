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
const ipv4ToNumber = (address: string): number | undefined => {
  const octets = address.split(".");
  if (
    octets.length !== 4 ||
    octets.some(
      (octet) =>
        !/^\d+$/u.test(octet) || Number(octet) < 0 || Number(octet) > 255,
    )
  )
    return undefined;
  return octets.reduce((value, octet) => value * 256 + Number(octet), 0);
};

const isIpv4 = (address: string): boolean =>
  ipv4ToNumber(address) !== undefined;

const isIpv6 = (address: string): boolean =>
  address.includes(":") && /^[0-9a-f:]+$/iu.test(address);

const ipFamily = (address: string): 0 | 4 | 6 =>
  isIpv4(address) ? 4 : isIpv6(address) ? 6 : 0;

const inIpv4Subnet = (
  address: string,
  subnet: string,
  prefix: number,
): boolean => {
  const value = ipv4ToNumber(address);
  const network = ipv4ToNumber(subnet);
  if (value === undefined || network === undefined) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (value & mask) === (network & mask);
};

const isDeniedIpv6 = (address: string): boolean => {
  const normalized = address.toLowerCase();
  return (
    normalized === "::" ||
    normalized === "::1" ||
    normalized.startsWith("64:ff9b:") ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb") ||
    normalized.startsWith("ff")
  );
};

const isDeniedAddress = (address: string): boolean => {
  const family = ipFamily(address);
  if (family === 4)
    return deniedV4.some(([subnet, prefix]) =>
      inIpv4Subnet(address, subnet, prefix),
    );
  if (family === 6) return isDeniedIpv6(address);
  return true;
};

const mappedIpv4 = (address: string): string | undefined => {
  if (!address.toLowerCase().startsWith("::ffff:")) return undefined;
  const suffix = address.slice(address.lastIndexOf(":") + 1);
  if (isIpv4(suffix)) return suffix;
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
  if (ipFamily(hostname) !== 0) {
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
    if (isDeniedAddress(normalized)) return false;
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
  readonly headers: Readonly<
    Record<string, string | ReadonlyArray<string> | undefined>
  >;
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
  const resolve = dependencies.resolveHost;
  const request = dependencies.request;
  if (request === undefined)
    throw new Error("public HTTP client is not configured");
  let current = input.url;
  try {
    for (let redirect = 0; redirect <= 5; redirect += 1) {
      const url = validatePublicHttpUrl(current);
      if (url === undefined) throw new Error("public URL denied");
      const addresses =
        ipFamily(url.hostname) !== 0
          ? [url.hostname]
          : resolve === undefined
            ? (() => {
                throw new Error("public DNS resolver is not configured");
              })()
            : await resolve(url.hostname, controller.signal);
      if (!validateResolvedAddresses(addresses))
        throw new Error("resolved address denied");
      const response = await request({
        url,
        address: addresses[0] as string,
        signal: controller.signal,
      });
      try {
        const location = response.headers.location;
        if (redirectStatus.has(response.status)) {
          if (
            redirect === 5 ||
            (typeof location !== "string" && !Array.isArray(location))
          )
            throw new Error("redirect denied");
          current = new URL(
            Array.isArray(location) ? location[0] : location,
            url,
          ).href;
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

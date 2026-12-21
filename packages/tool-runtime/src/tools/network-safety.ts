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
export const stripIpv6Brackets = (address: string): string =>
  address.startsWith("[") && address.endsWith("]")
    ? address.slice(1, -1)
    : address;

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
  return octets.reduce((value, octet) => value * 256 + Number(octet), 0) >>> 0;
};

const isDeniedIpv4Number = (value: number): boolean =>
  deniedV4.some(([subnet, prefix]) => {
    const network = ipv4ToNumber(subnet);
    if (network === undefined) return false;
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return ((value >>> 0) & mask) === ((network >>> 0) & mask);
  });

const parseIpv6ToBigInt = (rawAddress: string): bigint | undefined => {
  const address = stripIpv6Brackets(rawAddress).toLowerCase();
  if (!address.includes(":") || address.includes("%")) return undefined;
  const doubleColonParts = address.split("::");
  if (doubleColonParts.length > 2) return undefined;

  const parseSide = (side: string): number[] | undefined => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] as string;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return undefined;
        const v4 = ipv4ToNumber(token);
        if (v4 === undefined) return undefined;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(token)) return undefined;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(doubleColonParts[0] as string);
  if (left === undefined) return undefined;
  let groups: number[];
  if (doubleColonParts.length === 2) {
    const right = parseSide(doubleColonParts[1] as string);
    if (right === undefined) return undefined;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return undefined;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return undefined;
    groups = left;
  }

  let value = 0n;
  for (const group of groups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
};

const isIpv4 = (address: string): boolean =>
  ipv4ToNumber(address) !== undefined;

const isIpv6 = (address: string): boolean =>
  parseIpv6ToBigInt(address) !== undefined;

export const ipFamily = (address: string): 0 | 4 | 6 =>
  isIpv4(address) ? 4 : isIpv6(address) ? 6 : 0;

const inIpv6Cidr = (
  value: bigint,
  prefixBase: bigint,
  prefixLength: number,
): boolean => {
  const shift = BigInt(128 - prefixLength);
  return value >> shift === prefixBase >> shift;
};

const DENIED_IPV6_CIDRS: ReadonlyArray<readonly [bigint, number]> = [
  // ::/96 (includes unspecified ::/128, loopback ::1/128, deprecated IPv4-compatible)
  [0n, 96],
  // 64:ff9b::/96 (NAT64 well-known prefix)
  [0x0064ff9b_0000_0000_0000_0000_0000_0000n, 96],
  // 64:ff9b:1::/48 (NAT64 local-use prefix)
  [0x0064ff9b_0001_0000_0000_0000_0000_0000n, 48],
  // 100::/64 (discard-only)
  [0x01000000_0000_0000_0000_0000_0000_0000n, 64],
  // 2001::/23 (IETF protocol assignments, Teredo 2001::/32, benchmarking 2001:2::/48)
  [0x20010000_0000_0000_0000_0000_0000_0000n, 23],
  // 2001:db8::/32 (documentation)
  [0x20010db8_0000_0000_0000_0000_0000_0000n, 32],
  // 2002::/16 (6to4 — embeds IPv4 such as 2002:7f00:1::)
  [0x20020000_0000_0000_0000_0000_0000_0000n, 16],
  // fc00::/7 (Unique Local Addresses fc00:: - fdff::)
  [0xfc000000_0000_0000_0000_0000_0000_0000n, 7],
  // fe80::/10 (Link-local fe80:: - febf::)
  [0xfe800000_0000_0000_0000_0000_0000_0000n, 10],
  // fec0::/10 (Deprecated site-local)
  [0xfec00000_0000_0000_0000_0000_0000_0000n, 10],
  // ff00::/8 (Multicast)
  [0xff000000_0000_0000_0000_0000_0000_0000n, 8],
];

const IPV4_MAPPED_PREFIX = 0x00000000_0000_0000_0000_ffff_0000_0000n;

const isDeniedIpv6 = (address: string): boolean => {
  const value = parseIpv6ToBigInt(address);
  if (value === undefined) return true;
  if (inIpv6Cidr(value, IPV4_MAPPED_PREFIX, 96)) {
    return isDeniedIpv4Number(Number(value & 0xffffffffn));
  }
  return DENIED_IPV6_CIDRS.some(([base, prefixLength]) =>
    inIpv6Cidr(value, base, prefixLength),
  );
};

export const isDeniedAddress = (address: string): boolean => {
  const v4 = ipv4ToNumber(address);
  if (v4 !== undefined) return isDeniedIpv4Number(v4);
  if (isIpv6(address)) return isDeniedIpv6(address);
  return true;
};

export const isLoopbackAddress = (rawAddress: string): boolean => {
  const bare = stripIpv6Brackets(rawAddress).toLowerCase();
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  const v4 = ipv4ToNumber(bare);
  if (v4 !== undefined) {
    return ((v4 >>> 0) & 0xff000000) === 0x7f000000;
  }
  const v6 = parseIpv6ToBigInt(bare);
  if (v6 === undefined) return false;
  if (v6 === 1n) return true;
  if (inIpv6Cidr(v6, IPV4_MAPPED_PREFIX, 96)) {
    const mappedV4 = Number(v6 & 0xffffffffn);
    return ((mappedV4 >>> 0) & 0xff000000) === 0x7f000000;
  }
  return false;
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
    if (isDeniedAddress(address)) return false;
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
  readonly authorizeTarget?: (input: {
    readonly url: URL;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
  >;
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
  const resolve = dependencies.resolveHost;
  const request = dependencies.request;
  if (request === undefined)
    throw new Error("public HTTP client is not configured");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startFetchTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), timeoutMs);
  };
  let current = input.url;
  try {
    for (let redirect = 0; redirect <= 5; redirect += 1) {
      const url = validatePublicHttpUrl(current);
      if (url === undefined) throw new Error("public URL denied");
      if (dependencies.authorizeTarget !== undefined) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        const decision = await dependencies.authorizeTarget({
          url,
          signal: controller.signal,
        });
        if (!decision.allowed) {
          throw new Error(decision.reason);
        }
      }
      startFetchTimer();
      const addresses =
        ipFamily(url.hostname) !== 0
          ? [stripIpv6Brackets(url.hostname)]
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
    if (timer !== undefined) clearTimeout(timer);
  }
};

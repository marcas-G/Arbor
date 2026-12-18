import { lookup, Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import type { McpServerConfigDto } from "@arbor/api-contracts";
import { isSafeServiceEndpoint } from "../settings/provider-adapters-v1.js";
import { validateEgressAnswersV2 } from "./network-egress.js";

export const isLoopbackHost = (hostname: string): boolean => {
  const bare = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare === "127.0.0.1" ||
    bare === "::1" ||
    bare.startsWith("127.")
  );
};

export const isDisallowedPrivateIp = (
  hostname: string,
  options?: { readonly allowLoopback?: boolean },
): boolean => {
  const bare = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (options?.allowLoopback === true && isLoopbackHost(bare)) {
    return false;
  }
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare.endsWith(".local") ||
    bare.endsWith(".internal")
  ) {
    return true;
  }
  const ipKind = isIP(bare);
  if (ipKind !== 0) {
    return validateEgressAnswersV2([bare]) === null;
  }
  return false;
};

export const defaultResolveMcpHostname = async (
  hostname: string,
): Promise<ReadonlyArray<string>> => {
  const resolver = new Resolver();
  const [v4, v6, lookedUp] = await Promise.allSettled([
    resolver.resolve4(hostname),
    resolver.resolve6(hostname),
    lookup(hostname, { all: true }),
  ]);
  const out = new Set<string>();
  if (v4.status === "fulfilled") {
    for (const addr of v4.value) out.add(addr);
  }
  if (v6.status === "fulfilled") {
    for (const addr of v6.value) out.add(addr);
  }
  if (lookedUp.status === "fulfilled") {
    for (const entry of lookedUp.value) out.add(entry.address);
  }
  if (out.size === 0) {
    const isOfflineMiss = [v4, v6, lookedUp].every((res) => {
      if (res.status !== "rejected") return true;
      const code = (res.reason as NodeJS.ErrnoException | undefined)?.code;
      return code === "ENODATA" || code === "ENOTFOUND" || code === "EAI_AGAIN";
    });
    if (!isOfflineMiss) {
      throw new Error("mcp/dns-resolution-failed");
    }
  }
  return [...out];
};

export const isSafeMcpHttpUrl = (
  raw: unknown,
  options?: { readonly allowLoopback?: boolean },
): raw is string => {
  if (typeof raw !== "string" || !isSafeServiceEndpoint(raw)) return false;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return false;
    }
    return !isDisallowedPrivateIp(parsed.hostname, options);
  } catch {
    return false;
  }
};

export const isSafeMcpHttpUrlWithDns = async (
  raw: unknown,
  options?: {
    readonly resolveHost?:
      | ((hostname: string) => Promise<ReadonlyArray<string>>)
      | undefined;
    readonly requireResolvedAddress?: boolean;
    readonly allowLoopback?: boolean;
  },
): Promise<boolean> => {
  if (
    !isSafeMcpHttpUrl(raw, { allowLoopback: options?.allowLoopback === true })
  ) {
    return false;
  }
  const parsed = new URL(raw.trim());
  const bare = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (options?.allowLoopback === true && isLoopbackHost(bare)) {
    return true;
  }
  if (isIP(bare) !== 0) {
    return validateEgressAnswersV2([bare]) !== null;
  }
  const resolveFn = options?.resolveHost ?? defaultResolveMcpHostname;
  try {
    const addresses = await resolveFn(bare);
    if (addresses.length === 0) {
      return (
        options?.resolveHost === undefined &&
        options?.requireResolvedAddress !== true
      );
    }
    return validateEgressAnswersV2(addresses) !== null;
  } catch {
    return false;
  }
};

export const validateMcpServerPayload = async (
  payload: unknown,
  expectedId: string | undefined,
  resolveHost?: (hostname: string) => Promise<ReadonlyArray<string>>,
): Promise<boolean> => {
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return false;
  }
  const candidate = payload as Partial<McpServerConfigDto>;
  if (expectedId !== undefined) {
    if (candidate.id !== undefined && candidate.id !== expectedId) {
      return false;
    }
  } else if (
    typeof candidate.id !== "string" ||
    candidate.id.trim().length === 0
  ) {
    return false;
  }
  if (
    candidate.transport !== "stdio" &&
    candidate.transport !== "streamable-http" &&
    candidate.transport !== "sse"
  ) {
    return false;
  }
  if (candidate.transport === "stdio") {
    if (
      typeof candidate.command !== "string" ||
      candidate.command.trim().length === 0
    ) {
      return false;
    }
  }
  if (
    candidate.transport === "streamable-http" ||
    candidate.transport === "sse"
  ) {
    if (
      !(await isSafeMcpHttpUrlWithDns(candidate.url, {
        resolveHost,
        allowLoopback: candidate.allowLocalhost === true,
      }))
    ) {
      return false;
    }
  }
  return true;
};

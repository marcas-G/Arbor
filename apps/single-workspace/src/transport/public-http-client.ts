import { Resolver } from "node:dns/promises";
import type { ClientRequest, IncomingHttpHeaders } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
  downloadPublicHttp as downloadPublicHttpWithSafety,
  type NetworkDownload,
  type NetworkRequestResponse,
  type NetworkSafetyDependencies,
} from "@arbor/tool-runtime";

const resolveHost = async (
  hostname: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<string>> => {
  signal.throwIfAborted();
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const [ipv4Result, ipv6Result] = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    signal.throwIfAborted();
    const addresses = [
      ...(ipv4Result.status === "fulfilled" ? ipv4Result.value : []),
      ...(ipv6Result.status === "fulfilled" ? ipv6Result.value : []),
    ];
    if (addresses.length === 0) {
      if (ipv4Result.status === "rejected") throw ipv4Result.reason;
      if (ipv6Result.status === "rejected") throw ipv6Result.reason;
      throw new Error("DNS resolution returned no addresses");
    }
    return addresses;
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

const dependencies: NetworkSafetyDependencies = {
  resolveHost,
  request: requestPinned,
};

export const downloadPublicHttp = (input: {
  readonly url: string;
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly authorizeTarget?: NetworkSafetyDependencies["authorizeTarget"];
}): Promise<NetworkDownload> =>
  downloadPublicHttpWithSafety(input, {
    ...dependencies,
    ...(input.authorizeTarget === undefined
      ? {}
      : { authorizeTarget: input.authorizeTarget }),
  });

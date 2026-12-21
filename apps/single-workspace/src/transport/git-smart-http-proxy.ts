import { Resolver } from "node:dns/promises";
import { chmod } from "node:fs/promises";
import {
  createServer,
  Agent as HttpAgent,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { request as sendHttpsRequest } from "node:https";
import { createConnection, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import type { NetworkPolicyV1, ProjectId } from "@arbor/domain";
import {
  authorizeEgressConnectV2,
  canonicalDnsName,
  type EgressAddress,
  type ParsedUpstreamProxy,
  resolveUpstreamProxyFor,
  type UpstreamProxySettings,
  validateEgressAnswersV2,
} from "./network-egress.js";

export const GIT_SMART_PROXY_SOCKET_NAME = "git-proxy.sock";
export const GIT_SMART_PROXY_PORT = 3129;

const DEFAULT_MAX_REQUESTS = 10_000;
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 60_000;

export interface GitHttpsCredential {
  readonly username: string;
  readonly password: string;
}

export type GitHttpsCredentialResolver = (request: {
  readonly projectId: ProjectId;
  readonly host: string;
}) => Promise<GitHttpsCredential | null>;

export interface GitSmartHttpProxyHandle {
  readonly socketPath: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly close: () => Promise<void>;
}

export interface GitSmartUpstreamRequestInput {
  readonly host: string;
  readonly path: string;
  readonly method: "GET" | "HEAD" | "POST";
  readonly headers: OutgoingHttpHeaders;
  readonly requestStream: IncomingMessage;
  readonly signal: AbortSignal;
  readonly onConnected?: () => void;
}

export interface GitSmartUpstreamResponse {
  readonly statusCode: number;
  readonly statusMessage?: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: NodeJS.ReadableStream | Buffer | string;
}

export interface OpenGitSmartHttpProxyOptions {
  readonly socketPath: string;
  readonly projectId: ProjectId;
  readonly allowedHosts?: ReadonlyArray<string>;
  readonly resolveCredential: GitHttpsCredentialResolver;
  readonly networkPolicy?: NetworkPolicyV1;
  /** Optional v4.0 dynamic host authorizer (preset/remembered/Domain approval).
   * When provided, allows canonical hosts accepted by the coordinator even if
   * not listed in `networkPolicy.destinations`. */
  readonly authorizeHost?: (
    hostname: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  /** Optional v4.0 proxy-layer gate for `git-receive-pack` pushes (`#430`):
   * `Plan` hard-denies, `Ask` requires `Command` approval showing `targetRepo`,
   * `Bypass` allows + audits. */
  readonly authorizeReceivePack?: (input: {
    readonly host: string;
    readonly repoPath: string;
    readonly targetRepo: string;
    readonly phase: "refs" | "pack";
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly allowed: true }
    | { readonly allowed: false; readonly reason: string }
  >;
  readonly maxRequests?: number;
  readonly upstreamProxy?: UpstreamProxySettings | null;
  readonly resolveTargets?: (
    hostname: string,
    signal: AbortSignal,
    allowEmptyWithoutCustomResolver: boolean,
  ) => Promise<ReadonlyArray<EgressAddress>>;
  readonly dialTargets?: (input: {
    readonly candidates: ReadonlyArray<EgressAddress>;
    readonly port: number;
    readonly signal: AbortSignal;
  }) => Promise<Socket>;
  readonly connectViaProxy?: (input: {
    readonly proxy: ParsedUpstreamProxy;
    readonly targetHost: string;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly socket: Socket; readonly leftover: Buffer }>;
  /** Unit-test hook for asserting upstream TLS calls without internet access. */
  readonly upstreamRequest?: (
    input: GitSmartUpstreamRequestInput,
  ) => Promise<GitSmartUpstreamResponse>;
}

export type GitSmartService = "git-upload-pack" | "git-receive-pack";

export interface ParsedGitSmartHttpRoute {
  readonly host: string;
  readonly upstreamPath: string;
  readonly method: "GET" | "HEAD" | "POST";
  readonly service: GitSmartService;
  readonly repoPath: string;
  readonly targetRepo: string;
  readonly phase: "refs" | "pack";
}

const ALLOWED_GIT_SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  "authorization",
  "connection",
  "keep-alive",
  "location",
  "proxy-authenticate",
  "proxy-authorization",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "www-authenticate",
]);

const ALLOWED_REQUEST_HEADERS = [
  "accept",
  "accept-encoding",
  "cache-control",
  "content-length",
  "content-type",
  "git-protocol",
  "pragma",
  "user-agent",
] as const;

/** Strictly whitelist Git Smart HTTP routes:
 * - GET/HEAD /<host>/<repoPath>/info/refs?service=git-{upload,receive}-pack
 * - POST     /<host>/<repoPath>/git-upload-pack  (application/x-git-upload-pack-request)
 * - POST     /<host>/<repoPath>/git-receive-pack (application/x-git-receive-pack-request)
 */
export const parseGitSmartHttpRoute = (
  methodRaw: string | undefined,
  urlRaw: string | undefined,
  contentTypeRaw: string | undefined,
): ParsedGitSmartHttpRoute | null => {
  const method = (methodRaw ?? "").toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "POST") {
    return null;
  }
  if (urlRaw === undefined || !urlRaw.startsWith("/")) {
    return null;
  }
  if (
    urlRaw.includes("//") ||
    urlRaw.includes("\\") ||
    urlRaw.includes("#") ||
    /%2e|%2f|%5c/iu.test(urlRaw)
  ) {
    return null;
  }
  for (let i = 0; i < urlRaw.length; i += 1) {
    const code = urlRaw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return null;
    }
  }
  const qIndex = urlRaw.indexOf("?");
  const pathname = qIndex >= 0 ? urlRaw.slice(0, qIndex) : urlRaw;
  const search = qIndex >= 0 ? urlRaw.slice(qIndex + 1) : "";
  const segments = pathname.slice(1).split("/");
  if (segments.length < 3) {
    return null;
  }
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return null;
  }
  const host = segments[0];
  if (host === undefined || !canonicalDnsName(host)) {
    return null;
  }
  const repoSegments = segments.slice(1);
  const repoPathname = `/${repoSegments.join("/")}`;

  if (method === "GET" || method === "HEAD") {
    if (!repoPathname.endsWith("/info/refs") || repoSegments.length < 3) {
      return null;
    }
    const params = new URLSearchParams(search);
    const service = params.get("service");
    if (
      service === null ||
      !ALLOWED_GIT_SERVICES.has(service) ||
      params.getAll("service").length !== 1 ||
      Array.from(params.keys()).length !== 1
    ) {
      return null;
    }
    const repoPath = repoPathname.slice(0, -"/info/refs".length);
    const serviceName = service as GitSmartService;
    return {
      host,
      upstreamPath: `${repoPathname}?service=${serviceName}`,
      method,
      service: serviceName,
      repoPath,
      targetRepo: `https://${host}${repoPath}`,
      phase: "refs",
    };
  }

  if (search.length > 0) {
    return null;
  }
  const mediaType = (contentTypeRaw ?? "").split(";")[0]?.trim().toLowerCase();
  if (
    repoPathname.endsWith("/git-upload-pack") &&
    repoSegments.length >= 2 &&
    mediaType === "application/x-git-upload-pack-request"
  ) {
    const repoPath = repoPathname.slice(0, -"/git-upload-pack".length);
    return {
      host,
      upstreamPath: repoPathname,
      method: "POST",
      service: "git-upload-pack",
      repoPath,
      targetRepo: `https://${host}${repoPath}`,
      phase: "pack",
    };
  }
  if (
    repoPathname.endsWith("/git-receive-pack") &&
    repoSegments.length >= 2 &&
    mediaType === "application/x-git-receive-pack-request"
  ) {
    const repoPath = repoPathname.slice(0, -"/git-receive-pack".length);
    return {
      host,
      upstreamPath: repoPathname,
      method: "POST",
      service: "git-receive-pack",
      repoPath,
      targetRepo: `https://${host}${repoPath}`,
      phase: "pack",
    };
  }
  return null;
};

const defaultResolveTargets = async (
  hostname: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<EgressAddress>> => {
  signal.throwIfAborted();
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const results = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    signal.throwIfAborted();
    const answers: string[] = [];
    let hasTransientFailure = false;
    for (const res of results) {
      if (res.status === "fulfilled") {
        answers.push(...res.value);
      } else {
        const code = (res.reason as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENODATA" && code !== "ENOTFOUND") {
          hasTransientFailure = true;
        }
      }
    }
    if (answers.length === 0 && hasTransientFailure) {
      throw new Error("sandbox/dns-unavailable");
    }
    const candidates = validateEgressAnswersV2(answers);
    if (candidates === null || candidates.length === 0) {
      throw new Error("sandbox/network-denied");
    }
    return candidates;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
};

const defaultDialTargets = (input: {
  readonly candidates: ReadonlyArray<EgressAddress>;
  readonly port: number;
  readonly signal: AbortSignal;
}): Promise<Socket> =>
  new Promise((resolve, reject) => {
    let index = 0;
    const tryNext = () => {
      if (input.signal.aborted) {
        reject(new Error("sandbox/upstream-aborted"));
        return;
      }
      const candidate = input.candidates[index++];
      if (candidate === undefined) {
        reject(new Error("sandbox/upstream-connect-failed"));
        return;
      }
      const socket = createConnection({
        host: candidate.address,
        port: input.port,
        family: candidate.family,
      });
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (index < input.candidates.length && !input.signal.aborted) {
          tryNext();
        } else {
          reject(new Error("sandbox/upstream-connect-failed"));
        }
      };
      socket.once("connect", () => {
        socket.off("error", fail);
        socket.off("close", fail);
        if (settled) return;
        settled = true;
        resolve(socket);
      });
      socket.once("error", fail);
      socket.once("close", fail);
    };
    tryNext();
  });

const sanitizeResponseHeaders = (
  headers: IncomingHttpHeaders,
): OutgoingHttpHeaders => {
  const clean: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    clean[lower] = value;
  }
  return clean;
};

const buildUpstreamHeaders = (
  requestHeaders: IncomingHttpHeaders,
  host: string,
  authHeader: string,
): OutgoingHttpHeaders => {
  const outgoing: Record<string, string | ReadonlyArray<string>> = {
    host,
    authorization: authHeader,
    "user-agent":
      typeof requestHeaders["user-agent"] === "string"
        ? requestHeaders["user-agent"]
        : "git/arbor-smart-proxy",
  };
  for (const name of ALLOWED_REQUEST_HEADERS) {
    if (name === "user-agent") continue;
    const val = requestHeaders[name];
    if (val !== undefined) {
      outgoing[name] = val;
    }
  }
  return outgoing as OutgoingHttpHeaders;
};

const sendError = (
  response: ServerResponse,
  status: number,
  message: string,
): void => {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    connection: "close",
  });
  response.end(message);
};

export const openGitSmartHttpProxyServer = async (
  input: OpenGitSmartHttpProxyOptions,
): Promise<GitSmartHttpProxyHandle> => {
  const maxRequests = input.maxRequests ?? DEFAULT_MAX_REQUESTS;
  const canonicalAllowedHosts = (input.allowedHosts ?? [])
    .filter((host) => canonicalDnsName(host))
    .filter(
      (host) =>
        input.authorizeHost !== undefined ||
        input.networkPolicy === undefined ||
        authorizeEgressConnectV2(input.networkPolicy, host),
    );
  const allowedHostSet =
    canonicalAllowedHosts.length > 0 ? new Set(canonicalAllowedHosts) : null;

  let requestsHandled = 0;
  let closing = false;
  const operations = new Set<AbortController>();
  const sockets = new Set<Duplex>();

  const forwardRealHttps = async (
    reqInput: GitSmartUpstreamRequestInput,
  ): Promise<GitSmartUpstreamResponse> => {
    const upstreamProxy = resolveUpstreamProxyFor(
      input.upstreamProxy,
      "https",
      reqInput.host,
      443,
    );
    const resolveTargets = input.resolveTargets;
    const candidates = resolveTargets
      ? await resolveTargets(
          reqInput.host,
          reqInput.signal,
          upstreamProxy !== undefined,
        )
      : upstreamProxy !== undefined
        ? []
        : await defaultResolveTargets(reqInput.host, reqInput.signal);

    let rawSocket: Socket;
    if (upstreamProxy !== undefined && input.connectViaProxy !== undefined) {
      const tunneled = await input.connectViaProxy({
        proxy: upstreamProxy,
        targetHost: reqInput.host,
        signal: reqInput.signal,
      });
      rawSocket = tunneled.socket;
      if (tunneled.leftover.byteLength > 0) {
        rawSocket.unshift(tunneled.leftover);
      }
    } else {
      rawSocket = await (input.dialTargets ?? defaultDialTargets)({
        candidates,
        port: 443,
        signal: reqInput.signal,
      });
    }

    const tlsSocket = tlsConnect({
      socket: rawSocket,
      servername: reqInput.host,
    });
    tlsSocket.once("secureConnect", () => {
      reqInput.onConnected?.();
    });
    const agent = new HttpAgent({ keepAlive: false });
    agent.createConnection = () => tlsSocket;

    return await new Promise<GitSmartUpstreamResponse>((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        tlsSocket.destroy();
        agent.destroy();
        reject(err);
      };
      const upstream = sendHttpsRequest(
        {
          host: reqInput.host,
          port: 443,
          path: reqInput.path,
          method: reqInput.method,
          headers: reqInput.headers,
          agent,
          signal: reqInput.signal,
        },
        (res) => {
          settled = true;
          res.once("close", () => agent.destroy());
          resolve({
            statusCode: res.statusCode ?? 502,
            ...(res.statusMessage !== undefined
              ? { statusMessage: res.statusMessage }
              : {}),
            headers: res.headers,
            body: res,
          });
        },
      );
      upstream.setTimeout(IDLE_TIMEOUT_MS, () => {
        upstream.destroy(new Error("sandbox/upstream-timeout"));
      });
      upstream.once("error", fail);
      reqInput.requestStream.pipe(upstream);
    });
  };

  const server = createServer((request, response) => {
    if (closing) {
      sendError(response, 503, "sandbox/proxy-closing");
      return;
    }
    requestsHandled += 1;
    if (requestsHandled > maxRequests) {
      sendError(response, 403, "sandbox/git-proxy-limit-exceeded");
      return;
    }

    const parsed = parseGitSmartHttpRoute(
      request.method,
      request.url,
      typeof request.headers["content-type"] === "string"
        ? request.headers["content-type"]
        : undefined,
    );
    if (parsed === null) {
      sendError(response, 403, "sandbox/git-smart-route-denied");
      return;
    }
    if (allowedHostSet !== null && !allowedHostSet.has(parsed.host)) {
      sendError(response, 403, "sandbox/network-denied");
      return;
    }
    if (
      input.authorizeHost === undefined &&
      input.networkPolicy !== undefined &&
      !authorizeEgressConnectV2(input.networkPolicy, parsed.host)
    ) {
      sendError(response, 403, "sandbox/network-denied");
      return;
    }

    const controller = new AbortController();
    operations.add(controller);
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const onClose = () => controller.abort(new Error("sandbox/client-aborted"));
    response.once("close", onClose);

    void (async () => {
      if (input.authorizeHost !== undefined) {
        const permitted = await input
          .authorizeHost(parsed.host, controller.signal)
          .catch(() => false);
        if (!permitted || controller.signal.aborted) {
          sendError(response, 403, "sandbox/network-denied");
          return;
        }
      }
      if (
        parsed.service === "git-receive-pack" &&
        input.authorizeReceivePack !== undefined
      ) {
        const pushDecision = await input
          .authorizeReceivePack({
            host: parsed.host,
            repoPath: parsed.repoPath,
            targetRepo: parsed.targetRepo,
            phase: parsed.phase,
            signal: controller.signal,
          })
          .catch(() => ({
            allowed: false as const,
            reason: "sandbox/git-push-approval-unavailable",
          }));
        if (!pushDecision.allowed || controller.signal.aborted) {
          sendError(
            response,
            403,
            pushDecision.allowed
              ? "sandbox/git-push-approval-cancelled"
              : pushDecision.reason,
          );
          return;
        }
      }
      connectTimer = setTimeout(
        () => controller.abort(new Error("sandbox/upstream-timeout")),
        CONNECT_TIMEOUT_MS,
      );
      connectTimer.unref();
      const credential = await input.resolveCredential({
        projectId: input.projectId,
        host: parsed.host,
      });
      if (credential === null || controller.signal.aborted) {
        sendError(response, 403, "sandbox/git-credential-denied");
        return;
      }
      const authHeader = `Basic ${Buffer.from(
        `${credential.username}:${credential.password}`,
        "utf8",
      ).toString("base64")}`;
      const headers = buildUpstreamHeaders(
        request.headers,
        parsed.host,
        authHeader,
      );
      const upstream = await (input.upstreamRequest ?? forwardRealHttps)({
        host: parsed.host,
        path: parsed.upstreamPath,
        method: parsed.method,
        headers,
        requestStream: request,
        signal: controller.signal,
        onConnected: () => clearTimeout(connectTimer),
      });
      clearTimeout(connectTimer);

      if (upstream.statusCode >= 300 && upstream.statusCode < 400) {
        if (
          typeof upstream.body === "object" &&
          upstream.body !== null &&
          "destroy" in upstream.body &&
          typeof upstream.body.destroy === "function"
        ) {
          upstream.body.destroy();
        }
        sendError(response, 502, "sandbox/git-redirect-blocked");
        return;
      }

      const safeHeaders = sanitizeResponseHeaders(upstream.headers);
      response.writeHead(
        upstream.statusCode,
        upstream.statusMessage,
        safeHeaders,
      );
      if (parsed.method === "HEAD") {
        response.end();
        return;
      }
      if (Buffer.isBuffer(upstream.body) || typeof upstream.body === "string") {
        response.end(upstream.body);
        return;
      }
      upstream.body.pipe(response);
      upstream.body.once("error", () => {
        if (!response.destroyed) response.destroy();
      });
    })()
      .catch((error: unknown) => {
        const message =
          error instanceof Error
            ? error.message
            : "sandbox/upstream-connect-failed";
        if (message === "sandbox/network-denied") {
          sendError(response, 403, "sandbox/network-denied");
        } else {
          sendError(response, 502, "sandbox/upstream-connect-failed");
        }
      })
      .finally(() => {
        clearTimeout(connectTimer);
        response.off("close", onClose);
        operations.delete(controller);
      });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(input.socketPath, resolveListen);
  });
  await chmod(input.socketPath, 0o600);

  return {
    socketPath: input.socketPath,
    allowedHosts: canonicalAllowedHosts,
    close: () => {
      closing = true;
      for (const controller of operations) {
        controller.abort();
      }
      for (const socket of sockets) {
        if (!socket.destroyed) socket.destroy();
      }
      return new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
};

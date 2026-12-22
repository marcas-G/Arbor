import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
  request as sendHttpRequest,
} from "node:http";
import {
  createConnection,
  createServer as createNetServer,
  type Socket,
} from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import {
  decodeNetworkPolicyV1,
  evaluateControlledNetworkDomain,
  type NetworkPolicyV1,
} from "@arbor/domain";
import type { SandboxNetworkBrokerBindingV2 } from "@arbor/sandbox-native-posix";
import {
  canonicalDnsName,
  type EgressAddress,
  forwardedHttpHeaders,
  resolveUpstreamProxyFor,
  type UpstreamProxySettings,
  validateEgressAnswersV2,
} from "./network-egress.js";
import { resolveNetworkProxyHostV2 } from "./network-proxy-broker-v2.js";
import { NETWORK_PROXY_HELPER_PATH } from "./network-proxy-helper.js";
import { isLoopbackHost } from "./v1-mcp-ssrf.js";

const BROWSER_PROXY_PORT = 3128;
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 30_000;
const MAX_PENDING_BYTES = 64 * 1024;
const MAX_SUN_PATH_BYTES = 104;
const PREVIEW_SOCKET_NAME = "preview.sock";

export type BrowserDomainAuthorizer = (input: {
  readonly hostname: string;
  readonly port: 443;
  readonly networkPolicy: NetworkPolicyV1;
  readonly signal: AbortSignal;
}) => Promise<
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string }
>;

export interface BrowserEgressProxyOptions {
  readonly resolveAllowedPreviewPorts: () => ReadonlySet<number>;
  readonly resolveNetworkPolicy?: () => NetworkPolicyV1;
  readonly authorizeDomain?: BrowserDomainAuthorizer;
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
  readonly listenMode?:
    | { readonly kind: "tcp" }
    | { readonly kind: "unix"; readonly socketPath: string };
}

export interface BrowserEgressProxyHandle {
  readonly proxyUrl?: string;
  readonly socketPath?: string;
  readonly port?: number;
  readonly close: () => Promise<void>;
}

const DEFAULT_ENABLED_POLICY: NetworkPolicyV1 = {
  version: 1,
  mode: "Enabled",
  destinations: [],
};

const closeSocket = (socket: Duplex): void => {
  if (!socket.destroyed) socket.destroy();
};

const sendPlainResponse = (
  response: ServerResponse,
  status: number,
  body: string,
): void => {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    connection: "close",
  });
  response.end(body);
};

const parseAuthority = (
  authority: string,
): { readonly host: string; readonly port: number } | null => {
  const trimmed = authority.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("[")) {
    const match = /^\[([0-9a-fA-F:]+)\]:(\d{1,5})$/u.exec(trimmed);
    if (match === null) return null;
    const port = Number.parseInt(match[2] ?? "", 10);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
    return { host: (match[1] ?? "").toLowerCase(), port };
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const host = trimmed.slice(0, colonIdx).toLowerCase();
  const port = Number.parseInt(trimmed.slice(colonIdx + 1), 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
};

const dialPinnedCandidates = (input: {
  readonly candidates: ReadonlyArray<EgressAddress>;
  readonly port: number;
  readonly connect: NonNullable<BrowserEgressProxyOptions["connect"]>;
  readonly signal: AbortSignal;
  readonly onTrack: (socket: Socket) => void;
  readonly onCurrent: (socket: Socket) => void;
}): Promise<Socket> =>
  new Promise((resolveDial, rejectDial) => {
    let idx = 0;
    const tryNext = () => {
      if (input.signal.aborted) {
        rejectDial(new Error("browser/upstream-aborted"));
        return;
      }
      const candidate = input.candidates[idx++];
      if (candidate === undefined) {
        rejectDial(new Error("browser/upstream-connect-failed"));
        return;
      }
      const target = input.connect({
        host: candidate.address,
        port: input.port,
        family: candidate.family,
      });
      input.onTrack(target);
      input.onCurrent(target);
      let settled = false;
      const onFailure = () => {
        if (settled) return;
        settled = true;
        closeSocket(target);
        if (idx < input.candidates.length && !input.signal.aborted) {
          tryNext();
        } else {
          rejectDial(new Error("browser/upstream-connect-failed"));
        }
      };
      target.once("connect", () => {
        target.off("error", onFailure);
        target.off("close", onFailure);
        if (settled) return;
        settled = true;
        resolveDial(target);
      });
      target.once("error", onFailure);
      target.once("close", onFailure);
    };
    tryNext();
  });

const connectViaUpstreamHttpProxy = (input: {
  readonly proxy: NonNullable<ReturnType<typeof resolveUpstreamProxyFor>>;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly signal: AbortSignal;
  readonly onTrack: (socket: Socket) => void;
  readonly onCurrent: (socket: Socket) => void;
}): Promise<{ readonly socket: Socket; readonly leftover: Buffer }> =>
  new Promise((resolveConn, rejectConn) => {
    const sock = createConnection({
      host: input.proxy.hostname,
      port: input.proxy.port,
    });
    input.onTrack(sock);
    input.onCurrent(sock);
    let settled = false;
    let buf = Buffer.alloc(0);
    const abort = () => {
      if (settled) return;
      settled = true;
      closeSocket(sock);
      rejectConn(new Error("browser/upstream-aborted"));
    };
    input.signal.addEventListener("abort", abort, { once: true });
    const cleanup = () => {
      input.signal.removeEventListener("abort", abort);
      sock.off("data", onData);
      sock.off("error", onError);
      sock.off("close", onClose);
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      closeSocket(sock);
      rejectConn(new Error("browser/upstream-connect-failed"));
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectConn(new Error("browser/upstream-connect-failed"));
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) {
        if (buf.byteLength > 16 * 1024) onError();
        return;
      }
      const header = buf.subarray(0, sep).toString("latin1");
      const statusLine = header.split("\r\n")[0] ?? "";
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/u.exec(statusLine);
      if (statusMatch?.[1] !== "200") {
        onError();
        return;
      }
      settled = true;
      cleanup();
      resolveConn({ socket: sock, leftover: buf.subarray(sep + 4) });
    };
    sock.once("error", onError);
    sock.once("close", onClose);
    sock.once("connect", () => {
      const target = `${input.targetHost}:${input.targetPort}`;
      const lines = [
        `CONNECT ${target} HTTP/1.1`,
        `Host: ${target}`,
        ...(input.proxy.proxyAuthorization === undefined
          ? []
          : [`Proxy-Authorization: ${input.proxy.proxyAuthorization}`]),
        "",
        "",
      ];
      sock.write(lines.join("\r\n"));
      sock.on("data", onData);
    });
  });

export const openBrowserEgressProxy = async (
  options: BrowserEgressProxyOptions,
): Promise<BrowserEgressProxyHandle> => {
  const sockets = new Set<Socket>();
  const operations = new Set<AbortController>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };

  const currentPolicy = (): NetworkPolicyV1 => {
    const raw = options.resolveNetworkPolicy?.() ?? DEFAULT_ENABLED_POLICY;
    return (
      decodeNetworkPolicyV1(raw) ?? {
        version: 1,
        mode: "Disabled",
        destinations: [],
      }
    );
  };

  const resolveAndValidatePublicHost = async (
    hostname: string,
    signal: AbortSignal,
    allowEmptyViaUpstreamProxy: boolean,
  ): Promise<ReadonlyArray<EgressAddress>> => {
    const policy = currentPolicy();
    if (policy.mode === "Disabled" || !canonicalDnsName(hostname)) {
      throw new Error("browser/egress-denied");
    }
    const allowed =
      options.authorizeDomain !== undefined
        ? (
            await options
              .authorizeDomain({
                hostname,
                port: 443,
                networkPolicy: policy,
                signal,
              })
              .catch(() => ({ allowed: false as const, reason: "" }))
          ).allowed
        : evaluateControlledNetworkDomain({
            hostname,
            networkMode: policy.mode,
            ledgerDestinations: policy.destinations,
            rememberedDomains: [],
            permissionMode: "Ask",
            isVerificationCopy: true,
          })._tag === "Allow";
    if (!allowed) throw new Error("browser/egress-denied");
    const resolveFn = options.resolveHost ?? resolveNetworkProxyHostV2;
    const answers = await resolveFn(hostname, signal).catch(() => []);
    if (answers.length === 0) {
      if (allowEmptyViaUpstreamProxy && options.resolveHost === undefined) {
        return [];
      }
      throw new Error("browser/egress-denied");
    }
    const validated = validateEgressAnswersV2(answers);
    if (validated === null || validated.length === 0) {
      throw new Error("browser/egress-denied");
    }
    return validated;
  };

  const handleHttpRequest = (
    request: IncomingMessage,
    response: ServerResponse,
  ): void => {
    if (closing) {
      sendPlainResponse(response, 503, "browser/proxy-closing");
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(request.url ?? "");
    } catch {
      sendPlainResponse(response, 403, "browser/egress-denied");
      return;
    }
    const bareHost = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    // Plain HTTP over proxy is permitted ONLY for active workspace Dev Preview
    // loopback ports. External traffic MUST use HTTPS (CONNECT :443).
    if (parsed.protocol !== "http:" || !isLoopbackHost(bareHost)) {
      sendPlainResponse(response, 403, "browser/egress-denied");
      return;
    }
    const port = parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 80;
    const allowedPorts = options.resolveAllowedPreviewPorts();
    if (!Number.isSafeInteger(port) || !allowedPorts.has(port)) {
      sendPlainResponse(response, 403, "browser/egress-denied");
      return;
    }
    const headers = forwardedHttpHeaders(request.headers);
    headers.host = parsed.host;
    const upstreamReq = sendHttpRequest(
      {
        host: "127.0.0.1",
        port,
        method: request.method ?? "GET",
        path: `${parsed.pathname}${parsed.search}`,
        headers,
      },
      (upstreamRes) => {
        response.writeHead(
          upstreamRes.statusCode ?? 502,
          forwardedHttpHeaders(upstreamRes.headers),
        );
        upstreamRes.pipe(response);
      },
    );
    upstreamReq.setTimeout(IDLE_TIMEOUT_MS, () => {
      upstreamReq.destroy(new Error("browser/upstream-timeout"));
    });
    upstreamReq.once("error", () => {
      sendPlainResponse(response, 502, "browser/upstream-connect-failed");
    });
    request.pipe(upstreamReq);
  };

  const handleConnect = (
    request: IncomingMessage,
    socket: Socket,
    head: Buffer,
  ): void => {
    socket.pause();
    const controller = new AbortController();
    operations.add(controller);
    let upstream: Socket | undefined;
    let established = false;
    let failed = false;
    const earlyChunks: Buffer[] = head.byteLength === 0 ? [] : [head];
    let earlyBytes = head.byteLength;

    const bufferEarly = (chunk: Buffer): void => {
      earlyBytes += chunk.byteLength;
      if (earlyBytes > MAX_PENDING_BYTES) {
        fail(502, "browser/proxy-buffer-limit");
      } else {
        earlyChunks.push(chunk);
      }
    };
    const finish = (): void => {
      clearTimeout(connectTimer);
      operations.delete(controller);
      socket.removeListener("close", abort);
      socket.removeListener("end", abort);
      socket.removeListener("data", bufferEarly);
    };
    const abort = (): void => {
      controller.abort();
      if (upstream !== undefined) closeSocket(upstream);
      closeSocket(socket);
      finish();
    };
    const fail = (status: 403 | 502 | 504, message: string): void => {
      if (failed || established) return;
      failed = true;
      controller.abort();
      if (upstream !== undefined) closeSocket(upstream);
      finish();
      if (!socket.destroyed) {
        const reason =
          status === 403
            ? "Forbidden"
            : status === 502
              ? "Bad Gateway"
              : "Gateway Timeout";
        socket.end(
          `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
          () => closeSocket(socket),
        );
      }
    };
    const connectTimer = setTimeout(
      () => fail(504, "browser/upstream-connect-timeout"),
      CONNECT_TIMEOUT_MS,
    );
    socket.once("close", abort);
    socket.once("end", abort);

    const authority = parseAuthority(request.url ?? "");
    if (closing || authority === null) {
      fail(403, "browser/egress-denied");
      return;
    }

    const establishTunnel = (target: Socket, leftover: Buffer): void => {
      clearTimeout(connectTimer);
      if (closing || failed || controller.signal.aborted || socket.destroyed) {
        closeSocket(target);
        return;
      }
      established = true;
      socket.pause();
      socket.removeListener("data", bufferEarly);
      target.setTimeout(IDLE_TIMEOUT_MS, abort);
      target.once("close", abort);
      target.once("error", abort);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (leftover.byteLength > 0) socket.write(leftover);
      for (const chunk of earlyChunks) target.write(chunk);
      earlyChunks.length = 0;
      socket.pipe(target);
      target.pipe(socket);
    };

    // Case 1: Authorized workspace Dev Preview loopback port (e.g. ws:// or wss://)
    if (isLoopbackHost(authority.host)) {
      const allowedPorts = options.resolveAllowedPreviewPorts();
      if (!allowedPorts.has(authority.port)) {
        fail(403, "browser/egress-denied");
        return;
      }
      socket.on("data", bufferEarly);
      socket.resume();
      const target = (options.connect ?? createConnection)({
        host: "127.0.0.1",
        port: authority.port,
        family: 4,
      });
      track(target);
      upstream = target;
      target.once("connect", () => establishTunnel(target, Buffer.alloc(0)));
      target.once("error", () => fail(502, "browser/upstream-connect-failed"));
      return;
    }

    // Case 2: External target MUST be HTTPS port 443 with canonical DNS name.
    if (authority.port !== 443) {
      fail(403, "browser/egress-denied");
      return;
    }
    socket.on("data", bufferEarly);
    socket.resume();

    const upstreamProxy = resolveUpstreamProxyFor(
      options.upstreamProxy,
      "https",
      authority.host,
      443,
    );
    void resolveAndValidatePublicHost(
      authority.host,
      controller.signal,
      upstreamProxy !== undefined,
    )
      .then(async (candidates) => {
        if (
          closing ||
          failed ||
          controller.signal.aborted ||
          socket.destroyed
        ) {
          finish();
          return;
        }
        if (upstreamProxy !== undefined) {
          const proxied = await connectViaUpstreamHttpProxy({
            proxy: upstreamProxy,
            targetHost: authority.host,
            targetPort: 443,
            signal: controller.signal,
            onTrack: track,
            onCurrent: (s) => {
              upstream = s;
            },
          });
          establishTunnel(proxied.socket, proxied.leftover);
          return;
        }
        const target = await dialPinnedCandidates({
          candidates,
          port: 443,
          connect: options.connect ?? createConnection,
          signal: controller.signal,
          onTrack: track,
          onCurrent: (s) => {
            upstream = s;
          },
        });
        establishTunnel(target, Buffer.alloc(0));
      })
      .catch((error: unknown) => {
        const msg =
          error instanceof Error ? error.message : "browser/egress-denied";
        if (msg === "browser/egress-denied") {
          fail(403, "browser/egress-denied");
        } else {
          fail(502, "browser/upstream-connect-failed");
        }
      });
  };

  const server = createHttpServer();
  server.maxConnections = 64;
  server.on("connection", (socket) => {
    track(socket);
    socket.setTimeout(IDLE_TIMEOUT_MS, () => closeSocket(socket));
  });
  server.on("request", handleHttpRequest);
  server.on("connect", handleConnect);
  server.on("clientError", (_err, socket) => closeSocket(socket));

  const listenMode = options.listenMode ?? { kind: "tcp" };
  let port: number | undefined;
  let socketPath: string | undefined;

  if (listenMode.kind === "unix") {
    socketPath = listenMode.socketPath;
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(socketPath, resolveListen);
    });
    await chmod(socketPath, 0o600);
  } else {
    port = await new Promise<number>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr !== null && typeof addr === "object") {
          resolveListen(addr.port);
        } else {
          rejectListen(new Error("Failed to bind browser egress proxy port"));
        }
      });
    });
  }

  return {
    ...(port !== undefined
      ? { port, proxyUrl: `http://127.0.0.1:${port}` }
      : {}),
    ...(socketPath !== undefined ? { socketPath } : {}),
    close: () => {
      closing = true;
      closePromise ??= (async () => {
        for (const op of operations) op.abort();
        for (const sock of sockets) closeSocket(sock);
        await new Promise<void>((resolveClose) =>
          server.close(() => resolveClose()),
        );
      })();
      return closePromise;
    },
  };
};

const allocateShortSocketDir = async (): Promise<string> => {
  const candidates = [
    process.env.ARBOR_RUNTIME_DIR?.trim(),
    process.env.ARBOR_DATA_DIR?.trim()
      ? join(process.env.ARBOR_DATA_DIR.trim(), "nb")
      : undefined,
    process.env.XDG_RUNTIME_DIR?.trim()
      ? join(process.env.XDG_RUNTIME_DIR.trim(), "arbor-nb")
      : undefined,
    homedir() ? join(homedir(), ".local", "share", "Arbor", "nb") : undefined,
    "/tmp",
  ].filter((v): v is string => v !== undefined && v.length > 0);
  for (const base of candidates) {
    await mkdir(base, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(base, "br-"));
    await chmod(dir, 0o700);
    const canonical = await realpath(dir);
    if (
      Buffer.byteLength(join(canonical, PREVIEW_SOCKET_NAME)) <=
      MAX_SUN_PATH_BYTES
    ) {
      return canonical;
    }
    await rm(canonical, { recursive: true, force: true });
  }
  throw new Error("browser/network-socket-path-too-long");
};

export interface BrowserSandboxBrokerHandle {
  readonly broker: SandboxNetworkBrokerBindingV2;
  readonly connectToSandboxPort: (sandboxPort: number) => Promise<Duplex>;
  readonly close: () => Promise<void>;
}

/**
 * Opens a V2 `SandboxNetworkBrokerBindingV2` dedicated to a sandboxed Chromium
 * session inside Linux `bwrap --unshare-net`:
 *  - `egress.sock`: DNS-pinned Browser Egress Policy Proxy (enforces workspace
 *    `allowedPreviewPorts` + `NetworkPolicyV1` + fail-closed `validateEgressAnswersV2`).
 *  - `preview.sock`: Reverse tunnel (`REGISTER` / `DIAL` / `STREAM`) so the host
 *    can connect its CDP WebSocket to Chromium's loopback DevTools port inside
 *    the isolated network namespace without weakening `--unshare-net`.
 */
export const openBrowserSandboxBrokerV2 = async (
  options: Omit<BrowserEgressProxyOptions, "listenMode">,
): Promise<BrowserSandboxBrokerHandle> => {
  const socketDirectory = await allocateShortSocketDir();
  const egressSocketPath = join(socketDirectory, "egress.sock");
  const previewSocketPath = join(socketDirectory, PREVIEW_SOCKET_NAME);

  let controlSocket: Socket | undefined;
  let closing = false;
  const controlSockets = new Set<Socket>();
  const pendingDials = new Map<
    string,
    {
      readonly resolve: (socket: Duplex) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  let controlReadyResolve: (() => void) | undefined;
  const controlReadyPromise = new Promise<void>((res) => {
    controlReadyResolve = res;
  });

  const previewServer = createNetServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    controlSockets.add(socket);
    socket.on("close", () => {
      controlSockets.delete(socket);
      if (controlSocket === socket) controlSocket = undefined;
    });
    socket.on("error", () => socket.destroy());

    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl < 0) {
        if (buf.byteLength > 512) socket.destroy();
        return;
      }
      socket.off("data", onData);
      const line = buf.subarray(0, nl).toString("utf8").trim();
      const rest = buf.subarray(nl + 1);
      if (line === "REGISTER") {
        controlSocket = socket;
        controlReadyResolve?.();
        return;
      }
      const match = /^STREAM\s+([a-f0-9]+)$/u.exec(line);
      const token = match?.[1];
      const waiter = token !== undefined ? pendingDials.get(token) : undefined;
      if (waiter === undefined || token === undefined) {
        socket.destroy();
        return;
      }
      pendingDials.delete(token);
      clearTimeout(waiter.timer);
      if (rest.byteLength > 0) socket.unshift(rest);
      waiter.resolve(socket);
    };
    socket.on("data", onData);
  });

  let egressProxy: BrowserEgressProxyHandle | undefined;
  try {
    egressProxy = await openBrowserEgressProxy({
      ...options,
      listenMode: { kind: "unix", socketPath: egressSocketPath },
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      previewServer.once("error", rejectListen);
      previewServer.listen(previewSocketPath, resolveListen);
    });
    await chmod(previewSocketPath, 0o600);
  } catch (err) {
    await egressProxy?.close().catch(() => undefined);
    previewServer.close();
    await rm(socketDirectory, { recursive: true, force: true });
    throw err;
  }

  let closedPromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing = true;
    closedPromise ??= (async () => {
      for (const [, waiter] of pendingDials) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("browser/cdp-tunnel-closed"));
      }
      pendingDials.clear();
      for (const sock of controlSockets) closeSocket(sock);
      await new Promise<void>((res) => previewServer.close(() => res()));
      await egressProxy?.close().catch(() => undefined);
      await rm(socketDirectory, { recursive: true, force: true });
    })();
    return closedPromise;
  };

  const connectToSandboxPort = async (sandboxPort: number): Promise<Duplex> => {
    if (controlSocket === undefined || controlSocket.destroyed) {
      await Promise.race([
        controlReadyPromise,
        new Promise<void>((_res, rej) => {
          const t = setTimeout(
            () => rej(new Error("browser/cdp-tunnel-not-ready")),
            CONNECT_TIMEOUT_MS,
          );
          t.unref?.();
        }),
      ]);
    }
    const activeControl = controlSocket;
    if (activeControl === undefined || activeControl.destroyed) {
      throw new Error("browser/cdp-tunnel-not-ready");
    }
    const token = randomBytes(12).toString("hex");
    return await new Promise<Duplex>((resolveDial, rejectDial) => {
      const timer = setTimeout(() => {
        pendingDials.delete(token);
        rejectDial(new Error("browser/cdp-dial-timeout"));
      }, CONNECT_TIMEOUT_MS);
      timer.unref?.();
      pendingDials.set(token, {
        resolve: resolveDial,
        reject: rejectDial,
        timer,
      });
      activeControl.write(`DIAL ${token} ${sandboxPort}\n`);
    });
  };

  const broker: SandboxNetworkBrokerBindingV2 = {
    protocol: "V2",
    socketDirectory,
    socketPath: egressSocketPath,
    helperPath: NETWORK_PROXY_HELPER_PATH,
    extraSocketNames: [PREVIEW_SOCKET_NAME],
    proxyPort: BROWSER_PROXY_PORT,
    close,
  };

  return { broker, connectToSandboxPort, close };
};
